import fs from "node:fs";
import path from "node:path";
import type http from "node:http";

/**
 * The kill switch, beyond "refuse the next request" (PR #34 review). The file `remote.off` is checked at the
 * start of every remote request and again before every side effect; this module adds the two things a check
 * cannot do: end the calls that are already running the moment the file appears, and say so.
 *
 * What it cannot do is reach a cloud session that is already running: Claude, Codex and Antigravity expose no
 * command to cancel one from here, so it keeps running on the provider's side until it finishes or you stop it
 * there. What the switch guarantees is that nothing it sends can reach the hub (every callback is refused, in
 * flight or new) and that nothing more is pushed to it. docs/cloudflare-setup.md section "Kill switch" lists
 * where to stop each provider's session.
 */

/** The responses of remote calls that have not finished, so a kill can end them. */
export class InFlight {
  private readonly open = new Map<http.ServerResponse, () => void>();

  /** Track one call; returns the function that forgets it. `onAbort` closes whatever the call holds open. */
  add(res: http.ServerResponse, onAbort: () => void): () => void {
    this.open.set(res, onAbort);
    return () => void this.open.delete(res);
  }

  get size(): number {
    return this.open.size;
  }

  /** End every tracked call: close its transport, then drop the connection so the caller gets no result. */
  abortAll(): number {
    const n = this.open.size;
    for (const [res, onAbort] of [...this.open]) {
      try {
        onAbort();
      } catch {
        // Already closing.
      }
      res.destroy();
    }
    this.open.clear();
    return n;
  }
}

/**
 * Call `onKill` as soon as `file` appears. These are filesystem notifications, not a poll or a timer. Two watchers:
 * one on the file's directory (the file's creation), one on its parent (the directory itself being created, renamed or
 * replaced, after which a watcher on the old directory is dead). Whenever the parent reports a change to the
 * directory's name, the directory watcher is armed again on whatever is there now, and the file is checked. A
 * directory that does not exist at start is covered by the parent watcher. Returns a function that stops both.
 */
export function watchKillSwitch(file: string, onKill: () => void): () => void {
  const dir = path.dirname(file);
  const parent = path.dirname(dir);
  const fileName = path.basename(file).toLowerCase();
  const dirName = path.basename(dir).toLowerCase();
  let inner: fs.FSWatcher | null = null;
  let outer: fs.FSWatcher | null = null;
  let stopped = false;

  const check = () => {
    if (!stopped && fs.existsSync(file)) onKill();
  };
  const armInner = () => {
    inner?.close();
    inner = null;
    if (stopped) return;
    try {
      inner = fs.watch(dir, { persistent: false }, (_event, changed) => {
        if (changed && changed.toLowerCase() !== fileName) return;
        check();
      });
      inner.on("error", () => armInner()); // the directory went away or was replaced: watch what is there now
    } catch {
      // The directory does not exist (yet): the parent watcher re-arms this when it appears.
    }
  };
  const armOuter = () => {
    try {
      outer = fs.watch(parent, { persistent: false }, (_event, changed) => {
        if (changed && changed.toLowerCase() !== dirName) return;
        armInner();
        check();
      });
      outer.on("error", () => undefined);
    } catch {
      // No parent to watch: the per-request checks still hold.
    }
  };
  armInner();
  armOuter();
  return () => {
    stopped = true;
    inner?.close();
    outer?.close();
  };
}
