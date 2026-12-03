import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { resolveAntigravityCommand } from "../config.js";
import { brief, lastJson, runCli, type CliRunner } from "./exec.js";
import type { CloudProvider, CloudStarted } from "./types.js";

/**
 * Antigravity Remote Agents (comms-contract.md 2.3, 4.2). From `agy --help` on agy 1.5.22 (read on this machine,
 * 3 Dec 2026): `--remote-agent` "Run this session's conversations using remote agents; --project then names a remote
 * project by ID or name, otherwise they open in this machine's default remote project", `--print`/`-p` "Run a single
 * prompt non-interactively and print the response", `--output-format text|json|stream-json`, `--conversation <id>`
 * (`--resume` and `-r` are aliases). So a headless summon is `agy --remote-agent [--project <p>] --output-format json
 * -p "<prompt>"`, and a message into a remote conversation is the same with `--conversation=<id>`.
 *
 * LIVE TEST BLOCKED: `agy` is installed but not signed in on this machine (`agy usage`: "Please sign in"), so what
 * the JSON carries, and whether a remote `-p` run returns before the remote agent finishes, are UNVERIFIED. The
 * parser looks for a conversation id under the likely keys and falls back to any UUID in the output, and a
 * successful exit with no id is reported as such rather than guessed at. Reports come back through the GitHub relay
 * unless a Remote Agent turns out to honour MCP headers.
 */

/** `agy` on PATH, else where the installer puts it on Windows (`%LOCALAPPDATA%\agy\bin`), which a fresh shell may not list yet. */
export function agyCommand(): string {
  const onPath = resolveAntigravityCommand();
  if (path.isAbsolute(onPath) && fs.existsSync(onPath)) return onPath;
  const local = process.env.LOCALAPPDATA ?? path.join(os.homedir(), "AppData", "Local");
  const installed = path.join(local, "agy", "bin", process.platform === "win32" ? "agy.exe" : "agy");
  return fs.existsSync(installed) ? installed : onPath;
}

export function parseAntigravityOutput(stdout: string): { cloudSessionId: string | null; url: string | null } {
  const j = lastJson(stdout);
  const key = ["conversation_id", "conversationId", "conversation", "session_id", "sessionId", "id"].find((k) => typeof j?.[k] === "string" && j[k]);
  const fromJson = key ? (j![key] as string) : null;
  const id = fromJson ?? /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/i.exec(stdout)?.[0] ?? null;
  const url = (typeof j?.url === "string" && j.url) || /https:\/\/[^\s"']*(?:antigravity|remote-agent)[^\s"']*/i.exec(stdout)?.[0] || null;
  return { cloudSessionId: id, url };
}

const NOT_SIGNED_IN = /sign in|signed in|log ?in|authenticat/i;

export function antigravityRemote(run: CliRunner = runCli, command: string | (() => string) = agyCommand): CloudProvider {
  const cmd = () => (typeof command === "function" ? command() : command);
  return {
    key: "antigravity",
    accounts: () => ["main"],
    start_cloud: {
      supported: true,
      mechanism: "agy --remote-agent [--project <p>] --output-format json -p <prompt>",
      verified: "unverified",
      run: async (spec) => {
        // `environmentId` carries the remote project id or name here (agy has no environment concept).
        const args = ["--remote-agent", ...(spec.environmentId ? ["--project", spec.environmentId] : []), "--output-format", "json", "-p", spec.prompt];
        const r = await run(cmd(), args, { cwd: spec.cwd, timeoutMs: 180_000 });
        const signedOut = NOT_SIGNED_IN.test(r.stderr + r.stdout) && r.code !== 0;
        const out: CloudStarted = {
          ok: false,
          cloudSessionId: null,
          url: null,
          detail: signedOut ? `agy is not signed in: run agy once without arguments and sign in (${brief(r, 120)})` : brief(r),
          unavailable: r.notFound || signedOut,
        };
        if (r.code !== 0 || r.notFound) return out;
        return { ...out, ...parseAntigravityOutput(r.stdout), ok: true };
      },
    },
    cloud_deliver: {
      supported: true,
      mechanism: "agy --remote-agent --conversation=<id> --output-format json -p <message>",
      verified: "unverified",
      run: async (spec) => {
        const r = await run(cmd(), ["--remote-agent", `--conversation=${spec.cloudSessionId}`, "--output-format", "json", "-p", spec.message], { timeoutMs: 180_000 });
        return { ok: r.code === 0 && !r.notFound, detail: r.code === 0 ? "sent to the remote conversation" : brief(r) };
      },
    },
    callback: "webhook_relay",
    needs: ["agy installed and signed in (launch agy once and sign in)", "a Remote Agents test session to learn whether MCP headers and egress are honoured"],
  };
}
