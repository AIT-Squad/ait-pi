#!/usr/bin/env node
/**
 * ait-pi — the pi-based AIT agent shell. A thin wrapper around the shared
 * ait-agent service (AAP v1): it registers this package's pi adapter module
 * via AIT_AGENT_ADAPTER_MODULES, then delegates to
 * ait-agent/bin/ait-agent.mjs with argv and env untouched — so
 * `--adapter pi` resolves to this package, `--adapter fake` still works.
 *
 * LLM selection (see src/config.mjs):
 *   --model / --adapter (or AIT_AGENT_MODEL / AIT_AGENT_ADAPTER)
 *     > <project>/ait.config.json {"model": …}
 *     > this shell's defaults (adapter pi).
 *   {"model":"mock"} answers every turn with the built-in mock LLM (no model,
 *   no credentials, no network); any other model is requested for real.
 *
 * Usage (identical to ait-agent):
 *   AIT_AGENT_SECRET=<random> node bin/ait-pi.mjs [project-dir]
 *       [--port <n>] [--adapter pi|fake] [--core node|fake] [--model <provider/id>]
 */
import path from "node:path";
import { fileURLToPath } from "node:url";

import { REAL_ADAPTER, describeLlmConfig, resolveLlmConfig } from "../src/config.mjs";

/** Flags that consume the next argv entry (mirrors ait-agent's parser). */
const VALUE_FLAGS = new Set(["--port", "--adapter", "--core", "--model", "--project"]);

/** Only what config resolution needs: the project dir and explicit LLM flags. */
function scanArgv(argv) {
  let projectRoot = process.cwd();
  let adapter = null;
  let model = null;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (VALUE_FLAGS.has(a)) {
      const value = argv[++i];
      if (a === "--project" && value) projectRoot = path.resolve(value);
      else if (a === "--adapter" && value) adapter = String(value);
      else if (a === "--model" && value) model = String(value);
    } else if (!a.startsWith("-")) {
      projectRoot = path.resolve(a);
    }
  }
  return { projectRoot, adapter, model };
}

const { projectRoot, adapter: flagAdapter, model: flagModel } = scanArgv(process.argv.slice(2));
const llm = resolveLlmConfig({ projectRoot, flagModel, flagAdapter });

if (llm.configError) console.error(`[ait-pi] ignoring ${llm.configFile}: ${llm.configError}`);
// this shell's default runtime is pi: an undecided adapter means a real model
if (!flagAdapter && !process.env.AIT_AGENT_ADAPTER) process.env.AIT_AGENT_ADAPTER = llm.adapter ?? REAL_ADAPTER;
if (!flagModel && !process.env.AIT_AGENT_MODEL && llm.model && !llm.mock) process.env.AIT_AGENT_MODEL = llm.model;
console.error(`[ait-pi] LLM: ${describeLlmConfig(llm)}`);

const piAdapterModule = fileURLToPath(new URL("../src/adapters/pi.mjs", import.meta.url));
const prev = process.env.AIT_AGENT_ADAPTER_MODULES;
process.env.AIT_AGENT_ADAPTER_MODULES = prev ? `${prev}${path.delimiter}${piAdapterModule}` : piAdapterModule;

await import("ait-agent/bin/ait-agent.mjs");
