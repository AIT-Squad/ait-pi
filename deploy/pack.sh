#!/usr/bin/env bash
# pack.sh — AIT 一键打包：从源码干净构建四个组件，产出可在服务器解压运行的部署包。
#
#   ./pack.sh                      全量包 build/ait-release-<时间>.tar.gz（解压得 ait/，先 ait/install.sh 自检依赖，再 ait/ait.sh start）
#   ./pack.sh <组件>                单组件包 build/ait-<组件>-<版本>-<时间>.tar.gz（服务器上 ait.sh upgrade <包>）
#   ./pack.sh -o <输出目录> …       指定输出目录（默认 <源码根目录>/build）
#   ./pack.sh -s <源码目录> …       指定四个组件的同级目录（默认 ait-pi 的上两级，或环境变量 AIT_SRC_ROOT）
#
# 组件：ait-core | ait-agent | ait-pi | ait-web
# 前置：Node ≥ 22.19、npm、rsync、tar；打包过程要访问 npm registry（按 lockfile 干净安装依赖）。
# 全量包带 node_modules 可离线运行；换平台（如 mac 打包、Linux 部署）时依赖里的原生二进制不保证可用，
# 启动报错就在服务器上用 ait.sh build <组件> 在线重装。
# ---
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# 四个组件的源码同级目录：默认是 ait-pi 的上两级（本脚本位于 <ait-pi>/deploy/），可用 -s 或 AIT_SRC_ROOT 覆盖
ROOT="${AIT_SRC_ROOT:-$(cd "$HERE/../../.." && pwd)}"
# shellcheck source=server/lib/release.sh
. "$HERE/server/lib/release.sh"

die() { echo "pack: $*" >&2; exit 1; }
usage() { sed -n '/^# pack.sh/,/^# ---/p' "${BASH_SOURCE[0]}" | sed -e '/^# ---/d' -e 's/^# \{0,1\}//'; }

component=""
out_dir=""
while [ $# -gt 0 ]; do
  case "$1" in
    -s|--src) [ $# -ge 2 ] || die "-s 缺少源码目录"; ROOT="$(cd "$2" && pwd)" || die "源码目录不存在：$2"; shift 2 ;;
    -o) [ $# -ge 2 ] || die "-o 缺少输出目录"; out_dir="$2"; shift 2 ;;
    -h|--help) usage; exit 0 ;;
    -*) die "未知选项 $1" ;;
    *) [ -z "$component" ] || die "一次只能打包一个组件（已指定 ${component}）"; component="$1"; shift ;;
  esac
done
[ -z "$component" ] || is_component "$component" || die "未知组件：${component}（可选：$(echo $AIT_COMPONENTS | tr ' ' '|')）"

ait_node_ok node || die "打包需要 Node ≥ 22.19（PATH 上的 node）"
for t in npm rsync tar; do command -v "$t" >/dev/null 2>&1 || die "缺少工具：$t"; done
for c in $AIT_COMPONENTS; do [ -f "$ROOT/$c/package.json" ] || die "找不到源码目录 $ROOT/$c"; done

out_dir="${out_dir:-$ROOT/build}"
mkdir -p "$out_dir"
out_dir="$(cd "$out_dir" && pwd)"
# 每次在系统临时目录里新建暂存树（不预先删除任何已有目录），结束后尽力清理
stage_parent="$(mktemp -d "${TMPDIR:-/tmp}/ait-pack.XXXXXX")"
stage="$stage_parent/ait" # 部署后的目录结构：四个组件同级，ait.sh 与 lib 在根
mkdir -p "$stage/lib"

echo "==> 收集源码到 $stage"
for c in $AIT_COMPONENTS; do
  # 排除：依赖与构建产物（下面重新生成）、各仓库自己的测试与 git 数据、演示页与日志
  rsync -a "$ROOT/$c/" "$stage/$c/" \
    --exclude node_modules --exclude .git --exclude dist --exclude test --exclude tests \
    --exclude .DS_Store --exclude '*.log' --exclude 'ui-*.html'
done
cp "$HERE/server/ait.sh" "$stage/ait.sh"
cp "$HERE/server/install.sh" "$stage/install.sh"
cp "$HERE/server/lib/release.sh" "$stage/lib/release.sh"
chmod +x "$stage/ait.sh" "$stage/install.sh"

targets="${component:-$AIT_COMPONENTS}"
for c in $targets; do
  echo "==> 构建 ${c}（npm ci + build）"
  (cd "$stage" && ait_build_component "$c") || die "$c 构建失败"
  (cd "$stage" && ait_check_component "$c") || die "$c 构建后运行物仍不完整"
done

# 依赖里的原生二进制：多数是随包携带多平台预编译产物的包（pi-tui、quickjs-wasi 等），换平台可能仍可用，但不保证
native="$(cd "$stage" && ait_native_artifacts | tr '\n' ' ')"
platform="$(node -p 'process.platform + "-" + process.arch')"
if [ -n "$native" ]; then
  echo "==> 提示：依赖含原生二进制（本包在 ${platform} 上打包，共 $(echo "$native" | wc -w | tr -d ' ') 个）"
  echo "    在其它平台解压后若启动报错，在服务器执行 ait.sh build <组件> 重装依赖" >&2
fi

# manifest.json：组件版本 / 源码提交（有未提交改动标 dirty）；单组件包额外记录组件名供 upgrade 校验
node - "$stage" "$ROOT" "${component:-all}" "$platform" <<'EOF'
const fs = require("fs"), path = require("path"), cp = require("child_process");
const [stage, root, picked, platform] = process.argv.slice(2);
const git = (dir, args) => { try { return cp.execFileSync("git", ["-C", dir, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim(); } catch { return null; } };
const names = ["ait-core", "ait-agent", "ait-pi", "ait-web"];
const manifest = { format: 1, kind: picked === "all" ? "release" : "component", builtAt: new Date().toISOString(), platform, requiredNode: ">=22.19", components: {} };
for (const name of names) {
  if (picked !== "all" && picked !== name) continue;
  const src = path.join(root, name);
  const commit = git(src, ["rev-parse", "--short", "HEAD"]);
  manifest.components[name] = {
    version: JSON.parse(fs.readFileSync(path.join(src, "package.json"), "utf8")).version,
    commit: commit ? commit + (git(src, ["status", "--porcelain", "--untracked-files=no"]) ? " (dirty)" : "") : "n/a",
  };
}
if (picked !== "all") manifest.component = picked;
fs.writeFileSync(path.join(stage, "manifest.json"), JSON.stringify(manifest, null, 2) + "\n");
EOF

ts="$(date +%Y%m%d-%H%M%S)"
if [ -n "$component" ]; then
  ver="$(node -p 'require(process.argv[1]).version' "$stage/$component/package.json")"
  file="$out_dir/ait-$component-$ver-$ts.tar.gz"
else
  file="$out_dir/ait-release-$ts.tar.gz"
fi
echo "==> 打包"
# tar 保留符号链接（npm file: 依赖落成的同级相对链接）。全量包顶层目录为 ait/；单组件包为 <组件>/ + manifest.json
if [ -n "$component" ]; then
  # ait-web 的 node_modules 只是前端构建依赖（服务端零依赖），不进包 —— 即使上一步没能删掉
  tar -czf "$file" --exclude="$component/web/node_modules" -C "$stage" manifest.json "$component"
else
  tar -czf "$file" --exclude="ait/ait-web/web/node_modules" -C "$stage_parent" ait
fi
echo "部署包：${file}（$(du -h "$file" | cut -f1)，打包平台 ${platform}）"
node -e '
  const m = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
  for (const [name, c] of Object.entries(m.components)) console.log("  " + name + " " + c.version + "  " + c.commit);
' "$stage/manifest.json"
if [ -z "$component" ]; then
  echo "部署：scp $file <server>:/opt/ && ssh <server> 'tar -xzf /opt/$(basename "$file") -C /opt && /opt/ait/install.sh && /opt/ait/ait.sh start <项目目录>'"
else
  echo "升级：scp $file <server>:/tmp/ && ssh <server> '/opt/ait/ait.sh stop && /opt/ait/ait.sh upgrade /tmp/$(basename "$file") && /opt/ait/ait.sh start <项目目录>'"
fi
rm -rf "$stage_parent" || echo "注意：暂存目录未删除，可手动删除：$stage_parent" >&2
