import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { SessionRecord } from "../session-db.js";

/**
 * Evidence that a message reached a Claude session. The inbox socket sends no acknowledgement (checked in
 * the Claude Code binary: it only logs what it does with a line), so "written to the socket" proves nothing:
 * a peer that errors, closes early, ignores the schema or holds the message looks the same from outside.
 * What does prove it is the session's own transcript: Claude Code writes the message into it as soon as it
 * takes it into its queue, and the envelope carries the message's id.
 */

/** The session's transcript file: the path its hook registered, else the one Claude Code's layout implies. */
export function transcriptPathOf(session: SessionRecord, home = os.homedir()): string | undefined {
  const ep = session.channel_endpoint ?? {};
  const given = typeof ep.transcript_path === "string" ? ep.transcript_path : undefined;
  if (given && fs.existsSync(given)) return given;
  const sid = session.provider_session_id;
  if (!sid || !/^[\w-]+$/.test(sid)) return given;
  const configDir = typeof ep.config_dir === "string" && ep.config_dir ? ep.config_dir : path.join(home, ".claude");
  try {
    const root = path.join(configDir, "projects");
    for (const d of fs.readdirSync(root)) {
      const f = path.join(root, d, `${sid}.jsonl`);
      if (fs.existsSync(f)) return f;
    }
  } catch {
    // No projects directory: no transcript to find.
  }
  return given;
}

export function sizeOf(file: string): number {
  try {
    return fs.statSync(file).size;
  } catch {
    return 0;
  }
}

/**
 * Whether `needle` shows up in the transcript after byte `fromOffset`, waiting up to `timeoutMs`. Only the
 * bytes written since the send are read, so a long transcript costs nothing.
 */
export async function appearsInTranscript(file: string, fromOffset: number, needle: string, timeoutMs: number, pollMs = 150): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  let from = fromOffset;
  let carry = "";
  for (;;) {
    try {
      const size = sizeOf(file);
      if (size > from) {
        const fd = fs.openSync(file, "r");
        try {
          const len = Math.min(size - from, 8 * 1024 * 1024);
          const buf = Buffer.alloc(len);
          fs.readSync(fd, buf, 0, len, from);
          from += len;
          carry = (carry + buf.toString("utf8")).slice(-(needle.length + 4096) - len);
          if (carry.includes(needle)) return true;
          carry = carry.slice(-needle.length);
        } finally {
          fs.closeSync(fd);
        }
      }
    } catch {
      // The file may be mid-write or briefly locked; the next poll reads it.
    }
    if (Date.now() >= deadline) return false;
    await new Promise((r) => setTimeout(r, pollMs));
  }
}
