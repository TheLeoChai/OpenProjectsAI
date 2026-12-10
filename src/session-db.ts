import fs from "node:fs";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";

export type SessionStatus =
  | "starting"
  | "active"
  | "idle"
  | "awaiting_reply"
  | "stopped"
  | "archived"
  | "crashed"
  // Added by the communication contract (comms-contract.md 1.2). Only written when the daemon
  // runs with OPENPROJECTS_COMMS=1; the old statuses keep their meaning.
  | "running"
  | "waiting_input"
  | "cloud"
  // A cloud task ends: the lane reported completed or failed (comms-contract.md 1.2). Terminal.
  | "cloud_finished"
  | "cloud_failed";

export type ChannelType =
  | "opencode_http"
  | "ws_monitor"
  // A DeepSeek Harness session: its plugin holds a websocket to the bus, addressed to this session (src/session-daemon.ts).
  | "dsh_ws"
  | "hook_inbox"
  | "acp_steer"
  | "mcp_poll"
  | "webhook"
  // Live-wake channels whose delivery functions are provided by the Claude and Codex channel
  // work packages (see ChannelRegistry in wake.ts).
  | "claude_socket"
  | "codex_queue"
  | "acp_prompt"
  | "resume";

export type MessageKind = "progress" | "question" | "blocker" | "result" | "reply" | "steer";
/**
 * `pending_confirmation`: a channel reported an ambiguous result (it may or may not have carried the
 * message). The body is never sent again through any rung; the message waits for evidence (an ack, the
 * provider's own transcript check) and, if none comes in time, becomes `failed` ("delivery unconfirmed").
 */
export type DeliveryStatus = "queued" | "delivered" | "acked" | "failed" | "pending_confirmation";
export type DeliveryMode = "steer" | "queue";
/** What a channel actually did: a steer can degrade to a queue, or be done by interrupting the turn. */
export type ModeUsed = DeliveryMode | "interrupt";
/** Events a subscriber can ask to be told about (comms-contract.md 1.3, notify). */
export type NotifyEvent = "delivered" | "reply" | "turn_end" | "completed" | "failed" | "waiting_input";

export interface SessionRecord {
  session_id: string;
  parent_session_id: string | null;
  root_session_id: string;
  depth: number;
  cli_type: string;
  provider: string | null;
  model: string | null;
  provider_session_id: string | null;
  agent_id: string | null;
  name: string | null;
  run_id: string | null;
  cwd: string | null;
  worktree_path: string | null;
  archive_path: string | null;
  status: SessionStatus;
  hub_pid: number | null;
  /** "<hub_pid>:<start-time identity>", read by the daemon when the hub registered: tells the hub from a stranger that reused its pid. */
  hub_identity: string | null;
  adapter_pid: number | null;
  host: string | null;
  channel_type: ChannelType | null;
  channel_endpoint: Record<string, unknown> | null;
  /** Provider account (comms-contract.md 1.4), e.g. "second" for a second Claude profile. */
  account: string | null;
  /** A human is typing in this session: deliveries use only channels shown in its own transcript, never a resume. */
  human_attended: boolean;
  /**
   * What has been delivered to it since its last turn ended: "notice" if only daemon notices, "message"
   * if anything a peer or human wrote, null if nothing. A turn caused only by notices does not notify
   * anyone in turn, which is what stops two sessions that watch each other from echoing forever.
   */
  turn_cause: "notice" | "message" | null;
  /** The sessions whose notices were delivered since its last turn; only the echo back to one of them is suppressed. */
  notice_sources: string[];
  /**
   * Counts every status write. The engine reads it before a channel call and writes the call's
   * status back only if it has not moved, so an event that arrived while the call ran is not overwritten.
   */
  status_seq: number;
  created_at: string;
  updated_at: string;
  ended_at: string | null;
}

export interface RegisterSessionInput {
  session_id?: string;
  parent_session_id?: string | null;
  cli_type: string;
  provider?: string | null;
  model?: string | null;
  provider_session_id?: string | null;
  agent_id?: string | null;
  name?: string | null;
  run_id?: string | null;
  cwd?: string | null;
  worktree_path?: string | null;
  archive_path?: string | null;
  status?: SessionStatus;
  hub_pid?: number | null;
  adapter_pid?: number | null;
  host?: string | null;
  channel_type?: ChannelType | null;
  channel_endpoint?: Record<string, unknown> | null;
  account?: string | null;
  human_attended?: boolean;
  /**
   * The registering hub is a nested hub running INSIDE this session (its parent hub spawned the session
   * and owns its row), not the session's owner. The row's channel, status and hub_pid are the owner's and
   * are kept; the nested hub is only recorded in `channel_endpoint.nested_hub`.
   */
  via_hub?: boolean;

  /** Daemon with the contract on: the credential this session will use. Only its hash is stored. */
  secret?: string;
}

export interface UpdateSessionPatch {
  provider?: string | null;
  model?: string | null;
  provider_session_id?: string | null;
  name?: string | null;
  run_id?: string | null;
  cwd?: string | null;
  worktree_path?: string | null;
  archive_path?: string | null;
  status?: SessionStatus;
  hub_pid?: number | null;
  adapter_pid?: number | null;
  channel_type?: ChannelType | null;
  channel_endpoint?: Record<string, unknown> | null;
  account?: string | null;
  human_attended?: boolean;
  ended_at?: string | null;
}

export interface SessionMessage {
  msg_id: string;
  from_session_id: string;
  to_session_id: string;
  kind: MessageKind;
  body: string;
  metadata: Record<string, unknown> | null;
  reply_to_msg_id: string | null;
  delivery_status: DeliveryStatus;
  delivery_detail: string | null;
  created_at: string;
  delivered_at: string | null;
  acked_at: string | null;
  /** The channel that carried it (the ladder rung's mechanism, "hook_inbox" for a drain). */
  delivered_by: string | null;
  attempts: number;
  /** Earliest time the daemon retries; null while parked or waiting for a hook drain. */
  next_attempt_at: string | null;
  /** What the sender asked for. */
  mode: DeliveryMode;
  /** What the channel actually did, once delivered. */
  mode_used: ModeUsed | null;
  /** Events the sender wants to be told about. */
  notify: NotifyEvent[];
  /** Events already told, so each notice is sent once. */
  notified: NotifyEvent[];
  /**
   * Set while the recipient's Stop hook holds the message after a drain and has not acked it yet.
   * The message is not delivered until the ack; if the hook dies, the lease runs out (or the daemon
   * restarts) and it is queued again.
   */
  lease_until: string | null;
  /** When the message entered `pending_confirmation`. */
  pending_since: string | null;
}

export interface EnqueueMessageInput {
  msg_id?: string;
  from_session_id: string;
  to_session_id: string;
  kind: MessageKind;
  body: string;
  metadata?: Record<string, unknown> | null;
  reply_to_msg_id?: string | null;
  mode?: DeliveryMode;
  notify?: NotifyEvent[];
  /**
   * Queue the message even though no session has this id or name yet; it moves to the session that
   * registers under it. Without this an unknown recipient is an error (a typo must not become a
   * queue nobody will ever read).
   */
  hold?: boolean;
  /** Set by the daemon, never taken from a client: see Chain. */
  chain?: Chain;
}

export interface Subscription {
  sub_id: string;
  subscriber_session_id: string;
  session_id: string;
  events: NotifyEvent[];
  created_at: string;
  expires_at: string;
}

export interface SessionTreeResult {
  session: SessionRecord;
  ancestors: SessionRecord[];
  descendants: SessionRecord[];
  siblings: SessionRecord[];
}

/** A conversation's causal chain: every message caused by a notice or a reply carries it, one hop deeper. */
export interface Chain {
  id: string;
  hops: number;
  /** The session to tell when the chain is stopped. */
  origin: string;
}

/** How long what was delivered to a session still counts as the cause of what it sends. */
export const CHAIN_CONTEXT_MS = 15 * 60_000;
/** How long a chain still counts as a session's cause after the turn it caused has ended. */
export const CHAIN_GRACE_MS = 60_000;
/**
 * A session that never reports its turns (the hub's own orchestrator row) has no turn end to shed a chain its
 * person-driven rounds stopped. Once that long has passed since both the stop and the last delivery on the chain,
 * nothing on it can be the cause of what the session sends next, since nothing on a stopped chain is delivered.
 */
export const CHAIN_RELEASE_MS = 2 * 60_000;

/** Metadata as stored: a chain only ever comes from the daemon, so one a client wrote is dropped. */
function withChain(metadata: Record<string, unknown> | null | undefined, chain: Chain | undefined): string | null {
  const { chain: _client, ...rest } = metadata ?? {};
  const md = chain ? { ...rest, chain } : rest;
  return Object.keys(md).length ? JSON.stringify(md) : null;
}

function hashSecret(secret: string): string {
  return createHash("sha256").update(secret).digest("hex");
}

/** Keys of a channel endpoint that are credentials. They are never shown to a client. */
const SECRET_KEY = /token|secret|authorization|password/i;

/** A session as a client may see it: the channel endpoint without its credentials. */
export function publicSession<T extends { channel_endpoint: Record<string, unknown> | null }>(s: T): T {
  if (!s.channel_endpoint) return s;
  const endpoint = Object.fromEntries(Object.entries(s.channel_endpoint).filter(([k]) => !SECRET_KEY.test(k)));
  return { ...s, channel_endpoint: endpoint };
}

function parseJson(raw: unknown): Record<string, unknown> | null {
  if (typeof raw !== "string" || !raw) return null;
  try {
    return JSON.parse(raw) as Record<string, unknown>;
  } catch {
    return null;
  }
}

function toSession(row: Record<string, unknown>): SessionRecord {
  return {
    session_id: String(row.session_id),
    parent_session_id: row.parent_session_id ? String(row.parent_session_id) : null,
    root_session_id: String(row.root_session_id),
    depth: Number(row.depth ?? 0),
    cli_type: String(row.cli_type),
    provider: row.provider ? String(row.provider) : null,
    model: row.model ? String(row.model) : null,
    provider_session_id: row.provider_session_id ? String(row.provider_session_id) : null,
    agent_id: row.agent_id ? String(row.agent_id) : null,
    name: row.name ? String(row.name) : null,
    run_id: row.run_id ? String(row.run_id) : null,
    cwd: row.cwd ? String(row.cwd) : null,
    worktree_path: row.worktree_path ? String(row.worktree_path) : null,
    archive_path: row.archive_path ? String(row.archive_path) : null,
    status: String(row.status) as SessionStatus,
    hub_pid: row.hub_pid !== null && row.hub_pid !== undefined ? Number(row.hub_pid) : null,
    hub_identity: row.hub_identity ? String(row.hub_identity) : null,
    adapter_pid: row.adapter_pid !== null && row.adapter_pid !== undefined ? Number(row.adapter_pid) : null,
    host: row.host ? String(row.host) : null,
    channel_type: row.channel_type ? (String(row.channel_type) as ChannelType) : null,
    channel_endpoint: parseJson(row.channel_endpoint),
    account: row.account ? String(row.account) : null,
    human_attended: Number(row.human_attended ?? 0) === 1,
    turn_cause: row.turn_cause === "notice" || row.turn_cause === "message" ? row.turn_cause : null,
    notice_sources: parseSources(row.notice_sources),
    status_seq: Number(row.status_seq ?? 0),
    created_at: String(row.created_at),
    updated_at: String(row.updated_at),
    ended_at: row.ended_at ? String(row.ended_at) : null,
  };
}

function parseSources(v: unknown): string[] {
  if (typeof v !== "string" || !v) return [];
  try {
    const a = JSON.parse(v) as unknown;
    return Array.isArray(a) ? a.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
}

function toMessage(row: Record<string, unknown>): SessionMessage {
  return {
    msg_id: String(row.msg_id),
    from_session_id: String(row.from_session_id),
    to_session_id: String(row.to_session_id),
    kind: String(row.kind) as MessageKind,
    body: String(row.body),
    metadata: parseJson(row.metadata),
    reply_to_msg_id: row.reply_to_msg_id ? String(row.reply_to_msg_id) : null,
    delivery_status: String(row.delivery_status) as DeliveryStatus,
    delivery_detail: row.delivery_detail ? String(row.delivery_detail) : null,
    created_at: String(row.created_at),
    delivered_at: row.delivered_at ? String(row.delivered_at) : null,
    acked_at: row.acked_at ? String(row.acked_at) : null,
    delivered_by: row.delivered_by ? String(row.delivered_by) : null,
    attempts: Number(row.attempts ?? 0),
    next_attempt_at: row.next_attempt_at ? String(row.next_attempt_at) : null,
    mode: row.mode === "steer" ? "steer" : "queue",
    mode_used: row.mode_used ? (String(row.mode_used) as ModeUsed) : null,
    notify: parseList(row.notify),
    notified: parseList(row.notified),
    lease_until: row.lease_until ? String(row.lease_until) : null,
    pending_since: row.pending_since ? String(row.pending_since) : null,
  };
}

function parseList(raw: unknown): NotifyEvent[] {
  if (typeof raw !== "string" || !raw) return [];
  try {
    const v = JSON.parse(raw);
    return Array.isArray(v) ? (v.map(String) as NotifyEvent[]) : [];
  } catch {
    return [];
  }
}

function toSubscription(row: Record<string, unknown>): Subscription {
  return {
    sub_id: String(row.sub_id),
    subscriber_session_id: String(row.subscriber_session_id),
    session_id: String(row.session_id),
    events: parseList(row.events),
    created_at: String(row.created_at),
    expires_at: String(row.expires_at),
  };
}

const ENDED: ReadonlySet<string> = new Set(["stopped", "archived", "crashed"]);

/** "claude-code" -> "claude", "acp-codex" -> "codex": the provider key an address like name@claude names. */
export function providerKey(s: Pick<SessionRecord, "provider" | "cli_type">): string {
  return (s.provider ?? s.cli_type).toLowerCase().replace(/^acp-/, "").replace(/-code$/, "");
}

/**
 * Persistent cross-CLI session relationship store backed by Node 22's built-in SQLite in WAL mode.
 * Tracks parent/child session trees across Claude Code, Codex, Antigravity, Cursor, OpenCode,
 * and ACP subagents, plus durable parent/child message routing queues.
 */
export class SessionDb {
  private readonly db: DatabaseSync;

  constructor(readonly dbPath: string) {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    this.db = new DatabaseSync(dbPath);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      PRAGMA busy_timeout = 5000;

      CREATE TABLE IF NOT EXISTS sessions (
        session_id TEXT PRIMARY KEY,
        parent_session_id TEXT,
        root_session_id TEXT NOT NULL,
        depth INTEGER NOT NULL DEFAULT 0,
        cli_type TEXT NOT NULL,
        provider TEXT,
        model TEXT,
        provider_session_id TEXT,
        agent_id TEXT,
        name TEXT,
        run_id TEXT,
        cwd TEXT,
        worktree_path TEXT,
        archive_path TEXT,
        status TEXT NOT NULL DEFAULT 'active',
        hub_pid INTEGER,
        adapter_pid INTEGER,
        host TEXT,
        channel_type TEXT,
        channel_endpoint TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        ended_at TEXT
      );

      CREATE INDEX IF NOT EXISTS idx_sessions_parent ON sessions(parent_session_id);
      CREATE INDEX IF NOT EXISTS idx_sessions_root ON sessions(root_session_id);
      CREATE INDEX IF NOT EXISTS idx_sessions_status ON sessions(status);
      CREATE INDEX IF NOT EXISTS idx_sessions_agent ON sessions(agent_id);
      CREATE INDEX IF NOT EXISTS idx_sessions_run ON sessions(run_id);

      CREATE TABLE IF NOT EXISTS messages (
        msg_id TEXT PRIMARY KEY,
        from_session_id TEXT NOT NULL,
        to_session_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        body TEXT NOT NULL,
        metadata TEXT,
        reply_to_msg_id TEXT,
        delivery_status TEXT NOT NULL DEFAULT 'queued',
        delivery_detail TEXT,
        created_at TEXT NOT NULL,
        delivered_at TEXT,
        acked_at TEXT
      );

      CREATE INDEX IF NOT EXISTS idx_messages_inbox ON messages(to_session_id, delivery_status, created_at);
      CREATE INDEX IF NOT EXISTS idx_messages_reply ON messages(reply_to_msg_id);

      CREATE TABLE IF NOT EXISTS subscriptions (
        sub_id TEXT PRIMARY KEY,
        subscriber_session_id TEXT NOT NULL,
        session_id TEXT NOT NULL,
        events TEXT NOT NULL,
        created_at TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        UNIQUE (subscriber_session_id, session_id)
      );
      CREATE INDEX IF NOT EXISTS idx_subscriptions_session ON subscriptions(session_id);
    `);
    // Additive columns for the communication contract. Harmless when the feature is off.
    this.ensureColumn("sessions", "account", "TEXT");
    this.ensureColumn("sessions", "human_attended", "INTEGER NOT NULL DEFAULT 0");
    this.ensureColumn("messages", "delivered_by", "TEXT");
    this.ensureColumn("messages", "attempts", "INTEGER NOT NULL DEFAULT 0");
    this.ensureColumn("messages", "next_attempt_at", "TEXT");
    this.ensureColumn("messages", "mode", "TEXT NOT NULL DEFAULT 'queue'");
    this.ensureColumn("messages", "mode_used", "TEXT");
    this.ensureColumn("messages", "notify", "TEXT");
    this.ensureColumn("messages", "notified", "TEXT");
    this.ensureColumn("messages", "lease_until", "TEXT");
    this.ensureColumn("sessions", "turn_cause", "TEXT");
    this.ensureColumn("sessions", "notice_sources", "TEXT");
    this.ensureColumn("sessions", "status_seq", "INTEGER NOT NULL DEFAULT 0");
    this.ensureColumn("sessions", "hub_identity", "TEXT");
    this.ensureColumn("messages", "pending_since", "TEXT");
    // Per-session credential (hash only) and the causal chain a session is currently inside.
    this.ensureColumn("sessions", "secret_hash", "TEXT");
    this.ensureColumn("sessions", "chain_id", "TEXT");
    this.ensureColumn("sessions", "chain_hops", "INTEGER");
    this.ensureColumn("sessions", "chain_origin", "TEXT");
    this.ensureColumn("sessions", "chain_at", "INTEGER");
    this.ensureColumn("sessions", "waiting_n", "INTEGER NOT NULL DEFAULT 0");
    this.ensureColumn("messages", "chain_id", "TEXT");
    this.db.exec("CREATE INDEX IF NOT EXISTS idx_messages_chain ON messages(chain_id)");
    // Origins an admin registered a channel URL for, bound to the session that registered it: a session credential
    // may point a channel only at an origin some live session was registered with, so trust ends with the session.
    this.db.exec("DROP TABLE IF EXISTS trusted_origins");
    this.db.exec("CREATE TABLE IF NOT EXISTS channel_trust (origin TEXT NOT NULL, session_id TEXT NOT NULL, PRIMARY KEY (origin, session_id))");
    // The session credential that registered a session, so a child cannot be used to shed its parent's limits.
    this.ensureColumn("sessions", "cred_parent", "TEXT");
    // A resumed turn whose answer the daemon is waiting to relay (audit round 19, R19-3). The wait lives in the daemon's
    // memory; this row outlives it, so a daemon that starts after one died mid-turn tells the sender instead of nothing.
    // `daemon_run`: the daemon run that started the turn. A daemon finishes only the rows of earlier runs: one it
    // resumed itself while its start-up sweep was still running is its own, and its answer is still coming.
    this.db.exec(`CREATE TABLE IF NOT EXISTS resumed_turns (
      msg_id TEXT PRIMARY KEY,
      recipient_session_id TEXT NOT NULL,
      pid INTEGER,
      started_at TEXT NOT NULL,
      daemon_run TEXT
    )`);
    this.ensureColumn("resumed_turns", "daemon_run", "TEXT");
    this.db.exec(`CREATE TABLE IF NOT EXISTS chains_stopped (
      chain_id TEXT PRIMARY KEY,
      origin TEXT NOT NULL,
      stopped_at TEXT NOT NULL
    )`);
  }

  private ensureColumn(table: string, column: string, ddl: string): void {
    const cols = this.db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[];
    if (cols.some((c) => c.name === column)) return;
    this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${ddl}`);
  }

  registerSession(input: RegisterSessionInput): SessionRecord {
    const now = new Date().toISOString();
    const sessionId = input.session_id ?? randomUUID();
    const parentId = input.parent_session_id ?? null;

    let rootId = sessionId;
    let depth = 0;
    if (parentId) {
      const parent = this.getSession(parentId);
      if (parent) {
        rootId = parent.root_session_id;
        depth = parent.depth + 1;
      } else {
        rootId = parentId;
        depth = 1;
      }
    }

    const existing = this.getSession(sessionId);
    if (existing && this.isNestedHubOfOwner(input)) {
      // A hub started inside the session by its owner's hub. Overwriting the row would replace the
      // owner's delivery channel (a webhook the daemon can wake it through) with this hub's own, which
      // cannot wake anything, and the session would never be reached again. Record it, change nothing else.
      const endpoint = { ...(existing.channel_endpoint ?? {}), nested_hub: { pid: input.hub_pid ?? null, since: now } };
      this.db
        .prepare("UPDATE sessions SET channel_endpoint = ?, updated_at = ? WHERE session_id = ?")
        .run(JSON.stringify(endpoint), now, sessionId);
      return this.getSession(sessionId)!;
    }
    const createdAt = existing?.created_at ?? now;
    const status = input.status ?? existing?.status ?? "active";
    const endpointJson =
      input.channel_endpoint !== undefined
        ? input.channel_endpoint
          ? JSON.stringify(input.channel_endpoint)
          : null
        : existing?.channel_endpoint
          ? JSON.stringify(existing.channel_endpoint)
          : null;

    this.db
      .prepare(
        `INSERT INTO sessions (
          session_id, parent_session_id, root_session_id, depth, cli_type,
          provider, model, provider_session_id, agent_id, name, run_id,
          cwd, worktree_path, archive_path, status, hub_pid, adapter_pid,
          host, channel_type, channel_endpoint, created_at, updated_at, ended_at,
          account, human_attended
        ) VALUES (
          ?, ?, ?, ?, ?,
          ?, ?, ?, ?, ?, ?,
          ?, ?, ?, ?, ?, ?,
          ?, ?, ?, ?, ?, ?,
          ?, ?
        )
        ON CONFLICT(session_id) DO UPDATE SET
          parent_session_id = COALESCE(excluded.parent_session_id, sessions.parent_session_id),
          root_session_id = excluded.root_session_id,
          depth = excluded.depth,
          cli_type = excluded.cli_type,
          provider = COALESCE(excluded.provider, sessions.provider),
          model = COALESCE(excluded.model, sessions.model),
          provider_session_id = COALESCE(excluded.provider_session_id, sessions.provider_session_id),
          agent_id = COALESCE(excluded.agent_id, sessions.agent_id),
          name = COALESCE(excluded.name, sessions.name),
          run_id = COALESCE(excluded.run_id, sessions.run_id),
          cwd = COALESCE(excluded.cwd, sessions.cwd),
          worktree_path = COALESCE(excluded.worktree_path, sessions.worktree_path),
          archive_path = COALESCE(excluded.archive_path, sessions.archive_path),
          status = excluded.status,
          status_seq = sessions.status_seq + 1,
          hub_pid = COALESCE(excluded.hub_pid, sessions.hub_pid),
          adapter_pid = COALESCE(excluded.adapter_pid, sessions.adapter_pid),
          host = COALESCE(excluded.host, sessions.host),
          channel_type = COALESCE(excluded.channel_type, sessions.channel_type),
          channel_endpoint = COALESCE(excluded.channel_endpoint, sessions.channel_endpoint),
          account = COALESCE(excluded.account, sessions.account),
          human_attended = excluded.human_attended,
          updated_at = excluded.updated_at`,
      )
      .run(
        sessionId,
        parentId,
        rootId,
        depth,
        input.cli_type,
        input.provider ?? existing?.provider ?? null,
        input.model ?? existing?.model ?? null,
        input.provider_session_id ?? existing?.provider_session_id ?? null,
        input.agent_id ?? existing?.agent_id ?? null,
        input.name ?? existing?.name ?? null,
        input.run_id ?? existing?.run_id ?? null,
        input.cwd ?? existing?.cwd ?? null,
        input.worktree_path ?? existing?.worktree_path ?? null,
        input.archive_path ?? existing?.archive_path ?? null,
        status,
        input.hub_pid ?? existing?.hub_pid ?? null,
        input.adapter_pid ?? existing?.adapter_pid ?? null,
        input.host ?? existing?.host ?? null,
        input.channel_type ?? existing?.channel_type ?? null,
        endpointJson,
        createdAt,
        now,
        existing?.ended_at ?? null,
        input.account ?? existing?.account ?? null,
        (input.human_attended ?? existing?.human_attended ?? false) ? 1 : 0,
      );

    return this.getSession(sessionId)!;
  }

  /**
   * `ifStatusSeq`: apply the status in the patch only if no status write happened since the caller read
   * `status_seq`. The other fields are applied either way (a pid learned from a channel is still true).
   */
  updateSession(sessionId: string, patch: UpdateSessionPatch, opts: { ifStatusSeq?: number } = {}): SessionRecord | null {
    const existing = this.getSession(sessionId);
    if (!existing) return null;
    if (patch.status !== undefined && opts.ifStatusSeq !== undefined && existing.status_seq !== opts.ifStatusSeq) {
      patch = { ...patch };
      delete patch.status;
    }

    const sets: string[] = ["updated_at = ?"];
    const values: (string | number | null)[] = [new Date().toISOString()];

    const push = (col: string, val: string | number | null | undefined) => {
      if (val !== undefined) {
        sets.push(`${col} = ?`);
        values.push(val);
      }
    };

    push("provider", patch.provider);
    push("model", patch.model);
    push("provider_session_id", patch.provider_session_id);
    push("name", patch.name);
    push("run_id", patch.run_id);
    push("cwd", patch.cwd);
    push("worktree_path", patch.worktree_path);
    push("archive_path", patch.archive_path);
    push("status", patch.status);
    if (patch.status !== undefined) sets.push("status_seq = status_seq + 1");
    push("hub_pid", patch.hub_pid);
    push("adapter_pid", patch.adapter_pid);
    push("channel_type", patch.channel_type);
    push("account", patch.account);
    if (patch.human_attended !== undefined) push("human_attended", patch.human_attended ? 1 : 0);
    if (patch.channel_endpoint !== undefined) {
      push("channel_endpoint", patch.channel_endpoint ? JSON.stringify(patch.channel_endpoint) : null);
    }
    if (patch.ended_at !== undefined) {
      push("ended_at", patch.ended_at);
    } else if (patch.status === "stopped" || patch.status === "archived" || patch.status === "crashed" || patch.status === "cloud_finished" || patch.status === "cloud_failed") {
      push("ended_at", existing.ended_at ?? new Date().toISOString());
    }

    values.push(sessionId);
    this.db.prepare(`UPDATE sessions SET ${sets.join(", ")} WHERE session_id = ?`).run(...values);
    if (patch.status === "stopped" || patch.status === "archived" || patch.status === "crashed") {
      this.db.prepare("DELETE FROM channel_trust WHERE session_id = ?").run(sessionId);
    }
    return this.getSession(sessionId);
  }

  getSession(sessionId: string): SessionRecord | null {
    const row = this.db
      .prepare("SELECT * FROM sessions WHERE session_id = ?")
      .get(sessionId) as Record<string, unknown> | undefined;
    return row ? toSession(row) : null;
  }

  findByAgentId(agentId: string): SessionRecord | null {
    const row = this.db
      .prepare("SELECT * FROM sessions WHERE agent_id = ? ORDER BY updated_at DESC LIMIT 1")
      .get(agentId) as Record<string, unknown> | undefined;
    return row ? toSession(row) : null;
  }

  listSessions(
    filter: {
      status?: string;
      cli_type?: string;
      root_only?: boolean;
      parent_session_id?: string;
      run_id?: string;
      limit?: number;
    } = {},
  ): SessionRecord[] {
    const where: string[] = [];
    const params: (string | number)[] = [];

    if (filter.status) {
      where.push("status = ?");
      params.push(filter.status);
    }
    if (filter.cli_type) {
      where.push("cli_type = ?");
      params.push(filter.cli_type);
    }
    if (filter.root_only) {
      where.push("parent_session_id IS NULL");
    }
    if (filter.parent_session_id) {
      where.push("parent_session_id = ?");
      params.push(filter.parent_session_id);
    }
    if (filter.run_id) {
      where.push("run_id = ?");
      params.push(filter.run_id);
    }

    const limit = Math.max(1, Math.min(filter.limit ?? 200, 1000));
    const sql =
      "SELECT * FROM sessions" +
      (where.length ? ` WHERE ${where.join(" AND ")}` : "") +
      " ORDER BY updated_at DESC LIMIT ?";
    const rows = this.db.prepare(sql).all(...params, limit) as Record<string, unknown>[];
    return rows.map(toSession);
  }

  getTree(sessionId: string): SessionTreeResult | null {
    const session = this.getSession(sessionId);
    if (!session) return null;

    const ancestorRows = this.db
      .prepare(
        `WITH RECURSIVE anc AS (
          SELECT s.*, 1 AS hop FROM sessions s WHERE s.session_id = ?
          UNION ALL
          SELECT p.*, anc.hop + 1 FROM sessions p
          JOIN anc ON p.session_id = anc.parent_session_id
          WHERE anc.hop < 32
        )
        SELECT * FROM anc ORDER BY hop DESC`,
      )
      .all(session.parent_session_id ?? "") as Record<string, unknown>[];

    const descendantRows = this.db
      .prepare(
        `WITH RECURSIVE desc_tree AS (
          SELECT s.*, 1 AS hop FROM sessions s WHERE s.parent_session_id = ?
          UNION ALL
          SELECT c.*, desc_tree.hop + 1 FROM sessions c
          JOIN desc_tree ON c.parent_session_id = desc_tree.session_id
          WHERE desc_tree.hop < 32
        )
        SELECT * FROM desc_tree ORDER BY hop ASC, created_at ASC`,
      )
      .all(sessionId) as Record<string, unknown>[];

    const siblingRows = session.parent_session_id
      ? (this.db
          .prepare(
            "SELECT * FROM sessions WHERE parent_session_id = ? AND session_id != ? ORDER BY created_at ASC",
          )
          .all(session.parent_session_id, sessionId) as Record<string, unknown>[])
      : [];

    return {
      session,
      ancestors: ancestorRows.map(toSession),
      descendants: descendantRows.map(toSession),
      siblings: siblingRows.map(toSession),
    };
  }

  enqueueMessage(input: EnqueueMessageInput): SessionMessage {
    const msgId = input.msg_id ?? randomUUID();
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO messages (
          msg_id, from_session_id, to_session_id, kind, body, metadata,
          reply_to_msg_id, delivery_status, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, 'queued', ?)`,
      )
      .run(
        msgId,
        input.from_session_id,
        input.to_session_id,
        input.kind,
        input.body,
        input.metadata ? JSON.stringify(input.metadata) : null,
        input.reply_to_msg_id ?? null,
        now,
      );
    return this.getMessage(msgId)!;
  }

  /**
   * Enqueue that survives a retry: a client-supplied `msg_id` that already exists returns the
   * existing row instead of failing on the primary key. `created` says which happened. A reused
   * id for a different message is a client bug and throws, so it is not silently swallowed.
   */
  enqueueIdempotent(input: EnqueueMessageInput): { message: SessionMessage; created: boolean } {
    const msgId = input.msg_id ?? randomUUID();
    const existing = this.getMessage(msgId);
    if (existing) {
      if (
        existing.from_session_id !== input.from_session_id ||
        existing.to_session_id !== input.to_session_id ||
        existing.body !== input.body
      ) {
        throw new Error(`msg_id ${msgId} is already used by a different message; choose another msg_id, or leave it out and one is made for you`);
      }
      return { message: existing, created: false };
    }
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO messages (
          msg_id, from_session_id, to_session_id, kind, body, metadata,
          reply_to_msg_id, delivery_status, created_at, mode, notify, chain_id
        ) VALUES (?, ?, ?, ?, ?, ?, ?, 'queued', ?, ?, ?, ?)`,
      )
      .run(
        msgId,
        input.from_session_id,
        input.to_session_id,
        input.kind,
        input.body,
        withChain(input.metadata, input.chain),
        input.reply_to_msg_id ?? null,
        now,
        input.mode === "steer" ? "steer" : "queue",
        input.notify?.length ? JSON.stringify(input.notify) : null,
        input.chain?.id ?? null,
      );
    return { message: this.getMessage(msgId)!, created: true };
  }

  /**
   * Messages still waiting for a channel, oldest first. rowid is arrival order; created_at can tie.
   * A message the recipient's hook is holding (an unexpired lease) is not waiting for a channel.
   */
  queuedFor(sessionId: string): SessionMessage[] {
    const rows = this.db
      .prepare(
        "SELECT * FROM messages WHERE to_session_id = ? AND delivery_status = 'queued' AND (lease_until IS NULL OR lease_until <= ?) ORDER BY rowid ASC",
      )
      .all(sessionId, new Date().toISOString()) as Record<string, unknown>[];
    return rows.map(toMessage);
  }

  /** Messages a hook holds under a lease, not yet acked. */
  leasedFor(sessionId: string): SessionMessage[] {
    const rows = this.db
      .prepare(
        "SELECT * FROM messages WHERE to_session_id = ? AND delivery_status = 'queued' AND lease_until > ? ORDER BY rowid ASC",
      )
      .all(sessionId, new Date().toISOString()) as Record<string, unknown>[];
    return rows.map(toMessage);
  }

  /** Hand a message to a Stop hook until `untilIso`. If no ack comes it is due again then, even if it had been parked. */
  leaseMessage(msgId: string, untilIso: string): void {
    this.db
      .prepare("UPDATE messages SET lease_until = ?, next_attempt_at = ? WHERE msg_id = ? AND delivery_status = 'queued'")
      .run(untilIso, untilIso, msgId);
  }

  /** Every lease ends: what a hook was holding when the daemon went away is queued again. Returns the recipients affected. */
  clearLeases(): string[] {
    const rows = this.db
      .prepare("SELECT DISTINCT to_session_id FROM messages WHERE delivery_status = 'queued' AND lease_until IS NOT NULL")
      .all() as { to_session_id: string }[];
    this.db.prepare("UPDATE messages SET lease_until = NULL WHERE lease_until IS NOT NULL").run();
    return rows.map((r) => r.to_session_id);
  }

  setTurnCause(sessionId: string, cause: "notice" | "message" | null): void {
    // A turn that ends forgets whose notices it saw.
    if (cause === null) {
      this.db.prepare("UPDATE sessions SET turn_cause = NULL, notice_sources = NULL WHERE session_id = ?").run(sessionId);
    } else {
      this.db.prepare("UPDATE sessions SET turn_cause = ? WHERE session_id = ?").run(cause, sessionId);
    }
  }

  /**
   * Whether `input` is a hub registering inside a session its parent hub already registered: the row for
   * that exact session exists, a hub holds it, and the registrant names the same parent. Only then is
   * `via_hub` honoured (row kept, name check skipped); a `via_hub` registration of anything else is an
   * ordinary registration, with the ordinary name-uniqueness check.
   */
  isNestedHubOfOwner(input: RegisterSessionInput): boolean {
    if (!input.via_hub || !input.session_id || !input.parent_session_id) return false;
    const existing = this.getSession(input.session_id);
    return !!existing && existing.hub_pid !== null && existing.parent_session_id === input.parent_session_id;
  }

  setHubIdentity(sessionId: string, identity: string | null): void {
    this.db.prepare("UPDATE sessions SET hub_identity = ? WHERE session_id = ?").run(identity, sessionId);
  }

  /** Sessions a hub holds that are not already ended: candidates for "its hub is gone". */
  sessionsWithHub(): SessionRecord[] {
    const rows = this.db
      .prepare(
        "SELECT * FROM sessions WHERE hub_pid IS NOT NULL AND status NOT IN ('stopped','archived','crashed','cloud','cloud_finished','cloud_failed')",
      )
      .all() as Record<string, unknown>[];
    return rows.map(toSession);
  }

  addNoticeSource(sessionId: string, source: string): void {
    const cur = this.getSession(sessionId)?.notice_sources ?? [];
    if (cur.includes(source)) return;
    this.db.prepare("UPDATE sessions SET notice_sources = ? WHERE session_id = ?").run(JSON.stringify([...cur, source]), sessionId);
  }

  /** Messages a channel accepted that the recipient has not confirmed (acked) yet. */
  deliveredUnackedFor(sessionId: string): SessionMessage[] {
    const rows = this.db
      .prepare("SELECT * FROM messages WHERE to_session_id = ? AND delivery_status = 'delivered' ORDER BY rowid ASC")
      .all(sessionId) as Record<string, unknown>[];
    return rows.map(toMessage);
  }

  // ---------------------------------------------------------------- per-session credentials

  /** Store the hash of a session's secret. The secret itself is never kept. */
  setSecret(sessionId: string, secret: string): void {
    this.db.prepare("UPDATE sessions SET secret_hash = ? WHERE session_id = ?").run(hashSecret(secret), sessionId);
  }

  /** The session a secret belongs to, or null. */
  sessionForSecret(secret: string): string | null {
    const row = this.db.prepare("SELECT session_id FROM sessions WHERE secret_hash = ?").get(hashSecret(secret)) as
      | { session_id: string }
      | undefined;
    return row ? row.session_id : null;
  }

  // ---------------------------------------------------------------- causal chains

  /** The chain a session is inside because of what was delivered to it, if that is recent enough to still be its cause. */
  getChain(sessionId: string, maxAgeMs = CHAIN_CONTEXT_MS): (Chain & { at: number }) | null {
    const row = this.db
      .prepare("SELECT chain_id, chain_hops, chain_origin, chain_at FROM sessions WHERE session_id = ?")
      .get(sessionId) as Record<string, unknown> | undefined;
    if (!row || !row.chain_id) return null;
    if (Date.now() - Number(row.chain_at ?? 0) > maxAgeMs) return null;
    return { id: String(row.chain_id), hops: Number(row.chain_hops ?? 0), origin: String(row.chain_origin), at: Number(row.chain_at ?? 0) };
  }

  /**
   * Delivered messages say what the next turn is part of; the deepest chain wins when several arrive. A late
   * delivery on the current chain still renews it (see CHAIN_RELEASE_MS), and a stopped chain yields to live work.
   */
  noteChain(sessionId: string, chain: Chain): void {
    const cur = this.getChain(sessionId);
    if (cur && cur.hops > chain.hops) {
      if (cur.id === chain.id) chain = cur;
      else if (!this.isChainStopped(cur.id)) return;
    }
    this.db
      .prepare("UPDATE sessions SET chain_id = ?, chain_hops = ?, chain_origin = ?, chain_at = ? WHERE session_id = ?")
      .run(chain.id, chain.hops, chain.origin, Date.now(), sessionId);
  }

  /**
   * The turn that was part of the chain is over. What it sent a moment after reporting its end (a send
   * and a turn-end report race) is still its doing, so the chain stays the session's context for a short
   * grace, then lapses. Without the grace a loop could shed its chain by sending just after its turn.
   */
  endChain(sessionId: string, graceMs = CHAIN_GRACE_MS): void {
    this.db
      .prepare("UPDATE sessions SET chain_at = ? WHERE session_id = ? AND chain_id IS NOT NULL")
      .run(Date.now() - CHAIN_CONTEXT_MS + graceMs, sessionId);
  }

  /** Messages and notices written on a chain so far, for its budget. */
  chainMessageCount(chainId: string): number {
    const row = this.db.prepare("SELECT COUNT(*) AS n FROM messages WHERE chain_id = ?").get(chainId) as { n: number };
    return Number(row.n);
  }

  isChainStopped(chainId: string): boolean {
    return this.chainStoppedAt(chainId) !== null;
  }

  chainStoppedAt(chainId: string): number | null {
    const row = this.db.prepare("SELECT stopped_at FROM chains_stopped WHERE chain_id = ?").get(chainId) as { stopped_at: string } | undefined;
    return row ? Date.parse(row.stopped_at) : null;
  }

  // ---------------------------------------------------------------- input requests within a turn

  /** One more request for input in the session's current turn; returns how many there have been. */
  bumpWaiting(sessionId: string): number {
    this.db.prepare("UPDATE sessions SET waiting_n = waiting_n + 1 WHERE session_id = ?").run(sessionId);
    const row = this.db.prepare("SELECT waiting_n FROM sessions WHERE session_id = ?").get(sessionId) as { waiting_n: number } | undefined;
    return Number(row?.waiting_n ?? 0);
  }

  /** The turn is over (or a new one began): how many requests it made, and start counting again. */
  takeWaiting(sessionId: string): number {
    const row = this.db.prepare("SELECT waiting_n FROM sessions WHERE session_id = ?").get(sessionId) as { waiting_n: number } | undefined;
    this.db.prepare("UPDATE sessions SET waiting_n = 0 WHERE session_id = ?").run(sessionId);
    return Number(row?.waiting_n ?? 0);
  }

  // ---------------------------------------------------------------- names and channel origins

  /** A session other than `exceptId` holding this name (case-insensitive); `stoppedOnly` ignores live ones. */
  nameHeldByOther(name: string, exceptId: string, stoppedOnly: boolean): SessionRecord | null {
    const rows = this.db
      .prepare("SELECT * FROM sessions WHERE lower(name) = lower(?) AND session_id != ?")
      .all(name, exceptId) as Record<string, unknown>[];
    const held = rows.map(toSession).filter((s) => !stoppedOnly || ENDED.has(s.status));
    return held[0] ?? null;
  }

  trustOrigin(origin: string, sessionId: string): void {
    this.db.prepare("INSERT OR IGNORE INTO channel_trust (origin, session_id) VALUES (?, ?)").run(origin, sessionId);
  }

  /** Whether a session that has not ended was registered with a channel at this origin. */
  isTrustedOrigin(origin: string): boolean {
    return (
      this.db
        .prepare(
          `SELECT 1 AS x FROM channel_trust t JOIN sessions s ON s.session_id = t.session_id
           WHERE t.origin = ? AND s.status NOT IN ('stopped', 'archived', 'crashed')`,
        )
        .get(origin) !== undefined
    );
  }

  /** The credential's session that registered this one, when a session credential (not the admin) did. */
  credParent(sessionId: string): string | null {
    const row = this.db.prepare("SELECT cred_parent FROM sessions WHERE session_id = ?").get(sessionId) as { cred_parent: string | null } | undefined;
    return row?.cred_parent ?? null;
  }

  /** Record a resumed turn whose answer is being waited for, until forgetResumedTurn. */
  recordResumedTurn(msgId: string, recipientSessionId: string, pid: number | null | undefined, daemonRun: string): void {
    this.db
      .prepare("INSERT OR REPLACE INTO resumed_turns (msg_id, recipient_session_id, pid, started_at, daemon_run) VALUES (?, ?, ?, ?, ?)")
      .run(msgId, recipientSessionId, pid ?? null, new Date().toISOString(), daemonRun);
  }

  forgetResumedTurn(msgId: string): void {
    this.db.prepare("DELETE FROM resumed_turns WHERE msg_id = ?").run(msgId);
  }

  /** Resumed turns a daemon was waiting on when it went away. */
  resumedTurns(): { msg_id: string; recipient_session_id: string; pid: number | null; started_at: string; daemon_run: string | null }[] {
    const rows = this.db.prepare("SELECT msg_id, recipient_session_id, pid, started_at, daemon_run FROM resumed_turns ORDER BY started_at").all() as Record<string, unknown>[];
    return rows.map((r) => ({
      msg_id: String(r.msg_id),
      recipient_session_id: String(r.recipient_session_id),
      pid: r.pid === null || r.pid === undefined ? null : Number(r.pid),
      started_at: String(r.started_at),
      daemon_run: r.daemon_run === null || r.daemon_run === undefined ? null : String(r.daemon_run),
    }));
  }

  /**
   * Every session whose row names this provider conversation (a Codex thread, an agy conversation, a Claude session),
   * compared trimmed and without case: vendors print these ids in either case.
   */
  providerSessionHolders(providerSessionId: string): string[] {
    const rows = this.db
      .prepare("SELECT session_id FROM sessions WHERE lower(trim(provider_session_id)) = ?")
      .all(providerSessionId.trim().toLowerCase()) as { session_id: string }[];
    return rows.map((r) => String(r.session_id));
  }

  setCredParent(sessionId: string, parent: string): void {
    this.db.prepare("UPDATE sessions SET cred_parent = ? WHERE session_id = ? AND cred_parent IS NULL").run(parent, sessionId);
  }

  /** What rate limits are counted against: the top of a line of sessions that registered one another with session credentials. */
  limitKey(sessionId: string): string {
    let id = sessionId;
    for (let i = 0; i < 16; i++) {
      const parent = this.credParent(id);
      if (!parent || parent === id) break;
      id = parent;
    }
    return id;
  }

  /** True the first time a chain is stopped, so its originator is told once. */
  markChainStopped(chainId: string, origin: string): boolean {
    const r = this.db
      .prepare("INSERT OR IGNORE INTO chains_stopped (chain_id, origin, stopped_at) VALUES (?, ?, ?)")
      .run(chainId, origin, new Date().toISOString());
    return Number(r.changes) > 0;
  }

  /**
   * A session registered (or was renamed): messages held for its name, addressed to a session that
   * did not exist then, now belong to it. Only unresolved ones move; a message to a real session is never retargeted.
   */
  adoptPending(session: SessionRecord): number {
    if (!session.name) return 0;
    const r = this.db
      .prepare(
        `UPDATE messages SET to_session_id = ?, delivery_detail = 'recipient registered'
         WHERE delivery_status = 'queued' AND lower(to_session_id) = lower(?) AND to_session_id != ?
           AND to_session_id NOT IN (SELECT session_id FROM sessions)`,
      )
      .run(session.session_id, session.name, session.session_id);
    return Number(r.changes);
  }

  /**
   * Bounded growth: delivered, acked and failed messages older than `maxAgeMs` go, and so do the
   * oldest beyond `maxRows`; a queued message to a session that never registered is failed after
   * `pendingMaxAgeMs` (and returned, so its sender can be told); subscriptions past their expiry go.
   */
  prune(opts: { maxAgeMs: number; maxRows: number; pendingMaxAgeMs: number }): { deleted: number; expired: string[]; subscriptions: number } {
    const now = Date.now();
    const nowIso = new Date(now).toISOString();
    const doneCutoff = new Date(now - opts.maxAgeMs).toISOString();
    const pendingCutoff = new Date(now - opts.pendingMaxAgeMs).toISOString();
    const done = "delivery_status IN ('delivered','acked','failed','pending_confirmation')";
    let deleted = Number(
      this.db
        .prepare(`DELETE FROM messages WHERE ${done} AND COALESCE(acked_at, delivered_at, created_at) < ?`)
        .run(doneCutoff).changes,
    );
    deleted += Number(
      this.db
        .prepare(
          `DELETE FROM messages WHERE ${done} AND rowid NOT IN (SELECT rowid FROM messages WHERE ${done} ORDER BY rowid DESC LIMIT ?)`,
        )
        .run(opts.maxRows).changes,
    );
    // Expired last, so a message that has just failed survives this pass and its sender can be told.
    const expired = (
      this.db
        .prepare(
          "SELECT msg_id FROM messages WHERE delivery_status = 'queued' AND created_at < ? AND to_session_id NOT IN (SELECT session_id FROM sessions)",
        )
        .all(pendingCutoff) as { msg_id: string }[]
    ).map((r) => r.msg_id);
    if (expired.length) {
      this.db
        .prepare(
          "UPDATE messages SET delivery_status = 'failed', delivery_detail = 'expired: the recipient never registered' WHERE delivery_status = 'queued' AND created_at < ? AND to_session_id NOT IN (SELECT session_id FROM sessions)",
        )
        .run(pendingCutoff);
    }
    const subscriptions = Number(this.db.prepare("DELETE FROM subscriptions WHERE expires_at <= ?").run(nowIso).changes);
    return { deleted, expired, subscriptions };
  }

  /** Every recipient that has something queued, so a restarted daemon knows whom to drain. */
  recipientsWithQueued(): string[] {
    const rows = this.db
      .prepare("SELECT DISTINCT to_session_id FROM messages WHERE delivery_status = 'queued'")
      .all() as { to_session_id: string }[];
    return rows.map((r) => r.to_session_id);
  }

  /** A failed or held attempt: counts it, says why, and sets when to try again (null = wait for an event). */
  recordAttempt(msgId: string, detail: string, nextAttemptAt: string | null): void {
    this.db
      .prepare(
        "UPDATE messages SET attempts = attempts + 1, delivery_detail = ?, next_attempt_at = ? WHERE msg_id = ? AND delivery_status = 'queued'",
      )
      .run(detail, nextAttemptAt, msgId);
  }

  /** Update why a message is waiting without counting an attempt. */
  noteQueued(msgId: string, detail: string): void {
    this.db
      .prepare("UPDATE messages SET delivery_detail = ? WHERE msg_id = ? AND delivery_status = 'queued'")
      .run(detail, msgId);
  }

  /**
   * queued -> delivered, and only from queued: an acked or already delivered message is never
   * rewritten, which is what keeps a late retry from un-acking it. False when it was not queued.
   */
  markDelivered(msgId: string, by: string, detail: string | null, modeUsed: ModeUsed | null): boolean {
    const r = this.db
      .prepare(
        `UPDATE messages SET delivery_status = 'delivered', delivered_by = ?, delivery_detail = ?,
           mode_used = ?, delivered_at = ?, next_attempt_at = NULL, lease_until = NULL
         WHERE msg_id = ? AND delivery_status IN ('queued','pending_confirmation')`,
      )
      .run(by, detail, modeUsed, new Date().toISOString(), msgId);
    return Number(r.changes) > 0;
  }

  /** queued -> pending_confirmation: an attempt whose outcome is unknown. Counts the attempt; no retry time. */
  markPending(msgId: string, detail: string): boolean {
    const r = this.db
      .prepare(
        `UPDATE messages SET delivery_status = 'pending_confirmation', delivery_detail = ?, attempts = attempts + 1,
           next_attempt_at = NULL, lease_until = NULL, pending_since = ?
         WHERE msg_id = ? AND delivery_status = 'queued'`,
      )
      .run(detail, new Date().toISOString(), msgId);
    return Number(r.changes) > 0;
  }

  /** Messages of a recipient waiting for confirmation of an attempt whose outcome is unknown. */
  pendingFor(sessionId: string): SessionMessage[] {
    const rows = this.db
      .prepare("SELECT * FROM messages WHERE to_session_id = ? AND delivery_status = 'pending_confirmation' ORDER BY rowid ASC")
      .all(sessionId) as Record<string, unknown>[];
    return rows.map(toMessage);
  }

  allPending(): SessionMessage[] {
    const rows = this.db
      .prepare("SELECT * FROM messages WHERE delivery_status = 'pending_confirmation' ORDER BY rowid ASC")
      .all() as Record<string, unknown>[];
    return rows.map(toMessage);
  }

  /** A message that cannot be delivered (the recipient is stopped and its provider cannot resume it) is settled as failed, so the sender's later messages are not held behind it. */
  markUndeliverable(msgId: string, detail: string): boolean {
    const r = this.db
      .prepare("UPDATE messages SET delivery_status = 'failed', delivery_detail = ?, next_attempt_at = NULL WHERE msg_id = ? AND delivery_status = 'queued'")
      .run(detail, msgId);
    return Number(r.changes) > 0;
  }

  /**
   * Remove a message nobody has seen: still queued and not held by a hook. Used for an interim notice that a final one
   * replaces before it was shown, so the reader gets one notice per outcome. False when it was already handed out.
   */
  withdrawUnread(msgId: string): boolean {
    const r = this.db
      .prepare("DELETE FROM messages WHERE msg_id = ? AND delivery_status = 'queued' AND (lease_until IS NULL OR lease_until <= ?)")
      .run(msgId, new Date().toISOString());
    return Number(r.changes) > 0;
  }

  /** No evidence came in time: the message is settled as failed ("delivery unconfirmed"). It is not sent again. */
  markUnconfirmed(msgId: string, detail: string): boolean {
    const r = this.db
      .prepare("UPDATE messages SET delivery_status = 'failed', delivery_detail = ? WHERE msg_id = ? AND delivery_status = 'pending_confirmation'")
      .run(detail, msgId);
    return Number(r.changes) > 0;
  }

  /** Records that a notice about `event` was sent. False when it already had been. */
  markNotified(msgId: string, event: NotifyEvent): boolean {
    const m = this.getMessage(msgId);
    if (!m || m.notified.includes(event)) return false;
    this.db
      .prepare("UPDATE messages SET notified = ? WHERE msg_id = ?")
      .run(JSON.stringify([...m.notified, event]), msgId);
    return true;
  }

  upsertSubscription(input: {
    subscriber_session_id: string;
    session_id: string;
    events: NotifyEvent[];
    ttl_ms: number;
  }): Subscription {
    const now = Date.now();
    const existing = this.db
      .prepare("SELECT * FROM subscriptions WHERE subscriber_session_id = ? AND session_id = ?")
      .get(input.subscriber_session_id, input.session_id) as Record<string, unknown> | undefined;
    const expires = new Date(now + input.ttl_ms).toISOString();
    if (existing) {
      const merged = [...new Set([...toSubscription(existing).events, ...input.events])];
      this.db
        .prepare("UPDATE subscriptions SET events = ?, expires_at = ? WHERE sub_id = ?")
        .run(JSON.stringify(merged), expires, String(existing.sub_id));
      return toSubscription(
        this.db.prepare("SELECT * FROM subscriptions WHERE sub_id = ?").get(String(existing.sub_id)) as Record<
          string,
          unknown
        >,
      );
    }
    const subId = randomUUID();
    this.db
      .prepare(
        "INSERT INTO subscriptions (sub_id, subscriber_session_id, session_id, events, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?)",
      )
      .run(subId, input.subscriber_session_id, input.session_id, JSON.stringify(input.events), new Date(now).toISOString(), expires);
    return toSubscription(
      this.db.prepare("SELECT * FROM subscriptions WHERE sub_id = ?").get(subId) as Record<string, unknown>,
    );
  }

  /** Subscriptions on `sessionId` that name `event` and have not expired. Expiry is checked here, so no timer is needed. */
  activeSubscriptions(sessionId: string, event: NotifyEvent): Subscription[] {
    const rows = this.db
      .prepare("SELECT * FROM subscriptions WHERE session_id = ? AND expires_at > ? ORDER BY created_at ASC")
      .all(sessionId, new Date().toISOString()) as Record<string, unknown>[];
    return rows.map(toSubscription).filter((s) => s.events.includes(event));
  }

  listSubscriptions(filter: { subscriber_session_id?: string; session_id?: string } = {}): Subscription[] {
    const where: string[] = ["expires_at > ?"];
    const params: string[] = [new Date().toISOString()];
    if (filter.subscriber_session_id) {
      where.push("subscriber_session_id = ?");
      params.push(filter.subscriber_session_id);
    }
    if (filter.session_id) {
      where.push("session_id = ?");
      params.push(filter.session_id);
    }
    const rows = this.db
      .prepare(`SELECT * FROM subscriptions WHERE ${where.join(" AND ")} ORDER BY created_at ASC`)
      .all(...params) as Record<string, unknown>[];
    return rows.map(toSubscription);
  }

  deleteSubscription(subId: string): boolean {
    return Number(this.db.prepare("DELETE FROM subscriptions WHERE sub_id = ?").run(subId).changes) > 0;
  }

  findByProviderSessionId(providerSessionId: string, provider?: string | null): SessionRecord | null {
    const rows = this.db
      .prepare("SELECT * FROM sessions WHERE provider_session_id = ? ORDER BY updated_at DESC")
      .all(providerSessionId) as Record<string, unknown>[];
    const sessions = rows.map(toSession);
    const want = provider?.toLowerCase();
    return sessions.find((s) => !want || providerKey(s) === want) ?? null;
  }

  /** Sessions that still hold a name: everything not stopped, archived or crashed. */
  private liveByName(name: string, exceptSessionId?: string): SessionRecord[] {
    const rows = this.db
      .prepare("SELECT * FROM sessions WHERE lower(name) = lower(?) ORDER BY created_at ASC")
      .all(name) as Record<string, unknown>[];
    return rows.map(toSession).filter((s) => !ENDED.has(s.status) && s.session_id !== exceptSessionId);
  }

  /**
   * The name a registering session gets (comms-contract.md 1.4): the one it asked for, or
   * `name-2`, `name-3`... when a live session already holds it. Names compare case-insensitively.
   */
  uniqueName(requested: string, sessionId: string): string {
    if (this.liveByName(requested, sessionId).length === 0) return requested;
    for (let n = 2; n < 1000; n++) {
      const candidate = `${requested}-${n}`;
      if (this.liveByName(candidate, sessionId).length === 0) return candidate;
    }
    return `${requested}-${randomUUID().slice(0, 8)}`;
  }

  /**
   * Resolve an address (comms-contract.md 1.4): `session:<id>`, a bare session id, `name`,
   * or `name@provider[:account]`. A name held by several non-stopped sessions is ambiguous and
   * returned as `candidates` rather than guessed at; with none live, a unique stopped holder wins.
   */
  resolveAddress(address: string): { session: SessionRecord | null; candidates: SessionRecord[]; reason?: string } {
    const raw = address.trim();
    if (raw.startsWith("session:")) {
      const s = this.getSession(raw.slice("session:".length));
      return { session: s, candidates: s ? [s] : [], reason: s ? undefined : "no such session id" };
    }
    const byId = this.getSession(raw);
    if (byId) return { session: byId, candidates: [byId] };

    const at = raw.indexOf("@");
    const name = at === -1 ? raw : raw.slice(0, at);
    const qualifier = at === -1 ? null : raw.slice(at + 1);
    const [wantProvider, wantAccount] = qualifier ? qualifier.toLowerCase().split(":") : [null, null];

    const rows = this.db
      .prepare("SELECT * FROM sessions WHERE lower(name) = lower(?) ORDER BY updated_at DESC")
      .all(name) as Record<string, unknown>[];
    const all = rows.map(toSession).filter((s) => {
      if (wantProvider && providerKey(s) !== wantProvider) return false;
      if (wantAccount && (s.account ?? "main").toLowerCase() !== wantAccount) return false;
      return true;
    });
    const live = all.filter((s) => !ENDED.has(s.status));
    const pool = live.length ? live : all;
    if (pool.length === 1) return { session: pool[0], candidates: pool };
    if (pool.length === 0) return { session: null, candidates: [], reason: "no session with that name" };
    return { session: null, candidates: pool, reason: "ambiguous: several sessions hold that name" };
  }

  /** Up to `limit` live session names, for an unknown-address error that says what exists. */
  liveNames(limit = 10): string[] {
    const rows = this.db
      .prepare("SELECT DISTINCT name, status FROM sessions WHERE name IS NOT NULL ORDER BY updated_at DESC")
      .all() as { name: string; status: string }[];
    return rows.filter((r) => !ENDED.has(r.status)).map((r) => r.name).slice(0, limit);
  }

  getMessage(msgId: string): SessionMessage | null {
    const row = this.db
      .prepare("SELECT * FROM messages WHERE msg_id = ?")
      .get(msgId) as Record<string, unknown> | undefined;
    return row ? toMessage(row) : null;
  }

  getReplies(msgId: string): SessionMessage[] {
    const rows = this.db
      .prepare("SELECT * FROM messages WHERE reply_to_msg_id = ? ORDER BY created_at ASC")
      .all(msgId) as Record<string, unknown>[];
    return rows.map(toMessage);
  }

  markMessageStatus(msgId: string, status: DeliveryStatus, detail?: string | null): SessionMessage | null {
    const now = new Date().toISOString();
    if (status === "delivered") {
      this.db
        .prepare("UPDATE messages SET delivery_status = ?, delivery_detail = ?, delivered_at = ? WHERE msg_id = ?")
        .run(status, detail ?? null, now, msgId);
    } else if (status === "acked") {
      this.db
        .prepare("UPDATE messages SET delivery_status = ?, delivery_detail = ?, acked_at = ? WHERE msg_id = ?")
        .run(status, detail ?? null, now, msgId);
    } else {
      this.db
        .prepare("UPDATE messages SET delivery_status = ?, delivery_detail = ? WHERE msg_id = ?")
        .run(status, detail ?? null, msgId);
    }
    return this.getMessage(msgId);
  }

  getInbox(sessionId: string, opts: { unreadOnly?: boolean; limit?: number } = {}): SessionMessage[] {
    const limit = Math.max(1, Math.min(opts.limit ?? 100, 500));
    const sql = opts.unreadOnly
      ? "SELECT * FROM messages WHERE to_session_id = ? AND delivery_status != 'acked' ORDER BY created_at ASC LIMIT ?"
      : "SELECT * FROM messages WHERE to_session_id = ? ORDER BY created_at DESC LIMIT ?";
    const rows = this.db.prepare(sql).all(sessionId, limit) as Record<string, unknown>[];
    return rows.map(toMessage);
  }

  countSessions(): number {
    const row = this.db.prepare("SELECT COUNT(*) AS n FROM sessions").get() as { n: number };
    return Number(row?.n ?? 0);
  }

  close(): void {
    this.db.close();
  }
}
