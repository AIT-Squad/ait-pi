#!/usr/bin/env bash
# release.sh — 组件元信息与构建步骤。pack.sh（开发机打包）和 ait.sh（部署机运行 / 在线编译）共用。
#
# 布局约定：四个组件必须是同级目录 ait/{ait-core,ait-agent,ait-pi,ait-web}。
# ait-pi/pi/launcher.mjs 与 ait-agent 的 gateway-node.mjs 都按「同级目录」回退解析，
# npm 的 file: 依赖（ait-agent→ait-core、ait-pi→ait-agent）落成的也是同级相对符号链接。

AIT_COMPONENTS="ait-core ait-agent ait-pi ait-web"
# 整个栈按最严格的 ait-pi engines 校验
AIT_NODE_MIN_MAJOR=22
AIT_NODE_MIN_MINOR=19

is_component() { # <名字>：是四个组件之一则返回 0
  local c
  for c in $AIT_COMPONENTS; do [ "$c" = "$1" ] && return 0; done
  return 1
}

ait_node_ok() { # <node 可执行文件>：版本 ≥ 22.19
  local v major minor
  v="$("$1" -p 'process.versions.node.split(".").slice(0,2).join(" ")' 2>/dev/null)" || return 1
  read -r major minor <<< "$v"
  [ "$major" -gt "$AIT_NODE_MIN_MAJOR" ] || { [ "$major" -eq "$AIT_NODE_MIN_MAJOR" ] && [ "$minor" -ge "$AIT_NODE_MIN_MINOR" ]; }
}

discard() { # <目录>：删除构建过程的中间产物；删不掉不中断（只影响占用空间，不影响产物）
  rm -rf "$1" || echo "警告：未能删除 $1（可手动删除）" >&2
}

ait_build_component() { # <组件>：在发布树根目录执行；从 lockfile 干净安装依赖并产出运行物
  # --include=dev：编译要用 devDependencies；服务器常设 NODE_ENV=production，会让 npm 默认跳过它们
  local npm_opts=(--no-audit --no-fund --include=dev)
  case "$1" in
    ait-core) # tsc 编译（要用 devDependencies 里的 typescript），完成后只留运行时依赖
      (cd "$1" && discard dist && npm ci "${npm_opts[@]}" && npm run build && npm prune --omit=dev --no-audit --no-fund) ;;
    ait-agent|ait-pi) # 纯 mjs，无编译；只装运行时依赖（ait-pi 另含 pi SDK 这个 optionalDependencies）
      (cd "$1" && npm ci --omit=dev --no-audit --no-fund) ;;
    ait-web) # 前端 tsc + vite 构建；服务端零依赖，构建后不留 node_modules
      (cd "$1/web" && npm ci "${npm_opts[@]}" && npm run build && discard node_modules) ;;
    *) return 2 ;;
  esac
}

ait_check_component() { # <组件>：构建产物与依赖链接是否就绪（0 = 就绪）
  case "$1" in
    ait-core) [ -f "$1/dist/src/index.js" ] ;;
    ait-web) [ -f "$1/web/dist/index.html" ] ;;
    ait-agent) [ -e "$1/node_modules/ait-core/package.json" ] ;;
    ait-pi) [ -e "$1/node_modules/ait-agent/package.json" ] ;;
    *) return 2 ;;
  esac
}

ait_native_artifacts() { # 打印依赖里的平台原生二进制（有则包只能在同 OS/CPU 上直接运行）
  find ait-core/node_modules ait-pi/node_modules \( -name "*.node" -o -name "*.dylib" -o -name "*.so" -o -name "*.so.*" \) 2>/dev/null || true
}
