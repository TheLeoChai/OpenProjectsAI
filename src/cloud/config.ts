import fs from "node:fs";
import { defaultConfigPath } from "../remote/callers.js";

/**
 * Per provider settings for cloud lanes, from `~/.openprojects/config.json` (an environment variable wins):
 *
 *     { "cloud": {
 *         "claude":      { "environment_id": "ccpool_..." },
 *         "antigravity": { "project": "<remote project id or name>" } } }
 *
 * Both are optional.
 */
export interface CloudSettings {
  /** The key and variable that set each value, for error messages. */
  claudeEnvironmentId?: string;
  antigravityProject?: string;
}

export function loadCloudSettings(configPath = defaultConfigPath(), env: NodeJS.ProcessEnv = process.env): CloudSettings {
  let cloud: Record<string, Record<string, unknown> | undefined> = {};
  try {
    cloud = (JSON.parse(fs.readFileSync(configPath, "utf8")) as { cloud?: typeof cloud }).cloud ?? {};
  } catch {
    // No config file, or not JSON: only the environment variables apply.
  }
  const str = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : undefined);
  return {
    claudeEnvironmentId: str(env.AGENT_HUB_CLAUDE_CLOUD_ENV) ?? str(cloud.claude?.environment_id),
    antigravityProject: str(env.AGENT_HUB_ANTIGRAVITY_PROJECT) ?? str(cloud.antigravity?.project),
  };
}

/** The setting that fills `environmentId` for a provider, if one is configured. */
export function configuredEnvironment(provider: string, settings: CloudSettings): string | undefined {
  if (provider === "claude") return settings.claudeEnvironmentId;
  if (provider === "antigravity") return settings.antigravityProject;
  return undefined;
}
