import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { SessionRecord } from "../session-db.js";
import type { TurnEnd } from "../wake.js";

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

/** The transcript of session `sid` in one profile (`<configDir>/projects/<folder>/<sid>.jsonl`), or undefined. */
export function sessionTranscriptIn(configDir: string, sid: string): string | undefined {
  if (!/^[\w-]+$/.test(sid)) return undefined;
  try {
    const root = path.join(configDir, "projects");
    for (const d of fs.readdirSync(root)) {
      const f = path.join(root, d, `${sid}.jsonl`);
      if (fs.existsSync(f)) return f;
    }
  } catch {
    // No projects folder: no session of this profile.
  }
  return undefined;
}

export function sizeOf(file: string): number {
  try {
    return fs.statSync(file).size;
  } catch {
    return 0;
  }
}

/**
 * Whether `text` carries the envelope header of message `msgId` as a whole token: `msg_id=abc-1` is not found
 * in `msg_id=abc-10`. The envelope always follows the id with a space (` kind=`).
 */
export function messageIdPresent(text: string, msgId: string): boolean {
  return new RegExp(`msg_id=${msgId.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\w-])`).test(text);
}

const TAIL_BYTES = 4 * 1024 * 1024;

/** Whether the last few megabytes of the transcript already show the message: a copy that arrived earlier, by any route. */
export function transcriptShows(file: string, msgId: string): boolean {
  try {
    const size = sizeOf(file);
    const from = Math.max(0, size - TAIL_BYTES);
    const fd = fs.openSync(file, "r");
    try {
      const buf = Buffer.alloc(size - from);
      fs.readSync(fd, buf, 0, buf.length, from);
      return messageIdPresent(buf.toString("utf8"), msgId);
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return false;
  }
}

/**
 * Claude Code's own words for a tool call it refused, at the start of the tool result (inside `<tool_use_error>` or not).
 * Anchored, so a tool's own output that mentions a permission (Bash's "Permission denied" from the OS) is not a refusal.
 * Seen live on 2.1.337: "Permission to use mcp__x__y has been denied because Claude Code is running in don't ask mode",
 * and "Permission for this action was denied by the Claude Code auto mode classifier". "The user doesn't want to proceed
 * with this tool use" is Claude Code's text for a declined prompt (not reproduced here: the hub never declines one).
 */
const CLAUDE_REFUSAL = /^\s*(?:<tool_use_error>\s*)?(?:Permission to use \S+ (?:has been|was) denied\b|Permission for this (?:action|tool use) (?:has been|was) denied\b|The user doesn't want to proceed with this tool use)/i;

/**
 * The final reply of the turn message `msgId` started: the text of the `end_turn` assistant entries after the entry that
 * carries the message, read once Claude Code writes the turn's `system`/`turn_duration` entry (measured on 2.1.335: it
 * closes every turn). Reads only what was written after `fromOffset`, a second at a time, for at most `timeoutMs`; at the
 * deadline the text seen so far, or null, with `ended: false`. A tool result Claude Code marks as an error because the
 * permission was refused (nobody at a background session to ask, or `dontAsk`) is reported in `denied`. Never rejects.
 */
export async function finalReply(file: string, fromOffset: number, msgId: string, timeoutMs: number, pollMs = 1000): Promise<TurnEnd> {
  const deadline = Date.now() + timeoutMs;
  let from = fromOffset;
  let partial = "";
  let seen = false;
  const texts: string[] = [];
  const denied: string[] = [];
  const end = (ended: boolean): TurnEnd => ({ text: texts.join("\n").trim() || null, ended, ...(denied.length ? { denied } : {}) });
  for (;;) {
    try {
      const size = sizeOf(file);
      if (size < from) from = 0; // compacted: read the new file from its start
      if (size > from) {
        const fd = fs.openSync(file, "r");
        try {
          const buf = Buffer.alloc(Math.min(size - from, 8 * 1024 * 1024));
          fs.readSync(fd, buf, 0, buf.length, from);
          from += buf.length;
          const lines = (partial + buf.toString("utf8")).split("\n");
          partial = lines.pop() ?? "";
          for (const line of lines) {
            if (!seen) {
              seen = messageIdPresent(line, msgId);
              continue;
            }
            let e: { type?: string; subtype?: string; message?: { stop_reason?: string; content?: unknown } };
            try {
              e = JSON.parse(line);
            } catch {
              continue;
            }
            if (e.type === "system" && e.subtype === "turn_duration") return end(true);
            if (e.type === "user" && Array.isArray(e.message?.content)) {
              for (const b of e.message.content as { type?: string; is_error?: boolean; content?: unknown }[]) {
                if (b?.type !== "tool_result" || b.is_error !== true) continue;
                const t = typeof b.content === "string" ? b.content : Array.isArray(b.content) ? (b.content as { text?: string }[]).map((c) => c?.text ?? "").join(" ") : "";
                if (CLAUDE_REFUSAL.test(t)) denied.push(t.replace(/\s+/g, " ").trim().slice(0, 300));
              }
            }
            if (e.type === "assistant" && e.message?.stop_reason === "end_turn" && Array.isArray(e.message.content)) {
              for (const b of e.message.content as { type?: string; text?: string }[]) if (b?.type === "text" && b.text) texts.push(b.text);
            }
          }
        } finally {
          fs.closeSync(fd);
        }
      }
    } catch {
      // Mid-write or locked: the next read picks it up.
    }
    if (Date.now() >= deadline) return end(false);
    // Waiting for a reply must not keep a stopping daemon alive.
    await new Promise((r) => setTimeout(r, pollMs).unref());
  }
}

/**
 * Whether message `msgId` shows up in the transcript after byte `fromOffset`, waiting up to `timeoutMs`. Only the
 * bytes written since the send are read, so a long transcript costs nothing. If the file gets shorter than the
 * offset (Claude Code compacted or rotated it) the offset means nothing any more: the file is read again from
 * its start, because the message may have been written into the new one.
 */
export async function appearsInTranscript(file: string, fromOffset: number, msgId: string, timeoutMs: number, pollMs = 150): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  let from = fromOffset;
  let carry = "";
  for (;;) {
    try {
      const size = sizeOf(file);
      if (size < from) {
        from = 0;
        carry = "";
      }
      if (size > from) {
        const fd = fs.openSync(file, "r");
        try {
          const len = Math.min(size - from, 8 * 1024 * 1024);
          const buf = Buffer.alloc(len);
          fs.readSync(fd, buf, 0, len, from);
          from += len;
          // Keep a tail so an id split across two reads is still found.
          const text = carry + buf.toString("utf8");
          if (messageIdPresent(text, msgId)) return true;
          carry = text.slice(-(msgId.length + 32));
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
