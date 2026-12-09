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
