// Windows will not delete a folder while a process still has a file in it open or uses it as its working directory.
// A hub starts a detached session daemon (src/session-daemon.ts ensureDaemon) that outlives the hub and keeps the run's
// sessions.db open, so removing the run folder right after the hub closed failed with EPERM and cost a finished run.
// stopDaemon ends that daemon (and waits for it to be gone); removeTree then removes the folder with the hub's own
// fs-retry helper, which retries a transient Windows lock for a while instead of failing on the first try.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL, fileURLToPath } from "node:url";

const { retrying } = await import(pathToFileURL(fileURLToPath(new URL("../../dist/fs-retry.js", import.meta.url))).href);

/** Roughly 6 s of retries on Windows (src/fs-retry.ts waits up to 100 ms between tries); other platforms throw at once. */
export const REMOVE_ATTEMPTS = 60;

/** Remove a folder, retrying a transient lock. `rm` is injectable so a test can simulate the lock. */
export function removeTree(dir, { attempts = REMOVE_ATTEMPTS, rm = fs.rmSync } = {}) {
  retrying(() => rm(dir, { recursive: true, force: true }), attempts);
}

export const pidAlive = (pid) => {
  try { process.kill(pid, 0); return true; } catch (e) { return e?.code === "EPERM"; }
};

const killTree = (pid) => {
  if (process.platform === "win32") execFileSync("taskkill", ["/PID", String(pid), "/T", "/F"], { stdio: "ignore" });
  else process.kill(pid, "SIGTERM");
};

const inside = (child, parent) => { const r = path.relative(path.resolve(parent), path.resolve(child)); return r !== "" && !r.startsWith("..") && !path.isAbsolute(r); };

/**
 * End the session daemon a hub left listening on `port`, and wait until its process is gone. Only a daemon whose
 * database lives under `hubDir` is touched: one that serves another folder is not ours and is left running.
 * Returns "none" (nothing listening), "foreign" (not this run's) or "stopped".
 */
export async function stopDaemon({ port, hubDir, waitMs = 10_000, health = null, kill = killTree, alive = pidAlive }) {
  let h;
  try {
    h = health ? await health(port) : await (await fetch(`http://127.0.0.1:${port}/v1/health`, { signal: AbortSignal.timeout(2000) })).json();
  } catch { return "none"; }
  if (!h?.pid || !h.db || !inside(h.db, hubDir)) return "foreign";
  try { kill(h.pid); } catch (e) { if (alive(h.pid)) throw e; }
  const until = Date.now() + waitMs;
  while (alive(h.pid)) {
    if (Date.now() > until) throw new Error(`the session daemon (pid ${h.pid}) did not exit within ${waitMs} ms`);
    await new Promise((r) => setTimeout(r, 50));
  }
  return "stopped";
}
