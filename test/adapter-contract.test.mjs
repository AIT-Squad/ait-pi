/**
 * LlmAdapter contract for the pi adapter: the SAME suite ait-agent runs
 * against its fake (ait-agent/test/helpers/adapter-suite.mjs), executed here
 * against the real pi adapter on a mocked SDK (no LLM calls, no pi install).
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { runAdapterContractSuite } from "ait-agent/test/helpers/adapter-suite.mjs";

import { createPiAdapter } from "../src/adapters/pi.mjs";

/** a minimal pi SDK mock speaking exactly the surface createPiAdapter uses */
function mockPiSdk() {
  const files = new Map(); // id → path
  class SM {
    constructor(id) {
      this.id = id;
      this.entries = [];
    }
    static create(_cwd, dir) {
      const sm = new SM(`pi-${files.size + 1}`);
      const file = path.join(dir, `${sm.id}.jsonl`);
      files.set(sm.id, file);
      return sm;
    }
    static inMemory() {
      return new SM("mem");
    }
    static open(file) {
      const sm = new SM(path.basename(file, ".jsonl"));
      sm.entries = [{ type: "custom", customType: "ait-meta", data: { kind: "chat" } }];
      files.set(sm.id, file);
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
        sessionManager.entries.push({ type: "message", message: { role: "user", content: text, timestamp: 1 } });
        emit({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "he" } });
        if (text === "slow") await new Promise((r) => setTimeout(r, 200));
        if (abortedFlag) {
          // the real SDK records the partial turn with stopReason "aborted"
          const abortedMsg = { role: "assistant", content: [{ type: "text", text: "he" }], stopReason: "aborted", timestamp: 2 };
          session.messages.push(abortedMsg);
          sessionManager.entries.push({ type: "message", message: abortedMsg });
          return;
        }
        emit({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "llo" } });
        const msg = { role: "assistant", content: [{ type: "text", text: "hello" }], stopReason: "stop", timestamp: 3 };
        session.messages.push(msg);
        sessionManager.entries.push({ type: "message", message: msg });
      },
      getLastAssistantText: () => session.messages.at(-1)?.content.at(-1)?.text,
      async abort() {
        abortedFlag = true;
      },
      dispose() {},
      setSessionName() {},
    };
    return { session };
  }
  return { createAgentSession, SessionManager: SM, DefaultResourceLoader: Loader, getAgentDir: () => process.cwd(), files };
}

runAdapterContractSuite([
  {
    id: "pi(mock)",
    make: async () => {
      const sessionsDir = fs.mkdtempSync(path.join(os.tmpdir(), "ait-pi-contract-"));
      const adapter = await createPiAdapter({ cwd: process.cwd(), sdk: mockPiSdk(), sessionsDir });
      return { adapter, sessionsDir };
    },
  },
]);
