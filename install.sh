#!/usr/bin/env bash
# install.sh — AIT 一键安装：把四个组件按同级目录装到一起，安装依赖并构建，再在 PATH 上放一个 ait 命令。
#
#   克隆 ait-pi 后执行：            ./install.sh [选项]
#   不克隆、通过管道执行：          把本文件内容交给 bash，参数原样跟在 -- 之后
#
#   --prefix <目录>    安装根目录（默认 ~/.ait）；每个版本装在 <prefix>/<版本>/，命令入口是 <prefix>/bin/ait
#   --version <标签>   四个仓库共用的 git 标签（默认 v1.0.0）
#   --base <地址>      仓库地址前缀，克隆地址为 <base>/<组件>.git（默认 https://github.com/AIT-Squad）
#   --src <目录>       不克隆：四个组件已同级放在本机（开发目录），只做构建和登记
#   --no-web           不安装控制台 ait-web（只装 ait-core、ait-agent、ait-pi）
#   其余选项（--mock / --real / --model <provider/id> / --project <目录>）原样交给安装后的依赖自检脚本
#
# 前置：Node ≥ 22.19、npm、git；安装依赖要访问 npm registry。脚本不写入任何密钥。
# 装好后：ait init --name <项目名>（在项目根执行）→ ait web <项目目录> 启动控制台。
# ---
set -euo pipefail

die() { echo "install: $*" >&2; exit 1; }
step() { echo "==> $*"; }
ok() { echo "  ✓ $*"; }
usage() { sed -n '/^# install.sh/,/^# ---/p' "${BASH_SOURCE[0]}" | sed -e '/^# ---/d' -e 's/^# \{0,1\}//'; }

ORIG=("$@")
VERSION="v1.0.0"
PREFIX="$HOME/.ait"
BASE="https://github.com/AIT-Squad"
SRC=""
WITH_WEB=1
PASS=()
while [ $# -gt 0 ]; do
  case "$1" in
    --prefix) [ $# -ge 2 ] || die "--prefix 缺少参数"; PREFIX="$2"; shift 2 ;;
    --version) [ $# -ge 2 ] || die "--version 缺少参数"; VERSION="$2"; shift 2 ;;
    --base) [ $# -ge 2 ] || die "--base 缺少参数"; BASE="$2"; shift 2 ;;
    --src) [ $# -ge 2 ] || die "--src 缺少参数"; SRC="$2"; shift 2 ;;
    --no-web) WITH_WEB=0; shift ;;
    --mock|--real|--check) PASS+=("$1"); shift ;;
    --model|--project) [ $# -ge 2 ] || die "$1 缺少参数"; PASS+=("$1" "$2"); shift 2 ;;
    -h|--help) usage; exit 0 ;;
    -*) die "未知选项 $1（./install.sh --help 查看全部选项）" ;;
    *) die "无法识别的参数 $1：项目目录请用 --project <目录> 指定" ;;
  esac
done

# 通过管道执行时拿不到本文件所在的目录：先把 ait-pi 本身克隆到位，再交给它里面的 install.sh 继续
if [ -z "${BASH_SOURCE[0]:-}" ]; then
  command -v git >/dev/null 2>&1 || die "缺少 git"
  [ -z "$SRC" ] || exec bash "$SRC/ait-pi/install.sh" "${ORIG[@]}"
  dest="$PREFIX/$VERSION/ait-pi"
  if [ ! -f "$dest/package.json" ]; then
    tmp="$dest.tmp.$$"
    mkdir -p "$PREFIX/$VERSION"
    step "下载 ait-pi（${VERSION}）"
    git clone --depth 1 --branch "$VERSION" -- "$BASE/ait-pi.git" "$tmp" ||
      { rm -rf "$tmp"; die "克隆 ait-pi 失败：检查 --base / --version，或先克隆 ait-pi 再执行其中的 install.sh"; }
    mv "$tmp" "$dest"
  fi
  exec bash "$dest/install.sh" "${ORIG[@]}"
fi

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=deploy/server/lib/release.sh
. "$HERE/deploy/server/lib/release.sh"

AIT_NODE="${AIT_NODE:-node}"
command -v git >/dev/null 2>&1 || die "缺少 git"
command -v npm >/dev/null 2>&1 || die "缺少 npm"
ait_node_ok "$AIT_NODE" || die "需要 Node ≥ 22.19（可用 AIT_NODE=<路径> 指定）"
ok "node $("$AIT_NODE" -v)"

# ── 1. 组件就位 ────────────────────────────────────────────────────────────
if [ -n "$SRC" ]; then
  AIT_HOME="$(cd "$SRC" && pwd)" || die "源码目录不存在：$SRC"
else
  AIT_HOME="$PREFIX/$VERSION"
fi
for c in $AIT_COMPONENTS; do
  [ "$c" = ait-web ] && [ "$WITH_WEB" = 0 ] && continue
  if [ -n "$SRC" ]; then
    [ -f "$AIT_HOME/$c/package.json" ] || die "$SRC 下缺少组件目录 $c"
  elif [ ! -f "$AIT_HOME/$c/package.json" ]; then
    tmp="$AIT_HOME/$c.tmp.$$"
    mkdir -p "$AIT_HOME"
    step "克隆 ${c}（${VERSION}）"
    git clone --depth 1 --branch "$VERSION" -- "$BASE/$c.git" "$tmp" ||
      { rm -rf "$tmp"; die "克隆 $c 失败：检查 --base / --version，或用 --src 指向本机已同级克隆的四个仓库"; }
    mv "$tmp" "$AIT_HOME/$c"
  fi
  ok "$c 就位：$AIT_HOME/$c"
done

# ── 2. 启动脚本、命令入口与组件清单（与离线部署包解压后的布局一致，ait.sh / install.sh 原样可用）──
mkdir -p "$AIT_HOME/lib" "$PREFIX/bin"
cp "$HERE/deploy/server/ait.sh" "$HERE/deploy/server/install.sh" "$AIT_HOME/"
cp "$HERE/deploy/server/lib/release.sh" "$AIT_HOME/lib/"
chmod +x "$AIT_HOME/ait.sh" "$AIT_HOME/install.sh"
sed "s|@AIT_HOME@|$AIT_HOME|" "$HERE/deploy/server/ait" > "$PREFIX/bin/ait"
chmod +x "$PREFIX/bin/ait"
"$AIT_NODE" - "$AIT_HOME" "$VERSION" "$WITH_WEB" <<'EOF'
const fs = require("fs"), path = require("path"), cp = require("child_process");
const [home, version, withWeb] = process.argv.slice(2);
const manifest = { format: 1, kind: "source", version, builtAt: new Date().toISOString(),
  platform: process.platform + "-" + process.arch, requiredNode: ">=22.19", components: {} };
for (const name of ["ait-core", "ait-agent", "ait-pi", "ait-web"]) {
  if (name === "ait-web" && withWeb === "0") continue;
  const dir = path.join(home, name);
  let commit = "n/a";
  try { commit = cp.execFileSync("git", ["-C", dir, "rev-parse", "--short", "HEAD"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim(); } catch { commit = "n/a"; }
  manifest.components[name] = { version: JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8")).version, commit };
}
fs.writeFileSync(path.join(home, "manifest.json"), JSON.stringify(manifest, null, 2) + "\n");
EOF

# ── 3. 安装依赖并构建（已就绪的组件跳过）────────────────────────────────────
for c in $AIT_COMPONENTS; do
  [ -d "$AIT_HOME/$c" ] || continue
  if (cd "$AIT_HOME" && ait_check_component "$c"); then ok "$c 已就绪"; continue; fi
  step "构建 ${c}（npm ci + build，需要访问 npm registry）"
  (cd "$AIT_HOME" && ait_build_component "$c") || die "$c 构建失败：检查 npm registry 连通性后重跑本脚本"
  (cd "$AIT_HOME" && ait_check_component "$c") || die "$c 构建后仍不就绪"
  ok "$c 已构建"
done

# ── 4. 依赖自检（pi SDK 与 LLM 模式；未给模式选项且不是交互终端时只自检、不改配置）──
step "依赖自检：$AIT_HOME/install.sh ${PASS[*]+"${PASS[*]}"}"
(cd "$AIT_HOME" && ./install.sh ${PASS[@]+"${PASS[@]}"}) || die "依赖自检未通过（原因见上）"

step "完成"
echo "  安装目录：${AIT_HOME}（版本 ${VERSION}）"
echo "  命令入口：$PREFIX/bin/ait —— 请把 $PREFIX/bin 加入 PATH：export PATH=\"$PREFIX/bin:\$PATH\""
echo "  开始使用：cd <你的项目根> && ait init --name <项目名> && ait web ."
[ -d "$AIT_HOME/ait-web" ] || echo "  未安装控制台 ait-web（--no-web）：ait web 只会拉起命令服务，要控制台请去掉 --no-web 重跑"
