import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { WebSocketServer, type WebSocket } from "ws";
import {
  SessionDb,
  type EnqueueMessageInput,
  type RegisterSessionInput,
  type SessionMessage,
  type UpdateSessionPatch,
} from "./session-db.js";
import { SessionClient } from "./session-client.js";

export const DEFAULT_DAEMON_PORT = 8786;

interface ReplyWaiter {
  resolve: (msg: SessionMessage | null) => void;
  timer: NodeJS.Timeout;
}

interface WsSub {
  ws: WebSocket;
  sessionId: string | null; // null = subscribe to all sessions
}

export interface SessionDaemonOptions {
  port: number;
  host?: string;
  dbPath: string;
  token: string;
}

/** Read an existing bearer token or create a fresh 256-bit random token on disk. */
export function loadOrCreateDaemonToken(tokenFile: string): string {
  try {
    const existing = fs.readFileSync(tokenFile, "utf8").trim();
    if (existing.length >= 16) return existing;
  } catch {
    // Missing: generate a new one below.
  }
  fs.mkdirSync(path.dirname(tokenFile), { recursive: true });
  const token = randomBytes(32).toString("hex");
  try {
    fs.writeFileSync(tokenFile, token + "\n", { mode: 0o600, flag: "wx" });
    return token;
  } catch (e) {
    if ((e as NodeJS.ErrnoException)?.code === "EEXIST") {
      return fs.readFileSync(tokenFile, "utf8").trim();
    }
    throw e;
  }
}

/**
 * Singleton loopback HTTP + WebSocket daemon serving the persistent cross-CLI session
 * relationship graph and routing parent/child messages across Claude Code, Codex,
 * Antigravity, Cursor, OpenCode, and ACP subagents.
 */
export class SessionDaemon {
  readonly db: SessionDb;
  private server: http.Server | null = null;
  private wss: WebSocketServer | null = null;
  private subs = new Set<WsSub>();
  private replyWaiters = new Map<string, Set<ReplyWaiter>>();
  private boundPort: number;
  private readonly host: string;
  private readonly token: string;

  constructor(opts: SessionDaemonOptions) {
    this.boundPort = opts.port;
    this.host = opts.host ?? "127.0.0.1";
    this.token = opts.token;
    this.db = new SessionDb(opts.dbPath);
  }

  get address(): string {
    return `http://${this.host}:${this.boundPort}`;
  }

  get port(): number {
    return this.boundPort;
  }

  async start(): Promise<void> {
    const server = http.createServer((req, res) => void this.handle(req, res));
    this.server = server;
    const wss = new WebSocketServer({ server, path: "/v1/events" });
    this.wss = wss;

    wss.on("connection", (ws, req) => {
      const url = new URL(req.url ?? "/", this.address);
      const token =
        url.searchParams.get("token") ??
        (req.headers.authorization?.startsWith("Bearer ") ? req.headers.authorization.slice(7) : null);
      if (token !== this.token) {
        ws.close(1008, "unauthorized");
        return;
      }
      const sessionId = url.searchParams.get("session_id");
      const sub: WsSub = { ws, sessionId: sessionId || null };
      this.subs.add(sub);
      ws.on("close", () => this.subs.delete(sub));
      ws.on("error", () => this.subs.delete(sub));
      ws.send(JSON.stringify({ type: "connected", session_id: sub.sessionId, address: this.address }));
    });

    await new Promise<void>((resolve, reject) => {
      const onError = (e: Error) => {
        cleanup();
        server.close();
        reject(e);
      };
      const cleanup = () => {
        server.removeListener("error", onError);
        wss.removeListener("error", onError);
      };
      server.once("error", onError);
      wss.once("error", onError);
      server.listen(this.boundPort, this.host, () => {
        cleanup();
        const addr = server.address();
        if (addr && typeof addr === "object") this.boundPort = addr.port;
        server.on("error", (e) => console.error("[session-daemon] http error:", e));
        wss.on("error", (e) => console.error("[session-daemon] ws error:", e));
        resolve();
      });
    });
  }

  async stop(): Promise<void> {
    for (const set of this.replyWaiters.values()) {
      for (const w of set) {
        clearTimeout(w.timer);
        w.resolve(null);
      }
    }
    this.replyWaiters.clear();
    for (const sub of this.subs) sub.ws.close();
    this.subs.clear();
    await new Promise<void>((resolve) => {
      if (!this.server) return resolve();
      this.server.close(() => resolve());
    });
    this.db.close();
  }

  private authorized(req: http.IncomingMessage): boolean {
    const header = req.headers.authorization;
    return header === `Bearer ${this.token}`;
  }

  private sendJson(res: http.ServerResponse, status: number, body: unknown): void {
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(body));
  }

  private readJson(req: http.IncomingMessage): Promise<unknown> {
    return new Promise((resolve, reject) => {
      const chunks: Buffer[] = [];
      let total = 0;
      req.on("data", (d: Buffer) => {
        total += d.length;
        if (total > 2 * 1024 * 1024) {
          reject(new Error("request body too large"));
          req.destroy();
          return;
        }
        chunks.push(d);
      });
      req.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8").trim();
        if (!text) return resolve({});
        try {
          resolve(JSON.parse(text));
        } catch {
          reject(new Error("invalid JSON"));
        }
      });
      req.on("error", reject);
    });
  }

  private broadcast(targetSessionId: string | null, event: Record<string, unknown>): number {
    const payload = JSON.stringify(event);
    let sent = 0;
    for (const sub of this.subs) {
      if (sub.ws.readyState !== 1) continue;
      if (sub.sessionId === null || targetSessionId === null || sub.sessionId === targetSessionId) {
        sub.ws.send(payload);
        sent++;
      }
    }
    return sent;
  }

  private resolveReplyWaiters(replyToId: string, msg: SessionMessage): void {
    const set = this.replyWaiters.get(replyToId);
    if (!set) return;
    this.replyWaiters.delete(replyToId);
    for (const w of set) {
      clearTimeout(w.timer);
      w.resolve(msg);
    }
  }

  private async deliverToChannel(msg: SessionMessage): Promise<{ delivered: boolean; detail: string }> {
    const target = this.db.getSession(msg.to_session_id);
    const wsSent = this.broadcast(msg.to_session_id, {
      type: "session_message",
      message: msg,
    });

    if (target?.channel_type === "opencode_http" && target.channel_endpoint?.url && target.channel_endpoint?.session_id) {
      const base = String(target.channel_endpoint.url).replace(/\/$/, "");
      const sid = String(target.channel_endpoint.session_id);
      const headers: Record<string, string> = { "content-type": "application/json" };
      if (target.channel_endpoint.token) headers.authorization = `Bearer ${String(target.channel_endpoint.token)}`;
      const prompt = `[agent-hub message (${msg.kind}) from ${msg.from_session_id} | msg_id=${msg.msg_id}]\n${msg.body}`;
      try {
        const res = await fetch(`${base}/session/${encodeURIComponent(sid)}/prompt_async`, {
          method: "POST",
          headers,
          body: JSON.stringify({ parts: [{ type: "text", text: prompt }] }),
          signal: AbortSignal.timeout(5000),
        });
        if (res.ok) {
          this.db.markMessageStatus(msg.msg_id, "delivered", `opencode HTTP ${res.status}`);
          return { delivered: true, detail: `opencode HTTP ${res.status}` };
        }
        const errText = await res.text().catch(() => "");
        return { delivered: wsSent > 0, detail: `opencode HTTP ${res.status}: ${errText.slice(0, 120)}` };
      } catch (e) {
        return { delivered: wsSent > 0, detail: `opencode error: ${e instanceof Error ? e.message : String(e)}` };
      }
    }

    if (target?.channel_type === "webhook" && target.channel_endpoint?.url) {
      const headers: Record<string, string> = { "content-type": "application/json" };
      if (target.channel_endpoint.token) headers.authorization = `Bearer ${String(target.channel_endpoint.token)}`;
      try {
        const res = await fetch(String(target.channel_endpoint.url), {
          method: "POST",
          headers,
          body: JSON.stringify(msg),
          signal: AbortSignal.timeout(5000),
        });
        if (res.ok) {
          this.db.markMessageStatus(msg.msg_id, "delivered", `webhook HTTP ${res.status}`);
          return { delivered: true, detail: `webhook HTTP ${res.status}` };
        }
      } catch {
        // Leave queued in inbox.
      }
    }

    if (wsSent > 0) {
      this.db.markMessageStatus(msg.msg_id, "delivered", `ws(${wsSent})`);
      return { delivered: true, detail: `ws(${wsSent})` };
    }
    return { delivered: false, detail: "queued in inbox" };
  }

  private async handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const url = new URL(req.url ?? "/", this.address);
    const pathname = url.pathname;
    const method = req.method ?? "GET";

    if (method === "GET" && pathname === "/v1/health") {
      this.sendJson(res, 200, {
        ok: true,
        pid: process.pid,
        db: this.db.dbPath,
        sessions: this.db.countSessions(),
      });
      return;
    }

    if (!this.authorized(req)) {
      this.sendJson(res, 401, { error: "unauthorized" });
      return;
    }

    try {
      if (method === "POST" && pathname === "/v1/sessions/register") {
        const body = (await this.readJson(req)) as RegisterSessionInput;
        if (!body.cli_type) return this.sendJson(res, 400, { error: "cli_type is required" });
        const session = this.db.registerSession(body);
        this.broadcast(session.parent_session_id, { type: "session_registered", session });
        return this.sendJson(res, 200, session);
      }

      if (method === "GET" && pathname === "/v1/sessions") {
        const sessions = this.db.listSessions({
          status: url.searchParams.get("status") ?? undefined,
          cli_type: url.searchParams.get("cli_type") ?? undefined,
          root_only: url.searchParams.get("root_only") === "1",
          parent_session_id: url.searchParams.get("parent_session_id") ?? undefined,
          run_id: url.searchParams.get("run_id") ?? undefined,
          limit: url.searchParams.get("limit") ? Number(url.searchParams.get("limit")) : undefined,
        });
        return this.sendJson(res, 200, { sessions });
      }

      const treeMatch = /^\/v1\/sessions\/([^/]+)\/tree$/.exec(pathname);
      if (method === "GET" && treeMatch) {
        const tree = this.db.getTree(decodeURIComponent(treeMatch[1]));
        if (!tree) return this.sendJson(res, 404, { error: "session not found" });
        return this.sendJson(res, 200, tree);
      }

      const sessionMatch = /^\/v1\/sessions\/([^/]+)$/.exec(pathname);
      if (sessionMatch) {
        const id = decodeURIComponent(sessionMatch[1]);
        if (method === "GET") {
          const session = this.db.getSession(id);
          if (!session) return this.sendJson(res, 404, { error: "session not found" });
          return this.sendJson(res, 200, session);
        }
        if (method === "PATCH") {
          const patch = (await this.readJson(req)) as UpdateSessionPatch;
          const updated = this.db.updateSession(id, patch);
          if (!updated) return this.sendJson(res, 404, { error: "session not found" });
          this.broadcast(updated.parent_session_id, { type: "session_updated", session: updated });
          return this.sendJson(res, 200, updated);
        }
      }

      if (method === "POST" && pathname === "/v1/messages") {
        const body = (await this.readJson(req)) as EnqueueMessageInput;
        if (!body.from_session_id || !body.to_session_id || !body.kind || typeof body.body !== "string") {
          return this.sendJson(res, 400, { error: "from_session_id, to_session_id, kind, and body are required" });
        }
        const msg = this.db.enqueueMessage(body);
        if (msg.reply_to_msg_id) {
          this.resolveReplyWaiters(msg.reply_to_msg_id, msg);
        }
        const delivery = await this.deliverToChannel(msg);
        const latest = this.db.getMessage(msg.msg_id) ?? msg;
        return this.sendJson(res, 200, { message: latest, delivered: delivery.delivered, detail: delivery.detail });
      }

      if (method === "GET" && pathname === "/v1/messages/inbox") {
        const sessionId = url.searchParams.get("session_id");
        if (!sessionId) return this.sendJson(res, 400, { error: "session_id query param is required" });
        const unreadOnly = url.searchParams.get("unread") === "1";
        const messages = this.db.getInbox(sessionId, { unreadOnly });
        return this.sendJson(res, 200, { messages });
      }

      const ackMatch = /^\/v1\/messages\/([^/]+)\/ack$/.exec(pathname);
      if (method === "POST" && ackMatch) {
        const msg = this.db.markMessageStatus(decodeURIComponent(ackMatch[1]), "acked");
        if (!msg) return this.sendJson(res, 404, { error: "message not found" });
        return this.sendJson(res, 200, msg);
      }

      const replyMatch = /^\/v1\/messages\/([^/]+)\/reply$/.exec(pathname);
      if (method === "GET" && replyMatch) {
        const msgId = decodeURIComponent(replyMatch[1]);
        const existing = this.db.getReplies(msgId);
        if (existing.length > 0) {
          return this.sendJson(res, 200, { timed_out: false, reply: existing[0] });
        }
        const timeoutS = Math.max(1, Math.min(Number(url.searchParams.get("timeout_s") ?? 60), 1800));
        const reply = await new Promise<SessionMessage | null>((resolve) => {
          const waiter: ReplyWaiter = {
            resolve,
            timer: setTimeout(() => {
              this.replyWaiters.get(msgId)?.delete(waiter);
              resolve(null);
            }, timeoutS * 1000),
          };
          let set = this.replyWaiters.get(msgId);
          if (!set) {
            set = new Set();
            this.replyWaiters.set(msgId, set);
          }
          set.add(waiter);
          req.once("close", () => {
            clearTimeout(waiter.timer);
            this.replyWaiters.get(msgId)?.delete(waiter);
            resolve(null);
          });
        });
        if (!res.writableEnded) {
          return this.sendJson(res, 200, { timed_out: reply === null, reply });
        }
        return;
      }

      this.sendJson(res, 404, { error: "not found" });
    } catch (e) {
      this.sendJson(res, 500, { error: e instanceof Error ? e.message : String(e) });
    }
  }
}

export interface EnsureDaemonOptions {
  port: number;
  dbPath: string;
  tokenFile: string;
  host?: string;
}

/**
 * Connect to the local singleton SessionDaemon, starting it detached in the background
 * if nothing is listening on `port` yet.
 */
export async function ensureDaemon(opts: EnsureDaemonOptions): Promise<SessionClient> {
  const host = opts.host ?? "127.0.0.1";
  const url = `http://${host}:${opts.port}`;
  const token = loadOrCreateDaemonToken(opts.tokenFile);
  const client = new SessionClient(url, token);

  try {
    await client.health();
    return client;
  } catch {
    // Not running yet — spawn detached daemon process.
  }

  const entry = fileURLToPath(new URL("daemon-entry.js", import.meta.url));
  const child = spawn(process.execPath, [entry], {
    detached: true,
    stdio: "ignore",
    windowsHide: true,
    env: {
      ...process.env,
      AGENT_HUB_DAEMON_PORT: String(opts.port),
      AGENT_HUB_DAEMON_HOST: host,
      AGENT_HUB_SESSIONS_DB: opts.dbPath,
      AGENT_HUB_DAEMON_TOKEN_FILE: opts.tokenFile,
    },
  });
  child.unref();

  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 100));
    try {
      await client.health();
      return client;
    } catch {
      // Keep waiting until daemon binds.
    }
  }
  throw new Error(`session-daemon did not become ready on ${url} within 5s`);
}
