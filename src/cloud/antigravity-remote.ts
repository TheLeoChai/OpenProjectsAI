import { resolveAntigravityCommand } from "../config.js";
import { brief, runCli, type CliRunner } from "./exec.js";
import type { CloudProvider, CloudStarted } from "./types.js";

/**
 * Antigravity Remote Agents (comms-contract.md 2.3, 4.2): `agy --remote-agent -p "<prompt>"`
 * (CLI 1.4.12 or later). Reattaching to a remote conversation with a message is documented only as
 * `agy --remote-agent --conversation=<id>`; that `-p` with it queues a message is UNVERIFIED, so the
 * delivery is marked so. Reports come back through the GitHub relay unless a Remote Agent turns out to honour MCP headers.
 */

export function parseAntigravityOutput(stdout: string): { cloudSessionId: string | null; url: string | null } {
  const id = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/i.exec(stdout)?.[0] ?? null;
  const url = /https:\/\/[^\s"']*(?:antigravity|remote-agent)[^\s"']*/i.exec(stdout)?.[0] ?? null;
  return { cloudSessionId: id, url };
}

export function antigravityRemote(run: CliRunner = runCli, command = resolveAntigravityCommand()): CloudProvider {
  return {
    key: "antigravity",
    accounts: () => ["main"],
    start_cloud: {
      supported: true,
      mechanism: "agy --remote-agent -p <prompt>",
      verified: "unverified",
      run: async (spec) => {
        const r = await run(command, ["--remote-agent", "-p", spec.prompt], { cwd: spec.cwd, timeoutMs: 120_000 });
        const out: CloudStarted = { ok: false, cloudSessionId: null, url: null, detail: brief(r), unavailable: r.notFound };
        if (r.code !== 0 || r.notFound) return out;
        return { ...out, ...parseAntigravityOutput(r.stdout), ok: true };
      },
    },
    cloud_deliver: {
      supported: true,
      mechanism: "agy --remote-agent --conversation=<id> -p <message>",
      verified: "unverified",
      run: async (spec) => {
        const r = await run(command, ["--remote-agent", `--conversation=${spec.cloudSessionId}`, "-p", spec.message], { timeoutMs: 120_000 });
        return { ok: r.code === 0 && !r.notFound, detail: r.code === 0 ? "sent to the remote conversation" : brief(r) };
      },
    },
    callback: "webhook_relay",
    needs: ["agy installed and signed in", "a Remote Agents test session to learn whether MCP headers and egress are honoured"],
  };
}
