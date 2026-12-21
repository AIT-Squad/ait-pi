/**
 * launcher: real ait-agent (fake adapter, fake ait) + real ait-web viewer.
 * start → handshake → console URL reachable through the forwarder →
 * idempotent restart → stop reaps both process groups.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";

import { stackStatus, startStack, stopStack } from "../pi/launcher.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const project = fs.mkdtempSync(path.join(os.tmpdir(), "ait-agent-proj-"));
fs.mkdirSync(path.join(project, "project-docs"));
process.env.AIT_AGENT_AUDIT_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "ait-agent-audit-"));

const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

after(async () => {
  await stopStack({ force: true });
});

test("start → console reachable → idempotent → stop", async () => {
  const s = await startStack({ projectRoot: project, adapter: "fake", core: "fake", open: false });
  assert.equal(s.reused, false);
  assert.equal(s.agent.adapter.id, "fake");
  const m = s.url.match(/^(http:\/\/127\.0\.0\.1:\d+)\/\?token=([0-9a-f]+)$/);
  assert.ok(m, s.url);
  const [, base, token] = m;

  const boot = await (await fetch(`${base}/api/boot`, { headers: { "x-ait-token": token } })).json();
  assert.equal(boot.ok, true);
  assert.equal(boot.devVersion, "v1");
  assert.equal(boot.projectRoot, fs.realpathSync(project));

  // the agent itself is not reachable without the launcher's secret
  const direct = await fetch(`http://127.0.0.1:${s.agent.port}/aap/v1/health`);
  assert.equal(direct.status, 403);

  const again = await startStack({ projectRoot: project, adapter: "fake", core: "fake", open: false });
  assert.equal(again.reused, true);
  assert.equal(again.url, s.url);
  assert.equal(stackStatus().running, true);

  const r = await stopStack();
  assert.deepEqual([r.stopped, r.web, r.agent], [true, "exited", "exited"]);
  assert.equal(alive(s.agent.pid), false);
  assert.equal(alive(s.web.pid), false);
  assert.equal(stackStatus().running, false);
  assert.equal((await stopStack()).stopped, false);
});

test("ait.config.json model=mock answers a chat turn with mock data (no model, no credentials)", async () => {
  const proj = fs.mkdtempSync(path.join(os.tmpdir(), "ait-agent-mock-"));
  fs.mkdirSync(path.join(proj, "project-docs"));
  fs.writeFileSync(path.join(proj, "ait.config.json"), JSON.stringify({ model: "mock" }));

  const s = await startStack({ projectRoot: proj, core: "fake", open: false });
  assert.deepEqual([s.agent.adapter.id, s.agent.adapter.ok], ["fake", true]);

  const [, base, token] = s.url.match(/^(http:\/\/127\.0\.0\.1:\d+)\/\?token=([0-9a-f]+)$/);
  const headers = { "x-ait-token": token, "content-type": "application/json" };
  const created = await (await fetch(`${base}/api/chat/sessions`, { method: "POST", headers, body: "{}" })).json();
  assert.equal(created.ok, true, JSON.stringify(created));
  assert.equal(created.provider, "fake");

  const accepted = await (
    await fetch(`${base}/api/chat/sessions/${created.sessionId}/messages`, { method: "POST", headers, body: JSON.stringify({ text: "hello mock" }) })
  ).json();
  assert.equal(accepted.ok, true, JSON.stringify(accepted));

  const t0 = Date.now();
  let events = [];
  while (Date.now() - t0 < 10_000) {
    const j = await (await fetch(`${base}/api/chat/sessions/${created.sessionId}/messages?afterSeq=${accepted.seq}`, { headers })).json();
    events = j.events ?? [];
    if (events.some((e) => e.type === "done")) break;
    await new Promise((r) => setTimeout(r, 25));
  }
  const done = events.find((e) => e.type === "done");
  assert.ok(done, `turn did not finish: ${events.map((e) => e.type).join(",")}`);
  assert.match(events.filter((e) => e.type === "text_delta").map((e) => e.text).join(""), /hello mock/);

  await stopStack();
  assert.equal(stackStatus().running, false);
});

test("an unusable adapter degrades the chat instead of failing the stack", async () => {
  const s = await startStack({ projectRoot: project, adapter: "nope", core: "fake", open: false, readyTimeoutMs: 15_000 });
  assert.equal(s.agent.adapter.ok, false);
  assert.match(s.agent.adapter.reason, /unknown adapter/);
  await stopStack();
  assert.equal(stackStatus().running, false);
});

test("a missing project directory rejects and leaves nothing running", async () => {
  const bad = fs.mkdtempSync(path.join(os.tmpdir(), "ait-agent-missing-"));
  await assert.rejects(startStack({ projectRoot: path.join(bad, "nope"), adapter: "fake", open: false }), /ENOENT|no such file/);
  assert.equal(stackStatus().running, false);
});
