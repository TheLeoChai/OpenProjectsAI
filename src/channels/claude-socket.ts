import net from "node:net";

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
 * Hand one message to a session's inbox. `ok` means the socket accepted the connection and every
 * byte was written and flushed: Claude Code gives no receipt, so whether the model saw it is
 * confirmed by the session's own turn (its hook reports the turn end), never by this call.
 */
export function sendToInbox(target: InboxTarget, text: string, opts: { timeoutMs?: number } = {}): Promise<SendResult> {
  const timeoutMs = opts.timeoutMs ?? 5000;
  return new Promise((resolve) => {
    let settled = false;
    const conn = net.connect(target.socket);
    const done = (r: SendResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      conn.destroy();
      resolve(r);
    };
    const timer = setTimeout(() => done({ ok: false, detail: `inbox socket did not answer within ${timeoutMs} ms` }), timeoutMs);
    conn.once("error", (e: NodeJS.ErrnoException) =>
      done({ ok: false, detail: `inbox socket ${e.code ?? "error"}: ${e.message}` }),
    );
    conn.once("connect", () => {
      conn.end(inboxPayload(target, text), () => done({ ok: true, detail: "written to the session's inbox socket" }));
    });
  });
}
