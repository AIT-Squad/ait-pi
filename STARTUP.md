# 启动与降级

## 启动方式（按优先级）

### 1. pi 内一键拉起（推荐）

```bash
pi --ait-web                # 当前目录作为项目，pi 启动时拉起整个栈并打开浏览器；pi 退出即停
pi --ait-web --ait-web-project /path/to/repo
```

布尔 flag 经 `registerFlag` 注册；`session_start(reason:"startup")` 时非阻塞启动整个栈（`pi/index.ts`）。若已拉起（同项目同 token）则幂等复用并直接打开浏览器。

### 2. pi 内命令

```
/ait-web start [--adapter pi|fake] [--model <provider/id|mock>] [--core node|fake] [--no-open] [--dev] [--project <dir>]
/ait-web status
/ait-web stop [--force]
```

### 3. 手动链（调试用）

```bash
node pi/launcher.mjs start . --core node --adapter fake --no-open   # 前台运行，Ctrl+C 停止
```

`launcher.mjs` 的命令行只有 `start`；`status` / `stop` 仅经 pi 的 `/ait-web status|stop`（`startStack` / `stopStack` 是给宿主扩展用的编程接口）。

或直接：

```bash
AIT_AGENT_SECRET=… node bin/ait-pi.mjs . --port 0        # pi 壳（--adapter pi 可用）
AIT_AGENT_SECRET=… node ../ait-agent/bin/ait-agent.mjs . --port 0   # 共享服务（仅 fake 适配器）
AIT_AGENT_SECRET=<与 agent 相同的密钥> AIT_AGENT_URL=http://127.0.0.1:<port> npm --prefix ../ait-web run start -- --port 8787   # 纯转发层 + 工作流控制面
```

## LLM 模式（`ait.config.json`）

项目根目录的 `ait.config.json` 决定对话走 mock 还是真实模型：`{"model":"mock"}` → 内置 mock 直接返回假数据（无模型、无凭据、无网络）；`{"model":"<provider>/<id>"}` → 真实请求该模型；无配置 → pi 默认模型。`--model` / `AIT_AGENT_MODEL` 优先于文件。三种启动方式（`pi --ait-web`、`/ait-web start`、手动链）都会生效。

## 启动前检查与降级链

```
launcher start
  ├─ spawn ait-pi（--port 0；adapter / model 未显式指定时由 ait.config.json 与壳默认值决定）
  │    ├─ 就绪行 core:{ok:false}（AIT_CORE_PATH 未设置且 ait-core 构建产物不可解析 / 加载失败）
  │    │     ──▶ agent 继续运行（不可用时以 fake 网关占位），spec 查询降级（CORE_UNAVAILABLE），
  │    │         stderr 提示 `npm --prefix ../ait-core run build` 或设置 AIT_CORE_PATH
  │    ├─ adapter probe 失败 ──▶ agent 降级为仅命令模式（/ait 可用，LLM 对话回 ADAPTER_UNAVAILABLE）
  │    └─ 就绪前退出 / 协议不是 aap/1 ──▶ 启动失败（后者 AGENT_PROTOCOL_MISMATCH），不再拉起 web
  └─ spawn ait-web（--agent-url 指向 agent；端口 5173 起遇占用递增，--dev 固定 8787 并注入
       AIT_WEB_DEV_ORIGIN、改用 vite dev server 5174）
       ├─ web/dist 缺失 ──▶ 仍启动：页面显示带构建提示的占位页，启动结果给出修复命令
       │                    （npm --prefix ait-web run install:all && npm --prefix ait-web run build）
       └─ /aap/v1/health 协议不符 ──▶ AGENT_PROTOCOL_MISMATCH 退出；agent 连不上 ──▶ AGENT_UNAVAILABLE 退出
            （web 起不来时 launcher 立即回收 agent）
```

核心不变式：**除 agent 本身起不来以外，任何一层缺失都不阻塞启动**，只降级并给出精确修复命令。launcher 从不猜测路径：`AIT_AGENT_ENTRY` / `AIT_WEB_ENTRY` / `AIT_CORE_PATH` 可分别指向其他 checkout。

## 健康与就绪

- agent（AAP v1）就绪行：`{"ready":true,"port":…,"protocol":"aap/1","adapter":{…},"core":{…}}` —— stdout 只此一行，其余日志走 stderr；`core.ok:false` 时 spec 查询降级（`CORE_UNAVAILABLE`），聊天命令仍可运转。
- `GET /aap/v1/health`：`{ok, protocol, adapter:{id,ok,reason}, core:{id,ok,reason,version}, project, projectRoot, aitBin:{bin:"ait-core",how}, pid}`。
- web 启动时探 `/health`：protocol ≠ `aap/1` → `AGENT_PROTOCOL_MISMATCH` 立即退出；`core.ok:false` 只在启动信息里标出降级，不阻塞。

## 停止

- launcher `stopStack`（Ctrl+C、`/ait-web stop [--force]`、pi 会话关闭）：先停 web（SIGTERM，5s 后仍未退出则 SIGKILL），再停 agent
  （SIGTERM 并等待宽限期：默认 15s，pi 会话关闭时 5s）。agent 仍有在途 core 写操作时会继续到写完、**不被强杀**，除非 `--force`；
  此时提示「ait-agent 仍在完成写操作，结束后自动退出」。
- agent 收到 SIGTERM/SIGINT：关监听、释放会话、`gateway.writeIdle()`（在途 core 写操作落地或显式失败后才退出，上限 900s；再收到一次信号立即退出）、退出码 0。
- 任一子进程退出，launcher 随即停掉另一个（半截栈没有用）；pi 异常退出时，子进程靠 `AIT_PARENT_PID` 兜底，5s 内自行退出。
