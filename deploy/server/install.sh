#!/usr/bin/env bash
# install.sh — 部署包依赖自检与补齐 + LLM 模式引导（在解压后的 ait/ 目录执行，可重复运行）。
#
#   ./install.sh [项目目录] [--mock|--real] [--model <provider/id>]   检查并补齐依赖、选择模式
#   ./install.sh --check [项目目录]                                    只检查不改动
#
# 模式：
#   --mock  写 <项目>/ait.config.json {"model":"mock"} → 内置假 LLM，不加载 pi SDK、
#           不需要模型/凭据/网络；草稿也是 mock 数据且会落盘，仅用于演示联调
#   --real  去掉 mock 配置 → 走 pi SDK 真实模型；凭据与模型在 ~/.pi/agent 配置
#   都不给且是交互终端时弹出选择菜单；非交互（CI / ssh）默认只自检、不改配置
#
# 与 ait.sh / pack.sh 共用 lib/release.sh 的判定（ait_check_component /
# ait_build_component），不另造一套就绪标准。pi SDK 用 ait-pi 自己的
# resolvePiSdk() 实测能否 import，和运行时走同一条路径，避免"看起来装了、
# 启动却降级成 ADAPTER_UNAVAILABLE"。找不到 SDK 时依次复用：pi managed
# install 的 release 目录 → 全局 npm 前缀 → 在线安装 optionalDependencies
# 钉死的 1.1.0，最终让 import("@earendil-works/pi-coding-agent") 直接命中，
# 无需再设 AIT_PI_SDK。自检成功后写 run/install.stamp，ait.sh start 会核对。
# 仅重装步骤需要访问 npm registry；脚本不写入任何密钥。
# ---
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
[ -f "$HERE/lib/release.sh" ] || { echo "install: 请在部署包根目录执行（缺 $HERE/lib/release.sh）" >&2; exit 1; }
# shellcheck source=lib/release.sh
. "$HERE/lib/release.sh"

die() { echo "install: $*" >&2; exit 1; }
step() { echo "==> $*"; }
ok() { echo "  ✓ $*"; }
warn() { echo "  ! $*" >&2; }
usage() { sed -n '/^# install.sh/,/^# ---/p' "${BASH_SOURCE[0]}" | sed -e '/^# ---/d' -e 's/^# \{0,1\}//'; }

check_only=0
mode="" # mock | real | keep
model=""
project=""
while [ $# -gt 0 ]; do
  case "$1" in
    --check) check_only=1 ;;
    --mock) mode="mock" ;;
    --real) mode="real" ;;
    --model) [ $# -ge 2 ] || die "--model 缺少参数"; model="$2"; shift ;;
    --project) [ $# -ge 2 ] || die "--project 缺少参数"; project="$2"; shift ;;
    -h|--help) usage; exit 0 ;;
    -*) die "未知选项 $1" ;;
    *) [ -z "$project" ] || die "只能指定一个项目目录"; project="$1" ;;
  esac
  shift
done
[ "$mode" = "real" ] || [ -z "$model" ] || die "--model 需配合 --real（mock 模式不请求真实模型）"
if [ -n "$project" ]; then
  [ -d "$project" ] || die "项目目录不存在：$project"
  project="$(cd "$project" && pwd)"
fi
config_file=""
[ -n "$project" ] && config_file="$project/ait.config.json"

if [ -z "$mode" ] && [ "$check_only" = 0 ] && [ -t 0 ]; then
  echo "请选择 LLM 运行方式："
  echo "  1) mock 数据（无需 SDK / 模型 / 凭据；草稿为假数据，仅演示联调）"
  echo "  2) 真实模型（需要 pi SDK 与 ~/.pi/agent 的凭据，稍后给出配置说明）"
  echo "  3) 暂不修改配置（只做依赖自检）"
  printf '选择 [1/2/3，默认 3]：'
  read -r ans || ans=""
  case "$ans" in 1) mode="mock" ;; 2) mode="real" ;; *) mode="keep" ;; esac
fi
[ -n "$mode" ] || mode="keep"

AIT_NODE="${AIT_NODE:-node}"
AIT_HOME=""
for d in "$HERE" "$PWD" "$HERE/../.."; do
  d="$(cd "$d" 2>/dev/null && pwd)" || continue
  [ -f "$d/ait-core/package.json" ] && [ -f "$d/ait-agent/package.json" ] &&
    [ -f "$d/ait-pi/package.json" ] || continue # ait-web 是可选组件，不要求存在
  AIT_HOME="$d"; break
done
[ -n "$AIT_HOME" ] || die "找不到组件目录：请在解压后的 ait/ 目录执行"
step "部署目录：$AIT_HOME"

# ── 1. 基础运行时 ───────────────────────────────────────────────────────────
ait_node_ok "$AIT_NODE" || die "需要 Node ≥ 22.19（可用 AIT_NODE=<路径> 指定）"
command -v npm >/dev/null 2>&1 || die "缺少 npm"
platform="$("$AIT_NODE" -p 'process.platform + "-" + process.arch')"
ok "node $("$AIT_NODE" -v) · ${platform}"
if [ -f "$AIT_HOME/manifest.json" ]; then
  built_platform="$("$AIT_NODE" -p 'JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).platform ?? ""' "$AIT_HOME/manifest.json")"
  if [ -n "$built_platform" ] && [ "$built_platform" != "$platform" ]; then
    warn "打包平台 ${built_platform} ≠ 本机 ${platform}：依赖里的原生二进制可能不兼容"
  fi
fi

# ── 2. LLM 模式引导与项目侧配置 ────────────────────────────────────────────
write_config() { # 只改 ait.config.json 的 model 字段，保留其它配置
  [ -n "$config_file" ] || return 0
  "$AIT_NODE" - "$config_file" "$mode" "$model" <<'EOF'
const fs = require("fs");
const [file, mode, model] = process.argv.slice(2);
let cfg = {};
try { const c = JSON.parse(fs.readFileSync(file, "utf8")); if (c && typeof c === "object" && !Array.isArray(c)) cfg = c; } catch { cfg = {}; }
if (mode === "mock") cfg.model = "mock";
else if (cfg.model === "mock") delete cfg.model;
if (mode === "real" && model) cfg.model = model;
fs.writeFileSync(file, JSON.stringify(cfg, null, 2) + "\n", { mode: 0o600 });
EOF
}
case "$mode" in
  mock) step "LLM 模式：mock（内置假 LLM，不请求真实模型）" ;;
  real) step "LLM 模式：真实模型（pi SDK）" ;;
  keep) step "LLM 模式：保持现有配置（只做依赖自检）" ;;
esac
if [ "$mode" != "keep" ] && [ "$check_only" = 0 ]; then
  write_config
  if [ -n "$config_file" ]; then ok "已写 ${config_file}"; else echo "  未指定项目目录，请手工配置：./install.sh --${mode} <项目目录>"; fi
fi
if [ "$mode" = "real" ] && [ -n "$model" ] && [ -z "$config_file" ]; then
  echo "  指定模型也可：./ait.sh start <项目目录> --model ${model}（或 AIT_AGENT_MODEL=${model}）"
fi

# ── 3. 组件构建产物与依赖链接 ──────────────────────────────────────────────
running() { # ait.sh 的 pid 文件 + 命令行核对，避免重装正在运行的栈
  local pid=""
  [ -f "$AIT_HOME/run/ait.pid" ] && pid="$(cat "$AIT_HOME/run/ait.pid")"
  [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null && ps -p "$pid" -o command= | grep -q "launcher.mjs"
}
for c in $AIT_COMPONENTS; do
  [ -d "$AIT_HOME/$c" ] || continue # 未安装的可选组件（如 ait-web）不检查
  if (cd "$AIT_HOME" && ait_check_component "$c"); then ok "$c 就绪"; continue; fi
  if [ "$check_only" = 1 ]; then warn "$c 未就绪（构建产物 / 依赖链接缺失）"; continue; fi
  running && die "栈正在运行，重装依赖前请先 ./ait.sh stop"
  step "重装 ${c}（npm ci + build，需要访问 npm registry）"
  (cd "$AIT_HOME" && ait_build_component "$c") || die "$c 构建失败：检查 npm registry 连通性（lockfile 指向 registry.npmmirror.com）"
  (cd "$AIT_HOME" && ait_check_component "$c") || die "$c 构建后仍不就绪"
  ok "$c 已重装"
done

# ── 4. pi SDK（ait-pi/src/adapters/pi.mjs 的真实加载路径）──────────────────
sdk_probe() { # <AIT_PI_SDK 值，空 = 运行时的自然解析>；成功打印 "版本 · agentDir"
  (cd "$AIT_HOME/ait-pi" && AIT_PI_SDK="$1" "$AIT_NODE" --input-type=module -e '
    const { resolvePiSdk } = await import("./src/adapters/pi.mjs");
    const pi = await resolvePiSdk();
    const need = ["createAgentSession", "SessionManager", "DefaultResourceLoader", "getAgentDir"];
    const missing = need.filter((k) => pi[k] === undefined);
    if (missing.length) { console.error("pi SDK 缺少导出：" + missing.join(", ")); process.exit(1); }
    console.log("pi SDK " + (pi.VERSION ?? "?") + " · " + pi.getAgentDir());
  ')
}

sdk_candidates() { # pi managed install 的 release 目录优先，再是全局 npm 前缀
  local base="${PI_CODING_AGENT_DIR:-$HOME/.pi/agent}" v d r gr
  if [ -f "$base/install/current-version" ]; then
    v="$(cat "$base/install/current-version")"
    printf '%s\n' "$base/install/releases/$v/node_modules/@earendil-works/pi-coding-agent"
  fi
  for d in "$base"/install/releases/*/node_modules/@earendil-works/pi-coding-agent; do
    [ -f "$d/package.json" ] && printf '%s\n' "$d"
  done
  gr="$(npm root -g 2>/dev/null || true)"
  for r in /opt/homebrew/lib/node_modules /usr/local/lib/node_modules "$HOME/.npm-global/lib/node_modules" "$gr"; do
    [ -n "$r" ] && printf '%s\n' "$r/@earendil-works/pi-coding-agent"
  done
}

sdk_ok=0
sdk_line=""
if sdk_line="$(sdk_probe "${AIT_PI_SDK:-}")"; then
  ok "$sdk_line"; sdk_ok=1
elif [ "$check_only" = 1 ]; then
  warn "pi SDK 不可用（上面是 resolvePiSdk 的真实报错）；重跑 ./install.sh 可自动补齐"
elif [ "$mode" = "mock" ]; then
  warn "pi SDK 未就绪；mock 模式不需要它。切真实模型时执行 ./install.sh --real ${project:-<项目目录>}"
else
  step "pi SDK 未就绪，查找已安装的 pi"
  link="$AIT_HOME/ait-pi/node_modules/@earendil-works/pi-coding-agent"
  found=""
  while IFS= read -r cand; do
    [ -f "$cand/package.json" ] && [ -f "$cand/dist/index.js" ] || continue
    if sdk_probe "$cand" >/dev/null; then found="$cand"; break; fi
    warn "候选 SDK 不可加载：${cand}（原因见上面的报错）"
  done < <(sdk_candidates | awk '!seen[$0]++')

  if [ -n "$found" ]; then
    [ -L "$link" ] && rm -f "$link"
    if [ ! -e "$link" ]; then
      mkdir -p "$(dirname "$link")"
      ln -s "$found" "$link"
      ok "已链接 pi SDK：$found"
    else
      warn "$link 已存在但不可用：先 ./ait.sh build ait-pi 重装，或设 AIT_PI_SDK=$found"
    fi
  else
    running && die "栈正在运行，在线安装 SDK 前请先 ./ait.sh stop"
    step "未找到可复用的 pi SDK，在线安装 @earendil-works/pi-coding-agent@1.1.0"
    (cd "$AIT_HOME/ait-pi" && npm install --no-save --package-lock=false --omit=dev --no-audit --no-fund "@earendil-works/pi-coding-agent@1.1.0") ||
      die "在线安装失败：可先执行 curl -fsSL https://pi.dev/install.sh | sh 安装 pi 后重跑，或手工设 AIT_PI_SDK=<SDK 包目录>"
    ok "pi SDK 1.1.0 已装入 ait-pi/node_modules"
  fi

  if ! sdk_line="$(sdk_probe "${AIT_PI_SDK:-}")"; then
    warn "若环境变量 AIT_PI_SDK 指向旧路径：unset AIT_PI_SDK 后重跑 ./install.sh"
    die "pi SDK 仍不可用；真实原因见上面 resolvePiSdk 的报错"
  fi
  ok "$sdk_line"; sdk_ok=1
fi

# ── 5. 模型与凭据（只检查与提示，不写入任何密钥）──────────────────────────
agent_dir="${PI_CODING_AGENT_DIR:-$HOME/.pi/agent}"
[ "$sdk_ok" = 1 ] && agent_dir="${sdk_line##* · }"
if [ -f "$agent_dir/auth.json" ] || [ -f "$agent_dir/models.json" ]; then
  ok "模型/凭据配置目录：$agent_dir"
else
  warn "$agent_dir 下未见 auth.json / models.json：运行 pi /login 或配置 API key，否则 adapter probe 仍会降级"
fi

real_hint() {
  echo "  真实模型配置说明（密钥由 pi 自己管理，本脚本不写入任何密钥）："
  echo "    1) SDK：脚本已自检/补齐；如装在别处可设 AIT_PI_SDK=<SDK 包目录或 dist/index.js>"
  echo "    2) 凭据：${agent_dir}/auth.json —— 推荐执行 pi /login 生成；或手工写"
  echo '       {"<provider>":{"type":"api_key","key":"<API_KEY>"}}（权限 600；key 也可用 env 引用环境变量）'
  echo "    3) 模型：${agent_dir}/models.json 可自定义 provider/模型；不配则用 pi 默认模型"
  echo '       指定模型：<项目>/ait.config.json 的 "model": "<provider/id>"、'
  echo "       ./ait.sh start <项目目录> --model <provider/id>，或 AIT_AGENT_MODEL=<provider/id>"
  echo "    4) 目录可用 PI_CODING_AGENT_DIR 覆盖（默认 ~/.pi/agent）；AIT_PI_SDK 同理只经环境变量"
  echo "    5) 验证：./ait.sh logs | grep -i adapter；health 的 adapter.ok 应为 true"
}

if [ "$check_only" = 0 ]; then
  mkdir -p "$AIT_HOME/run"; chmod 700 "$AIT_HOME/run"
  umask 077
  {
    printf 'mode=%s\n' "$mode"
    printf 'sdk=%s\n' "$([ "$sdk_ok" = 1 ] && echo ok || echo missing)"
    printf 'project=%s\n' "$project"
    printf 'node=%s\n' "$("$AIT_NODE" -v)"
    printf 'platform=%s\n' "$platform"
    printf 'checkedAt=%s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)"
  } > "$AIT_HOME/run/install.stamp"
  umask 022
  ok "已记录安装状态：run/install.stamp（ait.sh start 会核对）"
fi

step "完成"
real_hint
[ "$mode" = "mock" ] && echo "  当前是 mock 模式；切真实模型：./install.sh --real ${project:-<项目目录>}"
if [ "$check_only" = 1 ]; then
  echo "  只读检查结束；要补齐依赖请执行 ./install.sh [项目目录] [--mock|--real]"
else
  echo "  启动：./ait.sh start ${project:-<项目目录>}"
  echo "  验证：./ait.sh logs | grep -i adapter   （应无 'adapter pi failed to load'）"
  echo "  说明：本地 SDK 已可直接 import，无需再设 AIT_PI_SDK；./ait.sh upgrade ait-pi 之后请重跑本脚本"
fi
