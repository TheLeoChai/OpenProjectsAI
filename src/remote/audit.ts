import fs from "node:fs";
import path from "node:path";

export interface AuditEntry {
  caller: string;
  tool: string;
  project: string | null;
  lane?: string | null;
  /** ok, denied (policy said no), or error. */
  outcome: "ok" | "denied" | "error";
  detail?: string;
  /** The address the request came from (the tunnel's CF-Connecting-IP, else the socket's), for denied requests. */
  source?: string;
}

const MAX_BYTES = 5 * 1024 * 1024;
const GENERATIONS = 3;
/** Denied requests that get their own line per minute; the rest are counted, not written. */
const DENIED_LINES_PER_MIN = 30;

/**
 * One JSON line per remote call: who, which tool, which project, from where, what came of it. No message
 * bodies and no tokens, ever: the file answers "what did that lane do", not "what did it say".
 *
 * A flood of denied requests cannot push the useful history out: past 30 anonymous denied lines in a minute they
 * are counted, and one summary line says how many were left out. Accepted calls, errors and denials of an
 * authenticated caller are always written.
 * Three generations are kept on rotation. Best effort: a full disk must not turn a remote call into a failure.
 */
export class AuditLog {
  private windowStart = 0;
  private deniedInWindow = 0;
  private suppressed = 0;

  constructor(
    private readonly file: string | null,
    private readonly now: () => number = Date.now,
  ) {}

  write(entry: AuditEntry): void {
    const t = this.now();
    if (t - this.windowStart >= 60_000) {
      if (this.suppressed > 0) {
        this.emit({ caller: "audit", tool: "audit", project: null, outcome: "denied", detail: `${this.suppressed} denied requests in the previous minute were counted, not logged` });
      }
      this.windowStart = t;
      this.deniedInWindow = 0;
      this.suppressed = 0;
    }
    // Only anonymous denials are capped: a denied call from an authenticated caller is always written, so an
    // anonymous flood cannot hide what a real caller was refused.
    const anonymous = entry.caller === "unauthenticated" || entry.caller === "github-relay";
    if (entry.outcome === "denied" && anonymous) {
      if (this.deniedInWindow >= DENIED_LINES_PER_MIN) {
        this.suppressed++;
        return;
      }
      this.deniedInWindow++;
    }
    this.emit(entry);
  }

  private emit(entry: AuditEntry): void {
    const line = JSON.stringify({ ts: new Date(this.now()).toISOString(), ...entry });
    console.error(`[remote] ${line}`);
    if (!this.file) return;
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      this.rotate();
      fs.appendFileSync(this.file, line + "\n", { mode: 0o600 });
    } catch {
      // Logged to stderr above; the call goes on.
    }
  }

  private rotate(): void {
    if (!this.file) return;
    let size = 0;
    try {
      size = fs.statSync(this.file).size;
    } catch {
      return;
    }
    if (size <= MAX_BYTES) return;
    for (let n = GENERATIONS; n >= 1; n--) {
      const from = n === 1 ? this.file : `${this.file}.${n - 1}`;
      try {
        fs.renameSync(from, `${this.file}.${n}`);
      } catch {
        // That generation does not exist yet.
      }
    }
  }
}
