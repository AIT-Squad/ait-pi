/**
 * Project LLM config: ait.config.json → model/adapter resolution.
 * mock must never touch a real model; a real model must never silently fall
 * back to mock; explicit flags/env always win over the file.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { CONFIG_FILE, describeLlmConfig, isMockModel, readProjectConfig, resolveLlmConfig } from "../src/config.mjs";

function project(config) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ait-pi-cfg-")));
  if (config !== undefined) fs.writeFileSync(path.join(dir, CONFIG_FILE), typeof config === "string" ? config : JSON.stringify(config));
  return dir;
}

test("readProjectConfig: missing file / model / broken JSON", () => {
  assert.deepEqual(readProjectConfig(project()).model, null);

  const valid = readProjectConfig(project({ model: "  mock  " }));
  assert.equal(valid.model, "mock");
  assert.equal(valid.error, null);

  const noModel = readProjectConfig(project({ other: 1 }));
  assert.equal(noModel.model, null);

  const broken = readProjectConfig(project("{ nope"));
  assert.equal(broken.model, null);
  assert.match(broken.error, /invalid JSON/);
});

test("isMockModel: case/space insensitive, nothing else", () => {
  for (const v of ["mock", " MOCK ", "Mock"]) assert.equal(isMockModel(v), true, v);
  for (const v of ["mocks", "anthropic/mock", "", null, undefined, 1]) assert.equal(isMockModel(v), false, String(v));
});

test("mock config → deterministic fake adapter, no real model", () => {
  const llm = resolveLlmConfig({ projectRoot: project({ model: "mock" }), env: {} });
  assert.deepEqual([llm.model, llm.adapter, llm.mock, llm.source], ["mock", "fake", true, "config"]);
  assert.match(describeLlmConfig(llm), /mock/);
});

test("a real model config → the pi runtime", () => {
  const llm = resolveLlmConfig({ projectRoot: project({ model: "anthropic/claude-sonnet-4-5" }), env: {} });
  assert.deepEqual([llm.model, llm.adapter, llm.mock, llm.source], ["anthropic/claude-sonnet-4-5", "pi", false, "config"]);
});

test("no config → no model, no adapter (runtime default)", () => {
  const llm = resolveLlmConfig({ projectRoot: project(), env: {} });
  assert.deepEqual([llm.model, llm.adapter, llm.source], [null, null, "default"]);
  assert.match(describeLlmConfig(llm), /pi/, "the shell's default runtime is reported truthfully");
});

test("--model / AIT_AGENT_MODEL beat the file", () => {
  const root = project({ model: "anthropic/claude-sonnet-4-5" });
  assert.deepEqual(
    [resolveLlmConfig({ projectRoot: root, flagModel: "mock", env: {} }).mock, resolveLlmConfig({ projectRoot: root, flagModel: "mock", env: {} }).source],
    [true, "flag"],
  );
  const viaEnv = resolveLlmConfig({ projectRoot: root, env: { AIT_AGENT_MODEL: "mock" } });
  assert.deepEqual([viaEnv.mock, viaEnv.source], [true, "env"]);

  // mock in the file loses to a real model asked for explicitly
  const real = resolveLlmConfig({ projectRoot: project({ model: "mock" }), flagModel: "openai/gpt-5" });
  assert.deepEqual([real.model, real.adapter, real.mock], ["openai/gpt-5", "pi", false]);
});

test("an explicitly requested adapter wins over the model mapping", () => {
  const llm = resolveLlmConfig({ projectRoot: project({ model: "mock" }), flagAdapter: "pi" });
  assert.deepEqual([llm.adapter, llm.mock], ["pi", true]);
  assert.match(describeLlmConfig(llm), /不生效/, "a contradictory --adapter is reported, not hidden");

  const viaEnv = resolveLlmConfig({ projectRoot: project({ model: "mock" }), env: { AIT_AGENT_ADAPTER: "nope" } });
  assert.equal(viaEnv.adapter, "nope");
});
