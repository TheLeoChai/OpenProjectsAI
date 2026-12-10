import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/**
 * The product is OpenProjects. Its env vars are OPENPROJECTS_* and its state folder is ~/.openprojects.
 * The old names (AGENT_HUB_*, ~/.agent-hub, the MCP server id `agent-hub`) keep working: this module is the
 * one place that knows both. hooks/hub-names.mjs is the same lookup for the standalone hook scripts.
 */
export const ENV_PREFIX = "OPENPROJECTS_";
export const LEGACY_ENV_PREFIX = "AGENT_HUB_";
export const STATE_DIR_NAME = ".openprojects";
export const LEGACY_STATE_DIR_NAME = ".agent-hub";
export const SERVER_NAME = "openprojects";
export const LEGACY_SERVER_NAME = "agent-hub";

/** Both ids the hub's MCP server is known by; an existing `agent-hub` entry is the same hub. */
export const HUB_SERVER_NAMES: readonly string[] = [SERVER_NAME, LEGACY_SERVER_NAME];
export const isHubServerName = (name: string): boolean => HUB_SERVER_NAMES.includes(name);

/**
 * Read a setting by its suffix (`STATE_DIR`): OPENPROJECTS_STATE_DIR first, then AGENT_HUB_STATE_DIR.
 * An empty OPENPROJECTS_ value counts as unset, so it falls through to the old name.
 */
export function envGet(suffix: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
  const next = env[ENV_PREFIX + suffix];
  if (next !== undefined && next !== "") return next;
  return env[LEGACY_ENV_PREFIX + suffix];
}

/**
 * Make the old names mirror the new ones, so every existing `process.env.AGENT_HUB_*` read (here, in the hooks
 * and in child processes) sees OPENPROJECTS_* first and falls back to AGENT_HUB_*. Run at every entry point and
 * again by loadConfig; safe to repeat.
 */
export function normalizeEnv(env: NodeJS.ProcessEnv = process.env): void {
  for (const key of Object.keys(env)) {
    if (!key.startsWith(ENV_PREFIX)) continue;
    const value = env[key];
    if (value === undefined || value === "") continue;
    env[LEGACY_ENV_PREFIX + key.slice(ENV_PREFIX.length)] = value;
  }
}

/**
 * A child process's env entries under both names. The child runs normalizeEnv, and an OPENPROJECTS_* value it
 * inherited from this process would otherwise beat the AGENT_HUB_* one this process just chose for it.
 */
export function withBothNames<T extends Record<string, string>>(env: T): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    if (!key.startsWith(LEGACY_ENV_PREFIX)) {
      out[key] = value;
      continue;
    }
    out[key] = value;
    out[ENV_PREFIX + key.slice(LEGACY_ENV_PREFIX.length)] = value;
  }
  return out;
}

normalizeEnv();

export interface HubDirOptions {
  /** For tests: fails a rename on purpose. */
  rename?: (from: string, to: string) => void;
  /** Where the one-line notices go. */
  log?: (line: string) => void;
}

const isDir = (p: string): boolean => {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
};

const noted = new Set<string>();
const noteOnce = (key: string, log: (line: string) => void, line: string): void => {
  if (noted.has(key)) return;
  noted.add(key);
  log(line);
};

/**
 * The hub's state folder under `home`, read-only: `<home>/.openprojects` when it exists or when neither does, else
 * `<home>/.agent-hub` while that is the only one. Safe to call anywhere; it never moves anything (see migrateHubDir).
 */
export function hubDirIn(home: string): string {
  const next = path.join(home, STATE_DIR_NAME);
  const old = path.join(home, LEGACY_STATE_DIR_NAME);
  return !isDir(next) && isDir(old) ? old : next;
}

/** The hub's state folder for this user (read-only). */
export const hubDir = (): string => hubDirIn(os.homedir());

/**
 * Called once when a hub or the daemon starts: moves `.agent-hub` to `.openprojects` and returns the folder to use.
 * - `.openprojects` exists: it wins, and `.agent-hub` is never touched.
 * - only `.agent-hub` exists: it is renamed (an atomic rename). When that fails (files in use, another device) the old
 *   folder keeps being used and one line says so.
 * - neither exists: `.openprojects`.
 */
export function migrateHubDir(home: string = os.homedir(), opts: HubDirOptions = {}): string {
  const next = path.join(home, STATE_DIR_NAME);
  const old = path.join(home, LEGACY_STATE_DIR_NAME);
  if (isDir(next) || !isDir(old)) return next;
  const log = opts.log ?? ((line: string) => console.error(line));
  try {
    (opts.rename ?? fs.renameSync)(old, next);
    noteOnce(`moved:${home}`, log, `[openprojects] moved ${old} to ${next}`);
    return next;
  } catch (e) {
    noteOnce(`kept:${home}`, log, `[openprojects] could not move ${old} to ${next} (${(e as Error).message}); still using ${old}`);
    return old;
  }
}
