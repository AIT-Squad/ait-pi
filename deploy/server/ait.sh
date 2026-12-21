#!/usr/bin/env bash
# ait.sh — AIT 部署包入口（把部署包解压到服务器后，在本目录执行）。
#
#   ./ait.sh start [project-dir] [--port N] [--host 127.0.0.1|0.0.0.0] [--adapter pi|fake] [--model x] [--core node|fake]
#   ./ait.sh stop [-f]        停止；-f = 超时后强杀（默认不强杀，ait-agent 可能正在写 spec）
#   ./ait.sh restart          用上一次 start 的参数重启
#   ./ait.sh status           进程 + HTTP 健康检查
#   ./ait.sh url              打印控制台地址（含本次启动的一次性 token）
#   ./ait.sh logs [-f]        查看日志（默认末尾 100 行）
#   ./ait.sh version          组件版本与就绪状态
#   ./ait.sh build <组件>     在服务器上在线编译 / 重装依赖（需能访问 npm registry）
#   ./ait.sh upgrade <tgz>    单组件升级（pack.sh <组件> 产出的包；需先 stop）
#
# 组件：ait-core | ait-agent | ait-pi | ait-web
# 环境变量：AIT_NODE（node 可执行文件，默认 PATH 上的 node，需 ≥ 22.19）
#           AIT_PROJECT / AIT_PORT / AIT_HOST（start 的默认项目目录 / 端口 / 绑定地址，默认 127.0.0.1:5173）
# 启动前先执行 ./install.sh（依赖自检 + LLM 模式引导）；未执行或配置漂移时 start 会拦截并提示。
# 默认只监听 127.0.0.1（见 ait-web 安全模型）：远程使用请 ssh -N -L <端口>:127.0.0.1:<端口> 后在本机打开 url。
# --host 0.0.0.0 监听所有网卡：控制台有写权限且 HTTP 明文（token 在 URL 里），仅在可信网络、配合防火墙或 HTTPS 反代使用。
# 密钥只经环境变量传递，不要写进脚本或配置文件。
# ---
set -euo pipefail

AIT_HOME="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=lib/release.sh
. "$AIT_HOME/lib/release.sh"

AIT_NODE="${AIT_NODE:-node}"
RUN_DIR="$AIT_HOME/run"
PID_FILE="$RUN_DIR/ait.pid"
LOG="$RUN_DIR/ait.log"
ARGS_FILE="$RUN_DIR/ait.args"
DEFAULT_PORT=5173
DEFAULT_HOST=127.0.0.1

die() { echo "ait: $*" >&2; exit 1; }
usage() { sed -n '/^# ait.sh/,/^# ---/p' "${BASH_SOURCE[0]}" | sed -e '/^# ---/d' -e 's/^# \{0,1\}//'; }
log_tail() { echo "--- ${LOG}（末尾 $1 行）---"; tail -n "$1" "$LOG" 2>/dev/null || true; }

read_manifest() { # <js 表达式，变量 m 为 manifest>：求值并打印
  "$AIT_NODE" -e 'const m = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")); console.log(eval(process.argv[2]));' "$AIT_HOME/manifest.json" "$1"
}

running_pid() { # 运行中则打印 pid，否则返回 1（pid 文件可能已被别的进程复用，故再核对命令行）
  local pid=""
  [ -f "$PID_FILE" ] && pid="$(cat "$PID_FILE")"
  [ -n "$pid" ] || return 1
  kill -0 "$pid" 2>/dev/null || return 1
  ps -p "$pid" -o command= | grep -q "launcher.mjs" || return 1
  echo "$pid"
}

console_url() { # 本次日志里的控制台地址；没有则返回 1
  [ -f "$LOG" ] || return 1
  grep -o 'http://127\.0\.0\.1:[0-9]*/?token=[0-9a-f]*' "$LOG" | tail -n 1
}

http_code() { # <url> → 状态码，连不上为 000
  "$AIT_NODE" -e '
    const out = (c) => { console.log(c); process.exit(0); };
    const req = require("node:http").get(process.argv[1], (res) => { res.resume(); out(res.statusCode); });
    req.on("error", () => out("000"));
    req.setTimeout(2000, () => req.destroy());
  ' "$1"
}

require_stopped() { # <操作名>
  local pid=""; pid="$(running_pid)" || pid=""
  [ -z "$pid" ] || die "栈正在运行（pid ${pid}），${1} 前请先 ./ait.sh stop"
}

require_install() { # <项目目录> [透传给 launcher 的选项…]：install.sh 未跑 / 配置漂移时给出明确指引
  local stamp="$RUN_DIR/install.stamp" project="$1" mode="" sdk="" stamp_project="" line
  local cfg model="" fake=0 a
  shift
  [ -f "$stamp" ] || die "尚未执行依赖自检：请先运行 ./install.sh ${project} [--mock|--real]，再 ./ait.sh start"
  while IFS= read -r line; do
    case "$line" in
      mode=*) mode="${line#mode=}" ;;
      sdk=*) sdk="${line#sdk=}" ;;
      project=*) stamp_project="${line#project=}" ;;
    esac
  done < "$stamp"
  for a in "$@"; do [ "$a" = "fake" ] && fake=1; done
  [ "${AIT_AGENT_ADAPTER:-}" = "fake" ] && fake=1
  cfg="$project/ait.config.json"
  if [ -f "$cfg" ]; then
    model="$("$AIT_NODE" -p 'JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).model ?? ""' "$cfg" 2>/dev/null || true)"
  fi
  if [ "$mode" = "mock" ] && [ "$model" != "mock" ]; then
    die "install.sh 选的是 mock 模式，但 ${cfg} 的 model 不是 mock：先执行 ./install.sh --mock ${project}"
  fi
  if [ "$mode" = "real" ] && [ "$model" = "mock" ]; then
    die "install.sh 选的是真实模型，但 ${cfg} 仍是 mock：先执行 ./install.sh --real ${project}"
  fi
  if [ "$mode" != "keep" ] && [ -n "$stamp_project" ] && [ "$stamp_project" != "$project" ]; then
    echo "提示：install.sh 配置的是 ${stamp_project}，本次启动的是 ${project}；如需同样的 LLM 模式请执行 ./install.sh --${mode} ${project}" >&2
  fi
  if [ "$fake" = 0 ] && [ "$sdk" != "ok" ]; then
    die "pi SDK 未就绪（run/install.stamp 记录 sdk=${sdk:-?}）：先执行 ./install.sh 补齐，否则对话会降级为 ADAPTER_UNAVAILABLE；只要命令模式可执行 ./install.sh --mock ${project} 后加 --adapter fake"
  fi
  if [ "$fake" = 0 ] && [ "$mode" = "real" ] && [ ! -f "${PI_CODING_AGENT_DIR:-$HOME/.pi/agent}/auth.json" ]; then
    echo "提示：未发现 ${PI_CODING_AGENT_DIR:-$HOME/.pi/agent}/auth.json，真实模型可能降级；API key 等配置见 ./install.sh --real ${project} 的说明" >&2
  fi
}

print_access() { # <端口>
  local url host
  url="$(console_url)" || url=""
  host="$(cat "$RUN_DIR/ait.host" 2>/dev/null || echo "$DEFAULT_HOST")"
  echo "控制台：${url:-<地址未就绪，稍后 ./ait.sh url 查看>}"
  if [ "$host" = "0.0.0.0" ]; then
    echo "绑定 0.0.0.0（所有网卡）：本机可用上面地址；远程把 127.0.0.1 换成服务器 IP："
    echo "  ${url/127.0.0.1/<服务器IP>}"
    echo "注意：HTTP 明文且 token 在 URL 里，请限制可信网络/防火墙，或外加 HTTPS 反代与认证。"
  else
    echo "本机浏览器直接打开；远程访问请先做端口转发，再在本机浏览器打开同一地址："
    echo "  ssh -N -L $1:127.0.0.1:$1 <user>@<server>"
  fi
}

cmd_start() {
  local pid=""; pid="$(running_pid)" || pid=""
  if [ -n "$pid" ]; then
    echo "已在运行（pid ${pid}）"
    print_access "$(cat "$RUN_DIR/ait.port" 2>/dev/null || echo '<port>')"
    return 0
  fi

  local port="${AIT_PORT:-$DEFAULT_PORT}" host="${AIT_HOST:-$DEFAULT_HOST}" project="${AIT_PROJECT:-}"
  local pass=()
  while [ $# -gt 0 ]; do
    case "$1" in
      --port|--web-port) [ $# -ge 2 ] || die "$1 缺少参数"; port="$2"; shift 2 ;;
      --host|--web-host) [ $# -ge 2 ] || die "$1 缺少参数"; host="$2"; shift 2 ;;
      --adapter|--core|--model) [ $# -ge 2 ] || die "$1 缺少参数"; pass+=("$1" "$2"); shift 2 ;;
      -*) die "未知选项 $1" ;;
      *) project="$1"; shift ;;
    esac
  done
  [ -n "$project" ] || die "缺少项目目录：./ait.sh start <project-dir>（或设置 AIT_PROJECT）"
  [ -d "$project" ] || die "项目目录不存在：$project"
  project="$(cd "$project" && pwd)"
  case "$port" in ''|*[!0-9]*) die "--port 必须是整数：$port" ;; esac
  case "$host" in 127.0.0.1|0.0.0.0) ;; *) die "--host 只能是 127.0.0.1 或 0.0.0.0：$host" ;; esac
  ait_node_ok "$AIT_NODE" || die "需要 Node ≥ 22.19（ait-pi engines）：请升级，或用 AIT_NODE=<node路径> 指定"
  require_install "$project" ${pass[@]+"${pass[@]}"}
  for c in $AIT_COMPONENTS; do
    [ -d "$AIT_HOME/$c" ] || continue # 未安装的可选组件（如 ait-web）跳过
    (cd "$AIT_HOME" && ait_check_component "$c") || die "$c 未就绪（构建产物或依赖缺失）：先执行 ./ait.sh build $c"
  done

  mkdir -p "$RUN_DIR"; chmod 700 "$RUN_DIR"
  umask 077
  if [ -f "$LOG" ]; then mv "$LOG" "$LOG.1"; fi
  printf '%s\n' "$project" "--port" "$port" "--host" "$host" ${pass[@]+"${pass[@]}"} > "$ARGS_FILE"
  echo "$port" > "$RUN_DIR/ait.port"
  echo "$host" > "$RUN_DIR/ait.host"
  # launcher 前台常驻并拉起 ait-pi(agent) + ait-web 两个子进程；子进程脱离进程组，
  # 且监测 AIT_PARENT_PID，launcher 没了它们会自行退出。--no-open：服务器上不开浏览器。
  nohup "$AIT_NODE" "$AIT_HOME/ait-pi/pi/launcher.mjs" start "$project" --no-open --web-port "$port" --web-host "$host" ${pass[@]+"${pass[@]}"} < /dev/null >> "$LOG" 2>&1 &
  pid=$!
  umask 022
  echo "$pid" > "$PID_FILE"

  local i
  for i in $(seq 1 60); do
    if ! kill -0 "$pid" 2>/dev/null; then
      rm -f "$PID_FILE"
      echo "ait: 启动失败，进程已退出" >&2
      log_tail 30
      exit 1
    fi
    if console_url >/dev/null; then
      echo "已启动（pid ${pid}，项目 ${project}）"
      print_access "$port"
      return 0
    fi
    sleep 1
  done
  echo "ait: 60 秒内未就绪（进程仍在，稍后 ./ait.sh status 查看）" >&2
  log_tail 30
  exit 1
}

cmd_stop() {
  local force=0
  if [ "${1:-}" = "-f" ]; then force=1; fi
  local pid=""; pid="$(running_pid)" || pid=""
  if [ -z "$pid" ]; then
    echo "未运行"
    rm -f "$PID_FILE"
    return 0
  fi
  echo "停止中（pid ${pid}）…"
  kill -TERM "$pid"
  local i
  for i in $(seq 1 20); do kill -0 "$pid" 2>/dev/null || break; sleep 1; done
  if kill -0 "$pid" 2>/dev/null; then
    if [ "$force" = 1 ]; then
      kill -KILL "$pid"
      echo "已强制结束"
    else
      echo "仍在退出：ait-agent 可能正在完成 spec 写入，结束后自行退出。确认没有写入在进行后可 ./ait.sh stop -f"
    fi
  else
    echo "已停止"
  fi
  rm -f "$PID_FILE"
}

cmd_status() {
  local pid=""; pid="$(running_pid)" || pid=""
  if [ -z "$pid" ]; then
    echo "状态：未运行"
    return 0
  fi
  echo "状态：运行中（pid ${pid}，启动于 $(ps -p "$pid" -o lstart= 2>/dev/null || echo '?')）"
  echo "绑定：  $(cat "$RUN_DIR/ait.host" 2>/dev/null || echo "$DEFAULT_HOST"):$(cat "$RUN_DIR/ait.port" 2>/dev/null || echo '?')"
  local url=""; url="$(console_url)" || url=""
  if [ -n "$url" ]; then
    echo "HTTP：  ${url%%\?*}/ → $(http_code "${url%%\?*}/")（200 = 正常）"
  fi
}

cmd_url() {
  local url=""; url="$(console_url)" || url=""
  [ -n "$url" ] || die "日志里没有控制台地址（未启动？）"
  echo "$url"
}

cmd_logs() {
  if [ "${1:-}" = "-f" ]; then exec tail -n 100 -f "$LOG"; fi
  tail -n "${1:-100}" "$LOG"
}

cmd_version() {
  echo "node：$("$AIT_NODE" -v)（$("$AIT_NODE" -p 'process.platform+"-"+process.arch')）"
  local c ready
  for c in $AIT_COMPONENTS; do
    [ -d "$AIT_HOME/$c" ] || continue # 未安装的可选组件（如 ait-web）不列出
    ready="未就绪（./ait.sh build ${c}）"
    if (cd "$AIT_HOME" && ait_check_component "$c"); then ready="就绪"; fi
    echo "$c: $(read_manifest "m.components['${c}'].version + '  ' + m.components['${c}'].commit")  $ready"
  done
}

cmd_build() {
  local c="${1:-}"
  is_component "$c" || die "用法：./ait.sh build <ait-core|ait-agent|ait-pi|ait-web>"
  require_stopped "在线编译"
  ait_node_ok "$AIT_NODE" || die "需要 Node ≥ 22.19（ait-pi engines）：请升级，或用 AIT_NODE=<node路径> 指定"
  (cd "$AIT_HOME" && ait_build_component "$c") || die "$c 构建失败"
  echo "$c 已重新构建"
}

cmd_upgrade() {
  local tgz="${1:-}"
  { [ -n "$tgz" ] && [ -f "$tgz" ]; } || die "用法：./ait.sh upgrade <ait-<组件>-<版本>-<时间>.tar.gz"
  require_stopped "升级"
  local tmp="$RUN_DIR/upgrade.$$"
  rm -rf "$tmp"; mkdir -p "$tmp"
  # 校验不通过的包：清掉解压残留再报错
  fail() { rm -rf "$tmp" 2>/dev/null || echo "注意：临时目录未删除，可手动删除：$tmp" >&2; die "$*"; }
  tar -xzf "$tgz" -C "$tmp"
  local name
  name="$("$AIT_NODE" -e '
    const m = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
    if (m.kind !== "component") throw new Error("not a component package");
    console.log(m.component);
  ' "$tmp/manifest.json")" || fail "不是单组件升级包（缺 manifest.json）：请用 pack.sh <组件> 产出"
  is_component "$name" || fail "升级包里的组件名无效：${name}"
  { [ -d "$tmp/$name" ] && [ -f "$tmp/$name/package.json" ]; } || fail "升级包里没有 ${name}/ 目录"

  # 整目录替换；同级符号链接按名字解析（ait-agent/node_modules/ait-core 等），替换后依然有效
  local backup="$RUN_DIR/backup-$name-$(date +%Y%m%d-%H%M%S)"
  if [ -d "$AIT_HOME/$name" ]; then mv "$AIT_HOME/$name" "$backup"; fi
  if ! mv "$tmp/$name" "$AIT_HOME/$name"; then
    [ -d "$backup" ] && mv "$backup" "$AIT_HOME/$name"
    die "替换失败，已恢复原目录"
  fi
  "$AIT_NODE" -e '
    const fs = require("fs"), [all, one] = process.argv.slice(1).map((p) => JSON.parse(fs.readFileSync(p, "utf8")));
    all.components[one.component] = one.components[one.component];
    fs.writeFileSync(process.argv[1], JSON.stringify(all, null, 2) + "\n");
  ' "$AIT_HOME/manifest.json" "$tmp/manifest.json" || { rm -rf "$tmp" 2>/dev/null; die "$name 目录已替换，但 manifest.json 更新失败"; }
  rm -rf "$tmp" || echo "注意：临时目录未删除，可手动删除：$tmp" >&2
  echo "$name 已升级到 $("$AIT_NODE" -p 'require(process.argv[1]).version' "$AIT_HOME/$name/package.json")，执行 ./ait.sh start 启动"
  if ! (cd "$AIT_HOME" && ait_check_component "$name"); then
    echo "注意：$name 的构建产物 / 依赖不完整（跨平台包常见），请执行 ./ait.sh build $name" >&2
  fi
  [ -d "$backup" ] || return 0
  echo "原目录备份在 ${backup}；回滚：rm -rf $AIT_HOME/$name && mv $backup $AIT_HOME/$name"
}

cmd="${1:-}"
if [ $# -gt 0 ]; then shift; fi
case "$cmd" in
  start) cmd_start "$@" ;;
  stop) cmd_stop "$@" ;;
  restart)
    cmd_stop
    if [ -f "$ARGS_FILE" ]; then
      last_args=()
      while IFS= read -r line; do last_args+=("$line"); done < "$ARGS_FILE"
      cmd_start ${last_args[@]+"${last_args[@]}"}
    else
      die "没有上一次 start 的参数（${ARGS_FILE}），请直接 ./ait.sh start …"
    fi
    ;;
  status) cmd_status ;;
  url) cmd_url ;;
  logs) cmd_logs "$@" ;;
  version) cmd_version ;;
  build) cmd_build "$@" ;;
  upgrade) cmd_upgrade "$@" ;;
  *) usage; [ -z "$cmd" ] || exit 1 ;;
esac
