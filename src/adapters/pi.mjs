/**
 * pi adapter — LlmAdapter on top of the pi SDK
 * (@earendil-works/pi-coding-agent ≥ 1.1: createAgentSession / SessionManager /
 * DefaultResourceLoader; see its docs/sdk.md).
 *
 * Safety (pi has no permission system of its own, so both layers apply):
 *   - only read-only built-in tools are enabled: read / grep / find / ls;
 *   - an inline guard extension blocks every `tool_call` whose tool is not
 *     in that set or whose path argument realpath-resolves outside the
 *     project root ("~", absolute escapes, "../" globs, symlinks out);
 *   - extension / skill / prompt-template discovery is OFF (noExtensions …):
 *     the session must never load pi/index.ts itself (it would launch ait-web
 *     again) nor any user extension with write powers.
 *
 * History: sessions persist as pi JSONL under a dedicated directory
 * ($AIT_AGENT_SESSIONS_DIR or ~/.ait-agent/sessions/<project>-<hash8>/), so
 * they never mix with the user's own pi sessions. Ids from clients are
 * resolved server-side and the file realpath must stay inside that dir.
 * Session metadata (kind/layer/target/version) is a custom "ait-meta" entry
 * (not sent to the model); the title is the pi session name.
 */
import crypto from "node:crypto";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { sessionNotFound } from "ait-agent/src/adapters/adapter.mjs";

export const READ_TOOLS = ["read", "grep", "find", "ls"];
const META_TYPE = "ait-meta";
const PKG = "@earendil-works/pi-coding-agent";

/** Hard bounds for one LLM turn: a turn stuck in a tool loop must still end.
 *  idleMs counts from the last SDK event (text / reasoning / tool). Models that do not stream
 *  their reasoning (hy4) sit silent while they think, and time-to-first-event grows with the
 *  session context — 90s aborted healthy turns, so the default is 3 minutes.
 *  Override per deployment with AIT_TURN_IDLE_MS / AIT_TURN_TOTAL_MS. */
const DEFAULT_TURN_LIMITS = { maxToolCalls: 24, totalMs: 5 * 60_000, idleMs: 3 * 60_000 };

/** Positive integer from env, else undefined (falls back to the default). */
function envMs(name) {
  const n = Number(process.env[name]);
  return Number.isInteger(n) && n > 0 ? n : undefined;
}

/** Output cut by the provider's cap (stopReason "length"): continue this many times, then report. */
const MAX_CONTINUATIONS = 2;
const CONTINUE_PROMPT =
  "你上一条回复因为达到输出长度上限被截断了。请从被截断的地方原样接着往下写，不要重复已输出的内容，不要重述、不要解释，也不要重新开始已经写过的代码围栏，直到整份内容完整结束。";
/** An opening fence with an info string (a closing fence is bare). */
const FENCE_OPENER = /(?:^|\n)`{4,}[^\s`]/;
/** Reasoning produces no text: turn it into a throttled `progress` heartbeat so
 *  the console has something to show (and the idle watchdog keeps resetting). */
const THINKING_PROGRESS_MS = 1_000;

function realpathLoose(p) {
  try {
    return fs.realpathSync(p);
  } catch {
    try {
      return path.join(fs.realpathSync(path.dirname(p)), path.basename(p));
    } catch {
      return path.resolve(p);
    }
  }
}

function inside(root, p) {
  return p === root || p.startsWith(root + path.sep);
}

/**
 * Pure verdict for one tool call (exported for tests).
 * @returns {{ok: true} | {ok: false, reason: string}}
 */
export function checkToolCall(toolName, input, cwd, rootReal) {
  if (!READ_TOOLS.includes(toolName)) return { ok: false, reason: `ait-agent: read-only session (${READ_TOOLS.join("/")} only) — ${toolName} denied` };
  const p = input?.path;
  if (p !== undefined && p !== null && p !== "") {
    if (typeof p !== "string" || p.startsWith("~")) return { ok: false, reason: "ait-agent: path must stay inside the project directory" };
    if (!inside(rootReal, realpathLoose(path.resolve(cwd, p)))) return { ok: false, reason: "ait-agent: reads are limited to the project directory" };
  } else if (toolName === "read") {
    return { ok: false, reason: "ait-agent: read requires a path" };
  }
  for (const key of ["glob", "pattern"]) {
    if (toolName === "grep" && key === "pattern") continue; // regex, not a path
    const g = input?.[key];
    if (g === undefined || g === null) continue;
    if (typeof g !== "string" || g.startsWith("/") || g.startsWith("~") || /(^|[\\/])\.\.([\\/]|$)/.test(g)) {
      return { ok: false, reason: `ait-agent: ${key} must be relative to the project directory` };
    }
  }
  return { ok: true };
}

/** Locate the pi SDK: AIT_PI_SDK → normal resolution → global npm prefixes. */
export async function resolvePiSdk(explicit = process.env.AIT_PI_SDK) {
  const tried = [];
  const viaPath = async (p) => {
    const file = fs.existsSync(path.join(p, "package.json")) ? path.join(p, "dist", "index.js") : p;
    tried.push(file);
    if (!fs.existsSync(file)) return null;
    return import(pathToFileURL(file).href);
  };
  if (explicit) {
    const m = await viaPath(path.resolve(explicit));
    if (m) return m;
  }
  try {
    return await import(PKG);
  } catch {
    tried.push(PKG);
  }
  const roots = ["/opt/homebrew/lib/node_modules", "/usr/local/lib/node_modules", path.join(os.homedir(), ".npm-global", "lib", "node_modules")];
  try {
    roots.push(execFileSync("npm", ["root", "-g"], { encoding: "utf-8", timeout: 5000, stdio: ["ignore", "pipe", "ignore"] }).trim());
  } catch {
    // npm not on PATH
  }
  for (const r of roots) {
    const m = await viaPath(path.join(r, ...PKG.split("/")));
    if (m) return m;
  }
  const err = new Error(`pi SDK (${PKG}) not found — install pi or set AIT_PI_SDK (tried: ${tried.join(", ")})`);
  err.code = "ADAPTER_UNAVAILABLE";
  throw err;
}

export function defaultSessionsDir(projectRoot) {
  if (process.env.AIT_AGENT_SESSIONS_DIR) return path.resolve(process.env.AIT_AGENT_SESSIONS_DIR);
  const hash = crypto.createHash("sha256").update(path.resolve(projectRoot)).digest("hex").slice(0, 8);
  const base = path.basename(path.resolve(projectRoot)).replace(/[^\w.-]/g, "_") || "root";
  return path.join(os.homedir(), ".ait-agent", "sessions", `${base}-${hash}`);
}

function textOf(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.filter((b) => b?.type === "text" && typeof b.text === "string").map((b) => b.text).join("");
}

/** pi session entries (active branch) → HistoryMessage[] */
export function entriesToMessages(entries) {
  const out = [];
  for (const e of entries) {
    if (e?.type !== "message" || !e.message) continue;
    const m = e.message;
    const ts = typeof m.timestamp === "number" ? new Date(m.timestamp).toISOString() : (e.timestamp ?? null);
    if (m.role === "user") {
      out.push({ role: "user", text: textOf(m.content), ts });
    } else if (m.role === "assistant") {
      for (const b of m.content ?? []) {
        if (b?.type === "toolCall") out.push({ role: "tool", name: b.name, text: `⚙ ${b.name}`, ts });
      }
      const text = textOf(m.content);
      if (text || m.errorMessage) out.push({ role: "assistant", text: text || `⚠ ${m.errorMessage}`, ts });
    }
  }
  return out;
}

function metaFromEntries(entries) {
  let meta = null;
  for (const e of entries) if (e?.type === "custom" && e.customType === META_TYPE) meta = e.data ?? null;
  return meta;
}

/** Last ait-meta line of a JSONL file without parsing the whole transcript. */
function metaFromFile(file) {
  let meta = null;
  try {
    for (const line of fs.readFileSync(file, "utf-8").split("\n")) {
      if (!line.includes(`"${META_TYPE}"`)) continue;
      try {
        const e = JSON.parse(line);
        if (e.type === "custom" && e.customType === META_TYPE) meta = e.data ?? null;
      } catch {
        // skip a torn line
      }
    }
  } catch {
    // unreadable file → no meta
  }
  return meta;
}

/** async FIFO used to turn pi's subscribe() callbacks into an async iterable */
class EventQueue {
  constructor() {
    this.items = [];
    this.waiters = [];
    this.closed = false;
  }
  push(item) {
    if (this.closed) return;
    const w = this.waiters.shift();
    if (w) w({ value: item, done: false });
    else this.items.push(item);
  }
  close() {
    this.closed = true;
    for (const w of this.waiters.splice(0)) w({ value: undefined, done: true });
  }
  [Symbol.asyncIterator]() {
    return {
      next: () => {
        if (this.items.length) return Promise.resolve({ value: this.items.shift(), done: false });
        if (this.closed) return Promise.resolve({ value: undefined, done: true });
        return new Promise((r) => this.waiters.push(r));
      },
    };
  }
}

/**
 * @param {{cwd: string, model?: string|null, sdk?: any, sessionsDir?: string,
 *          limits?: Partial<typeof DEFAULT_TURN_LIMITS>|null}} opts
 * @returns {Promise<import("ait-agent/src/adapters/adapter.mjs").LlmAdapter>}
 */
export async function createPiAdapter({ cwd, model = null, sdk = null, sessionsDir = null, limits = null }) {
  const turnLimits = {
    ...DEFAULT_TURN_LIMITS,
    idleMs: envMs("AIT_TURN_IDLE_MS") ?? DEFAULT_TURN_LIMITS.idleMs,
    totalMs: envMs("AIT_TURN_TOTAL_MS") ?? DEFAULT_TURN_LIMITS.totalMs,
    ...(limits ?? {}),
  };
  const pi = sdk ?? (await resolvePiSdk());
  const { createAgentSession, SessionManager, DefaultResourceLoader, getAgentDir } = pi;
  const rootReal = realpathLoose(cwd);
  const dir = sessionsDir ?? defaultSessionsDir(rootReal);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const dirReal = fs.realpathSync(dir);
  const agentDir = getAgentDir();

  /** @type {Map<string, {session: any, sm: any, holder: {queue: EventQueue|null}, active: boolean}>} */
  const live = new Map();

  async function build(sm, systemPrompt) {
    const holder = { queue: null };
    const guard = {
      name: "ait-readonly-guard",
      factory: (api) => {
        api.on("tool_call", async (event) => {
          const verdict = checkToolCall(event.toolName, event.input, cwd, rootReal);
          if (verdict.ok) return undefined;
          holder.queue?.push({ type: "tool_denied", name: event.toolName, reason: verdict.reason });
          return { block: true, reason: verdict.reason };
        });
      },
    };
    const loader = new DefaultResourceLoader({
      cwd,
      agentDir,
      noExtensions: true,
      noSkills: true,
      noPromptTemplates: true,
      noThemes: true,
      extensionFactories: [guard],
      appendSystemPromptOverride: () => [systemPrompt],
    });
    await loader.reload();
    const { session } = await createAgentSession({ cwd, agentDir, sessionManager: sm, resourceLoader: loader, tools: READ_TOOLS });
    if (model) {
      const [provider, ...rest] = String(model).split("/");
      const m = rest.length ? session.modelRuntime?.getModel?.(provider, rest.join("/")) : undefined;
      if (m) await session.setModel(m);
      else console.error(`[ait-agent] pi model ${model} not found — using the configured default`);
    }
    return { session, sm, holder, active: false };
  }

  function liveOf(id) {
    const l = live.get(id);
    if (!l) throw sessionNotFound(id);
    return l;
  }

  function fileOf(id) {
    const file = SessionManager.findById(cwd, id, dir);
    if (!file) return null;
    const real = realpathLoose(file);
    return inside(dirReal, real) ? real : null;
  }

  return {
    id: "pi",

    async probe() {
      try {
        const loader = new DefaultResourceLoader({ cwd, agentDir, noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true });
        await loader.reload();
        const { session } = await createAgentSession({ cwd, agentDir, sessionManager: SessionManager.inMemory(cwd), resourceLoader: loader, noTools: "all" });
        const m = session.model;
        let auth = null;
        if (m) auth = await session.modelRuntime?.getAuth?.(m).catch(() => null);
        session.dispose();
        if (!m) return { ok: false, reason: "pi 未配置可用模型（运行 pi 完成 /login 或配置 models.json）" };
        if (!auth) return { ok: false, reason: `pi 模型 ${m.provider}/${m.id} 没有可用凭据（运行 pi 执行 /login 或配置 API key）` };
        return { ok: true, model: `${m.provider}/${m.id}` };
      } catch (err) {
        return { ok: false, reason: `pi SDK 初始化失败：${err.message}` };
      }
    },

    async openSession({ systemPrompt, meta }) {
      const sm = SessionManager.create(cwd, dir);
      const l = await build(sm, systemPrompt);
      const id = l.session.sessionId;
      live.set(id, l);
      sm.appendCustomEntry(META_TYPE, meta);
      if (meta?.title) l.session.setSessionName(meta.title);
      return { sessionId: id };
    },

    async resumeSession(id, { systemPrompt } = {}) {
      if (live.has(id)) return { sessionId: id, meta: metaFromEntries(live.get(id).sm.getEntries()) };
      const file = fileOf(id);
      if (!file) throw sessionNotFound(id);
      const sm = SessionManager.open(file, dir);
      const l = await build(sm, systemPrompt ?? "");
      live.set(id, l);
      return { sessionId: id, meta: metaFromEntries(sm.getEntries()) };
    },

    async updateMeta(id, meta) {
      const l = live.get(id);
      if (!l) return;
      l.sm.appendCustomEntry(META_TYPE, meta);
      if (meta?.title) l.session.setSessionName(meta.title);
    },

    isTurnActive(id) {
      return !!live.get(id)?.active;
    },

    async *prompt(id, text) {
      const l = liveOf(id);
      if (l.active || l.session.isStreaming) {
        const err = new Error("上一轮对话仍在进行或收尾中，请稍后再发");
        err.code = "TURN_IN_PROGRESS";
        throw err;
      }
      l.active = true;
      const queue = new EventQueue();
      l.holder.queue = queue;
      let toolCalls = 0;
      let idleTimer = null;
      let totalTimer = null;
      let stopped = null;
      /** last time a `progress` heartbeat was emitted (throttle, not a timer) */
      let lastProgressAt = 0;
      /** A turn that never settles still has to emit error+done — otherwise
       *  session-service keeps turnActive and every later message gets a 409. */
      const stop = (code, message) => {
        if (stopped) return;
        stopped = code;
        queue.push({ type: "error", code, message });
        queue.push({ type: "done", text: "", isError: true, aborted: true });
        queue.close();
        // defer: stop() can run from inside the SDK's own subscribe callback
        Promise.resolve().then(() => l.session.abort()).catch(() => {});
      };
      const armIdle = () => {
        if (stopped) return;
        clearTimeout(idleTimer);
        idleTimer = setTimeout(
          () => stop("TURN_IDLE_TIMEOUT", `模型 ${Math.round(turnLimits.idleMs / 1000)} 秒无输出，本轮已中止`),
          turnLimits.idleMs,
        );
        idleTimer.unref?.();
      };
      const unsubscribe = l.session.subscribe((ev) => {
        // every SDK event (reasoning, text, tools) is activity: a long thinking
        // phase must not be mistaken for a dead turn by the idle deadline
        armIdle();
        if (ev.type === "message_update" && ev.assistantMessageEvent?.type === "text_delta" && ev.assistantMessageEvent.delta) {
          queue.push({ type: "text_delta", text: ev.assistantMessageEvent.delta });
        } else if (ev.type === "message_update" && ev.assistantMessageEvent?.type === "thinking_delta") {
          const now = Date.now();
          if (now - lastProgressAt >= THINKING_PROGRESS_MS) {
            lastProgressAt = now;
            queue.push({ type: "progress", op: "thinking", message: "模型思考中" });
          }
        } else if (ev.type === "tool_execution_start") {
          toolCalls += 1;
          queue.push({ type: "tool_use", name: ev.toolName, input: ev.args });
          if (toolCalls > turnLimits.maxToolCalls) {
            stop("TOOL_CALL_LIMIT", `只读工具调用超过 ${turnLimits.maxToolCalls} 次，本轮已中止`);
          }
        }
      });
      armIdle();
      totalTimer = setTimeout(
        () => stop("TURN_TIMEOUT", `本轮超过 ${Math.round(turnLimits.totalMs / 1000)} 秒，已中止`),
        turnLimits.totalMs,
      );
      totalTimer.unref?.();
      const turnStart = l.session.messages?.length ?? 0;
      const lastAssistant = () => [...(l.session.messages ?? [])].reverse().find((m) => m.role === "assistant");
      const run = (async () => {
        await l.session.prompt(text);
        // Output caps count reasoning and text together on some providers: a draft can be cut
        // mid-fence (stopReason "length"). Continue in place — the model picks up at the cut —
        // instead of reporting "no draft" for a reply the model did write.
        let continuations = 0;
        let last = lastAssistant();
        while (!stopped && last?.stopReason === "length" && continuations < MAX_CONTINUATIONS) {
          continuations += 1;
          queue.push({ type: "progress", op: "continue", message: "输出达到长度上限，自动续写…" });
          await l.session.prompt(CONTINUE_PROMPT);
          last = lastAssistant();
        }
        const failed = last?.stopReason === "error";
        const aborted = last?.stopReason === "aborted";
        if (failed) queue.push({ type: "error", code: "LLM_ERROR", message: last.errorMessage ?? "LLM request failed" });
        if (!failed && !aborted && last?.stopReason === "length") {
          queue.push({
            type: "error",
            code: "LLM_OUTPUT_TRUNCATED",
            message: `模型输出达到长度上限（思考与正文共用额度），续写 ${continuations} 次后仍不完整；请重试本轮，或调低模型思考强度 / 调大输出上限`,
          });
        }
        // A continuation that restarted from a fenced block stands on its own; a true
        // continuation has no opener, so the cut parts are joined back together.
        const parts = (l.session.messages ?? []).slice(turnStart).filter((m) => m.role === "assistant").map((m) => textOf(m.content));
        const lastText = parts.at(-1) ?? "";
        const finalText = continuations > 0 && !FENCE_OPENER.test(lastText) ? parts.join("") : lastText;
        queue.push({ type: "done", text: finalText, isError: failed || aborted, aborted });
      })().catch((err) => queue.push({ type: "error", code: err.code ?? "AGENT_ERROR", message: err.message })).finally(() => queue.close());
      let finished = false;
      try {
        for await (const ev of queue) {
          armIdle();
          if (ev.type === "done") finished = true;
          yield ev;
        }
        finished = true;
      } finally {
        unsubscribe();
        clearTimeout(idleTimer);
        clearTimeout(totalTimer);
        if (!finished) await l.session.abort().catch(() => {});
        // a hung SDK promise must not keep the generator (and turnActive) alive
        if (stopped) void run.catch(() => {});
        else await run.catch(() => {});
        l.holder.queue = null;
        l.active = false;
      }
    },

    async abort(id) {
      const l = live.get(id);
      if (l?.active) await l.session.abort().catch(() => {});
    },

    async listSessions({ limit = 50 } = {}) {
      const infos = await SessionManager.list(cwd, dir);
      return infos
        .filter((i) => inside(dirReal, realpathLoose(i.path)))
        .sort((a, b) => new Date(b.modified).getTime() - new Date(a.modified).getTime())
        .slice(0, limit)
        .map((i) => {
          const meta = metaFromFile(i.path) ?? { kind: "chat" };
          return {
            id: i.id,
            title: i.name ?? meta.title ?? "对话",
            meta,
            createdAt: new Date(i.created).toISOString(),
            updatedAt: new Date(i.modified).toISOString(),
            messageCount: i.messageCount ?? null,
          };
        });
    },

    async getMessages(id) {
      const l = live.get(id);
      if (l) return entriesToMessages(l.sm.getBranch());
      const file = fileOf(id);
      if (!file) throw sessionNotFound(id);
      return entriesToMessages(SessionManager.open(file, dir).getBranch());
    },

    async close(id) {
      const l = live.get(id);
      if (!l) return;
      live.delete(id);
      if (l.active) await l.session.abort().catch(() => {});
      l.session.dispose();
    },

    async dispose() {
      for (const id of [...live.keys()]) await this.close(id);
    },
  };
}

// Shell-package registration (AIT_AGENT_ADAPTER_MODULES): the shared ait-agent
// service loads this module and registers the factory under ADAPTER_ID.
export const ADAPTER_ID = "pi";
export const createAdapter = createPiAdapter;
