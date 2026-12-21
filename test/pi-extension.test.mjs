/**
 * The pi extension's one-shot launch wiring: `pi --ait-web` registers the
 * boolean flag and starts the stack on session_start(reason:"startup").
 * The host API is mocked; the flag=true path points at a missing project so
 * startStack fails fast — the handler must swallow that and keep pi alive.
 */
import assert from "node:assert/strict";
import path from "node:path";
import { test } from "node:test";

const load = () => import("../pi/index.ts");

/** @param {{flags?: Record<string, unknown>}} opts */
function mockApi({ flags = {} } = {}) {
  const state = { flags: [], commands: [], handlers: new Map() };
  return {
    state,
    api: {
      cwd: "/tmp/mock-project",
      registerFlag: (name) => state.flags.push(name),
      getFlag: (name) => flags[name],
      on: (evt, h) => state.handlers.set(evt, h),
      registerCommand: (name) => state.commands.push(name),
    },
  };
}

test("registers the ait-web flags, the command and session_start", async () => {
  const { api, state } = mockApi();
  (await load()).default(api);
  assert.deepEqual(state.flags, ["ait-web", "ait-web-project"]);
  assert.deepEqual(state.commands, ["ait-web"]);
  assert.ok(state.handlers.has("session_start"));
});

test("session_start without the flag is a no-op (no stack, no throw)", async () => {
  const { api, state } = mockApi({ flags: { "ait-web": false } });
  (await load()).default(api);
  const errors = [];
  const orig = console.error;
  console.error = (...a) => errors.push(a.join(" "));
  try {
    await state.handlers.get("session_start")({ reason: "startup" });
  } finally {
    console.error = orig;
  }
  assert.equal(errors.length, 0, "nothing is started and nothing is logged");
});

test("session_start with the flag attempts the stack; failures never crash pi", async () => {
  const { api, state } = mockApi({ flags: { "ait-web": true, "ait-web-project": path.join("definitely", "missing", "dir") } });
  (await load()).default(api);
  const errors = [];
  const orig = console.error;
  console.error = (...a) => errors.push(a.join(" "));
  try {
    await state.handlers.get("session_start")({ reason: "startup" });
  } finally {
    console.error = orig;
  }
  assert.equal(errors.length, 1, "the launch failure is reported exactly once");
  assert.match(errors[0], /自动启动失败/);
});

test("session_start for non-startup reasons (resume) never auto-launches", async () => {
  const { api, state } = mockApi({ flags: { "ait-web": true } });
  (await load()).default(api);
  const errors = [];
  const orig = console.error;
  console.error = (...a) => errors.push(a.join(" "));
  try {
    await state.handlers.get("session_start")({ reason: "resume" });
  } finally {
    console.error = orig;
  }
  assert.equal(errors.length, 0);
});
