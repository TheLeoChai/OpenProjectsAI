import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { WebSocketServer, type WebSocket } from "ws";
import {
  SessionDb,
  providerKey,
  type DeliveryMode,
  type EnqueueMessageInput,
  type NotifyEvent,
  type RegisterSessionInput,
  type SessionMessage,
  type SessionRecord,
  type SessionStatus,
  type UpdateSessionPatch,
} from "./session-db.js";
import { SessionClient } from "./session-client.js";
import type { DaemonExtension, DaemonExtensionFactory } from "./remote/http.js";
import { ClaimStore } from "./claims.js";
import { EventBus } from "./events.js";
import { DAEMON_SENDER, DeliveryEngine, isUntrusted, renderEnvelope, type DeliveryOps, type RetryPolicy } from "./delivery/ladder.js";
import type { LivenessDeps } from "./delivery/liveness.js";
import { createChannelRegistry, type ChannelRegistry, type ProviderChannels } from "./wake.js";

export const DEFAULT_DAEMON_PORT = 8786;

/** Default life of a subscription (comms-contract.md 3). Checked lazily when an event arrives, so no timer. */
export const SUBSCRIPTION_TTL_MS = 12 * 60 * 60 * 1000;

const NOTIFY_EVENTS: readonly NotifyEvent[] = ["delivered", "reply", "turn_end", "completed", "failed", "waiting_input"];
/** Events a sender gets for a message when it does not say (comms-contract.md 3.1, and "sender is notified"). */
const DEFAULT_NOTIFY: readonly NotifyEvent[] = ["delivered", "failed", "reply", "turn_end"];
/** Events about the recipient's session rather than about one message: these become a subscription. */
const SESSION_EVENTS: readonly NotifyEvent[] = ["turn_end", "completed", "waiting_input"];

function pidIsAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** What a hook or relay may report to POST /v1/notify, and the session status it implies. */
const HOOK_EVENTS: Record<string, SessionStatus> = {
  turn_start: "running",
  turn_end: "idle",
  waiting_input: "waiting_input",
  completed: "idle",
  failed: "idle",
};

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
  /**
   * The communication contract (delivery ladder, idempotency, ordering, liveness, the event bus
   * served from this port). Off by default: with it off the daemon behaves exactly as before.
   * The daemon process turns it on with AGENT_HUB_COMMS=1.
   */
  comms?: boolean;
  /** Where the resume claims and the bus's wake targets live. Defaults to the directory of `dbPath`. */
  stateDir?: string;
  /** Provider channels (descriptor ops adapted to the ladder). Without them only the built-in channels exist. */
  channels?: ProviderChannels[] | ChannelRegistry;
  liveness?: LivenessDeps;
  retry?: Partial<RetryPolicy>;
  resumeSettleMs?: number;
  /** How long one channel op may run before the engine abandons it (see EngineOptions). */
  opTimeoutMs?: number;
  /** Timeout for resume and start ops (see EngineOptions). */
  resumeTimeoutMs?: number;
  /** Timeout for a pid-identity probe (see EngineOptions). */
  identityTimeoutMs?: number;
  /** How long a pid's identity is cached (see EngineOptions). */
  identityTtlMs?: number;
  /** How long a message with an ambiguous delivery waits for evidence before "delivery unconfirmed" (see EngineOptions). */
  confirmMs?: number;
  /**
   * How long POST /v1/messages waits for the first delivery attempt before answering 202 (accepted, delivery in
   * progress). Default 3 s, well inside a client's timeout. The body field `wait: false` answers 202 at once.
   */
  sendWaitMs?: number;
  /** Engine tuning, mostly for tests: see EngineOptions. */
  leaseMs?: number;
  statusTtlMs?: number;
  noticeRate?: { max: number; windowMs: number };
  retention?: { maxAgeMs: number; maxRows: number; pendingMaxAgeMs: number };
  /**
   * Remote access (cloud lanes, the GitHub relay): a module mounted in front of the daemon's own routes.
   * Off by default; the daemon process builds it only when `AGENT_HUB_REMOTE=1` or `remoteMcp.enabled`
   * says so (see daemon-entry.ts and src/remote/gateway.ts). Without one the daemon is unchanged.
   */
  extension?: DaemonExtensionFactory;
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
  /** The delivery engine, present only when the communication contract is on. */
  readonly engine: DeliveryEngine | null = null;
  /** The event bus served from this port, present only when the communication contract is on. */
  readonly bus: EventBus | null = null;
  private server: http.Server | null = null;
  private wss: WebSocketServer | null = null;
  private subs = new Set<WsSub>();
  private replyWaiters = new Map<string, Set<ReplyWaiter>>();
  private boundPort: number;
  private readonly host: string;
  private readonly token: string;
  private readonly comms: boolean;
  private readonly sendWaitMs: number;
  private readonly extension: DaemonExtension | null = null;

  constructor(opts: SessionDaemonOptions) {
    this.boundPort = opts.port;
    this.host = opts.host ?? "127.0.0.1";
    this.token = opts.token;
    this.comms = opts.comms === true;
    this.sendWaitMs = opts.sendWaitMs ?? 3000;
    this.db = new SessionDb(opts.dbPath);
    if (opts.extension) {
      this.extension = opts.extension({
        db: this.db,
        client: () => new SessionClient(this.address, this.token),
        stateDir: opts.stateDir ?? path.dirname(opts.dbPath),
      });
    }
    if (this.comms) {
      const stateDir = opts.stateDir ?? path.dirname(opts.dbPath);
      const channels = Array.isArray(opts.channels)
        ? createChannelRegistry(opts.channels, providerKey)
        : opts.channels;
      this.engine = new DeliveryEngine({
        db: this.db,
        claims: new ClaimStore(path.join(stateDir, "claims")),
        channels,
        builtinOps: (s) => this.builtinOps(s),
        liveness: opts.liveness,
        retry: opts.retry,
        resumeSettleMs: opts.resumeSettleMs,
        opTimeoutMs: opts.opTimeoutMs,
        resumeTimeoutMs: opts.resumeTimeoutMs,
        identityTimeoutMs: opts.identityTimeoutMs,
        identityTtlMs: opts.identityTtlMs,
        confirmMs: opts.confirmMs,
        leaseMs: opts.leaseMs,
        statusTtlMs: opts.statusTtlMs,
        noticeRate: opts.noticeRate,
        retention: opts.retention,
        log: (m) => console.error(`[session-daemon] ${m}`),
      });
      // Its own wake-target file: the hub's standalone bus keeps `wake-targets.json`, and two buses
      // draining one file would deliver every wake twice.
      this.bus = new EventBus(0, this.host, this.token, path.join(stateDir, "daemon-wake-targets.json"));
      this.bus.addSink((line) => this.broadcastRaw(null, line));
    }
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

    if (this.engine && this.bus) {
      this.bus.startEmbedded();
      // Anything still queued from before the last stop or crash is tried again now, in order.
      void this.engine.recover().catch((e) => console.error("[session-daemon] recovery failed:", e));
    }
  }

  async stop(): Promise<void> {
    for (const set of this.replyWaiters.values()) {
      for (const w of set) {
        clearTimeout(w.timer);
        w.resolve(null);
      }
    }
    this.replyWaiters.clear();
    this.extension?.stop?.();
    await this.engine?.stop();
    await this.bus?.stop();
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
    return this.broadcastRaw(targetSessionId, JSON.stringify(event));
  }

  private broadcastRaw(targetSessionId: string | null, payload: string): number {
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

  /** Subscribers that asked for exactly this session: a frame to a watch-everything monitor is not a delivery. */
  private broadcastToSession(sessionId: string, event: Record<string, unknown>): number {
    const payload = JSON.stringify(event);
    let sent = 0;
    for (const sub of this.subs) {
      if (sub.ws.readyState !== 1 || sub.sessionId !== sessionId) continue;
      sub.ws.send(payload);
      sent++;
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

  /** The channels the daemon provides itself, chosen by the session's registered channel_type. */
  private builtinOps(session: SessionRecord): DeliveryOps | undefined {
    const endpoint = session.channel_endpoint ?? {};
    const headers = (): Record<string, string> => {
      const h: Record<string, string> = { "content-type": "application/json" };
      if (endpoint.token) h.authorization = `Bearer ${String(endpoint.token)}`;
      return h;
    };
    const both = (op: NonNullable<DeliveryOps["wake"]>): DeliveryOps => ({ wake: op, deliver: op });

    switch (session.channel_type) {
      case "ws_monitor":
        return both({
          supported: true,
          mechanism: "ws",
          verified: "confirmed",
          run: async (req) => {
            const message = this.db.getMessage(req.message.msg_id);
            const n = this.broadcastToSession(session.session_id, { type: "session_message", message, envelope: req.envelope });
            return n > 0 ? { ok: true, detail: `ws(${n})` } : { ok: false, detail: "no websocket subscriber for this session" };
          },
        });
      case "opencode_http": {
        if (!endpoint.url || !endpoint.session_id) return undefined;
        // OpenCode has no separate wake: a prompt into an idle session starts a turn, into a busy one it queues.
        return both({
          supported: true,
          mechanism: "opencode_http",
          verified: "confirmed",
          run: async (req) => {
            const base = String(endpoint.url).replace(/\/$/, "");
            const res = await fetch(`${base}/session/${encodeURIComponent(String(endpoint.session_id))}/prompt_async`, {
              method: "POST",
              headers: headers(),
              body: JSON.stringify({ parts: [{ type: "text", text: req.envelope }] }),
              signal: AbortSignal.timeout(5000),
            });
            return res.ok
              ? { ok: true, detail: `HTTP ${res.status}`, mode: "queue" }
              : { ok: false, detail: `HTTP ${res.status}: ${(await res.text().catch(() => "")).slice(0, 120)}` };
          },
        });
      }
      case "webhook": {
        if (!endpoint.url) return undefined;
        return both({
          supported: true,
          mechanism: "webhook",
          verified: "confirmed",
          run: async (req) => {
            const res = await fetch(String(endpoint.url), {
              method: "POST",
              headers: headers(),
              body: JSON.stringify({ ...this.db.getMessage(req.message.msg_id), envelope: req.envelope }),
              signal: AbortSignal.timeout(5000),
            });
            return res.ok ? { ok: true, detail: `HTTP ${res.status}`, mode: "queue" } : { ok: false, detail: `HTTP ${res.status}` };
          },
        });
      }
      default:
        return undefined;
    }
  }

  /** The pre-contract delivery: kept byte for byte so the feature switch changes nothing when off. */
  private async deliverToChannel(msg: SessionMessage): Promise<{ delivered: boolean; detail: string }> {
    const target = this.db.getSession(msg.to_session_id);
    // Text from a remote cloud session or an outside event goes through the same untrusted envelope on every path,
    // this legacy one included; other messages keep the exact legacy shapes.
    const untrusted = isUntrusted(msg);
    const envelope = untrusted ? renderEnvelope(msg, this.db.getSession(msg.from_session_id)) : null;
    const wsSent = this.broadcast(msg.to_session_id, {
      type: "session_message",
      message: msg,
      ...(envelope ? { envelope } : {}),
    });

    if (target?.channel_type === "opencode_http" && target.channel_endpoint?.url && target.channel_endpoint?.session_id) {
      const base = String(target.channel_endpoint.url).replace(/\/$/, "");
      const sid = String(target.channel_endpoint.session_id);
      const headers: Record<string, string> = { "content-type": "application/json" };
      if (target.channel_endpoint.token) headers.authorization = `Bearer ${String(target.channel_endpoint.token)}`;
      const prompt = envelope ?? `[agent-hub message (${msg.kind}) from ${msg.from_session_id} | msg_id=${msg.msg_id}]\n${msg.body}`;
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
          body: JSON.stringify(envelope ? { ...msg, envelope } : msg),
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

  // ---------------------------------------------------------------- communication contract

  private static readonly COMMS_OFF = "communication contract is off: start the daemon with AGENT_HUB_COMMS=1";

  /**
   * Turn an address (comms-contract.md 1.4) into the session id a message is stored under. An id the
   * daemon has not seen yet is kept as written, so a message to a session that registers later still waits for it.
   */
  private resolveRecipient(address: string, hold = false): { id: string } | { error: string; status: number; candidates?: SessionRecord[] } {
    const r = this.db.resolveAddress(address);
    if (r.session) return { id: r.session.session_id };
    if (r.candidates.length > 1) return { error: r.reason ?? "ambiguous address", status: 409, candidates: r.candidates };
    if (hold) return { id: address.startsWith("session:") ? address.slice("session:".length) : address };
    // Fail fast: a message stored under a string nobody owns is a queue nobody will ever read.
    const live = this.db.liveNames();
    return {
      status: 404,
      error:
        `unknown recipient "${address}": no registered session has that id or name` +
        (live.length ? ` (registered names: ${live.join(", ")})` : "") +
        ". Pass hold: true to queue it for a session that has not registered yet.",
    };
  }

  private async postMessage(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const engine = this.engine!;
    const body = (await this.readJson(req)) as EnqueueMessageInput & { notify?: NotifyEvent[]; mode?: DeliveryMode; wait?: boolean };
    const waitForDelivery = body.wait !== false;
    delete body.wait;
    if (!body.from_session_id || !body.to_session_id || !body.kind || typeof body.body !== "string") {
      return this.sendJson(res, 400, { error: "from_session_id, to_session_id, kind, and body are required" });
    }
    if (body.mode !== undefined && body.mode !== "steer" && body.mode !== "queue") {
      return this.sendJson(res, 400, { error: 'mode must be "steer" or "queue"' });
    }
    if (body.notify !== undefined && (!Array.isArray(body.notify) || body.notify.some((e) => !NOTIFY_EVENTS.includes(e)))) {
      return this.sendJson(res, 400, { error: `notify must be a list of: ${NOTIFY_EVENTS.join(", ")}` });
    }
    const to = this.resolveRecipient(body.to_session_id, body.hold === true);
    if ("error" in to) {
      return this.sendJson(res, to.status, {
        error: to.error,
        candidates: to.candidates?.map((c) => ({ session_id: c.session_id, name: c.name, provider: providerKey(c), account: c.account })),
      });
    }

    const system = body.metadata?.system === true || body.from_session_id === DAEMON_SENDER;
    const wanted: NotifyEvent[] = system ? [] : body.notify ?? (body.kind === "reply" ? [] : [...DEFAULT_NOTIFY]);
    const enqueued = this.db.enqueueIdempotent({
      ...body,
      to_session_id: to.id,
      notify: wanted.filter((e) => e === "delivered" || e === "failed"),
    });
    const sessionEvents = wanted.filter((e) => SESSION_EVENTS.includes(e));
    if (sessionEvents.length) {
      this.db.upsertSubscription({
        subscriber_session_id: body.from_session_id,
        session_id: to.id,
        events: sessionEvents,
        ttl_ms: SUBSCRIPTION_TTL_MS,
      });
    }

    const msg = enqueued.message;
    if (enqueued.created) engine.noteEnqueued();
    if (msg.reply_to_msg_id) this.resolveReplyWaiters(msg.reply_to_msg_id, msg);
    const target = this.db.getSession(to.id);
    // Websocket watchers see the message arrive. A session whose own channel is the websocket gets it from the ladder instead.
    if (enqueued.created && target?.channel_type !== "ws_monitor") {
      this.broadcast(to.id, { type: "session_message", message: msg, ...(isUntrusted(msg) ? { envelope: renderEnvelope(msg, this.db.getSession(msg.from_session_id)) } : {}) });
    }

    // The message is stored; delivering it can take long (a queue that waits 15 s for its turn, an exec
    // resume that waits a minute), and a client that times out and resends would send it twice. So answer
    // when the first attempt ends, or after `sendWaitMs` (or at once with `wait: false`) with 202 and the
    // msg_id, and let the delivery finish on its own: the msg_id is what the caller polls or resends with.
    const delivery = engine.submit(msg.msg_id).catch(() => null);
    const first = waitForDelivery
      ? await Promise.race([
          delivery.then((m) => ({ done: true as const, m })),
          new Promise<{ done: false }>((resolve) => {
            const t = setTimeout(() => resolve({ done: false }), this.sendWaitMs);
            t.unref?.();
          }),
        ])
      : { done: false as const };
    if (!first.done) {
      const now = this.db.getMessage(msg.msg_id) ?? msg;
      return this.sendJson(res, 202, {
        accepted: true,
        msg_id: msg.msg_id,
        message: now,
        delivered: now.delivery_status === "delivered" || now.delivery_status === "acked",
        detail: now.delivery_detail ?? "accepted; delivery in progress",
        duplicate: !enqueued.created,
        rung: null,
        state: null,
        mode_used: now.mode_used,
        registered: target !== null,
      });
    }
    const latest = first.m ?? msg;
    const attempt = engine.takeResult(msg.msg_id);
    return this.sendJson(res, 200, {
      accepted: true,
      msg_id: msg.msg_id,
      message: latest,
      delivered: latest.delivery_status === "delivered" || latest.delivery_status === "acked",
      detail: latest.delivery_detail ?? attempt?.detail ?? "queued in inbox",
      duplicate: !enqueued.created,
      rung: attempt?.rung ?? null,
      state: attempt?.state ?? null,
      mode_used: latest.mode_used,
      registered: target !== null,
    });
  }

  private async postNotify(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const engine = this.engine!;
    const bus = this.bus!;
    const body = (await this.readJson(req)) as Record<string, unknown>;
    const event = typeof body.event === "string" ? body.event : null;

    // The bus's old inbound webhook shape: republish to every listener.
    if (!event) {
      bus.publish({ ...(body as { type?: string }), type: typeof body.type === "string" ? body.type : "external" });
      return this.sendJson(res, 202, { ok: true, published: true });
    }
    if (!(event in HOOK_EVENTS)) {
      return this.sendJson(res, 400, { error: `event must be one of: ${Object.keys(HOOK_EVENTS).join(", ")}` });
    }

    const str = (k: string) => (typeof body[k] === "string" && body[k] ? (body[k] as string) : null);
    const session =
      (str("session_id") ? this.db.getSession(str("session_id")!) : null) ??
      (str("provider_session_id") ? this.db.findByProviderSessionId(str("provider_session_id")!, str("provider")) : null) ??
      (str("agent_id") ? this.db.findByAgentId(str("agent_id")!) : null);
    const preview = str("last_assistant_message")?.slice(0, 4000) ?? null;

    if (!session) {
      bus.publish({ type: event, agent_id: str("agent_id") ?? undefined, session_id: str("session_id") ?? undefined, preview });
      return this.sendJson(res, 404, { error: "unknown session: register it first", published: true });
    }

    // A cloud task has no local process whose turns we track: its turn events leave it "cloud", and
    // only completed or failed end it (a terminal state a late event does not reopen).
    const wasCloud = session.status === "cloud";
    const cloudEnded = session.status === "cloud_finished" || session.status === "cloud_failed";
    const patch: UpdateSessionPatch = { status: HOOK_EVENTS[event] };
    if (wasCloud) patch.status = event === "completed" ? "cloud_finished" : event === "failed" ? "cloud_failed" : "cloud";
    else if (cloudEnded) delete patch.status;
    if (typeof body.pid === "number" && body.pid > 0) patch.adapter_pid = body.pid;
    // The process that just sent this event is alive, so a recorded pid that is not running is stale
    // (a resumed session under a new process). Left in place it would read as "stopped" and be resumed again.
    else if (session.adapter_pid && !pidIsAlive(session.adapter_pid)) patch.adapter_pid = null;
    const updated = this.db.updateSession(session.session_id, patch) ?? session;
    this.broadcast(updated.parent_session_id, { type: "session_updated", session: updated });

    // The lane confirms it read these messages (the same as POST /v1/messages/:id/ack, for a lane that
    // can only reach the daemon through /v1/notify, such as a GitHub relay or a cloud MCP call).
    const acked = Array.isArray(body.acked_msg_ids) ? body.acked_msg_ids.filter((x): x is string => typeof x === "string") : [];
    for (const id of acked) {
      if (this.db.getMessage(id)?.to_session_id === updated.session_id) engine.onAck(id);
    }
    if (wasCloud && (updated.status === "cloud_finished" || updated.status === "cloud_failed")) engine.onCloudEnded(updated);

    bus.publish({
      type: event,
      agent_id: updated.agent_id ?? updated.session_id,
      session_id: updated.session_id,
      name: updated.name ?? undefined,
      provider: providerKey(updated),
      preview,
      ...(str("error") ? { error: str("error") } : {}),
    });

    const who = `${updated.name ?? updated.session_id} (${providerKey(updated)}/${updated.account ?? "main"})`;
    const text: Record<string, string> = {
      turn_end: `Agent ${who} finished a turn.`,
      completed: `Agent ${who} completed.`,
      failed: `Agent ${who} failed${str("error") ? `: ${str("error")}` : ""}.`,
      waiting_input: `Agent ${who} is waiting for input.`,
    };
    // A turn that only notices caused does not notify anyone in turn: that is what stops two sessions
    // that watch each other from echoing forever. A turn a peer's message or a human caused does.
    const turnLevel = event === "turn_end" || event === "completed" || event === "failed";
    const noticeCaused = turnLevel && session.turn_cause === "notice";
    // Only the echo back to whoever's notice caused the turn is held back; anyone else watching this
    // session (an orchestrator above it in a chain) still hears. Only sources actually recorded are
    // excluded: a system message with no source_session_id names nobody to hold back, so it must not
    // silence the session's other subscribers.
    const sources = noticeCaused ? new Set(session.notice_sources) : undefined;
    if (turnLevel) this.db.setTurnCause(updated.session_id, null);
    let notified = 0;
    if (text[event]) {
      notified = engine.fanout(
        updated,
        event as NotifyEvent,
        preview ? `${text[event]}\n\nLast message:\n${preview}` : text[event],
        str("event_id") ?? undefined,
        { exclude: sources },
      );
    }
    // A message whose delivery was ambiguous may show in its transcript now that it has run a turn.
    if (turnLevel) void engine.confirmPending(updated.session_id).catch(() => undefined);
    // Its own queue may be deliverable now: it is idle or running again with a known state.
    engine.onLivenessChange(updated.session_id);
    return this.sendJson(res, 200, {
      ok: true,
      session_id: updated.session_id,
      status: updated.status,
      notified,
      ...(sources && sources.size > 0 ? { suppressed: "the notice's own sender is not told back; the turn was caused only by notices" } : {}),
    });
  }

  private async handleComms(
    method: string,
    pathname: string,
    url: URL,
    req: http.IncomingMessage,
    res: http.ServerResponse,
  ): Promise<boolean> {
    const engine = this.engine!;

    if (method === "POST" && pathname === "/v1/notify") {
      await this.postNotify(req, res);
      return true;
    }

    const statusMatch = /^\/v1\/sessions\/([^/]+)\/status$/.exec(pathname);
    if (method === "GET" && statusMatch) {
      const r = this.db.resolveAddress(decodeURIComponent(statusMatch[1]));
      if (!r.session) {
        this.sendJson(res, r.candidates.length ? 409 : 404, {
          error: r.reason ?? "session not found",
          candidates: r.candidates.map((c) => c.session_id),
          nearest: this.db.liveNames(),
        });
        return true;
      }
      const s = r.session;
      const probe = await engine.probe(s);
      const waiting = this.db.queuedFor(s.session_id);
      this.sendJson(res, 200, {
        session_id: s.session_id,
        name: s.name,
        provider: providerKey(s),
        account: s.account,
        human_attended: s.human_attended,
        channel_type: s.channel_type,
        recorded_status: s.status,
        state: probe.state,
        evidence: probe.evidence,
        queued: waiting.length,
        waiting: waiting.slice(0, 5).map((m) => ({
          msg_id: m.msg_id,
          attempts: m.attempts,
          next_attempt_at: m.next_attempt_at,
          why: m.delivery_detail,
        })),
      });
      return true;
    }

    const drainMatch = /^\/v1\/sessions\/([^/]+)\/drain$/.exec(pathname);
    if (method === "POST" && drainMatch) {
      const id = decodeURIComponent(drainMatch[1]);
      if (!this.db.getSession(id)) {
        this.sendJson(res, 404, { error: "session not found" });
        return true;
      }
      const out = await engine.drainForHook(id);
      this.sendJson(res, 200, { ...out, text: out.messages.map((m) => m.envelope).join("\n\n") });
      return true;
    }

    if (method === "GET" && pathname === "/v1/resolve") {
      const address = url.searchParams.get("address");
      if (!address) {
        this.sendJson(res, 400, { error: "address query param is required" });
        return true;
      }
      const r = this.db.resolveAddress(address);
      if (r.session) this.sendJson(res, 200, { session: r.session });
      else {
        this.sendJson(res, r.candidates.length ? 409 : 404, {
          error: r.reason ?? "no such session",
          candidates: r.candidates.map((c) => ({ session_id: c.session_id, name: c.name, provider: providerKey(c), account: c.account })),
          nearest: this.db.liveNames(),
        });
      }
      return true;
    }

    if (method === "POST" && pathname === "/v1/subscriptions") {
      const body = (await this.readJson(req)) as { subscriber?: string; session?: string; events?: NotifyEvent[]; ttl_s?: number };
      if (!body.subscriber || !body.session || !Array.isArray(body.events) || body.events.length === 0) {
        this.sendJson(res, 400, { error: "subscriber, session and a non-empty events list are required" });
        return true;
      }
      if (body.events.some((e) => !NOTIFY_EVENTS.includes(e))) {
        this.sendJson(res, 400, { error: `events must be from: ${NOTIFY_EVENTS.join(", ")}` });
        return true;
      }
      const watched = this.db.resolveAddress(body.session);
      if (!watched.session) {
        this.sendJson(res, watched.candidates.length ? 409 : 404, { error: watched.reason ?? "session not found", nearest: this.db.liveNames() });
        return true;
      }
      const subscriber = this.resolveRecipient(body.subscriber);
      if ("error" in subscriber) {
        this.sendJson(res, subscriber.status, { error: subscriber.error });
        return true;
      }
      const ttl = Math.min(Math.max(Number(body.ttl_s ?? SUBSCRIPTION_TTL_MS / 1000), 1), 7 * 24 * 3600) * 1000;
      this.sendJson(
        res,
        200,
        this.db.upsertSubscription({
          subscriber_session_id: subscriber.id,
          session_id: watched.session.session_id,
          events: body.events,
          ttl_ms: ttl,
        }),
      );
      return true;
    }

    if (method === "GET" && pathname === "/v1/subscriptions") {
      this.sendJson(res, 200, {
        subscriptions: this.db.listSubscriptions({
          subscriber_session_id: url.searchParams.get("subscriber") ?? undefined,
          session_id: url.searchParams.get("session_id") ?? undefined,
        }),
      });
      return true;
    }

    const subMatch = /^\/v1\/subscriptions\/([^/]+)$/.exec(pathname);
    if (method === "DELETE" && subMatch) {
      const removed = this.db.deleteSubscription(decodeURIComponent(subMatch[1]));
      this.sendJson(res, removed ? 200 : 404, removed ? { ok: true } : { error: "subscription not found" });
      return true;
    }

    // The event bus, served from this port: /v1/wait, /v1/events (SSE; the websocket is on the same path), /v1/recent.
    if (method === "GET" && (pathname === "/v1/wait" || pathname === "/v1/events" || pathname === "/v1/recent")) {
      return this.bus!.serve(pathname.slice(3), req, res, url);
    }

    return false;
  }

  /** Whether a patch can change what the ladder would do for the session's queued messages. */
  private static touchesLiveness(patch: UpdateSessionPatch): boolean {
    return (
      patch.status !== undefined ||
      patch.channel_type !== undefined ||
      patch.channel_endpoint !== undefined ||
      patch.adapter_pid !== undefined ||
      patch.provider_session_id !== undefined ||
      patch.human_attended !== undefined
    );
  }

  private async handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const url = new URL(req.url ?? "/", this.address);
    const pathname = url.pathname;
    const method = req.method ?? "GET";

    // First: the extension answers health with less than the daemon's own when the request came through the tunnel.
    if (this.extension) {
      try {
        if (await this.extension.handle(req, res, url, this.authorized(req))) return;
      } catch (e) {
        console.error("[session-daemon] remote extension failed:", e instanceof Error ? e.message : e);
        if (!res.headersSent) this.sendJson(res, 500, { error: "internal error" });
        return;
      }
    }

    if (method === "GET" && pathname === "/v1/health") {
      this.sendJson(res, 200, {
        ok: true,
        pid: process.pid,
        db: this.db.dbPath,
        sessions: this.db.countSessions(),
        comms: this.comms,
      });
      return;
    }

    if (!this.authorized(req)) {
      this.sendJson(res, 401, { error: "unauthorized" });
      return;
    }

    try {
      if (this.comms) {
        if (await this.handleComms(method, pathname, url, req, res)) return;
      } else if (
        pathname === "/v1/notify" ||
        pathname === "/v1/resolve" ||
        pathname === "/v1/subscriptions" ||
        pathname.startsWith("/v1/subscriptions/") ||
        /^\/v1\/sessions\/[^/]+\/(status|drain)$/.test(pathname) ||
        pathname === "/v1/wait" ||
        pathname === "/v1/recent"
      ) {
        return this.sendJson(res, 404, { error: SessionDaemon.COMMS_OFF });
      }

      if (method === "POST" && pathname === "/v1/sessions/register") {
        const body = (await this.readJson(req)) as RegisterSessionInput;
        if (!body.cli_type) return this.sendJson(res, 400, { error: "cli_type is required" });
        let nameRequested: string | undefined;
        const nested = this.db.isNestedHubOfOwner(body); // decided before the row changes
        if (this.comms && body.name && !nested) {
          // Names are unique among sessions that are not stopped (comms-contract.md 1.4).
          const wanted = body.name;
          body.name = this.db.uniqueName(wanted, body.session_id ?? "");
          if (body.name !== wanted) nameRequested = wanted;
        }
        const session = this.db.registerSession(body);
        this.broadcast(session.parent_session_id, { type: "session_registered", session });
        // Messages held for this name (sent with hold: true before it existed) are now this session's.
        if (this.engine) this.db.adoptPending(session);
        this.engine?.onLivenessChange(session.session_id);
        // A hub registering: remember who it is, and notice hubs that died since (their sessions are ghosts).
        if (this.engine && !nested) void this.engine.noteHubRegistered(session).catch(() => undefined);
        return this.sendJson(res, 200, nameRequested ? { ...session, name_requested: nameRequested } : session);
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
          if (SessionDaemon.touchesLiveness(patch)) this.engine?.onLivenessChange(id);
          return this.sendJson(res, 200, updated);
        }
      }

      if (method === "POST" && pathname === "/v1/messages") {
        if (this.comms) return await this.postMessage(req, res);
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
        const ackId = decodeURIComponent(ackMatch[1]);
        // With the contract on, an ack is also what completes a delivery the Stop hook was holding.
        const msg = this.engine ? this.engine.onAck(ackId) : this.db.markMessageStatus(ackId, "acked");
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
      const message = e instanceof Error ? e.message : String(e);
      // A msg_id reused for a different message is the client's mistake, not a server fault.
      this.sendJson(res, /already used by a different message/.test(message) ? 409 : 500, { error: message });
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
