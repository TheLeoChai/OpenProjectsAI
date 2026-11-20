import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";

export type SessionStatus =
  | "starting"
  | "active"
  | "idle"
  | "awaiting_reply"
  | "stopped"
  | "archived"
  | "crashed";

export type ChannelType =
  | "opencode_http"
  | "ws_monitor"
  | "hook_inbox"
  | "acp_steer"
  | "mcp_poll"
  | "webhook";

export type MessageKind = "progress" | "question" | "blocker" | "result" | "reply" | "steer";
export type DeliveryStatus = "queued" | "delivered" | "acked" | "failed";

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
  adapter_pid: number | null;
  host: string | null;
  channel_type: ChannelType | null;
  channel_endpoint: Record<string, unknown> | null;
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
}

export interface EnqueueMessageInput {
  msg_id?: string;
  from_session_id: string;
  to_session_id: string;
  kind: MessageKind;
  body: string;
  metadata?: Record<string, unknown> | null;
  reply_to_msg_id?: string | null;
}

export interface SessionTreeResult {
  session: SessionRecord;
  ancestors: SessionRecord[];
  descendants: SessionRecord[];
  siblings: SessionRecord[];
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
    adapter_pid: row.adapter_pid !== null && row.adapter_pid !== undefined ? Number(row.adapter_pid) : null,
    host: row.host ? String(row.host) : null,
    channel_type: row.channel_type ? (String(row.channel_type) as ChannelType) : null,
    channel_endpoint: parseJson(row.channel_endpoint),
    created_at: String(row.created_at),
    updated_at: String(row.updated_at),
    ended_at: row.ended_at ? String(row.ended_at) : null,
  };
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
  };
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
    `);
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
          host, channel_type, channel_endpoint, created_at, updated_at, ended_at
        ) VALUES (
          ?, ?, ?, ?, ?,
          ?, ?, ?, ?, ?, ?,
          ?, ?, ?, ?, ?, ?,
          ?, ?, ?, ?, ?, ?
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
          hub_pid = COALESCE(excluded.hub_pid, sessions.hub_pid),
          adapter_pid = COALESCE(excluded.adapter_pid, sessions.adapter_pid),
          host = COALESCE(excluded.host, sessions.host),
          channel_type = COALESCE(excluded.channel_type, sessions.channel_type),
          channel_endpoint = COALESCE(excluded.channel_endpoint, sessions.channel_endpoint),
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
      );

    return this.getSession(sessionId)!;
  }

  updateSession(sessionId: string, patch: UpdateSessionPatch): SessionRecord | null {
    const existing = this.getSession(sessionId);
    if (!existing) return null;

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
    push("hub_pid", patch.hub_pid);
    push("adapter_pid", patch.adapter_pid);
    push("channel_type", patch.channel_type);
    if (patch.channel_endpoint !== undefined) {
      push("channel_endpoint", patch.channel_endpoint ? JSON.stringify(patch.channel_endpoint) : null);
    }
    if (patch.ended_at !== undefined) {
      push("ended_at", patch.ended_at);
    } else if (patch.status === "stopped" || patch.status === "archived" || patch.status === "crashed") {
      push("ended_at", existing.ended_at ?? new Date().toISOString());
    }

    values.push(sessionId);
    this.db.prepare(`UPDATE sessions SET ${sets.join(", ")} WHERE session_id = ?`).run(...values);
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
