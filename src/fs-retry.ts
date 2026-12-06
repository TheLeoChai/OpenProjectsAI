import fs from "node:fs";

/**
 * Windows will not replace, recreate or open a file while another process has it open: a
 * rename over it fails, and a deleted file's name stays taken (EPERM) until its last handle
 * closes. Hubs sharing a state directory hold these files open only for the instant of a
 * read, and an antivirus scanner or the search indexer holds them no longer, so the error
 * clears by itself. Elsewhere these codes mean what they say and are thrown at once.
 */
export const TRANSIENT_CODES: ReadonlySet<string> =
  process.platform === "win32" ? new Set(["EPERM", "EACCES", "EBUSY"]) : new Set<string>();

export function isTransient(e: unknown): boolean {
  return TRANSIENT_CODES.has((e as NodeJS.ErrnoException)?.code ?? "");
}

const pause = new Int32Array(new SharedArrayBuffer(4));

/** Exported for the fault-injection tests, which must not wait the full two seconds. */
export const RETRY_ATTEMPTS = 25;

/**
 * Run a synchronous filesystem operation, retrying a transient Windows lock for about 2 s.
 *
 * Synchronous on purpose: the callers are read-modify-write sequences over a file shared
 * between hubs, and letting another turn interleave would undo the point of them.
 */
export function retrying<T>(op: () => T, attempts = RETRY_ATTEMPTS): T {
  for (let attempt = 0; ; attempt++) {
    try {
      return op();
    } catch (e) {
      if (attempt >= attempts || !isTransient(e)) throw e;
      Atomics.wait(pause, 0, 0, Math.min(5 * 2 ** attempt, 100) * (0.5 + Math.random()));
    }
  }
}

/**
 * Write `data` to `file` so a reader never sees a half-written or truncated copy: a temp
 * file in the same directory, then an atomic rename over the target. The rename is the part
 * Windows can refuse transiently, so only it is retried — writing the temp file cannot
 * collide, since its name carries this process's pid.
 *
 * Replacement stays atomic, which is what lets several hubs read the file without locking:
 * a reader either sees the whole old copy or the whole new one.
 */
export function replaceFileSync(file: string, data: string): void {
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, data);
  try {
    retrying(() => fs.renameSync(tmp, file));
  } catch (e) {
    fs.rmSync(tmp, { force: true });
    throw e;
  }
}
