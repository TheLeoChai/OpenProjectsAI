import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { defaultConfigPath } from "../remote/callers.js";
import { brief, lastJson, runCli, type CliRunner } from "./exec.js";
import type { CloudProvider, CloudStarted } from "./types.js";

/**
 * Claude Code cloud sessions, for either account (comms-contract.md 2.1, 4.2).
 *
 * Summon: `claude --cloud "<prompt>"` from a checkout. Push a message in: `claude -p "<msg>" --cloud <id>`.
 * FINDING (3 Dec 2026, Claude Code 2.1.335, run for real): `claude --cloud "<prompt>"` refuses to create a
 * session unless stdout is an interactive terminal ("--cloud requires an interactive terminal. Non-interactive
 * runs ... would silently ignore --cloud"), so a daemon cannot summon headlessly the way the contract assumed.
 * The adapter still tries (a terminal-backed host works) and reports that exact reason; `--dry-run` prints the
 * envelope and command for a human to run. Pushing into an existing session with `-p ... --cloud <id>` is a
 * different path and is not blocked by that check (UNVERIFIED: needs a session id).
 *
 * An account is a Claude config directory (`CLAUDE_CONFIG_DIR`); the variable is always set
 * explicitly, because a hub started from a session on the second account inherits that account's
 * directory and would otherwise summon on the wrong one.
 */

const home = () => os.homedir();

/** `~/.claude` is `main`, `~/.claude-example` is `example`: the contract's account ids. */
export function accountIdForDir(dir: string): string {
  const base = path.basename(dir.replace(/[\\/]+$/, ""));
  const m = /^\.claude-?(.*)$/.exec(base);
  return m && m[1] ? m[1] : "main";
}

/** Config directories by account id: the two default locations that exist, plus any `CLAUDE_CONFIG_DIR` a provider entry in config.json sets. */
export function claudeAccountDirs(configPath = defaultConfigPath()): Record<string, string> {
  const dirs: Record<string, string> = { main: path.join(home(), ".claude") };
  const example = path.join(home(), ".claude-example");
  if (fs.existsSync(example)) dirs.example = example;
  try {
    const raw = JSON.parse(fs.readFileSync(configPath, "utf8")) as { providers?: Record<string, { env?: Record<string, string> }> };
    for (const p of Object.values(raw.providers ?? {})) {
      const dir = p?.env?.CLAUDE_CONFIG_DIR;
      if (!dir) continue;
      const resolved = dir.startsWith("~") ? path.join(home(), dir.slice(1)) : dir;
      dirs[accountIdForDir(resolved)] = resolved;
    }
  } catch {
    // No config file, or not JSON: the defaults stand.
  }
  return dirs;
}

export function claudeEnvFor(account: string, configPath?: string): Record<string, string> {
  const dir = claudeAccountDirs(configPath)[account];
  if (!dir) throw new Error(`unknown Claude account "${account}"; known: ${Object.keys(claudeAccountDirs(configPath)).join(", ")}`);
  return { CLAUDE_CONFIG_DIR: dir };
}

/** The session id and URL out of whatever `claude --cloud` printed: JSON when it gave JSON, the URL pattern otherwise. */
export function parseClaudeCloudOutput(stdout: string): { cloudSessionId: string | null; url: string | null } {
  const j = lastJson(stdout);
  const fromJson = (k: string) => (typeof j?.[k] === "string" && j[k] ? (j[k] as string) : null);
  const url = fromJson("url") ?? /https:\/\/claude\.ai\/code\/[A-Za-z0-9_-]+/.exec(stdout)?.[0] ?? null;
  const id =
    fromJson("session_id") ??
    fromJson("sessionId") ??
    (url ? /\/(session_[A-Za-z0-9]+|[A-Za-z0-9_-]+)$/.exec(url)?.[1] ?? null : null) ??
    /\bsession_[A-Za-z0-9]+\b/.exec(stdout)?.[0] ??
    null;
  return { cloudSessionId: id, url };
}

export function claudeCloud(run: CliRunner = runCli, configPath?: string): CloudProvider {
  return {
    key: "claude",
    accounts: () => Object.keys(claudeAccountDirs(configPath)),
    start_cloud: {
      supported: true,
      mechanism: "claude --cloud <prompt> --output-format json",
      // example's 18 Nov test (interactive) and the docs; the headless form was run for real and refused (see above).
      verified: "unverified",
      run: async (spec) => {
        const args = ["--cloud", spec.prompt, "--output-format", "json"];
        if (spec.environmentId) args.push("--environment", spec.environmentId);
        const r = await run("claude", args, { env: claudeEnvFor(spec.account, configPath), cwd: spec.cwd, timeoutMs: 90_000 });
        const needsTty = /requires an interactive terminal/i.test(r.stderr + r.stdout);
        const way = ' (run `claude --cloud "<prompt>"` in a terminal; `node dist/cloud/cli.js summon --dry-run` prints it)';
        const out: CloudStarted = {
          ok: false,
          cloudSessionId: null,
          url: null,
          detail: needsTty ? brief(r) + way : brief(r),
          unavailable: r.notFound || needsTty,
        };
        if (r.code !== 0 || r.notFound) return out;
        const parsed = parseClaudeCloudOutput(r.stdout);
        return { ...out, ...parsed, ok: parsed.cloudSessionId !== null || parsed.url !== null };
      },
    },
    cloud_deliver: {
      supported: true,
      mechanism: "claude -p <message> --cloud <session id>",
      verified: "unverified", // docs and example's 18 Nov test; not run here (needs an existing cloud session id)
      run: async (spec) => {
        const r = await run("claude", ["-p", spec.message, "--cloud", spec.cloudSessionId, "--output-format", "json"], {
          env: claudeEnvFor(spec.account, configPath),
          timeoutMs: 90_000,
        });
        return { ok: r.code === 0 && !r.notFound, detail: r.code === 0 ? "queued into the cloud session" : brief(r) };
      },
    },
    callback: "mcp_over_tunnel",
    needs: [
      "claude auth login on each account",
      "a cloud environment per account with the hub hostname in its allowed domains",
      "environment secrets AGENT_HUB_CF_ID, AGENT_HUB_CF_SECRET, AGENT_HUB_REMOTE_TOKEN",
      "the repository's branch pushed, with the committed .mcp.json from templates/mcp.json",
    ],
  };
}
