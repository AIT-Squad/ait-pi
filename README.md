# ait-pi

AIT 是一套以规格驱动的 AI 编码框架：持续维护一份完整的现行 PRD，每轮把用户的原话诉求推进为可追溯、可验收、可返工的版本——PRD 增改 → FSD 模块树 → 文件级 TDD → 生成代码并登记回执 → 最终确认 → 合入形成新基线。它提供 `ait` 命令行，也提供浏览器里的工作流控制台和对话式设计。

AIT 由四个独立的仓库组成，每个仓库是一个 npm 包，版本号保持一致：

| 仓库 | 职责 |
|---|---|
| [ait-core](https://github.com/AIT-Squad/ait-core) | 规格与门禁核心：`ait` CLI 与 Node API（`createCoreApi`） |
| [ait-agent](https://github.com/AIT-Squad/ait-agent) | 共享编排服务：命令编排、LLM 会话、写锁与审计，对外提供 AAP v1（本机 HTTP + SSE） |
| **ait-pi（本仓库）** | pi 运行时壳与安装入口：把 pi 作为 LLM 运行时接入 ait-agent，附带 pi 扩展（`pi --ait-web`）和一键安装脚本 |
| [ait-web](https://github.com/AIT-Squad/ait-web) | 工作流控制台：浏览器界面，只做静态资源、请求门禁和向 ait-agent 的转发 |

```
浏览器 ──/api/*──▶ ait-web server（纯转发） ──/aap/v1/*──▶ ait-agent（共享服务） ──CoreGateway──▶ ait-core（createCoreApi，进程内 Worker 线程）
                                                                └──▶ LlmAdapter（pi——由本包经 AIT_AGENT_ADAPTER_MODULES 注册）
```

本包（ait-pi）：`src/adapters/pi.mjs`（pi LlmAdapter，只读工具 + 会话 JSONL）+ `pi/`（宿主扩展与栈编排）+ `bin/ait-pi.mjs`（注册 pi 适配器后委托给共享服务入口）。将来其他运行时（deepseek → `ait-ds`、Claude → `ait-claude` …）以同样的方式各建一个壳包，ait-agent 与 ait-web 均零改动。协议见 [ait-agent/PROTOCOL.md](https://github.com/AIT-Squad/ait-agent/blob/main/PROTOCOL.md)，架构与安全细节见其 [README](https://github.com/AIT-Squad/ait-agent#readme)。

## 安装（一键脚本）

前置：Node >= 22.19、npm、git；安装依赖时需要访问 npm registry。脚本把四个仓库按同级目录装到 `~/.ait/<版本>/`，安装依赖并构建，再生成命令入口 `~/.ait/bin/ait`。

```bash
git clone https://github.com/AIT-Squad/ait-pi.git && cd ait-pi
bash install.sh                  # 克隆另外三个仓库（默认标签 v1.0.0）并构建
export PATH="$HOME/.ait/bin:$PATH"
```

在自己的项目根目录开始使用：

```bash
ait init --name my-project        # ait-core 的 ait init：在当前目录建立 project-docs/
ait web .                         # 启动 ait-pi + ait-agent + ait-web 控制台（等价 ait.sh start .）
```

`ait` 后面的子命令都转给 ait-core 的 CLI（如 `ait version status --capabilities`）；`ait web <项目目录>` 启动控制台，`ait web stop|restart|status|url|logs|version|build|upgrade` 管理它。`ait help` 查看入口用法。

常用选项：`--version <标签>` 指定四个仓库共用的标签；`--base <地址>` 指定仓库地址前缀（内网或镜像）；`--src <目录>` 使用本机已同级克隆的四个仓库，只做构建和登记；`--no-web` 不安装控制台 ait-web；`--mock` / `--real` / `--project <目录>` 选择 LLM 模式，原样交给依赖自检。`bash install.sh --help` 查看全部选项。不克隆本仓库时，也可以把 `install.sh` 的内容直接交给 bash 执行，参数相同。

模型与凭据由 pi 自己管理（`~/.pi/agent`，可用 `pi /login` 生成），安装脚本不写入任何密钥；没有模型时可以先 `bash install.sh --mock --project <项目目录>` 用内置假模型联调。

四个仓库需要同级目录布局（`ait-pi/pi/launcher.mjs` 按 `../../ait-web` 找控制台，`ait-agent` 经 `file:../ait-core` 依赖找核心），本脚本与 `deploy/pack.sh`（离线部署包，用法见其文件头注释）都按这个布局工作。

## 开发

把四个仓库克隆到同一目录下，然后在本仓库执行 `npm run setup`（安装依赖、构建 ait-core、安装并构建 ait-web），再按下面的「运行」启动：

```bash
git clone https://github.com/AIT-Squad/ait-core.git
git clone https://github.com/AIT-Squad/ait-agent.git
git clone https://github.com/AIT-Squad/ait-pi.git
git clone https://github.com/AIT-Squad/ait-web.git
cd ait-pi && npm run setup
```

## 运行

通常由 pi 扩展拉起（`pi --ait-web` 一键启动，见 [`pi/`](./pi/README.md) 与 [STARTUP.md](./STARTUP.md)）。单独运行：

```bash
AIT_AGENT_SECRET=$(openssl rand -hex 32) node bin/ait-pi.mjs /path/to/host-project
# stdout: {"ready":true,"port":…,"protocol":"aap/1","adapter":{…},"core":{…}}
```

- `--adapter pi`（默认）：使用 pi SDK（`@earendil-works/pi-coding-agent` ≥ 1.1），复用 `~/.pi/agent` 的模型和凭据；`--model provider/id` 可指定模型。找不到 SDK 时设置 `AIT_PI_SDK=<sdk 包目录或 dist/index.js>`。
- `--adapter fake`：确定性的假 LLM（共享包内置），用于测试和无模型联调。
- `--core node`（默认）：加载真实 ait-core。解析顺序：`AIT_CORE_PATH` → 包依赖 `ait-core` → 同级目录 `<repo>/ait-core/dist`；找不到时 health/boot 返回 `core:{ok:false}` 并提示构建命令。首次使用先执行 `npm run setup`（构建 ait-core、ait-agent 依赖与 ait-web）。
- `--core fake`：内存 core，用于测试。
- adapter 或 core 不可用时**降级**：`/ait` 命令照常（core 可用时），LLM 对话降级（adapter 不可用时）。

| 环境变量 | 用途 |
|---|---|
| `AIT_AGENT_SECRET` | 必填，web↔agent 共享密钥（≥16 字符） |
| `AIT_CORE_PATH` | 已构建的 ait-core 目录（或直接指向 `dist/src/index.js`） |
| `AIT_AGENT_CORE` | launcher 默认 core 网关（`node` / `fake`） |
| `AIT_PI_SDK` | pi SDK 路径（宿主扩展自动注入；找不到 SDK 时手工指定包目录或 `dist/index.js`） |
| `AIT_AGENT_AUDIT_DIR` | 审计目录，默认 `~/.ait-agent/audit/<project>-<hash8>.jsonl`（5MB 轮转，保留 3 份；不记录正文、令牌、密钥） |
| `AIT_AGENT_SESSIONS_DIR` | pi 会话存储目录，默认 `~/.ait-agent/sessions/<project>-<hash8>/`（与用户自己的 pi 会话隔离） |
| `AIT_AGENT_MODEL` | 默认模型 `<provider>/<id>`（优先级低于 `--model`，高于 `ait.config.json`） |
| `AIT_PARENT_PID` | 父进程消失后自动退出（launcher 注入；agent 每 5s 检查一次） |

## 项目配置（`ait.config.json`）

项目根目录（含 `project-docs/`）可选放一个文件，决定 LLM 走 mock 还是真实模型：

```json
{ "model": "mock" }
```

| `model` | 行为 |
|---|---|
| `"mock"` | 每轮对话由内置 mock LLM 直接返回确定性假数据（`--adapter fake`）：不加载 pi SDK、不需要模型与凭据、不发网络请求 |
| `"<provider>/<id>"`（如 `"anthropic/claude-sonnet-4-5"`） | 真实请求该模型，与 `--model` 同义 |
| 缺省（无文件或无 `model`） | 沿用 pi 自己的默认模型 |

优先级：`--model` / `--adapter`（及 `AIT_AGENT_MODEL` / `AIT_AGENT_ADAPTER`）> `ait.config.json` > 运行时默认。文件只放普通配置（不放密钥——pi 凭据仍在 `~/.pi/agent`），启动时读一次、agent 从不回写；JSON 解析失败只告警并按“无配置”处理。启动日志会打印一行 `[ait-pi] LLM: …` 说明实际生效的模式。

安全模型（只读 LLM 会话、写操作二次确认、确认令牌与参数绑定等）全部由共享 ait-agent 提供，见 [ait-agent/README](https://github.com/AIT-Squad/ait-agent#readme)；pi 侧叠加：会话只启用 `read/grep/find/ls` 并校验路径 realpath，扩展/skill/prompt 自动发现全部关闭（防止递归加载 `pi/index.ts`）。

## 结构

```
bin/ait-pi.mjs                  入口：注册 pi 适配器模块 + 解析 ait.config.json（mock / 真实模型），然后委托 ait-agent/bin/ait-agent.mjs
src/adapters/pi.mjs             pi LlmAdapter：只读工具守卫、会话 JSONL 存储、事件流映射；导出 ADAPTER_ID/createAdapter
src/config.mjs                  项目配置：读取 <project>/ait.config.json，解析 model/adapter（mock → 内置 fake 适配器）
pi/                             宿主扩展：index.ts（--ait-web flag / /ait-web 命令）+ launcher.mjs（与宿主无关的栈编排）
install.sh                      一键安装脚本（克隆四个仓库、安装依赖并构建、生成 ait 命令入口）
deploy/                         部署工具：pack.sh（打离线部署包或单组件升级包）、server/ait.sh（启停入口）、server/install.sh（依赖自检）
test/                           node:test：pi-adapter / adapter-contract（复用共享契约套件）/ config（ait.config.json）/ launcher / pi-extension
```

## 宿主扩展（pi/）

- `pi/index.ts`：`pi --ait-web` 一键拉起（布尔 flag，`session_start(reason:"startup")` 时非阻塞启动整个栈，pi 退出即停）与 `/ait-web start|stop|status`。它**被宿主调用**，并把宿主自己的 SDK 路径经 `AIT_PI_SDK` 传给 agent——即扩展跟随宿主 pi 版本，与 `optionalDependencies` 里钉死的 `1.1.0`（`src/adapters/pi.mjs` 用）无关。
- `pi/launcher.mjs`：纯 Node，零 pi 依赖。生成密钥 → spawn 本服务（`bin/ait-pi.mjs`）→ spawn `ait-web` → 幂等 / 优雅停止；`ait-web/web/dist` 缺失时在启动结果里给出构建命令（此时页面显示带构建提示的占位页），`ait-core` 不可解析时 agent 以 `core:{ok:false}` 就绪并降级。可直接 `node pi/launcher.mjs start .` 运行（命令行只有 `start`；`status` / `stop` 仅经 pi 的 `/ait-web` 命令），也可用 `AIT_AGENT_ENTRY` / `AIT_WEB_ENTRY` 指向别的 checkout。

注意 `src/adapters/pi.mjs`（agent **调用** pi SDK 当 LLM）与 `pi/`（**被** pi 调用）方向相反，不要合并。

`npm test` 运行本包测试；共享服务的全量测试（gateway/session/http/layering 等）在 `npm --prefix ../ait-agent test`。

## 新增其他运行时（如 ait-ds）

1. 新建壳包 `ait-ds`：`package.json` 依赖 `ait-agent`，`src/adapters/ds.mjs` 实现 [LlmAdapter 契约](https://github.com/AIT-Squad/ait-agent/blob/main/src/adapters/adapter.mjs) 并导出 `ADAPTER_ID = "ds"` 与 `createAdapter`；
2. `bin/ait-ds.mjs` 仿照本包 `bin/ait-pi.mjs` 注册适配器模块；
3. 复用 `ait-agent/test/helpers/adapter-suite.mjs` 跑契约测试。

ait-web 与 ait-core 不需要任何改动。
