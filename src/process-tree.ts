import { execFile, type ChildProcess } from "node:child_process";
import path from "node:path";

const isWin = process.platform === "win32";

/**
 * Spread into `spawn` options for any child that `killTree` must be able to end with
 * everything it started. On POSIX the child leads its own process group, so one signal
 * reaches its descendants; Windows has no groups to opt into and is walked by taskkill.
 */
export const treeSpawnOptions: { detached?: boolean } = isWin ? {} : { detached: true };

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function groupAlive(pid: number): boolean {
  try {
    process.kill(-pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException)?.code === "EPERM";
  }
}

/**
 * End a child process and its descendants. Resolves within about `graceMs`, so a caller
 * racing an MCP client's 2 s force-kill can rely on it.
 *
 * Windows: `taskkill /T /F`. It finds descendants by parent pid, so it must run while the
 * direct child — often the cmd.exe in front of a .cmd shim — is still alive to link them:
 * callers must not close the child's stdin first, or a child that exits on EOF strands
 * its own children. A taskkill still running after `graceMs` is left to finish rather than
 * killed; Windows does not end a child with its parent, so it completes even if the hub
 * exits. A Job Object would also cover a child that exits on its own and the hub itself
 * being killed, but Node exposes no API for one (see docs/cross-platform.md).
 *
 * POSIX: SIGTERM to the child's process group, then SIGKILL to whatever is left. The group
 * outlives its leader, so descendants are reached even if the child already exited. Only a
 * child spawned with `treeSpawnOptions` has a group of its own; anything else falls back
 * to signalling the child alone.
 */
export async function killTree(child: ChildProcess, graceMs = 500): Promise<void> {
  const pid = child.pid;
  if (!pid) return;

  if (isWin) {
    const taskkill = path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "taskkill.exe");
    const done = new Promise<boolean>((resolve) => {
      const tk = execFile(taskkill, ["/PID", String(pid), "/T", "/F"], { windowsHide: true, timeout: 30_000 }, (e) =>
        resolve(!e),
      );
      tk.unref();
    });
    const killed = await Promise.race([done, sleep(graceMs).then(() => undefined)]);
    // Only once taskkill has given up: killing the direct child under a running taskkill
    // could cut the tree it is still walking.
    if (killed === false && child.exitCode === null && child.signalCode === null) child.kill();
    return;
  }

  try {
    process.kill(-pid, "SIGTERM");
  } catch {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
    return;
  }
  const deadline = Date.now() + graceMs;
  while (Date.now() < deadline) {
    if (!groupAlive(pid)) return;
    await sleep(20);
  }
  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    // Exited between the last check and now.
  }
}
