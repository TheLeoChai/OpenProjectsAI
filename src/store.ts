import fs from "node:fs";
import path from "node:path";
import type { PermissionMode } from "./types.js";
import type { WorktreeInfo } from "./worktree.js";
import type { ToolKind } from "./tool-kinds.js";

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
  created_at: string;
  updated_at: string;
  /** Set by agent_stop. A stopped agent is only brought back by an explicit agent_resume. */
  stopped_at?: string;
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
    this.edit((records) => records.set(record.agent_id, record));
  }

  markStopped(agentId: string): void {
    this.edit((records) => {
      const r = records.get(agentId) ?? this.records.get(agentId);
      if (r) records.set(agentId, { ...r, stopped_at: new Date().toISOString() });
    });
  }

  private edit(mutate: (records: Map<string, AgentRecord>) => void): void {
    const records = this.read() ?? new Map(this.records);
    mutate(records);
    this.records = records;
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      // Write-then-rename so a crash mid-write never leaves a truncated table behind.
      const tmp = `${this.file}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify({ agents: this.list() }, null, 2));
      fs.renameSync(tmp, this.file);
    } catch (e) {
      console.error(`[agent-hub] could not persist agent store ${this.file}:`, e);
    }
  }
}
