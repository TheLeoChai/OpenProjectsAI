import fs from "node:fs";
import path from "node:path";
import type { PermissionMode } from "./types.js";
import type { WorktreeInfo } from "./worktree.js";
import type { ToolKind } from "./tool-kinds.js";
import { replaceFileSync } from "./fs-retry.js";

/** A state write that did not reach disk, even after the transient-lock retries. */
export interface PersistFailure {
  file: string;
  at: string;
  code: string | null;
  message: string;
}

/**
 * What it takes to reattach to an agent's conversation after this process is gone.
 * The live adapter dies with the hub, but the provider keeps the session on disk, so
 * the provider session id plus the spawn settings are enough to resume it.
 */
export interface AgentRecord {
  agent_id: string;
  name?: string;
  provider: string;
  model?: string;
  session_id: string;
  cwd: string;
  permission_mode: PermissionMode;
  config_options?: Record<string, string | boolean>;
  /** Agent was dispatched as a sub-orchestrator: re-expose the hub's tools when resuming it. */
  orchestration?: boolean;
  /** The agent runs in its own git worktree (isolation: "worktree"); `cwd` is inside it. */
  worktree?: WorktreeInfo;
  /** Tool-kind allowlist, re-applied when the agent is resumed. */
  tools?: ToolKind[];
  /** Turns taken so far, so numbering continues after a resume. */
  turns?: number;
  /** Caller-chosen id of the run (plan) this agent was dispatched for. */
  run_id?: string;
  /** Archive path where completed turn files were moved (e.g. <archiveDir>\\runs\\...). */
  archived_dir?: string;
  /** Parent session id in the cross-CLI session registry. */
  parent_session_id?: string;
  created_at: string;
  updated_at: string;
  /**
   * Set while the agent is held by a usage or rate limit: its session is intact and its claim released, so it is
   * resumed and continued on the same session (agent_send or agent_resume by name or id) once the limit resets.
   */
  rate_limited?: { at: string; resets_at?: string; message: string };
  /** Set by agent_stop. A stopped agent is only brought back by an explicit agent_resume. */
  stopped_at?: string;
  /** Never stopped by the idle reaper (src/housekeeping.ts). Set at dispatch or with hub_housekeeping. */
  keep_alive?: boolean;
  /**
   * Set when the idle reaper stopped the adapter to free memory. The agent is not stopped: any tool or message that
   * names it resumes it with its history, and the next spawn writes the record without these two fields.
   */
  reaped_at?: string;
  reap_reason?: string;
  /**
   * Set when memory compaction replaced the session and no prompt has gone to the new one yet: the provider has nothing on
   * disk to resume, so a resume starts another fresh session seeded from the memory. The next turn's write clears it.
   */
  unprimed?: boolean;
}

/**
 * Durable agent table in `<stateDir>/agents.json`, so a hub restart does not orphan sessions.
 * Several hubs can share one state dir, so every write re-reads the file and changes only
 * its own record; rewriting a stale in-memory copy would erase a sibling hub's agents.
 */
export class AgentStore {
  private records: Map<string, AgentRecord>;

  constructor(private readonly file: string) {
    this.records = this.read() ?? new Map();
  }

  /** The table on disk; null when it exists but cannot be parsed, so callers keep what they have. */
  private read(): Map<string, AgentRecord> | null {
    const records = new Map<string, AgentRecord>();
    try {
      const raw = JSON.parse(fs.readFileSync(this.file, "utf8")) as { agents?: AgentRecord[] };
      for (const r of raw.agents ?? []) if (r.agent_id && r.session_id) records.set(r.agent_id, r);
    } catch (e) {
      if ((e as NodeJS.ErrnoException)?.code !== "ENOENT") {
        console.error(`[agent-hub] ignoring unreadable agent store ${this.file}:`, e);
        return null;
      }
    }
    return records;
  }

  /** Read the table again, so a change another process made (keep_alive set from the CLI) is seen. */
  reload(): void {
    const records = this.read();
    if (!records) return;
    for (const [id, record] of this.unpersisted) records.set(id, record);
    this.records = records;
  }

  list(): AgentRecord[] {
    return [...this.records.values()];
  }

  /** Every agent tagged with `runId`, read from disk so agents another hub recorded are included. */
  byRun(runId: string): AgentRecord[] {
    this.records = this.read() ?? this.records;
    return this.list()
      .filter((r) => r.run_id === runId)
      .sort((a, b) => a.created_at.localeCompare(b.created_at));
  }

  /** Most turns any agent on this provider session has recorded, read from disk. */
  turnsForSession(sessionId: string): number {
    this.records = this.read() ?? this.records;
    return Math.max(0, ...this.list().filter((r) => r.session_id === sessionId).map((r) => r.turns ?? 0));
  }

  /** Same lookup rules as the live registry: exact id, then name, then id prefix. */
  find(ref: string, opts: { includeStopped?: boolean } = {}): AgentRecord | undefined {
    const pool = this.list().filter((r) => opts.includeStopped || !r.stopped_at);
    const exact = pool.find((r) => r.agent_id === ref);
    if (exact) return exact;
    const newest = (rs: AgentRecord[]) => rs.sort((a, b) => b.updated_at.localeCompare(a.updated_at))[0];
    const byName = pool.filter((r) => r.name === ref);
    if (byName.length) return newest(byName);
    if (ref.length >= 6) {
      const byPrefix = pool.filter((r) => r.agent_id.startsWith(ref));
      if (byPrefix.length === 1) return byPrefix[0];
    }
    return undefined;
  }

  upsert(record: AgentRecord): void {
    this.edit((records) => records.set(record.agent_id, record), [record.agent_id]);
  }

  /** Record why the idle reaper took this agent's adapter away, leaving it resumable. */
  markReaped(agentId: string, reason: string): void {
    this.edit((records) => {
      const r = records.get(agentId) ?? this.records.get(agentId);
      if (r) records.set(agentId, { ...r, reaped_at: new Date().toISOString(), reap_reason: reason });
    }, [agentId]);
  }

  setKeepAlive(agentId: string, on: boolean): boolean {
    let found = false;
    this.edit((records) => {
      const r = records.get(agentId) ?? this.records.get(agentId);
      if (!r) return;
      found = true;
      const { keep_alive: _, ...rest } = r;
      records.set(agentId, on ? { ...rest, keep_alive: true } : rest);
    }, [agentId]);
    return found;
  }

  markUnprimed(agentId: string): void {
    this.edit((records) => {
      const r = records.get(agentId) ?? this.records.get(agentId);
      if (r) records.set(agentId, { ...r, unprimed: true });
    }, [agentId]);
  }

  markStopped(agentId: string): void {
    this.edit((records) => {
      const r = records.get(agentId) ?? this.records.get(agentId);
      if (r) records.set(agentId, { ...r, stopped_at: new Date().toISOString() });
    }, [agentId]);
  }

  /**
   * The last write that could not be persisted, so a caller can say so rather than reporting
   * an agent as recorded when it is not. Cleared by the next successful write. Surfaced
   * through `agent_status`.
   */
  private failure: PersistFailure | null = null;

  /**
   * This hub's own records that a failed write left only in memory. Every edit re-reads the
   * file to keep a sibling hub's records, which on its own would drop these the next time
   * round, so they are carried forward until a write lands. Only records this hub wrote are
   * carried: replaying a stale copy of a sibling's record could undo its latest change.
   */
  private unpersisted = new Map<string, AgentRecord>();

  persistFailure(): PersistFailure | null {
    return this.failure;
  }

  private edit(mutate: (records: Map<string, AgentRecord>) => void, touched: string[]): void {
    const records = this.read() ?? new Map(this.records);
    for (const [id, record] of this.unpersisted) records.set(id, record);
    mutate(records);
    this.records = records;
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      // Write-then-rename so a crash mid-write never leaves a truncated table behind, and
      // retried on Windows, where an antivirus scanner or indexer holding the file open
      // fails the rename for a moment. Replacement stays atomic, so a sibling hub
      // reading the table sees either the whole old copy or the whole new one.
      replaceFileSync(this.file, JSON.stringify({ agents: this.list() }, null, 2));
      this.unpersisted.clear();
      this.failure = null;
    } catch (e) {
      // In memory the change stands; on disk it did not land. A resume after this hub exits
      // would not find the agent, so the failure is both carried forward and reported.
      for (const id of touched) {
        const record = records.get(id);
        if (record) this.unpersisted.set(id, record);
      }
      this.failure = {
        file: this.file,
        at: new Date().toISOString(),
        code: (e as NodeJS.ErrnoException)?.code ?? null,
        message: e instanceof Error ? e.message : String(e),
      };
      console.error(`[agent-hub] could not persist agent store ${this.file}:`, e);
    }
  }
}
