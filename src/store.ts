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
  created_at: string;
  updated_at: string;
  /** Set by agent_stop. A stopped agent is only brought back by an explicit agent_resume. */
  stopped_at?: string;
}

/** Durable agent table in `<stateDir>/agents.json`, so a hub restart does not orphan sessions. */
export class AgentStore {
  private records = new Map<string, AgentRecord>();

  constructor(private readonly file: string) {
    try {
      const raw = JSON.parse(fs.readFileSync(file, "utf8")) as { agents?: AgentRecord[] };
      for (const r of raw.agents ?? []) if (r.agent_id && r.session_id) this.records.set(r.agent_id, r);
    } catch (e) {
      if ((e as NodeJS.ErrnoException)?.code !== "ENOENT") {
        console.error(`[agent-hub] ignoring unreadable agent store ${file}:`, e);
      }
    }
  }

  list(): AgentRecord[] {
    return [...this.records.values()];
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
    this.records.set(record.agent_id, record);
    this.save();
  }

  markStopped(agentId: string): void {
    const r = this.records.get(agentId);
    if (!r) return;
    r.stopped_at = new Date().toISOString();
    this.save();
  }

  private save(): void {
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
