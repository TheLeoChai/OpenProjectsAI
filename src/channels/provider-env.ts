import fs from "node:fs";
import { defaultConfigPath } from "../remote/callers.js";

/**
 * The daemon's environment for a vendor process it starts to resume or reach a session (`claude --bg`, `codex exec
 * resume`, `agy --conversation`), without the hub's own `OPENPROJECTS_*` settings (audit round 20, R20-3). Those name this
 * daemon's port, token file, database, config and state dir. `claude --bg` starts Claude's background daemon when none
 * runs for the profile, and that daemon hosts every later `--bg` session of the profile, the person's own included, so
 * its profile agent-hub (and hooks) would start against this daemon's state, or a test hub's that is long gone. What a
 * resumed session needs from the hub is passed explicitly: its uplink in `--mcp-config`, the agy marker below.
 */
export function vendorEnv(base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...base };
  for (const k of Object.keys(env)) if (/^(?:AGENT_HUB|OPENPROJECTS)_/i.test(k)) delete env[k];
  return env;
}

/**
 * The `env` the hub's config gives a session's provider (`providers.codex-b.env`, `providers.agy-b.env`), so a channel
 * that resumes or wakes the session runs it in the home it was started in: a second account's CODEX_HOME, its
 * CLAUDE_CONFIG_DIR, or the USERPROFILE/HOME whose `.gemini` holds an agy account (audit round 16 O3, round 17). Only
 * string values; nothing for a session without a provider, or a config that cannot be read.
 */
/**
 * The provider env for a session the hub started (registered as `acp-<vendor>`), else nothing. A session a CLI hook
 * registered names a plain provider (`claude`, `codex`) that need not be the hub's provider of that name: it runs in
 * the home it recorded itself, so a hub's `providers.claude.env.CLAUDE_CONFIG_DIR` must not move the person's own
 * main-account session.
 */
export function hubSessionEnv(session: { cli_type?: string | null; provider?: string | null } | null | undefined): Record<string, string> {
  return session && /^acp-/i.test(session.cli_type ?? "") ? providerEnv(session.provider) : {};
}

export function providerEnv(provider: string | null | undefined): Record<string, string> {
  if (!provider) return {};
  try {
    const cfg = JSON.parse(fs.readFileSync(defaultConfigPath(), "utf8")) as { providers?: Record<string, { env?: Record<string, unknown> }> };
    const env = cfg.providers?.[provider]?.env ?? {};
    return Object.fromEntries(Object.entries(env).filter((e): e is [string, string] => typeof e[1] === "string" && e[1] !== ""));
  } catch {
    return {};
  }
}
