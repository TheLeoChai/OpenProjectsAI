import fs from "node:fs";
import { defaultConfigPath } from "../remote/callers.js";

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
