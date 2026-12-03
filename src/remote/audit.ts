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
}

const MAX_BYTES = 5 * 1024 * 1024;

/**
 * One JSON line per remote call: who, which tool, which project, what came of it. No message
 * bodies and no tokens, ever: the file answers "what did that lane do", not "what did it say".
 * Best effort: a full disk must not turn a remote call into a failure.
 */
export class AuditLog {
  constructor(private readonly file: string | null) {}

  write(entry: AuditEntry): void {
    const line = JSON.stringify({ ts: new Date().toISOString(), ...entry });
    console.error(`[remote] ${line}`);
    if (!this.file) return;
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      try {
        if (fs.statSync(this.file).size > MAX_BYTES) fs.renameSync(this.file, `${this.file}.1`);
      } catch {
        // No file yet.
      }
      fs.appendFileSync(this.file, line + "\n", { mode: 0o600 });
    } catch {
      // Logged to stderr above; the call goes on.
    }
  }
}
