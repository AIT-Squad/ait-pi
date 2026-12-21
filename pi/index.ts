/**
 * pi extension entry (lives inside ait-pi): `/ait-web start|stop|status`
 * launches the AIT console stack (ait-pi, the pi shell of the shared
 * ait-agent service, + ait-web) for the current project.
 *
 *   /ait-web start [--adapter pi|fake] [--model <provider/id|mock>] [--core node|fake] [--no-open] [--dev] [--project <dir>]
 *   /ait-web stop [--force]
 *   /ait-web status
 *
 * One-shot launch: `pi --ait-web [--ait-web-project <dir>]` — the boolean
 * flag starts the whole stack on session_start(reason:"startup") and the
 * browser opens the console; both processes die with the pi session.
 *
 * The agent is started with the model of the current pi session (same
 * ~/.pi/agent credentials). Its own pi sessions are created with extension
 * discovery OFF, so this extension is never loaded recursively.
 * Nothing is started from the factory (pi loads extensions without a
 * session in some modes); everything is released on session_shutdown.
 */
import { fileURLToPath } from "node:url";
import path from "node:path";

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

import { resolveLlmConfig } from "../src/config.mjs";
import { stackStatus, startStack, stopStack } from "./launcher.mjs";

/**
 * Where pi's own SDK lives, so the ait-pi adapter loads the very same version.
 *
 * This extension code follows the HOST's pi version. It is unrelated to the
 * pinned `@earendil-works/pi-coding-agent` in this package's
 * optionalDependencies, which exists for src/adapters/pi.mjs (the agent
 * *calling* the SDK). Do not collapse the two: host upgrades must not force
 * an ait-pi upgrade, and vice versa.
 */
function piSdkPath(): string | null {
  try {
    const resolve = (import.meta as unknown as { resolve?: (s: string) => string }).resolve;
    const url = resolve?.("@earendil-works/pi-coding-agent");
    if (url) return url.startsWith("file:") ? fileURLToPath(url) : url;
  } catch {
    // fall through: the pi adapter searches the usual global locations
  }
  return null;
}

function parseArgs(raw: string | undefined) {
  const tokens = (raw ?? "").trim().split(/\s+/).filter(Boolean);
  const [sub = "start", ...rest] = tokens;
  const flags: Record<string, string | true> = {};
  for (let i = 0; i < rest.length; i++) {
    const t = rest[i];
    if (!t.startsWith("--")) continue;
    const next = rest[i + 1];
    if (next !== undefined && !next.startsWith("--")) {
      flags[t] = next;
      i++;
    } else {
      flags[t] = true;
    }
  }
  return { sub, flags };
}

export default function (pi: ExtensionAPI) {
  // one-shot launch flags: pi --ait-web [--ait-web-project <dir>]
  pi.registerFlag("ait-web", {
    type: "boolean",
    description: "启动时拉起 AIT 控制台（ait-agent + ait-web 并打开浏览器；pi 退出时一并停止）",
  });
  pi.registerFlag("ait-web-project", {
    type: "string",
    description: "--ait-web 的项目目录（默认当前目录）",
  });

  pi.on("session_start", async (event) => {
    if (event.reason !== "startup") return;
    if (pi.getFlag("ait-web") !== true) return;
    const projectFlag = pi.getFlag("ait-web-project");
    const projectRoot = typeof projectFlag === "string" && projectFlag ? path.resolve(projectFlag) : process.cwd();
    try {
      // ait.config.json decides mock vs a real model (undefined → shell default)
      const llm = resolveLlmConfig({ projectRoot });
      const s = await startStack({
        projectRoot,
        adapter: llm.adapter ?? undefined,
        core: null,
        model: llm.model,
        open: true,
        dev: false,
        piSdk: piSdkPath(),
      });
      console.log(`[ait-web] ${s.reused ? "已在运行" : "已启动"}：${s.url}`);
    } catch (err) {
      console.error(`[ait-web] 自动启动失败（可用 /ait-web start 重试）：${(err as Error).message}`);
    }
  });

  pi.registerCommand("ait-web", {
    description: "AIT 控制台：/ait-web start|stop|status（拉起 ait-agent + ait-web）",
    handler: async (args, ctx) => {
      const { sub, flags } = parseArgs(args);
      const notify = (msg: string, type: "info" | "warning" | "error" = "info") => ctx.ui.notify(msg, type);

      if (sub === "status") {
        const s = stackStatus() as Record<string, any>;
        if (!s.running) return notify("AIT 控制台未运行（/ait-web start 启动）");
        return notify(
          `AIT 控制台运行中\n项目：${s.projectRoot}\n控制台：${s.url}\nagent：127.0.0.1:${s.agent.port} · ${s.agent.adapter?.id}${s.agent.adapter?.ok ? "" : "（降级）"}`,
        );
      }

      if (sub === "stop") {
        const r = await stopStack({ force: flags["--force"] === true });
        if (!r.stopped) return notify("AIT 控制台未运行");
        return notify(
          r.agent === "still-running" ? "ait-web 已停止；ait-agent 仍在完成写操作，结束后自动退出" : "AIT 控制台已停止",
          r.agent === "still-running" ? "warning" : "info",
        );
      }

      if (sub !== "start") return notify(`未知子命令 ${sub}（start|stop|status）`, "error");

      const projectRoot = typeof flags["--project"] === "string" ? path.resolve(ctx.cwd, flags["--project"] as string) : ctx.cwd;
      // explicit flags > ait.config.json > the model of this pi session
      const llm = resolveLlmConfig({
        projectRoot,
        flagModel: typeof flags["--model"] === "string" ? (flags["--model"] as string) : null,
        flagAdapter: typeof flags["--adapter"] === "string" ? (flags["--adapter"] as string) : null,
      });
      const model = llm.model ?? (ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : null);
      notify(`正在启动 AIT 控制台（${projectRoot}）…`);
      try {
        const s = await startStack({
          projectRoot,
          adapter: llm.adapter ?? "pi",
          core: typeof flags["--core"] === "string" ? (flags["--core"] as string) : null,
          model,
          open: flags["--no-open"] !== true,
          dev: flags["--dev"] === true,
          piSdk: piSdkPath(),
        });
        const lines = [
          s.reused ? "AIT 控制台已在运行" : "AIT 控制台已启动",
          `控制台：${s.url}`,
          ...(s.devUrl ? [`Dev URL：${s.devUrl}`] : []),
          `agent：${s.agent.adapter?.id ?? "?"}${s.agent.adapter?.ok ? "" : `（降级：${s.agent.adapter?.reason ?? "?"}）`}`,
          ...(s.distMissing ? ["⚠ ait-web/web/dist 缺失：先执行 npm --prefix ait-web run install:all && npm --prefix ait-web run build"] : []),
        ];
        notify(lines.join("\n"), s.agent.adapter?.ok && !s.distMissing ? "info" : "warning");
      } catch (err) {
        notify(`AIT 控制台启动失败：${(err as Error).message}`, "error");
      }
    },
  });

  pi.on("session_shutdown", async () => {
    await stopStack({ graceMs: 5_000 }).catch(() => undefined);
  });
}
