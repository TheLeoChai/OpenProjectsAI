import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/**
 * DeepSeek Harness (dsh) helpers. dsh records the cwd string a session was created with and refuses `dsh headless
 * --session-id <id>` unless the string given later is identical (`C:/x` against `C:\x` fails with "was recorded in ...").
 * So the hub writes one form of a folder: absolute, the platform's separators, a capital drive letter, no trailing
 * separator.
 */
export function normalizeDshCwd(cwd: string, platform: NodeJS.Platform = process.platform): string {
  const p = platform === "win32" ? path.win32 : path.posix;
  const abs = p.resolve(cwd);
  const noTrail = abs.length > p.parse(abs).root.length ? abs.replace(/[\\/]+$/, "") : abs;
  return platform === "win32" ? noTrail.replace(/^[a-z]:/, (d) => d.toUpperCase()) : noTrail;
}

/** The same folder, however it is written. */
export function sameFolder(a: string, b: string, platform: NodeJS.Platform = process.platform): boolean {
  const x = normalizeDshCwd(a, platform);
  const y = normalizeDshCwd(b, platform);
  return platform === "win32" ? x.toLowerCase() === y.toLowerCase() : x === y;
}

/**
 * The cwd string dsh has recorded for a session, out of a `session/list` answer, when it names the same folder as
 * `wanted`: that exact string is what a resume must carry. Undefined when the session is not listed or is elsewhere.
 */
export function recordedDshCwd(list: unknown, sessionId: string, wanted: string): string | undefined {
  const sessions = (list as { sessions?: { sessionId?: string; cwd?: string }[] } | undefined)?.sessions;
  const hit = Array.isArray(sessions) ? sessions.find((s) => s?.sessionId === sessionId) : undefined;
  return typeof hit?.cwd === "string" && sameFolder(hit.cwd, wanted) ? hit.cwd : undefined;
}

/** The package name of the hub's dsh plugin (plugins/dsh/package.json). */
export const DSH_PLUGIN = "dsh-agent-hub";

/**
 * Why a hub-started dsh worker must not start, or null. dsh asks its ACP client about a tool call only when a call
 * escalates its sandbox (read live, dsh 0.2.2-rc.5: a plain `pwsh` call runs with no request in any sandbox mode), so
 * the hub's permission parking never sees an ordinary call. The hub's plugin (its `tools/pre-execute` hook) is what
 * makes dsh ask, so a worker the hub is meant to gate (a policy, or a mode other than `auto`) starts only when the plugin
 * is installed in the profile `dsh acp` boots.
 */
export function dshGateMissing(env: NodeJS.ProcessEnv, args: string[], home = os.homedir()): string | null {
  const dshHome = env.DSH_HOME ? path.resolve(env.DSH_HOME) : path.join(home, ".dsh");
  const at = args.indexOf("--profile");
  const profile = at >= 0 && args[at + 1] ? args[at + 1] : "acp";
  const dir = path.join(dshHome, "profiles", profile);
  const declared = (() => {
    try {
      return JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8").replace(/^﻿/, "")).dependencies?.[DSH_PLUGIN] !== undefined;
    } catch {
      return false;
    }
  })();
  if (declared && fs.existsSync(path.join(dir, "node_modules", DSH_PLUGIN, "package.json"))) return null;
  return `the hub's dsh plugin (${DSH_PLUGIN}) is not installed in the dsh profile "${profile}" (${dir}); without it dsh runs ordinary tool calls without asking, so the hub could not gate them. Run \`node dist/setup.js dsh\`, or start the worker with permission mode "auto" and no policy set up (the plugin then allows every call with the reason "policy not set up")`;
}
