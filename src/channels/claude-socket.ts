import { createHash } from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";

/**
 * Claude Code's inbox socket (docs: cross-session-messaging.md, "The session's inbox socket").
 *
 * Each session with cross-session messaging binds a Unix socket (a named pipe on native Windows)
 * and exports its path and a per-session token to hooks and Bash as CLAUDE_CODE_MESSAGING_SOCKET and
 * CLAUDE_CODE_MESSAGING_TOKEN. A connection sends newline-delimited JSON: first
 * `{"type":"auth","token":"<token>"}` (required on Windows), then one line per message. The message
 * line, which the docs leave out, is settled by Claude Code's own debug recipe and by a live test of
 * 2.1.335 on Windows (verification: docs/design/comms-contract.md 2.1):
 *
 *     {"type":"user","message":{"role":"user","content":"<text>"}}
 *
 * An idle session starts a turn with the text; a busy one reads it between tool calls. The session
 * shows it to the model as "Another Claude session sent a message: ...", under its own
 * `crossSessionInbound` setting and permission class (a session that bypasses permission prompts
 * holds a message from a sender that does not identify as bypassing).
 */
export interface InboxTarget {
  socket: string;
  token?: string;
}

export function inboxPayload(target: InboxTarget, text: string): string {
  const lines: string[] = [];
  if (target.token) lines.push(JSON.stringify({ type: "auth", token: target.token }));
  lines.push(JSON.stringify({ type: "user", message: { role: "user", content: text } }));
  return lines.join("\n") + "\n";
}

export interface SendResult {
  ok: boolean;
  detail: string;
}

/**
 * Hand one message to a session's inbox. `ok` means the socket accepted the connection, every byte was
 * written and flushed, and the peer did not answer with an error line: Claude Code sends no receipt, so
 * this is NOT delivery. The channel confirms delivery separately, from the session's transcript
 * (claude-transcript.ts), and reports "ambiguous" when it cannot.
 */
export function sendToInbox(target: InboxTarget, text: string, opts: { timeoutMs?: number; replyWaitMs?: number } = {}): Promise<SendResult> {
  const timeoutMs = opts.timeoutMs ?? 5000;
  const replyWaitMs = opts.replyWaitMs ?? 250;
  return new Promise((resolve) => {
    let settled = false;
    let reply = "";
    let waitTimer: NodeJS.Timeout | undefined;
    const conn = net.connect(target.socket);
    const done = (r: SendResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(waitTimer);
      conn.destroy();
      resolve(r);
    };
    /** Anything the peer says back is read: an error line means it did not take the message. */
    const judge = (): SendResult => {
      for (const line of reply.split("\n")) {
        if (!line.trim()) continue;
        let msg: { type?: unknown; error?: unknown; message?: unknown } | null = null;
        try {
          msg = JSON.parse(line);
        } catch {
          return { ok: false, detail: `inbox socket answered with something that is not JSON: ${line.slice(0, 120)}` };
        }
        if (msg && (msg.type === "error" || msg.error !== undefined)) {
          return { ok: false, detail: `inbox socket answered with an error: ${line.slice(0, 200)}` };
        }
      }
      return { ok: true, detail: "written to the session's inbox socket" };
    };
    const timer = setTimeout(() => done({ ok: false, detail: `inbox socket did not answer within ${timeoutMs} ms` }), timeoutMs);
    conn.on("data", (d) => (reply += d.toString("utf8")));
    conn.once("error", (e: NodeJS.ErrnoException) => done({ ok: false, detail: `inbox socket ${e.code ?? "error"}: ${e.message}` }));
    conn.once("close", () => done(judge()));
    conn.once("connect", () => {
      conn.end(inboxPayload(target, text), () => {
        // Flushed. Give the peer a moment to say something (or to close), then judge what came back.
        waitTimer = setTimeout(() => done(judge()), replyWaitMs);
      });
    });
  });
}

/** The longest line Claude Code's socket reads is 1,048,576 characters (it drops the connection past that); stay far below it. */
export const MAX_SOCKET_ENVELOPE_CHARS = 32_000;

/** How long a spilled message is kept when nothing acks it (a message delivered by the socket is never acked). */
export const SPILL_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

/** The file a message's full text is spilled to: named by a hash of the id, so two different ids can never share one. The Stop hook computes the same name. */
export function spillFileName(msgId: string): string {
  return `${createHash("sha256").update(msgId).digest("hex").slice(0, 32)}.txt`;
}

/** Delete spill files older than `maxAgeMs`. Best effort: a file that cannot be removed is tried again next time. */
export function pruneSpill(spillDir: string, maxAgeMs = SPILL_MAX_AGE_MS, now = Date.now()): number {
  let removed = 0;
  try {
    for (const name of fs.readdirSync(spillDir)) {
      if (!/^[0-9a-f]{32}\.txt$/.test(name)) continue; // only files this code wrote
      const file = path.join(spillDir, name);
      try {
        if (now - fs.statSync(file).mtimeMs > maxAgeMs) {
          fs.rmSync(file, { force: true });
          removed++;
        }
      } catch {
        // Gone already, or locked.
      }
    }
  } catch {
    // No directory yet.
  }
  return removed;
}

/**
 * Make an envelope fit `limit` characters. A longer one is written in full to `<spillDir>/<hash of msgId>.txt`
 * (owner-only: the directory 0700, the file 0600, where the platform has modes) and replaced by its head plus a line
 * that says where the rest is, so nothing is cut silently and the header (with the msg_id the channel looks for) stays at
 * the top. Files older than seven days are removed each time one is written; the Stop hook removes it when it acks.
 */
export function fitEnvelope(envelope: string, limit: number, msgId: string, spillDir: string): { text: string; spilled?: string } {
  if (envelope.length <= limit) return { text: envelope };
  fs.mkdirSync(spillDir, { recursive: true, mode: 0o700 });
  pruneSpill(spillDir);
  const file = path.join(spillDir, spillFileName(msgId));
  fs.writeFileSync(file, envelope, { encoding: "utf8", mode: 0o600 });
  const note = `\n[agent-hub] This message is ${envelope.length} characters and was cut here. Read the whole of it from ${file.replaceAll("\\", "/")} before acting.`;
  return { text: envelope.slice(0, Math.max(0, limit - note.length)) + note, spilled: file };
}
