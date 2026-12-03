import fs from "node:fs";
import { defaultConfigPath } from "../remote/callers.js";

/**
 * Per provider settings for cloud lanes, from `~/.agent-hub/config.json` (an environment variable wins):
 *
 *     { "cloud": {
 *         "codex":       { "environment_id": "<Codex Cloud environment id>" },
 *         "claude":      { "environment_id": "ccpool_..." },
 *         "antigravity": { "project": "<remote project id or name>" } } }
 *
 * Only the Codex id is required for that provider to work at all; the other two are optional.
 */
export interface CloudSettings {
  /** The key and variable that set each value, for error messages. */
  codexEnvironmentId?: string;
  claudeEnvironmentId?: string;
  antigravityProject?: string;
}

export const CODEX_ENV_KEY = "cloud.codex.environment_id";
export const CODEX_ENV_VAR = "AGENT_HUB_CODEX_CLOUD_ENV";

export function loadCloudSettings(configPath = defaultConfigPath(), env: NodeJS.ProcessEnv = process.env): CloudSettings {
  let cloud: Record<string, Record<string, unknown> | undefined> = {};
  try {
    cloud = (JSON.parse(fs.readFileSync(configPath, "utf8")) as { cloud?: typeof cloud }).cloud ?? {};
  } catch {
    // No config file, or not JSON: only the environment variables apply.
  }
  const str = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : undefined);
  return {
    codexEnvironmentId: str(env[CODEX_ENV_VAR]) ?? str(cloud.codex?.environment_id),
    claudeEnvironmentId: str(env.AGENT_HUB_CLAUDE_CLOUD_ENV) ?? str(cloud.claude?.environment_id),
    antigravityProject: str(env.AGENT_HUB_ANTIGRAVITY_PROJECT) ?? str(cloud.antigravity?.project),
  };
}

/** The setting that fills `environmentId` for a provider, if one is configured. */
export function configuredEnvironment(provider: string, settings: CloudSettings): string | undefined {
  if (provider === "codex") return settings.codexEnvironmentId;
  if (provider === "claude") return settings.claudeEnvironmentId;
  if (provider === "antigravity") return settings.antigravityProject;
  return undefined;
}

/**
 * The error for a Codex summon with no environment id: what is missing, where it goes, how to get one. It names the
 * config file actually read (`AGENT_HUB_CONFIG` when set), or the id would be written to a file nobody reads.
 */
export function codexEnvMissing(configPath = defaultConfigPath()): string {
  return (
    `Codex Cloud needs an environment id and none is configured. Set "${CODEX_ENV_KEY}" in ${configPath} ` +
    `(for example {"cloud":{"codex":{"environment_id":"<id>"}}}), or set ${CODEX_ENV_VAR}, or pass --env <id>. ` +
    "Create the environment at https://chatgpt.com/codex/settings/environments and read its id with `codex cloud list --json` " +
    "(see docs/cloudflare-setup.md, \"Codex: creating the environment id\")."
  );
}
