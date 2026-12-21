/**
 * Project-level LLM config: `<projectRoot>/ait.config.json`.
 *
 *   { "model": "mock" }                          → 内置 mock LLM，直接返回假数据（无凭据、无网络）
 *   { "model": "anthropic/claude-sonnet-4-5" }   → 真实 pi 模型（provider/id，与 --model 同义）
 *   (文件缺失 / 没有 model)                       → 沿用 pi 自己的默认模型
 *
 * Precedence: `--model` / AIT_AGENT_MODEL > ait.config.json > runtime default.
 * The file holds plain data only (no secrets — pi credentials stay in
 * ~/.pi/agent), is read once at startup and never written by the agent.
 *
 * `mock` maps to the deterministic `fake` adapter built into ait-agent: the
 * turn is answered locally, so mock mode needs neither a model nor credentials.
 * Any other value is a real pi model — no silent fallback to mock.
 */
import fs from "node:fs";
import path from "node:path";

export const CONFIG_FILE = "ait.config.json";
export const MOCK_MODEL = "mock";

/** pi's built-in deterministic adapter (ait-agent) that answers without an LLM. */
export const MOCK_ADAPTER = "fake";
/** The runtime this shell runs a real model on. */
export const REAL_ADAPTER = "pi";

export function isMockModel(model) {
  return typeof model === "string" && model.trim().toLowerCase() === MOCK_MODEL;
}

/**
 * Read `<projectRoot>/ait.config.json`. A missing file is the normal case;
 * an unparsable one is reported (never fatal) and treated as absent.
 * @returns {{model: string|null, file: string, error: string|null}}
 */
export function readProjectConfig(projectRoot) {
  const file = path.join(projectRoot, CONFIG_FILE);
  let raw;
  try {
    raw = fs.readFileSync(file, "utf-8");
  } catch {
    return { model: null, file, error: null };
  }
  try {
    const parsed = JSON.parse(raw);
    const model = typeof parsed?.model === "string" && parsed.model.trim() ? parsed.model.trim() : null;
    return { model, file, error: null };
  } catch (err) {
    return { model: null, file, error: `invalid JSON: ${err.message}` };
  }
}

/**
 * Effective model + adapter for one start.
 * @param {{projectRoot: string, flagModel?: string|null, flagAdapter?: string|null,
 *          env?: Record<string, string|undefined>}} opts
 * @returns {{model: string|null, adapter: string|null, mock: boolean,
 *            source: "flag"|"env"|"config"|"default", configFile: string, configError: string|null}}
 */
export function resolveLlmConfig({ projectRoot, flagModel = null, flagAdapter = null, env = process.env }) {
  const config = readProjectConfig(projectRoot);
  const envModel = env.AIT_AGENT_MODEL || null;

  let model = null;
  let source = "default";
  if (flagModel) {
    model = flagModel;
    source = "flag";
  } else if (envModel) {
    model = envModel;
    source = "env";
  } else if (config.model) {
    model = config.model;
    source = "config";
  }

  const mock = isMockModel(model);
  // An explicitly requested adapter always wins; otherwise the model decides
  // (mock → deterministic mock adapter, any real model → this shell's runtime).
  const explicitAdapter = flagAdapter || env.AIT_AGENT_ADAPTER || null;
  const adapter = explicitAdapter ?? (mock ? MOCK_ADAPTER : model ? REAL_ADAPTER : null);

  return { model, adapter, mock, source, configFile: config.file, configError: config.error };
}

/**
 * One-line description for startup logs. `adapter` is the adapter that will
 * actually run (the shell defaults to pi when nothing decided), so the line
 * never claims a model the effective adapter ignores.
 */
export function describeLlmConfig(llm, adapter = llm.adapter ?? REAL_ADAPTER) {
  const origin = llm.source === "config" ? ` · ${path.basename(llm.configFile)}` : "";
  if (adapter === MOCK_ADAPTER) {
    if (llm.mock) return `mock（内置假 LLM，不请求真实模型）${origin}`;
    return `假 LLM（适配器 fake${llm.model ? `，忽略 model ${llm.model}` : ""}）${origin}`;
  }
  // a contradictory explicit --adapter beats the model: say so instead of
  // claiming mock behaviour that will not happen
  if (llm.mock) return `model=mock 但显式适配器 ${adapter}（mock 不生效）${origin}`;
  if (llm.model) return `真实模型 ${llm.model}（适配器 ${adapter}）${origin}`;
  return `适配器 ${adapter} 的默认模型${origin}`;
}
