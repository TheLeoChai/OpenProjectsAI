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
  publicSession,
  type Chain,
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
import { withBothNames } from "./names.js";
import { EventBus } from "./events.js";
import { DAEMON_SENDER, DeliveryEngine, isUntrusted, renderEnvelope, type DeliveryOps, type RetryPolicy } from "./delivery/ladder.js";
import type { LivenessDeps } from "./delivery/liveness.js";
import { createChannelRegistry, type ChannelRegistry, type ProviderChannels, type StdioServerSpec } from "./wake.js";
import { uplinkMcpServer } from "./nesting.js";
import { HUB_POSTURE_KEYS } from "./channels/resume-posture.js";
import { evaluate, hookReason, hookVerdict, loadPolicy } from "./policy/evaluate.js";
import { OWNED_BUDGET_MS, OwnedRegistry, verifyOwned, type VerifyOptions } from "./policy/owned.js";
import { peerPid, stopAncestry, warmAncestry } from "./policy/ancestry.js";
import { failClosedWarning } from "./setup-policy.js";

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
  // The hub stopped an idle agent's adapter to free memory (src/registry.ts, reapIdle). It is resumable, and the hub
  // that reaped it still serves its inbox and resumes it for a message, so it stays idle for the ladder.
  reaped: "idle",
};

/**
 * The notice text for each turn-level event of a POST /v1/notify report. A turn that ended with the agent's background
 * work still running says so first, so its watcher knows the reply is not the result and can send the agent back; a
 * turn a usage limit stopped says when it resets and that the same agent can be continued.
 */
export function noticeTexts(who: string, body: Record<string, unknown>): Record<string, string> {
  const str = (k: string) => (typeof body[k] === "string" && body[k] ? (body[k] as string) : null);
  const jobs = Array.isArray(body.background_jobs) ? body.background_jobs.filter((j): j is string => typeof j === "string") : [];
  const background =
    str("warning") === "background_jobs_running"
      ? ` Warning (background_jobs_running): its turn ended while background work it started is still running${jobs.length ? `: ${jobs.slice(0, 5).join(", ")}${jobs.length > 5 ? `, and ${jobs.length - 5} more` : ""}` : ""}. ` +
        "Its reply may not be the real result; send it back to wait for that work and report."
      : "";
  const rl = body.rate_limited !== null && typeof body.rate_limited === "object" ? (body.rate_limited as Record<string, unknown>) : null;
  const resets = rl && typeof rl.resets_at === "string" ? rl.resets_at : null;
  const retry = rl && typeof rl.retry_at === "string" ? rl.retry_at : null;
  const failed = rl
    ? `Agent ${who} was stopped by a usage or rate limit${resets ? ` that resets at ${resets}` : " (no reset time given)"}. ` +
      (rl.claim_released === false
        ? "It is kept as rate_limited on the same session, but only the error text says it was a limit, so its claim is kept: " +
          "check what it did, release it with agent_release_claim, then agent_send to it."
        : "It is kept as rate_limited on the same session, with no pending claim: agent_send to it after the reset continues it" +
          (retry ? `; the hub will retry it by itself at ${retry}.` : "."))
    : `Agent ${who} failed${str("error") ? `: ${str("error")}` : ""}.`;
  return {
    turn_end: `Agent ${who} finished a turn.${background}`,
    completed: `Agent ${who} completed.${background}`,
    failed,
    waiting_input: `Agent ${who} is waiting for input.`,
  };
}

interface ReplyWaiter {
  resolve: (msg: SessionMessage | null) => void;
  timer: NodeJS.Timeout;
}

/** Who a request or websocket is: the daemon's own admin token, or one session's credential. */
type Caller = { admin: true } | { admin: false; session_id: string };
const ADMIN: Caller = { admin: true };
/** Prefixes of the msg_ids the daemon gives its own notices (receipts, event notices, chain and cap notices). */
const RESERVED_MSG_ID = /^(notice|evt|chainlimit|suppressed|wait-summary|paircap|sys|relay):/i;

interface WsSub {
  /** The daemon token. Anything else sees only frames addressed to its own session. */
  admin: boolean;
  ws: WebSocket;
  sessionId: string | null; // null = subscribe to all sessions
}

const REGISTER_BUDGET_MS = 10_000;
/** Channels whose own delivery is the session's websocket subscription: the ladder carries the message, so the arrival frame is not sent a second time. */
const OWN_WS_CHANNELS: ReadonlySet<string> = new Set(["ws_monitor", "dsh_ws"]);

export interface SessionDaemonOptions {
  port: number;
  host?: string;
  dbPath: string;
  token: string;
  /**
   * The communication contract (delivery ladder, idempotency, ordering, liveness, the event bus
   * served from this port). Off by default: with it off the daemon behaves exactly as before.
   * The daemon process turns it on with OPENPROJECTS_COMMS=1.
   */
  comms?: boolean;
  /** Where the resume claims and the bus's wake targets live. Defaults to the directory of `dbPath`. */
  stateDir?: string;
  /** Provider channels (descriptor ops adapted to the ladder). Without them only the built-in channels exist. */
  channels?: ProviderChannels[] | ChannelRegistry;
  liveness?: LivenessDeps;
  retry?: Partial<RetryPolicy>;
  resumeSettleMs?: number;
  unresumableMs?: number;
  /** See EngineOptions.uncertainRecheckMs. */
  uncertainRecheckMs?: number;
  uncertainRecheckForMs?: number;
  /** See EngineOptions.heldRecheckMs. */
  heldRecheckMs?: number;
  /** How often hub pids are checked for a hub killed without a word (see EngineOptions). */
  hubSweepMs?: number;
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
  /** Hops a chain of messages caused by notices or replies may take before it is stopped. Default 8. */
  maxChainHops?: number;
  /** Messages and notices one chain may hold in all. Default 24. */
  maxChainMessages?: number;
  /** Real messages from one session to another per window, and per hour. Default 6 a minute, 60 an hour. */
  pairRate?: { max: number; windowMs: number; hourly?: number; daily?: number };
  /**
   * Hosts or origins a session credential may point a channel URL at, besides the origins an admin
   * registered a channel for (the hub's own inbox). Default none.
   */
  webhookAllow?: string[];
  /**
   * The policy file `POST /v1/hooks/decide` evaluates (the next-phase design, section 1). Unset: the policy step is
   * not set up and the route answers 404 (design rule 3).
   */
  policyFile?: string | null;
  /** How `hub_owned` claims are checked (src/policy/owned.ts): the records' folder and the process table. Tests set it. */
  owned?: VerifyOptions & { peer?: (clientPort: number, serverPort: number) => Promise<number | null> };
  retention?: { maxAgeMs: number; maxRows: number; pendingMaxAgeMs: number };
  /**
   * Remote access (cloud lanes, the GitHub relay): a module mounted in front of the daemon's own routes.
   * Off by default; the daemon process builds it only when `OPENPROJECTS_REMOTE=1` or `remoteMcp.enabled`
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
  /** The providers whose cloud lanes this daemon's reply poller reads (set by daemon-entry when it starts the poller). */
  cloudPoll: string[] = [];
  private readonly sendWaitMs: number;
  private readonly extension: DaemonExtension | null = null;

  constructor(opts: SessionDaemonOptions) {
    this.boundPort = opts.port;
    this.host = opts.host ?? "127.0.0.1";
    this.token = opts.token;
    this.comms = opts.comms === true;
    this.sendWaitMs = opts.sendWaitMs ?? 3000;
    this.webhookAllow = new Set(opts.webhookAllow ?? []);
    this.policyFile = opts.policyFile ?? null;
    this.owned = opts.owned ?? {};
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
        ? createChannelRegistry(opts.channels, providerKey, (s) => s.cli_type.toLowerCase().replace(/^acp-/, "").replace(/-code$/, ""))
        : opts.channels;
      this.engine = new DeliveryEngine({
        db: this.db,
        claims: new ClaimStore(path.join(stateDir, "claims")),
        channels,
        builtinOps: (s) => this.builtinOps(s),
        liveness: opts.liveness,
        retry: opts.retry,
        resumeSettleMs: opts.resumeSettleMs,
        unresumableMs: opts.unresumableMs,
        uncertainRecheckMs: opts.uncertainRecheckMs,
        uncertainRecheckForMs: opts.uncertainRecheckForMs,
        heldRecheckMs: opts.heldRecheckMs,
        hubSweepMs: opts.hubSweepMs,
        opTimeoutMs: opts.opTimeoutMs,
        resumeTimeoutMs: opts.resumeTimeoutMs,
        identityTimeoutMs: opts.identityTimeoutMs,
        identityTtlMs: opts.identityTtlMs,
        confirmMs: opts.confirmMs,
        leaseMs: opts.leaseMs,
        statusTtlMs: opts.statusTtlMs,
        noticeRate: opts.noticeRate,
        maxChainHops: opts.maxChainHops,
        maxChainMessages: opts.maxChainMessages,
        pairRate: opts.pairRate,
        retention: opts.retention,
        log: (m) => console.error(`[session-daemon] ${m}`),
        uplinkFor: (s) => this.uplinkFor(s),
        onMessage: (msg) => {
          if (msg.reply_to_msg_id) this.resolveReplyWaiters(msg.reply_to_msg_id, msg);
          if (!OWN_WS_CHANNELS.has(this.db.getSession(msg.to_session_id)?.channel_type ?? "")) this.broadcast(msg.to_session_id, { type: "session_message", message: msg });
        },
      });
      // Its own wake-target file: the hub's standalone bus keeps `wake-targets.json`, and two buses
      // draining one file would deliver every wake twice.
      this.bus = new EventBus(0, this.host, this.token, path.join(stateDir, "daemon-wake-targets.json"));
      this.bus.addSink((line) => this.broadcastRaw(null, line));
    }
  }

  /**
   * The uplink a resumed hub agent gets as its only MCP server: this daemon, the agent's own session and parent, and a
   * fresh secret scoped to that session (the old process, which held the previous one, is gone: only a stopped session is
   * resumed). Only for an agent a hub started (it has a parent and an agent id); a hand-started session keeps its own servers.
   */
  private uplinkFor(session: SessionRecord): StdioServerSpec | null {
    if (!this.comms || !session.parent_session_id || !session.agent_id) return null;
    const secret = randomBytes(24).toString("hex");
    this.db.setSecret(session.session_id, secret);
    const server = uplinkMcpServer({
      daemonUrl: this.address,
      daemonToken: secret,
      uplinkToken: secret,
      parentSessionId: session.parent_session_id,
      selfSessionId: session.session_id,
      comms: true,
    });
    return { name: server.name, command: server.command, args: server.args, env: Object.fromEntries(server.env.map((e) => [e.name, e.value])) };
  }

  get address(): string {
    return `http://${this.host}:${this.boundPort}`;
  }

  get port(): number {
    return this.boundPort;
  }

  async start(): Promise<void> {
    if (this.policyFile) {
      // The ownership proof reads a hook's ancestor chain through a worker whose startup is paid here, not in a hook's
      // wait; and records left by adapters that died with their hub are dropped (review of PR #15, T1 and T3).
      if (!this.owned.lookup) warmAncestry();
      // A policy.json from before the current defaults lacks their credential rules; say so, as `setup policy` does (V2).
      try {
        for (const w of failClosedWarning(loadPolicy(this.policyFile), this.policyFile)) console.error(`[session-daemon] ${w}`);
      } catch {
        // An unreadable policy is reported by every decide call (500).
      }
    }
    const server = http.createServer((req, res) => void this.handle(req, res));
    this.server = server;
    const wss = new WebSocketServer({ server, path: "/v1/events" });
    this.wss = wss;

    wss.on("connection", (ws, req) => {
      const url = new URL(req.url ?? "/", this.address);
      const token =
        url.searchParams.get("token") ??
        (req.headers.authorization?.startsWith("Bearer ") ? req.headers.authorization.slice(7) : null);
      if (token !== this.token && !(this.comms && token && this.db.sessionForSecret(token))) {
        ws.close(1008, "unauthorized");
        return;
      }
      const sessionId = url.searchParams.get("session_id");
      // A session credential (contract on) may listen to its own session and nothing else.
      const admin = token === this.token;
      if (!admin) {
        const owner = this.comms && token ? this.db.sessionForSecret(token) : null;
        if (!owner || sessionId !== owner) {
          ws.close(1008, "unauthorized");
          return;
        }
      }
      const sub: WsSub = { admin, ws, sessionId: sessionId || null };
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
    stopAncestry();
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

  private readonly callers = new WeakMap<http.IncomingMessage, Caller>();
  private readonly webhookAllow: Set<string>;
  private readonly policyFile: string | null;
  private readonly owned: NonNullable<SessionDaemonOptions["owned"]>;
  /** The hub-started adapters, registered by the hub (src/policy/owned.ts). In memory only: a restart forgets them. */
  private readonly ownedReg = new OwnedRegistry();
  /** Hook claims that named a token this daemon has no record of (after a restart, until the hub registers again). Health shows it, so the hub registers its adapters again (W3). */
  private ownedUnknown = 0;

  /** An admin registered this session with a channel URL: that origin is trusted for as long as the session lives. */
  private trustChannel(sessionId: string, endpoint: Record<string, unknown> | null | undefined): void {
    const raw = endpoint?.url;
    if (typeof raw !== "string") return;
    try {
      this.db.trustOrigin(new URL(raw).origin, sessionId);
    } catch {
      // Not a URL: urlChannelDenied already refused it for a session credential; nothing to trust.
    }
  }

  /**
   * Whether a channel endpoint's URL may be set by this caller. The daemon POSTs to it, so a session credential
   * (an agent) may only use an origin a live session was registered with by an admin (the hub's inbox) or one the
   * admin allowlisted; any other URL would let an agent make the daemon call a service of its choosing. Trust ends
   * with the session that earned it, so a port reused by another service later is not reachable this way.
   */
  private urlChannelDenied(caller: Caller, endpoint: Record<string, unknown> | null | undefined): string | null {
    const raw = endpoint?.url;
    if (raw === undefined || raw === null) return null;
    let origin: string;
    let host: string;
    try {
      const u = new URL(String(raw));
      if (u.protocol !== "http:" && u.protocol !== "https:") throw new Error("scheme");
      origin = u.origin;
      host = u.hostname;
    } catch {
      return "channel_endpoint.url must be an http or https URL";
    }
    if (caller.admin) return null;
    if (this.db.isTrustedOrigin(origin) || this.webhookAllow.has(origin) || this.webhookAllow.has(host)) return null;
    return `a session credential may not point a channel at ${origin}: only the hub's own inbox or an origin the daemon's webhookAllow lists`;
  }

  /**
   * The posture a resume runs with (`hub_permission_mode`, `hub_tools`, ...) is the hub's to write, with the daemon token.
   * A session credential writing its endpoint cannot set or change it (a worker must not grant itself the vendor's
   * approve-everything flag); what the hub recorded is kept, since an endpoint write replaces the whole endpoint.
   */
  private keepHubPosture(caller: Caller, endpoint: Record<string, unknown> | null | undefined, sessionId: string | undefined): Record<string, unknown> | null | undefined {
    if (caller.admin || endpoint === undefined) return endpoint;
    const recorded = sessionId ? this.db.getSession(sessionId)?.channel_endpoint : null;
    const kept = Object.fromEntries(HUB_POSTURE_KEYS.filter((k) => recorded && k in recorded).map((k) => [k, recorded![k]]));
    if (endpoint === null) return Object.keys(kept).length ? kept : null;
    const rest = Object.fromEntries(Object.entries(endpoint).filter(([k]) => !(HUB_POSTURE_KEYS as readonly string[]).includes(k)));
    return { ...rest, ...kept };
  }

  /**
   * A session credential may not name a provider conversation another session's row already holds (audit round 19,
   * R19-4): a child row on its own conversation (or another agent's) would resume that conversation outside the posture
   * the hub recorded for it. Undefined when the write is allowed.
   */
  private providerSessionTaken(caller: Caller, providerSessionId: unknown, sessionId: string | undefined): string | undefined {
    if (caller.admin || providerSessionId === undefined || providerSessionId === null || providerSessionId === "") return undefined;
    // Compared trimmed and without case (providerSessionHolders). Vendors' ids are UUIDs and similar: anything outside
    // ASCII letters, digits and `._:-` (whitespace, zero-width and other Unicode) could pass for another row's id.
    if (typeof providerSessionId !== "string" || !/^[A-Za-z0-9._:-]+$/.test(providerSessionId)) return "provider_session_id may hold only ASCII letters, digits and . _ : -";
    const holder = this.db.providerSessionHolders(providerSessionId).find((id) => id !== sessionId);
    return holder
      ? `provider_session_id ${providerSessionId} belongs to session ${holder}; a session credential cannot register another row on that conversation`
      : undefined;
  }

  /** The daemon token is admin. With the contract on a session's own secret is accepted too, scoped to that session. */
  private callerOf(req: http.IncomingMessage): Caller | null {
    const header = req.headers.authorization;
    if (header === `Bearer ${this.token}`) return ADMIN;
    if (!this.comms || !header?.startsWith("Bearer ")) return null;
    const id = this.db.sessionForSecret(header.slice(7));
    return id ? { admin: false, session_id: id } : null;
  }

  /** A session as clients see it: without the credentials in its channel endpoint (contract on). */
  private pub<T extends { channel_endpoint: Record<string, unknown> | null }>(s: T): T {
    return this.comms ? publicSession(s) : s;
  }

  /**
   * What a session credential may call. Everything else needs the daemon token. Checks that depend on the
   * body (who a message is from, which session a registration or subscription is for) are in the handlers.
   */
  private scopeDenied(c: { session_id: string }, method: string, pathname: string, url: URL): string | null {
    const self = c.session_id;
    const own = (raw: string) => decodeURIComponent(raw) === self;
    const deny = `this credential belongs to session ${self} and cannot do that`;
    if (method === "GET" && pathname === "/v1/resolve") return null;
    if (method === "POST" && ["/v1/messages", "/v1/sessions/register", "/v1/subscriptions", "/v1/notify", "/v1/hooks/decide"].includes(pathname)) return null;
    if (method === "GET" && pathname === "/v1/subscriptions") return url.searchParams.get("subscriber") === self ? null : deny;
    if (method === "GET" && pathname === "/v1/messages/inbox") return url.searchParams.get("session_id") === self ? null : deny;
    let m: RegExpExecArray | null;
    if (method === "DELETE" && (m = /^\/v1\/subscriptions\/([^/]+)$/.exec(pathname))) {
      const id = decodeURIComponent(m[1]);
      return this.db.listSubscriptions({ subscriber_session_id: self }).some((s) => s.sub_id === id) ? null : deny;
    }
    if (method === "POST" && (m = /^\/v1\/messages\/([^/]+)\/ack$/.exec(pathname))) {
      return this.db.getMessage(decodeURIComponent(m[1]))?.to_session_id === self ? null : deny;
    }
    if (method === "GET" && (m = /^\/v1\/messages\/([^/]+)\/reply$/.exec(pathname))) {
      return this.db.getMessage(decodeURIComponent(m[1]))?.from_session_id === self ? null : deny;
    }
    if (method === "GET" && /^\/v1\/sessions\/[^/]+\/status$/.test(pathname)) return null;
    if ((m = /^\/v1\/sessions\/([^/]+)\/(drain|tree)$/.exec(pathname))) return own(m[1]) ? null : deny;
    if ((method === "GET" || method === "PATCH") && (m = /^\/v1\/sessions\/([^/]+)$/.exec(pathname))) return own(m[1]) ? null : deny;
    return deny;
  }

  /**
   * `POST /v1/hooks/decide`: the policy's decision on one tool call, for the PreToolUse policy hook of every CLI. Answers
   * from the policy alone (no waiting on anyone), so it is fast; a call that needs approval is `ask` until the approvals
   * store (R8) parks it. 404 while the policy step is not set up; 500 when policy.json is unreadable or invalid, which
   * the hook treats like an unreachable hub.
   */
  private async handleDecide(method: string, req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    if (!this.policyFile && method !== "POST") return this.sendJson(res, 404, { error: "the guardrails layer is not enabled (node dist/setup.js enable guardrails, or from npm: npx openprojects enable guardrails)" });
    if (method !== "POST") return this.sendJson(res, 405, { error: "use POST" });
    let body: Record<string, unknown>;
    try {
      const raw = await this.readJson(req);
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("body must be a JSON object");
      body = raw as Record<string, unknown>;
    } catch (e) {
      return this.sendJson(res, 400, { error: e instanceof Error ? e.message : String(e) });
    }
    if (!this.policyFile) {
      // With the policy off the hooks of the other CLIs are not installed, so those CLIs run their own checks. The dsh plugin
      // is installed by `setup dsh` alone and asks on every call, so a worker started in mode "auto" (the plugin sends the mode) is answered here: allow, as if it were not there. Any other mode
      // stays a 404, which the plugin turns into a deny: with no policy the plugin is what keeps an "ask" or "deny" worker from running calls.
      if (body.cli === "dsh" && body.mode === "auto") return this.sendJson(res, 200, { decision: "allow", reason: "policy not set up" });
      return this.sendJson(res, 404, { error: "the guardrails layer is not enabled (node dist/setup.js enable guardrails, or from npm: npx openprojects enable guardrails)" });
    }
    const cli = body.cli;
    if (cli !== "claude" && cli !== "codex" && cli !== "agy" && cli !== "dsh") return this.sendJson(res, 400, { error: 'cli must be "claude", "codex", "agy" or "dsh"' });
    if (typeof body.tool_name !== "string" || !body.tool_name) return this.sendJson(res, 400, { error: "tool_name is required" });
    let policy;
    try {
      policy = loadPolicy(this.policyFile);
    } catch (e) {
      return this.sendJson(res, 500, { error: `policy file ${this.policyFile}: ${e instanceof Error ? e.message : String(e)}` });
    }
    const cwd = typeof body.cwd === "string" && body.cwd ? body.cwd : undefined;
    const d = evaluate(policy, { cli, tool: body.tool_name, input: body.tool_input, ...(cwd ? { cwd } : {}) });
    // Codex cannot ask, so a call that needs approval is denied in a hand-started Codex session (hookReason says why).
    // A hub-started session (hub_owned) has the hub's ACP permission path behind it, which parks what needs approval.
    // The claim only changes a Codex verdict, and is believed only when proved: the adapter's token and the hook's place
    // in the process tree (src/policy/owned.ts). A Codex an agent runs by hand inherits the env var, not the proof.
    const approval = d.decision === "needs_supervisor" || d.decision === "needs_human";
    const claims = cli === "codex" && approval && body.hub_owned === true;
    const unregistered = claims && typeof body.hub_owned_token === "string" && body.hub_owned_token !== "" && !this.ownedReg.get(body.hub_owned_token);
    if (unregistered) this.ownedUnknown++;
    const hubOwned = claims ? !unregistered && (await this.proveOwned(req, body.hub_owned_token, cli)) : body.hub_owned === true && cli !== "codex";
    this.sendJson(res, 200, {
      decision: hookVerdict(d, cli, hubOwned),
      class: d.decision,
      rule: d.rule,
      reason: hookReason(d, cli, hubOwned, unregistered),
      fail_closed: d.fail_closed,
      ...(d.unsure ? { unsure: true } : {}),
      ...(unregistered ? { owned: "unregistered" } : {}),
    });
  }

  /** The owner of the connection `req` came in on: the kernel's answer (src/policy/ancestry.ts), never a pid in a body. */
  private peerOf(req: http.IncomingMessage, budgetMs: number): Promise<number | null> {
    const { remotePort, localPort } = req.socket;
    const find = this.owned.peer ?? ((c, s) => peerPid(c, s, budgetMs));
    return remotePort && localPort ? find(remotePort, localPort) : Promise.resolve(null);
  }

  /** The hook's own pid is the owner of its connection; the rest of the budget goes to the chain. */
  private async proveOwned(req: http.IncomingMessage, token: unknown, cli: string): Promise<boolean> {
    const budget = this.owned.timeoutMs ?? OWNED_BUDGET_MS;
    const t0 = Date.now();
    const hook = await this.peerOf(req, Math.min(budget / 2, 2000));
    return verifyOwned(this.ownedReg, token, hook, cli, { ...this.owned, timeoutMs: Math.max(budget - (Date.now() - t0), 100) });
  }

  /**
   * `POST /v1/hooks/owned` (daemon token only): the hub registers the token of an adapter it just started, with the
   * adapter's pid and vendor. The hub's pid is the connection's owner, and the adapter must be its live child.
   * `POST /v1/hooks/owned/forget` removes it when the adapter exits.
   */
  private async handleOwned(method: string, pathname: string, req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    if (!this.policyFile) return this.sendJson(res, 404, { error: "the guardrails layer is not enabled (node dist/setup.js enable guardrails, or from npm: npx openprojects enable guardrails)" });
    if (method !== "POST") return this.sendJson(res, 405, { error: "use POST" });
    if (!this.callers.get(req)?.admin) return this.sendJson(res, 403, { error: "only the daemon token registers a hub-started adapter" });
    let body: Record<string, unknown>;
    try {
      const raw = await this.readJson(req);
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("body must be a JSON object");
      body = raw as Record<string, unknown>;
    } catch (e) {
      return this.sendJson(res, 400, { error: e instanceof Error ? e.message : String(e) });
    }
    if (pathname.endsWith("/forget")) {
      this.ownedReg.forget(body.token);
      return this.sendJson(res, 200, { ok: true });
    }
    // The hub is not waiting on a hook: a registration may take as long as a cold worker needs on a busy machine.
    const hub = await this.peerOf(req, REGISTER_BUDGET_MS);
    const ok = await this.ownedReg.register(body.token, body.adapter_pid, body.vendor, hub, { ...this.owned, timeoutMs: REGISTER_BUDGET_MS });
    this.sendJson(res, ok ? 200 : 422, ok ? { ok: true } : { error: "the adapter is not a live child of the connection's process, or the request is not valid" });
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
      // A session credential gets only what is addressed to its own session, never the bus's firehose.
      if (!sub.admin && sub.sessionId !== targetSessionId) continue;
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
    if (set.size === 0) return;
    // The waiting call is the delivery: the ladder must not hand the same reply over again as a new turn.
    if (this.engine) this.db.markDelivered(msg.msg_id, "reply waiter", "handed to the call waiting for this reply (wait_for_reply)", null);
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
      case "dsh_ws":
        // dsh_ws: a DeepSeek Harness session whose plugin holds a websocket to the bus for this session and calls
        // `agent.followup` on each frame. The plugin answers nothing here, so a message is delivered once a subscriber took it.
        return both({
          supported: true,
          mechanism: session.channel_type === "dsh_ws" ? "dsh_ws" : "ws",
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
              redirect: "manual",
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
            // A redirect would send the body wherever the target says: it is a failure, never followed.
            const res = await fetch(String(endpoint.url), {
              redirect: "manual",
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

  private static readonly COMMS_OFF = "communication contract is off: set up comms (node dist/setup.js enable comms, or from npm: npx openprojects enable comms) and restart the daemon, or start it with AGENT_HUB_COMMS=1";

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
    const caller = this.callers.get(req) ?? ADMIN;
    const body = (await this.readJson(req)) as EnqueueMessageInput & { notify?: NotifyEvent[]; mode?: DeliveryMode; wait?: boolean; wait_ms?: number };
    // How long the answer may wait for the delivery: `wait: false` or `wait_ms: 0` answer once the message is stored,
    // a `wait_ms` is that many ms at most, and with neither the daemon's own limit (sendWaitMs) applies.
    const waitMs = body.wait === false ? 0 : typeof body.wait_ms === "number" ? Math.max(0, body.wait_ms) : this.sendWaitMs;
    delete body.wait;
    delete body.wait_ms;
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

    // Ids the daemon makes for its own notices cannot be chosen by a client: one that squatted such an id
    // would stop the daemon's notice from being stored.
    if (body.msg_id && RESERVED_MSG_ID.test(body.msg_id)) {
      return this.sendJson(res, 400, { error: `msg_id "${body.msg_id}" starts with a prefix the daemon keeps for its own notices; choose another msg_id, or leave it out` });
    }
    const system = body.metadata?.system === true || body.from_session_id === DAEMON_SENDER;
    if (!caller.admin) {
      if (system) return this.sendJson(res, 403, { error: "system messages are the daemon's own" });
      if (body.from_session_id !== caller.session_id) {
        return this.sendJson(res, 403, { error: `this credential belongs to session ${caller.session_id}; it cannot send as ${body.from_session_id}` });
      }
    }
    // Trust and formatting flags (untrusted, fenced, remote_caller, relay, system, notice, source_session_id, ...)
    // are the daemon's to set. They decide whether the envelope fences the text or shows it as written, so a session
    // credential that supplied them could place an unescaped forged "[agent-hub] message from ..." line in another
    // agent's input. Only the admin (the hub's remote gateway and the GitHub relay, which set them from the real
    // origin of the text) may send metadata; for anyone else it is dropped whole, and the stored message carries only
    // what the daemon adds itself.
    if (!caller.admin) delete body.metadata;
    // A repeat of a message that already exists is not a new send: no new checks, no new count.
    const repeat = body.msg_id ? this.db.getMessage(body.msg_id) : null;
    let chain: Chain | undefined;
    if (!system && !repeat) {
      if (body.reply_to_msg_id) {
        const original = this.db.getMessage(body.reply_to_msg_id);
        if (!original) {
          return this.sendJson(res, 400, { error: `reply_to "${body.reply_to_msg_id}": no message has that id` });
        }
        if (original.to_session_id !== body.from_session_id) {
          return this.sendJson(res, 403, { error: `reply_to "${body.reply_to_msg_id}": that message was not addressed to you, so you cannot reply to it` });
        }
      }
      chain = engine.chainForSend(body.from_session_id);
      const refusal = engine.chainRefusal(chain);
      if (refusal) {
        return this.sendJson(res, 429, {
          error:
            `${refusal}. Nothing was sent. ` +
            "The session that started it has been told. Do not keep replying in this chain; ask a person, or start again from a turn nobody's message caused.",
          chain_id: chain.id,
        });
      }
      const pairWhy = engine.pairRefusal(body.from_session_id, to.id);
      if (pairWhy) return this.sendJson(res, 429, { error: `${pairWhy}. Nothing was sent.` });
    }
    const wanted: NotifyEvent[] = system ? [] : body.notify ?? (body.kind === "reply" ? [] : [...DEFAULT_NOTIFY]);
    const enqueued = this.db.enqueueIdempotent({
      ...body,
      to_session_id: to.id,
      notify: wanted.filter((e) => e === "delivered" || e === "failed"),
      chain,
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
    if (enqueued.created && !OWN_WS_CHANNELS.has(target?.channel_type ?? "")) {
      this.broadcast(to.id, { type: "session_message", message: msg, ...(isUntrusted(msg) ? { envelope: renderEnvelope(msg, this.db.getSession(msg.from_session_id)) } : {}) });
    }

    // The message is stored; delivering it can take long (a queue that waits 15 s for its turn, an exec
    // resume that waits a minute), and a client that times out and resends would send it twice. So answer
    // when the first attempt ends, or after `sendWaitMs` (or at once with `wait: false`) with 202 and the
    // msg_id, and let the delivery finish on its own: the msg_id is what the caller polls or resends with.
    const delivery = engine.submit(msg.msg_id).catch(() => null);
    const first = waitMs > 0
      ? await Promise.race([
          delivery.then((m) => ({ done: true as const, m })),
          new Promise<{ done: false }>((resolve) => {
            const t = setTimeout(() => resolve({ done: false }), waitMs);
            t.unref?.();
          }),
        ])
      : { done: false as const };
    if (!first.done) {
      const now = this.db.getMessage(msg.msg_id) ?? msg;
      return this.sendJson(res, 202, {
        accepted: true,
        pending: true,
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
    const asCaller = this.callers.get(req) ?? ADMIN;
    if (!asCaller.admin && session?.session_id !== asCaller.session_id) {
      return this.sendJson(res, 403, { error: `this credential belongs to session ${asCaller.session_id}; it can only report its own events` });
    }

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
    this.broadcast(updated.parent_session_id, { type: "session_updated", session: this.pub(updated) });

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
      ...(str("warning") ? { warning: str("warning"), background_jobs: body.background_jobs } : {}),
      ...(body.rate_limited && typeof body.rate_limited === "object" ? { rate_limited: body.rate_limited } : {}),
    });

    const who = `${updated.name ?? updated.session_id} (${providerKey(updated)}/${updated.account ?? "main"})`;
    if (event === "reaped") {
      // One notice, to the session that owns the agent (its parent), whatever it subscribed to.
      const owner = updated.parent_session_id;
      let notified = 0;
      const noticeId = `reaped:${updated.session_id}:${str("event_id") ?? Date.now()}`;
      // A repeated report (a retried request) is the same notice, whatever its text.
      if (owner && this.db.getSession(owner) && !this.db.getMessage(noticeId)) {
        const { created } = this.db.enqueueIdempotent({
          msg_id: noticeId,
          from_session_id: DAEMON_SENDER,
          to_session_id: owner,
          kind: "progress",
          body:
            `Agent ${who} was idle, so the hub stopped its process to free memory${str("error") ? ` (${str("error")})` : ""}. ` +
            "It keeps its history: agent_send or agent_resume brings it back.",
          metadata: { system: true, notice: "reaped", session_id: updated.session_id, source_session_id: updated.session_id },
        });
        if (created) {
          notified = 1;
          engine.onLivenessChange(owner, false);
        }
      }
      return this.sendJson(res, 200, { ok: true, session_id: updated.session_id, status: updated.status, notified });
    }
    const text = noticeTexts(who, body);
    // Requests for input within one turn are one notice, then one summary with the count when the turn ends:
    // a turn with fifteen permission prompts is not fifteen paid turns for its watcher, and none is lost.
    let waitingSummary = 0;
    if (event === "turn_start") this.db.takeWaiting(updated.session_id);
    let coalesced = 0;
    if (event === "waiting_input") coalesced = this.db.bumpWaiting(updated.session_id);
    const waitedTimes = event === "turn_end" || event === "completed" || event === "failed" ? this.db.takeWaiting(updated.session_id) : 0;
    if (waitedTimes > 1) {
      waitingSummary = engine.fanout(
        updated,
        "waiting_input",
        `Agent ${who} asked for input ${waitedTimes} times during that turn. You were told when the first request was made.`,
        `wait-summary:${str("event_id") ?? Date.now()}`,
      );
    }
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
    if (text[event] && !(event === "waiting_input" && coalesced > 1)) {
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
    // What caused this turn is over with it; the next turn is caused by whatever is delivered next.
    if (turnLevel) this.db.endChain(updated.session_id);
    // Its own queue may be deliverable now: it is idle or running again with a known state.
    engine.onLivenessChange(updated.session_id);
    return this.sendJson(res, 200, {
      ok: true,
      session_id: updated.session_id,
      status: updated.status,
      notified: notified + waitingSummary,
      ...(coalesced > 1 ? { coalesced: `request ${coalesced} for input this turn: counted in one summary when the turn ends` } : {}),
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
      if (r.session) this.sendJson(res, 200, { session: this.pub(r.session) });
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
      const asCaller = this.callers.get(req) ?? ADMIN;
      if (!asCaller.admin && subscriber.id !== asCaller.session_id) {
        this.sendJson(res, 403, { error: `this credential belongs to session ${asCaller.session_id}; it can only subscribe itself` });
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
        if (await this.extension.handle(req, res, url, this.callerOf(req)?.admin === true)) return;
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
        cloud_poll: this.cloudPoll,
        owned_unknown: this.ownedUnknown,
      });
      return;
    }

    const caller = this.callerOf(req);
    if (!caller) {
      this.sendJson(res, 401, { error: "unauthorized" });
      return;
    }
    this.callers.set(req, caller);
    if (!caller.admin) {
      const denied = this.scopeDenied(caller, method, pathname, url);
      if (denied) {
        this.sendJson(res, 403, { error: denied });
        return;
      }
    }

    if (pathname === "/v1/hooks/decide") return this.handleDecide(method, req, res);
    if (pathname === "/v1/hooks/owned" || pathname === "/v1/hooks/owned/forget") return this.handleOwned(method, pathname, req, res);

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
        if (this.comms) {
          if (body.secret !== undefined && (typeof body.secret !== "string" || body.secret.length < 16)) {
            return this.sendJson(res, 400, { error: "secret must be a string of at least 16 characters" });
          }
          if (!caller.admin) {
            // A name stays with the session that held it until an admin releases it (PATCH name: null).
            const held = body.name ? this.db.nameHeldByOther(body.name, body.session_id ?? "", true) : null;
            if (held) {
              return this.sendJson(res, 409, {
                error: `the name "${body.name}" belongs to a stopped session; only the daemon's admin can hand it to another session (release it first)`,
              });
            }
          }
          // A session credential registers itself again, or a child of itself; the daemon token registers anyone.
          if (!caller.admin) {
            const own = body.session_id === caller.session_id;
            const child = body.parent_session_id === caller.session_id && (!body.session_id || !this.db.getSession(body.session_id));
            if (!own && !child) {
              return this.sendJson(res, 403, { error: `this credential belongs to session ${caller.session_id}; it can register itself or its children` });
            }
          }
          const urlDenied = this.urlChannelDenied(caller, body.channel_endpoint);
          if (urlDenied) return this.sendJson(res, 403, { error: urlDenied });
          const taken = this.providerSessionTaken(caller, body.provider_session_id, body.session_id);
          if (taken) return this.sendJson(res, 403, { error: taken });
          body.channel_endpoint = this.keepHubPosture(caller, body.channel_endpoint, body.session_id);
          // A child a session credential registers has no posture of the hub's: it resumes in the most restrictive one.
          if (!caller.admin && body.session_id !== caller.session_id && !(body.session_id && this.db.getSession(body.session_id))) {
            body.channel_endpoint = { ...(body.channel_endpoint ?? {}), hub_permission_mode: "deny", hub_posture_source: "session_child" };
          }
        }
        let nameRequested: string | undefined;
        const nested = this.db.isNestedHubOfOwner(body); // decided before the row changes
        if (this.comms && body.name && !nested) {
          // Names are unique among sessions that are not stopped (comms-contract.md 1.4).
          const wanted = body.name;
          body.name = this.db.uniqueName(wanted, body.session_id ?? "");
          if (body.name !== wanted) nameRequested = wanted;
        }
        const { secret, ...input } = body;
        const session = this.db.registerSession(input);
        if (this.comms && secret) this.db.setSecret(session.session_id, secret);
        if (this.comms) {
          if (caller.admin) this.trustChannel(session.session_id, session.channel_endpoint);
          else if (session.session_id !== caller.session_id) this.db.setCredParent(session.session_id, caller.session_id);
        }
        this.broadcast(session.parent_session_id, { type: "session_registered", session: this.pub(session) });
        // Messages held for this name (sent with hold: true before it existed) are now this session's.
        if (this.engine) this.db.adoptPending(session);
        this.engine?.onLivenessChange(session.session_id);
        // A hub registering: remember who it is, and notice hubs that died since (their sessions are ghosts).
        if (this.engine && !nested) void this.engine.noteHubRegistered(session).catch(() => undefined);
        const shown = this.pub(session);
        return this.sendJson(res, 200, nameRequested ? { ...shown, name_requested: nameRequested } : shown);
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
        return this.sendJson(res, 200, { sessions: sessions.map((s) => this.pub(s)) });
      }

      const treeMatch = /^\/v1\/sessions\/([^/]+)\/tree$/.exec(pathname);
      if (method === "GET" && treeMatch) {
        const tree = this.db.getTree(decodeURIComponent(treeMatch[1]));
        if (!tree) return this.sendJson(res, 404, { error: "session not found" });
        return this.sendJson(
          res,
          200,
          this.comms
            ? {
                session: this.pub(tree.session),
                ancestors: tree.ancestors.map((s) => this.pub(s)),
                descendants: tree.descendants.map((s) => this.pub(s)),
                siblings: tree.siblings.map((s) => this.pub(s)),
              }
            : tree,
        );
      }

      const sessionMatch = /^\/v1\/sessions\/([^/]+)$/.exec(pathname);
      if (sessionMatch) {
        const id = decodeURIComponent(sessionMatch[1]);
        if (method === "GET") {
          const session = this.db.getSession(id);
          if (!session) return this.sendJson(res, 404, { error: "session not found" });
          return this.sendJson(res, 200, this.pub(session));
        }
        if (method === "PATCH") {
          const patch = (await this.readJson(req)) as UpdateSessionPatch;
          const patchCaller = this.callers.get(req) ?? ADMIN;
          if (this.comms) {
            if (!patchCaller.admin && patch.name && this.db.nameHeldByOther(patch.name, id, false)) {
              return this.sendJson(res, 409, { error: `the name "${patch.name}" belongs to another session` });
            }
            const urlDenied = this.urlChannelDenied(patchCaller, patch.channel_endpoint);
            if (urlDenied) return this.sendJson(res, 403, { error: urlDenied });
            const taken = this.providerSessionTaken(patchCaller, patch.provider_session_id, id);
            if (taken) return this.sendJson(res, 403, { error: taken });
            patch.channel_endpoint = this.keepHubPosture(patchCaller, patch.channel_endpoint, id);
          }
          const before = this.db.getSession(id)?.status;
          const updated = this.db.updateSession(id, patch);
          if (!updated) return this.sendJson(res, 404, { error: "session not found" });
          if (this.comms && patchCaller.admin && patch.channel_endpoint) this.trustChannel(id, patch.channel_endpoint);
          this.broadcast(updated.parent_session_id, { type: "session_updated", session: this.pub(updated) });
          if (SessionDaemon.touchesLiveness(patch)) this.engine?.onLivenessChange(id);
          // An agent that parks itself waiting for a reply is waiting for input: whoever watches it is told.
          if (this.engine && patch.status === "awaiting_reply" && before !== "awaiting_reply") {
            this.engine.fanout(updated, "waiting_input", `Agent ${updated.name ?? updated.session_id} (${providerKey(updated)}/${updated.account ?? "main"}) is waiting for a reply.`);
          }
          return this.sendJson(res, 200, this.pub(updated));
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

      const waitsMatch = /^\/v1\/sessions\/([^/]+)\/reply-waits$/.exec(pathname);
      if (method === "GET" && waitsMatch) {
        const id = decodeURIComponent(waitsMatch[1]);
        if (!caller.admin && caller.session_id !== id) return this.sendJson(res, 403, { error: "a session credential can only ask about its own session" });
        // A waiter is keyed by the message it waits on; the message names both ends.
        let waits = 0;
        for (const [msgId, set] of this.replyWaiters) {
          if (set.size === 0) continue;
          const msg = this.db.getMessage(msgId);
          if (msg && (msg.to_session_id === id || msg.from_session_id === id)) waits += set.size;
        }
        return this.sendJson(res, 200, { session_id: id, waits });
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
    await client.health(2000);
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
      ...withBothNames({
        AGENT_HUB_DAEMON_PORT: String(opts.port),
        AGENT_HUB_DAEMON_HOST: host,
        AGENT_HUB_SESSIONS_DB: opts.dbPath,
        AGENT_HUB_DAEMON_TOKEN_FILE: opts.tokenFile,
      }),
    },
  });
  child.unref();

  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 100));
    try {
      await client.health(2000);
      return client;
    } catch {
      // Keep waiting until daemon binds.
    }
  }
  throw new Error(`session-daemon did not become ready on ${url} within 5s`);
}
