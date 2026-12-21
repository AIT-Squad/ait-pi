#!/usr/bin/env node
/**
 * launcher.mjs — starts / stops the ait-pi (AAP service) + ait-web pair. Pure
 * Node (no pi dependency): used by the pi extension (index.ts) and directly
 * from the command line for development:
 *
 *   node launcher.mjs start [project-dir] [--adapter pi|fake] [--core node|fake]
 *                           [--model <provider/id>] [--web-port <n>] [--web-host <127.0.0.1|0.0.0.0>]
 *                           [--no-open] [--dev]
 *
 * Sequence (start):
 *   1. random 32-byte secret (env only — never argv)
 *   2. spawn ait-pi --port 0 → read its {"ready":true,"port":N,"protocol":"aap/1"} line
 *   3. spawn ait-web --agent-url http://127.0.0.1:N → read its "Console URL:" line
 * Both children run in their own process group and watch AIT_PARENT_PID, so
 * they exit on their own if the launcher (or pi) dies abruptly.
 *
 * stop: web first (stateless), then agent. The agent is sent SIGTERM and
 * given `graceMs`; a CLI write in flight is never killed (ait-core rollback
 * needs a clean exit) unless `force`.
 *
 * start is idempotent per project: a healthy running pair is returned as is.
 *
 * Host-agnostic: nothing here knows about pi. `pi/index.ts` is just one
 * caller (a Claude Code / zed extension would reuse this file as is).
 * Override AIT_AGENT_ENTRY / AIT_WEB_ENTRY to point at other checkouts.
 */
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const AGENT_ENTRY = process.env.AIT_AGENT_ENTRY || path.resolve(HERE, "..", "bin", "ait-pi.mjs");
const WEB_ENTRY = process.env.AIT_WEB_ENTRY || path.resolve(HERE, "..", "..", "ait-web", "bin", "viewer.mjs");
const WEB_DIST = path.resolve(path.dirname(WEB_ENTRY), "..", "web", "dist");
const PROTOCOL = "aap/1";
const LOG_LINES = 200;
const IS_WINDOWS = process.platform === "win32";

/** @type {null | {projectRoot: string, agent: Child, web: Child, url: string, devUrl: string|null, agentPort: number, adapter: any, startedAt: string}} */
let current = null;
/** @type {Promise<any>|null} */
let starting = null;

/** @typedef {{proc: import("node:child_process").ChildProcess, name: string, log: string[], exited: Promise<number|null>}} Child */

/** Node binary for the children (pi may be a compiled binary, not node). */
export function nodeBin() {
  if (process.env.AIT_NODE) return process.env.AIT_NODE;
  return /^node(\.exe)?$/i.test(path.basename(process.execPath)) ? process.execPath : "node";
}

function launch(name, entry, args, env, onLog) {
  const proc = spawn(nodeBin(), [entry, ...args], {
    env: { ...process.env, ...env },
    stdio: ["ignore", "pipe", "pipe"],
    detached: !IS_WINDOWS,
  });
  const log = [];
  const push = (line) => {
    if (!line.trim()) return;
    log.push(line);
    if (log.length > LOG_LINES) log.shift();
    onLog?.(`[${name}] ${line}`);
  };
  for (const stream of [proc.stdout, proc.stderr]) {
    let buf = "";
    stream.setEncoding("utf-8");
    stream.on("data", (c) => {
      buf += c;
      let i;
      while ((i = buf.indexOf("\n")) >= 0) {
        push(buf.slice(0, i));
        buf = buf.slice(i + 1);
      }
    });
  }
  const exited = new Promise((resolve) => {
    proc.on("exit", (code) => resolve(code));
    proc.on("error", (err) => {
      push(`spawn error: ${err.message}`);
      resolve(-1);
    });
  });
  return { proc, name, log, exited };
}

/** Resolve the first stdout line matching `pick`, or reject on exit/timeout. */
function waitFor(child, pick, timeoutMs) {
  return new Promise((resolve, reject) => {
    let buf = "";
    const timer = setTimeout(() => done(new Error(`${child.name} did not become ready within ${timeoutMs / 1000}s`)), timeoutMs);
    const onData = (c) => {
      buf += c;
      for (const line of buf.split("\n")) {
        const v = pick(line);
        if (v) return done(null, v);
      }
    };
    const onExit = (code) => done(new Error(`${child.name} exited (code ${code}) before ready:\n${child.log.slice(-15).join("\n")}`));
    function done(err, v) {
      clearTimeout(timer);
      child.proc.stdout.off("data", onData);
      child.proc.off("exit", onExit);
      err ? reject(err) : resolve(v);
    }
    child.proc.stdout.on("data", onData);
    child.proc.once("exit", onExit);
  });
}

function alive(child) {
  return !!child && child.proc.exitCode === null && child.proc.signalCode === null;
}

function signal(child, sig) {
  try {
    if (!IS_WINDOWS && child.proc.pid) process.kill(-child.proc.pid, sig);
    else child.proc.kill(sig);
  } catch {
    // already gone
  }
}

async function terminate(child, { graceMs, force }) {
  if (!alive(child)) return "exited";
  signal(child, "SIGTERM");
  const res = await Promise.race([child.exited.then(() => "exited"), new Promise((r) => setTimeout(() => r("timeout"), graceMs).unref())]);
  if (res === "exited") return res;
  if (force) {
    signal(child, "SIGKILL");
    await child.exited;
    return "killed";
  }
  return "still-running";
}

/**
 * @param {{projectRoot: string, adapter?: string, core?: string|null, model?: string|null, open?: boolean,
 *          dev?: boolean, webPort?: number|null, webHost?: string|null, piSdk?: string|null, onLog?: (line: string) => void,
 *          readyTimeoutMs?: number}} opts
 */
export async function startStack(opts) {
  if (starting) await starting.catch(() => {});
  const projectRoot = fs.realpathSync(path.resolve(opts.projectRoot));
  if (current && current.projectRoot === projectRoot && alive(current.agent) && alive(current.web)) {
    return { ...describe(current), reused: true };
  }
  if (current) await stopStack({ graceMs: 5_000 });
  starting = doStart({ ...opts, projectRoot });
  try {
    return await starting;
  } finally {
    starting = null;
  }
}

async function doStart({ projectRoot, adapter = null, core = null, model = null, open = true, dev = false, webPort = null, webHost = null, piSdk = null, onLog, readyTimeoutMs = 60_000 }) {
  if (!fs.existsSync(path.join(projectRoot, "project-docs"))) {
    onLog?.(`[launcher] warning: no project-docs/ under ${projectRoot} (run ait init first)`);
  }
  const secret = crypto.randomBytes(32).toString("hex");
  const common = { AIT_AGENT_SECRET: secret, AIT_PARENT_PID: String(process.pid) };

  // adapter/model are only forwarded when the caller asked for them — otherwise
  // bin/ait-pi.mjs resolves them (ait.config.json, then the pi shell defaults).
  const agentArgs = [projectRoot, "--port", "0"];
  if (adapter) agentArgs.push("--adapter", adapter);
  if (core) agentArgs.push("--core", core);
  if (model) agentArgs.push("--model", model);
  const agent = launch("ait-pi", AGENT_ENTRY, agentArgs, { ...common, ...(piSdk ? { AIT_PI_SDK: piSdk } : {}) }, onLog);
  let ready;
  try {
    ready = await waitFor(
      agent,
      (line) => {
        if (!line.startsWith("{")) return null;
        try {
          const j = JSON.parse(line);
          return j.ready ? j : null;
        } catch {
          return null;
        }
      },
      readyTimeoutMs,
    );
  } catch (err) {
    signal(agent, "SIGKILL");
    throw err;
  }
  if (ready.protocol !== PROTOCOL) {
    signal(agent, "SIGTERM");
    throw Object.assign(new Error(`agent speaks ${ready.protocol}, expected ${PROTOCOL}`), { code: "AGENT_PROTOCOL_MISMATCH" });
  }

  const webArgs = ["--agent-url", `http://127.0.0.1:${ready.port}`];
  if (webHost) webArgs.push("--host", String(webHost));
  if (dev) webArgs.push("--port", String(webPort ?? 8787), "--no-open");
  else {
    if (webPort !== null && webPort !== undefined) webArgs.push("--port", String(webPort));
    if (!open) webArgs.push("--no-open");
  }
  const webEnv = { ...common, AIT_WEB_DEV_ORIGIN: dev ? "http://127.0.0.1:5174" : "" };
  const web = launch("ait-web", WEB_ENTRY, webArgs, webEnv, onLog);
  let urls;
  try {
    urls = await waitFor(
      web,
      (line) => {
        const m = line.match(/Console URL: (http:\/\/127\.0\.0\.1:\d+\/\?token=[0-9a-f]+)/);
        return m ? { url: m[1] } : null;
      },
      readyTimeoutMs,
    );
  } catch (err) {
    signal(web, "SIGKILL");
    await terminate(agent, { graceMs: 5_000, force: true });
    throw err;
  }
  const devLine = web.log.find((l) => l.includes("Dev URL:"));
  current = {
    projectRoot,
    agent,
    web,
    url: urls.url,
    devUrl: devLine ? devLine.split("Dev URL:")[1].trim() : null,
    agentPort: ready.port,
    adapter: ready.adapter,
    startedAt: new Date().toISOString(),
  };
  const mine = current;
  // one child dying takes the other down — a half stack is useless
  for (const [a, b] of [[agent, web], [web, agent]]) {
    a.exited.then(() => {
      if (current !== mine) return;
      onLog?.(`[launcher] ${a.name} exited — stopping ${b.name}`);
      current = null;
      void terminate(b, { graceMs: 10_000, force: b === web });
    });
  }
  return { ...describe(current), reused: false };
}

function describe(c) {
  return {
    running: true,
    projectRoot: c.projectRoot,
    url: c.url,
    devUrl: c.devUrl,
    agent: { pid: c.agent.proc.pid, port: c.agentPort, adapter: c.adapter },
    web: { pid: c.web.proc.pid },
    startedAt: c.startedAt,
    distMissing: !fs.existsSync(WEB_DIST),
  };
}

export function stackStatus() {
  if (!current || !alive(current.agent) || !alive(current.web)) return { running: false };
  return { ...describe(current), logs: { agent: current.agent.log.slice(-20), web: current.web.log.slice(-20) } };
}

/** @param {{graceMs?: number, force?: boolean}} [opts] */
export async function stopStack({ graceMs = 15_000, force = false } = {}) {
  if (starting) await starting.catch(() => {});
  const c = current;
  current = null;
  if (!c) return { stopped: false };
  const web = await terminate(c.web, { graceMs: 5_000, force: true });
  const agent = await terminate(c.agent, { graceMs, force });
  return { stopped: true, web, agent };
}

// ── command line ───────────────────────────────────────────────────────────

async function cli(argv) {
  const [cmd, ...rest] = argv;
  if (cmd !== "start") {
    console.error("Usage: node launcher.mjs start [project-dir] [--adapter pi|fake] [--core node|fake] [--model <provider/id>] [--web-port <n>] [--web-host <127.0.0.1|0.0.0.0>] [--no-open] [--dev]");
    process.exit(cmd ? 1 : 0);
  }
  const opts = { projectRoot: process.cwd(), adapter: null, open: true, dev: false, onLog: (l) => console.error(l) };
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    if (a === "--adapter") opts.adapter = rest[++i];
    else if (a === "--core") opts.core = rest[++i];
    else if (a === "--model") opts.model = rest[++i];
    else if (a === "--web-port") opts.webPort = Number(rest[++i]);
    else if (a === "--web-host") opts.webHost = rest[++i];
    else if (a === "--no-open") opts.open = false;
    else if (a === "--dev") opts.dev = true;
    else if (!a.startsWith("-")) opts.projectRoot = a;
    else {
      console.error(`unknown option ${a}`);
      process.exit(1);
    }
  }
  try {
    const s = await startStack(opts);
    console.log(`\n  AIT console: ${s.url}`);
    if (s.devUrl) console.log(`  Dev URL:     ${s.devUrl}   (run: npm --prefix ait-web run dev:web)`);
    console.log(`  agent:       127.0.0.1:${s.agent.port} · adapter ${s.agent.adapter?.id}${s.agent.adapter?.ok ? "" : ` (degraded: ${s.agent.adapter?.reason ?? "?"})`}`);
    if (s.distMissing) console.log("  ⚠ ait-web/web/dist missing — run: npm --prefix ait-web run install:all && npm --prefix ait-web run build");
    console.log("  Ctrl+C to stop\n");
  } catch (err) {
    console.error(`[launcher] start failed: ${err.message}`);
    process.exit(1);
  }
  let stopping = false;
  const onSignal = async () => {
    if (stopping) process.exit(130);
    stopping = true;
    const r = await stopStack();
    if (r.agent === "still-running") console.error("[launcher] ait-pi is still finishing a write; it will exit by itself");
    process.exit(0);
  };
  process.on("SIGINT", () => void onSignal());
  process.on("SIGTERM", () => void onSignal());
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  void cli(process.argv.slice(2));
}
