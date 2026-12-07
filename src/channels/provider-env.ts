import fs from "node:fs";
import { defaultConfigPath } from "../remote/callers.js";

/**
 * The `env` the hub's config gives a session's provider (`providers.codex-b.env`, `providers.agy-b.env`), so a channel
 * that resumes or wakes the session runs it in the home it was started in: a second account's CODEX_HOME, its
 * CLAUDE_CONFIG_DIR, or the USERPROFILE/HOME whose `.gemini` holds an agy account (audit round 16 O3, round 17). Only
 * string values; nothing for a session without a provider, or a config that cannot be read.
 */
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
