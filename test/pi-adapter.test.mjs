/**
 * pi adapter against a mocked pi SDK module (no LLM, no pi install needed):
 * event mapping, read-only guard, session-id → file resolution jail.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { checkToolCall, createPiAdapter, entriesToMessages } from "../src/adapters/pi.mjs";

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ait-pi-proj-")));
fs.writeFileSync(path.join(root, "package.json"), "{}");
fs.symlinkSync("/etc", path.join(root, "etc-link"));

test("checkToolCall: read-only tools, project-confined paths", () => {
  const ok = (t, i) => assert.equal(checkToolCall(t, i, root, root).ok, true, `${t} ${JSON.stringify(i)}`);
  const no = (t, i) => assert.equal(checkToolCall(t, i, root, root).ok, false, `${t} ${JSON.stringify(i)}`);
  ok("read", { path: "package.json" });
  ok("grep", { pattern: "../not-a-path-regex", path: "." });
  ok("find", { pattern: "**/*.md" });
  ok("ls", {});
  no("bash", { command: "ls" });
  no("write", { path: "x", content: "" });
  no("edit", { path: "x" });
  no("read", { path: "/etc/hosts" });
  no("read", { path: "../outside" });
  no("read", { path: "~/.ssh/id_rsa" });
  no("read", { path: "etc-link/hosts" });
  no("read", {});
  no("find", { pattern: "../../**" });
  no("grep", { pattern: "x", glob: "/etc/*" });
});

function mockSdk({ sessionsLog = [], toolCalls = 1, hang = false, think = null, replies = null } = {}) {
  const files = new Map(); // id → path
  class SM {
    constructor(id) {
      this.id = id;
      this.entries = [];
    }
    static create(cwd, dir) {
      const sm = new SM(`sess-${files.size + 1}`);
      files.set(sm.id, path.join(dir, `${sm.id}.jsonl`));
      return sm;
    }
    static inMemory() {
      return new SM("mem");
    }
    static open(file) {
      const sm = new SM(path.basename(file, ".jsonl"));
      sm.entries = [{ type: "custom", customType: "ait-meta", data: { kind: "discussion", layer: "prd" } }];
      return sm;
    }
    static findById(_cwd, id) {
      return files.get(id);
    }
    static async list() {
      return [];
    }
    appendCustomEntry(customType, data) {
      this.entries.push({ type: "custom", customType, data });
    }
    getEntries() {
      return this.entries;
    }
    getBranch() {
      return this.entries;
    }
  }
  class Loader {
    constructor(opts) {
      this.opts = opts;
    }
    async reload() {}
  }
  async function createAgentSession({ sessionManager, resourceLoader }) {
    const handlers = [];
    for (const f of resourceLoader.opts.extensionFactories ?? []) f.factory({ on: (evt, h) => evt === "tool_call" && handlers.push(h) });
    const listeners = new Set();
    const emit = (ev) => listeners.forEach((l) => l(ev));
    let abortedFlag = false;
    const session = {
      sessionId: sessionManager.id,
      model: { provider: "p", id: "m" },
      modelRuntime: { getAuth: async () => ({ apiKey: "x" }) },
      isStreaming: false,
      messages: [],
      subscribe(l) {
        listeners.add(l);
        return () => listeners.delete(l);
      },
      async prompt(text) {
        sessionsLog.push(text);
        sessionManager.entries.push({ type: "message", message: { role: "user", content: text, timestamp: 1 } });
        const blocked = await handlers[0]({ toolName: "bash", input: { command: "rm -rf /" } });
        const allowed = await handlers[0]({ toolName: "read", input: { path: "package.json" } });
        for (let i = 0; i < toolCalls; i++) {
          emit({ type: "tool_execution_start", toolName: "read", args: { path: "package.json" } });
        }
        if (think) {
          // a reasoning phase: SDK events but no text output
          for (let i = 0; i < think.count; i++) {
            emit({ type: "message_update", assistantMessageEvent: { type: "thinking_delta", delta: "…" } });
            await new Promise((r) => setTimeout(r, think.gapMs));
          }
        }
        emit({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "he" } });
        if (hang) await new Promise(() => {});
        if (text === "slow") await new Promise((r) => setTimeout(r, 200));
        if (abortedFlag) return;
        emit({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "llo" } });
        const scripted = replies?.shift();
        const reply = scripted ? scripted.text : `hello blocked=${!!blocked?.block} allowed=${allowed === undefined}`;
        const msg = {
          role: "assistant",
          content: [{ type: "toolCall", name: "read" }, { type: "text", text: reply }],
          stopReason: scripted?.stop ?? "stop",
          timestamp: 2,
        };
        session.messages.push(msg);
        sessionManager.entries.push({ type: "message", message: msg });
      },
      getLastAssistantText: () => session.messages.at(-1)?.content.at(-1).text,
      async abort() {
        abortedFlag = true;
      },
      dispose() {},
      setSessionName() {},
    };
    return { session };
  }
  return { createAgentSession, SessionManager: SM, DefaultResourceLoader: Loader, getAgentDir: () => root, files };
}

test("prompt maps SDK events and the guard blocks writes", async () => {
  const sdk = mockSdk();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ait-pi-sess-"));
  const a = await createPiAdapter({ cwd: root, sdk, sessionsDir: dir });
  assert.deepEqual((await a.probe()).ok, true);
  const { sessionId } = await a.openSession({ systemPrompt: "S", meta: { kind: "chat", title: "t" } });
  const events = [];
  for await (const ev of a.prompt(sessionId, "go")) events.push(ev);
  assert.deepEqual(
    events.map((e) => e.type),
    ["tool_denied", "tool_use", "text_delta", "text_delta", "done"],
  );
  assert.equal(events[0].name, "bash");
  assert.equal(events.at(-1).text, "hello blocked=true allowed=true");
  const msgs = await a.getMessages(sessionId);
  assert.deepEqual(msgs.map((m) => m.role), ["user", "tool", "assistant"]);
  await a.dispose();
});

test("consumer stopping early aborts the run", async () => {
  const sdk = mockSdk();
  const a = await createPiAdapter({ cwd: root, sdk, sessionsDir: fs.mkdtempSync(path.join(os.tmpdir(), "ait-pi-sess-")) });
  const { sessionId } = await a.openSession({ systemPrompt: "S", meta: { kind: "chat" } });
  for await (const ev of a.prompt(sessionId, "slow")) {
    if (ev.type === "text_delta") break;
  }
  assert.equal(a.isTurnActive(sessionId), false);
});

test("turn bounds: unlimited tool calls are stopped with error+done", async () => {
  const sdk = mockSdk({ toolCalls: 5 });
  const a = await createPiAdapter({
    cwd: root,
    sdk,
    sessionsDir: fs.mkdtempSync(path.join(os.tmpdir(), "ait-pi-sess-")),
    limits: { maxToolCalls: 2, idleMs: 5000, totalMs: 5000 },
  });
  const { sessionId } = await a.openSession({ systemPrompt: "S", meta: { kind: "chat" } });
  const events = [];
  for await (const ev of a.prompt(sessionId, "go")) events.push(ev);
  assert.equal(events.at(-1).type, "done", "every turn still ends with done");
  assert.equal(events.at(-1).isError, true);
  assert.ok(events.some((e) => e.type === "error" && e.code === "TOOL_CALL_LIMIT"));
  assert.equal(a.isTurnActive(sessionId), false);
  await a.dispose();
});

test("turn bounds: a hung model is stopped by the idle watchdog", async () => {
  const sdk = mockSdk({ hang: true });
  const a = await createPiAdapter({
    cwd: root,
    sdk,
    sessionsDir: fs.mkdtempSync(path.join(os.tmpdir(), "ait-pi-sess-")),
    limits: { maxToolCalls: 99, idleMs: 30, totalMs: 5000 },
  });
  const { sessionId } = await a.openSession({ systemPrompt: "S", meta: { kind: "chat" } });
  const events = [];
  for await (const ev of a.prompt(sessionId, "go")) events.push(ev);
  assert.equal(events.at(-1).type, "done");
  assert.ok(events.some((e) => e.type === "error" && e.code === "TURN_IDLE_TIMEOUT"));
  assert.equal(a.isTurnActive(sessionId), false);
  await a.dispose();
});

test("a reply cut by the output cap (stopReason length) is continued and the parts are joined", async () => {
  const log = [];
  const sdk = mockSdk({
    sessionsLog: log,
    replies: [
      { stop: "length", text: "````ait-chunk\n# Draft\n- part 1" },
      { stop: "stop", text: "\n- part 2\n````" },
    ],
  });
  const a = await createPiAdapter({ cwd: root, sdk, sessionsDir: fs.mkdtempSync(path.join(os.tmpdir(), "ait-pi-sess-")) });
  const { sessionId } = await a.openSession({ systemPrompt: "S", meta: { kind: "chat" } });
  const events = [];
  for await (const ev of a.prompt(sessionId, "go")) events.push(ev);
  assert.equal(log.length, 2, "one continuation prompt is sent");
  const done = events.at(-1);
  assert.equal(done.type, "done");
  assert.equal(done.isError, false);
  assert.equal(done.text, "````ait-chunk\n# Draft\n- part 1\n- part 2\n````", "cut fence is closed by the continuation");
  assert.equal(events.some((e) => e.type === "progress" && e.op === "continue"), true);
  await a.dispose();
});

test("still truncated after the last continuation → LLM_OUTPUT_TRUNCATED; a restarted fence stands alone", async () => {
  const log = [];
  const cut = { stop: "length", text: "````ait-chunk\nhalf" };
  const sdk = mockSdk({ sessionsLog: log, replies: [cut, cut, cut] });
  const a = await createPiAdapter({ cwd: root, sdk, sessionsDir: fs.mkdtempSync(path.join(os.tmpdir(), "ait-pi-sess-")) });
  const { sessionId } = await a.openSession({ systemPrompt: "S", meta: { kind: "chat" } });
  const events = [];
  for await (const ev of a.prompt(sessionId, "go")) events.push(ev);
  assert.equal(log.length, 3, "initial prompt + 2 continuations");
  assert.ok(events.some((e) => e.type === "error" && e.code === "LLM_OUTPUT_TRUNCATED"));
  assert.equal(events.at(-1).type, "done");
  await a.dispose();

  const restarted = mockSdk({
    replies: [
      { stop: "length", text: "````ait-chunk\nhalf" },
      { stop: "stop", text: "````ait-chunk\ncomplete draft\n````" },
    ],
  });
  const b = await createPiAdapter({ cwd: root, sdk: restarted, sessionsDir: fs.mkdtempSync(path.join(os.tmpdir(), "ait-pi-sess-")) });
  const s2 = await b.openSession({ systemPrompt: "S", meta: { kind: "chat" } });
  const out = [];
  for await (const ev of b.prompt(s2.sessionId, "go")) out.push(ev);
  assert.equal(out.at(-1).text, "````ait-chunk\ncomplete draft\n````");
  await b.dispose();
});

test("turn bounds: AIT_TURN_IDLE_MS overrides the default idle deadline (no explicit limits)", async () => {
  const sdk = mockSdk({ hang: true });
  const before = process.env.AIT_TURN_IDLE_MS;
  process.env.AIT_TURN_IDLE_MS = "30";
  try {
    const a = await createPiAdapter({ cwd: root, sdk, sessionsDir: fs.mkdtempSync(path.join(os.tmpdir(), "ait-pi-sess-")) });
    const { sessionId } = await a.openSession({ systemPrompt: "S", meta: { kind: "chat" } });
    const events = [];
    for await (const ev of a.prompt(sessionId, "go")) events.push(ev);
    assert.ok(events.some((e) => e.type === "error" && e.code === "TURN_IDLE_TIMEOUT"));
    assert.equal(a.isTurnActive(sessionId), false);
    await a.dispose();
  } finally {
    if (before === undefined) delete process.env.AIT_TURN_IDLE_MS;
    else process.env.AIT_TURN_IDLE_MS = before;
  }
});

test("reasoning becomes progress heartbeats and keeps a thinking turn alive", async () => {
  const sdk = mockSdk({ toolCalls: 0, think: { count: 12, gapMs: 10 } });
  const a = await createPiAdapter({
    cwd: root,
    sdk,
    sessionsDir: fs.mkdtempSync(path.join(os.tmpdir(), "ait-pi-sess-")),
    // the whole reasoning phase (≈120ms) exceeds the idle deadline on purpose
    limits: { maxToolCalls: 99, idleMs: 40, totalMs: 5000 },
  });
  const { sessionId } = await a.openSession({ systemPrompt: "S", meta: { kind: "chat" } });
  const events = [];
  for await (const ev of a.prompt(sessionId, "go")) events.push(ev);
  const progress = events.filter((e) => e.type === "progress");
  assert.equal(progress.length, 1, "progress heartbeats are throttled");
  assert.equal(progress[0].op, "thinking");
  assert.equal(events.some((e) => e.type === "error" && e.code === "TURN_IDLE_TIMEOUT"), false);
  assert.equal(events.at(-1).type, "done");
  assert.equal(events.at(-1).isError, false);
  await a.dispose();
});

test("session ids resolving outside the sessions dir are unknown", async () => {
  const sdk = mockSdk();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ait-pi-sess-"));
  const a = await createPiAdapter({ cwd: root, sdk, sessionsDir: dir });
  sdk.files.set("evil", "/etc/passwd");
  await assert.rejects(a.getMessages("evil"), (e) => e.code === "SESSION_NOT_FOUND");
  await assert.rejects(a.resumeSession("evil"), (e) => e.code === "SESSION_NOT_FOUND");
  await assert.rejects(a.getMessages("missing"), (e) => e.code === "SESSION_NOT_FOUND");
  const inside = path.join(fs.realpathSync(dir), "ok.jsonl");
  fs.writeFileSync(inside, "");
  sdk.files.set("ok", inside);
  const r = await a.resumeSession("ok", { systemPrompt: "S" });
  assert.equal(r.meta.kind, "discussion");
});

test("entriesToMessages keeps user/assistant text and tool calls", () => {
  const msgs = entriesToMessages([
    { type: "custom", customType: "ait-meta" },
    { type: "message", message: { role: "user", content: [{ type: "text", text: "q" }], timestamp: 0 } },
    { type: "message", message: { role: "toolResult", content: "x" } },
    { type: "message", message: { role: "assistant", content: [], errorMessage: "boom" } },
  ]);
  assert.deepEqual(msgs.map((m) => [m.role, m.text]), [["user", "q"], ["assistant", "⚠ boom"]]);
});
