# pi 扩展（ait-pi/pi）

pi 扩展：在 pi 里拉起 AIT 控制台（ait-pi + ait-web）。

```
pi --ait-web [--ait-web-project <dir>]     # 一键：pi 启动时拉起整个栈并打开浏览器；pi 退出即停
/ait-web start [--adapter pi|fake] [--model <provider/id|mock>] [--core node|fake] [--no-open] [--dev] [--project <dir>]
/ait-web status
/ait-web stop [--force]
```

`--ait-web` 是 `registerFlag` 注册的布尔 flag：`session_start(reason:"startup")` 时检查该 flag，打开则非阻塞启动整个栈（不阻塞 pi 的交互），浏览器直接打开控制台；已在运行时幂等复用。`/ait-web start` 依次执行：生成随机密钥 → 启动 ait-pi（`--core`；模型取 `--model`，否则 `ait.config.json`，否则当前 pi 会话的模型）→ 启动 ait-web → 输出一次性控制台链接，并默认打开浏览器。重复执行 `start` 时直接返回已有链接。pi 会话结束（`session_shutdown`）时两个进程一并停止；pi 异常退出时，子进程会在 5 秒内自行退出。

本目录是 `ait-pi` 包的一部分（`pi.extensions: ["./pi/index.ts"]`）。`index.ts` 是 pi 专属入口；`launcher.mjs` 是纯 Node、与宿主无关的栈编排器，其他宿主扩展（Claude Code / zed …）可直接复用。

## 安装

前置条件：Node ≥ 22.19；pi ≥ 1.1 且已完成 `/login`；ait-core 已构建（`npm --prefix ait-core run build`，或设 `AIT_CORE_PATH`）；控制台前端已构建：

```bash
npm --prefix ait-web run install:all && npm --prefix ait-web run build
```

（这些前置在执行 ait-pi 仓库根目录的 `install.sh` 后均已就绪，下文路径中的 `/path/to` 指克隆下来的 ait-pi 仓库目录。）

加载扩展（三选一）：

```bash
pi -e /path/to/ait-pi/pi/index.ts       # 仅本次会话
pi install /path/to/ait-pi              # 个人安装（写入 ~/.pi/agent/settings.json）
pi install -l /path/to/ait-pi           # 项目安装（写入 .pi/settings.json）
```

在宿主项目根目录（包含 `project-docs/` 的目录）启动 pi，然后 `pi --ait-web` 或执行 `/ait-web start`。

## 不经 pi 使用（开发）

`launcher.mjs` 是纯 Node 实现，可以直接运行：

```bash
node ait-pi/pi/launcher.mjs start /path/to/host-project            # 前台运行，Ctrl+C 停止
node ait-pi/pi/launcher.mjs start . --adapter fake --core fake --no-open   # 无 LLM 无 core
node ait-pi/pi/launcher.mjs start . --dev                          # web 固定 8787 + 放行 vite 源
npm --prefix ait-web run dev:web                                      # 再打开打印出的 Dev URL
```

`npm --prefix ait-pi test` 中的 `test/launcher.test.mjs`：真实拉起 agent（fake adapter + fake core）和 web，验证握手、转发链路、幂等启动和停止后的进程回收。
