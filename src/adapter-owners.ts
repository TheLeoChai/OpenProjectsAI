import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import {
  descendantsOf,
  listProcesses,
  pidAlive,
  type ProcessInfo,
  type ProcessTable,
} from "./process-table.js";

const isWin = process.platform === "win32";

/**
 * Who owns one spawned adapter process, written as it starts and removed when it is stopped.
 *
 * This exists for one case only: the hub being killed outright (SIGKILL, TerminateProcess,
 * Task Manager's End task), where nothing runs to stop the adapters. The next hub to start
 * reads these records and ends the adapters that are provably orphaned.
 *
 * "Provably" is the whole difficulty, and why a pid file was rejected in the example-209 audit:
 *
 *  - Several live hubs may share one state directory, so a record is not an orphan just
 *    because this hub did not write it. The owning hub's own pid *and start identity* are
 *    recorded, so a hub that is still running is recognised rather than robbed.
 *  - A pid alone proves nothing: it may since have been reused by an unrelated process. The
 *    adapter's start identity is recorded too, and a mismatch means "already gone", never
 *    "kill it".
 *  - A record whose identity could not be captured is never acted on. It is reported instead.
 */
export interface AdapterOwnership {
  agent_id: string;
  adapter_pid: number;
  /** From the process table, when it could be read. Null means this record proves nothing. */
  adapter_identity: string | null;
  adapter_command: string | null;
  hub_pid: number;
  hub_identity: string | null;
  host: string;
  recorded_at: string;
}

export interface RecoveryOutcome {
  /** Adapters proven orphaned and killed, with the whole tree each one still had. */
  stopped: { agent_id: string; pid: number; descendants: number }[];
  /** Records whose adapter was already gone, or whose pid had been reused. Just cleaned up. */
  gone: { agent_id: string; pid: number; reason: "exited" | "pid_reused" }[];
  /** Left alone because another live hub owns them. */
  owned_by_live_hub: { agent_id: string; pid: number; hub_pid: number }[];
  /** Could not be proven either way, so nothing was killed. Reported for a human to judge. */
  unproven: { agent_id: string; pid: number; reason: string }[];
  /**
   * Processes that look like children of an orphaned adapter which is itself already gone.
   * Deliberately not killed: with the adapter dead there is no way left to prove the pid was
   * not reused, and killing an innocent process is worse than leaving one behind.
   */
  possible_orphan_children: { agent_id: string; pid: number; command: string | null }[];
}

export function emptyRecovery(): RecoveryOutcome {
  return { stopped: [], gone: [], owned_by_live_hub: [], unproven: [], possible_orphan_children: [] };
}

/**
 * Ownership records in `<stateDir>/adapters/`, one file per adapter.
 *
 * One file each, rather than one shared table, so a hard-killed hub can never leave a
 * half-written list and two hubs never contend for the same file.
 */
export class AdapterOwners {
  private readonly dir: string;
  /** This hub's own start identity, learned from the process table. Null until known. */
  private hubIdentity: string | null = null;
  /**
   * When each adapter this hub spawned started, once known. Used as the lower bound when
   * sweeping the children of an adapter that crashed, so a process that merely inherited the
   * pid number from long before is never mistaken for one of its children.
   */
  private readonly starts = new Map<number, Date>();
  private identityPending: Promise<void> | null = null;
  /**
   * Records this hub dropped (`release`) by `<agent_id>.<pid>`. The identity completion reads the process table for
   * about 1.7 s after the record is first written; an adapter that exits in that time is released first, and the late
   * write must not bring its record back (review of PR #12, round 3, N3-1): a live hub's record of a dead adapter makes
   * migrate-runs treat the agent as live until the 10 minute sweep.
   */
  private readonly released = new Set<string>();
  /** Identity completions still running, so a caller (a test, shutdown) can wait for them. */
  private readonly completing = new Set<Promise<void>>();

  constructor(stateDir: string) {
    this.dir = path.join(stateDir, "adapters");
  }

  private file(agentId: string, pid: number): string {
    return path.join(this.dir, `${agentId}.${pid}.json`);
  }

  /**
   * Record an adapter as owned by this hub. Written immediately, without the start identities,
   * then completed in the background: reading the process table costs about 1.7 s on Windows,
   * which must not be added to every dispatch. Until it is completed the record is
   * deliberately unprovable, and recovery reports it rather than killing on it.
   */
  record(agentId: string, pid: number | undefined, command: string | null): void {
    if (pid === undefined) return;
    const record: AdapterOwnership = {
      agent_id: agentId,
      adapter_pid: pid,
      adapter_identity: null,
      adapter_command: command,
      hub_pid: process.pid,
      hub_identity: this.hubIdentity,
      host: os.hostname(),
      recorded_at: new Date().toISOString(),
    };
    this.released.delete(`${agentId}.${pid}`);
    this.write(record);
    const done = this.completeIdentities(record).finally(() => this.completing.delete(done));
    this.completing.add(done);
  }

  /** Resolves once every identity completion started so far has finished (or given up). */
  async settled(): Promise<void> {
    while (this.completing.size) await Promise.allSettled([...this.completing]);
  }

  /** Forget an adapter this hub has stopped; there is nothing left to recover. */
  release(agentId: string, pid: number | undefined): void {
    if (pid === undefined) return;
    this.released.add(`${agentId}.${pid}`);
    if (this.released.size > 1000) this.released.delete(this.released.values().next().value as string);
    this.starts.delete(pid);
    fs.rmSync(this.file(agentId, pid), { force: true });
  }

  /** When one of this hub's adapters started, if the process table was read in time. */
  adapterStartedAt(pid: number | undefined): Date | null {
    return pid === undefined ? null : this.starts.get(pid) ?? null;
  }

  private write(record: AdapterOwnership): void {
    try {
      fs.mkdirSync(this.dir, { recursive: true });
      const file = this.file(record.agent_id, record.adapter_pid);
      // Write-then-rename: a hub killed mid-write must not leave a record that cannot be
      // parsed, since an unparseable record is indistinguishable from a forged one.
      const tmp = `${file}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(record, null, 2));
      fs.renameSync(tmp, file);
    } catch (e) {
      // Losing a record costs orphan recovery for that adapter, never the agent itself.
      console.error("[agent-hub] could not record adapter ownership:", e);
    }
  }

  /**
   * Fill in the start identities once the process table can be read. Adapters starting at the
   * same time share one query, since it is the expensive part.
   *
   * Tried twice: the query can fail outright under load, and a record without an identity is
   * one orphan recovery will refuse to act on. If both tries fail the record stays unprovable,
   * which is the safe direction — recovery reports it instead of killing on it.
   */
  private async completeIdentities(record: AdapterOwnership, attempt = 0): Promise<void> {
    await (this.identityPending ??= (async () => {
      const table = await listProcesses();
      this.hubIdentity = table?.get(process.pid)?.identity ?? null;
      this.identityPending = null;
      this.pendingTable = table;
    })());
    const adapter = this.pendingTable?.get(record.adapter_pid);
    if (!adapter) {
      // Either it has already exited — nothing to recover, so nothing to record — or the query
      // failed. Only the second case is worth another go.
      if (this.pendingTable === null && attempt === 0 && pidAlive(record.adapter_pid)) {
        await new Promise((r) => setTimeout(r, 2000).unref());
        if (pidAlive(record.adapter_pid)) await this.completeIdentities(record, 1);
      }
      return;
    }
    // Released while the table was read (the adapter exited, or was stopped): nothing to complete, and nothing to write.
    if (this.released.has(`${record.agent_id}.${record.adapter_pid}`)) return;
    if (adapter.startedAt) this.starts.set(record.adapter_pid, adapter.startedAt);
    this.write({
      ...record,
      adapter_identity: adapter.identity,
      adapter_command: record.adapter_command ?? adapter.command,
      hub_identity: this.hubIdentity,
    });
  }

  private pendingTable: ProcessTable | null = null;

  /** Adapt records on disk, newest first. Unreadable files are skipped, not trusted. */
  private read(): { record: AdapterOwnership; file: string }[] {
    let names: string[];
    try {
      names = fs.readdirSync(this.dir);
    } catch {
      return [];
    }
    const records: { record: AdapterOwnership; file: string }[] = [];
    for (const name of names) {
      if (!name.endsWith(".json")) continue;
      const file = path.join(this.dir, name);
      try {
        const record = JSON.parse(fs.readFileSync(file, "utf8")) as AdapterOwnership;
        if (typeof record?.adapter_pid === "number" && typeof record?.hub_pid === "number") {
          records.push({ record, file });
        } else {
          fs.rmSync(file, { force: true });
        }
      } catch {
        fs.rmSync(file, { force: true });
      }
    }
    return records;
  }

  /**
   * End the adapters that a hard-killed hub left behind, and nothing else.
   *
   * Called once at startup. With no records on disk it costs nothing at all — in particular
   * it does not read the process table, which is the expensive part.
   */
  async recoverOrphans(): Promise<RecoveryOutcome> {
    const out = emptyRecovery();
    const records = this.read();
    if (!records.length) return out;

    const host = os.hostname();
    const mine = records.filter(({ record }) => record.host === host);
    if (!mine.length) return out;

    const table = await listProcesses();
    if (!table) {
      for (const { record } of mine) {
        out.unproven.push({
          agent_id: record.agent_id,
          pid: record.adapter_pid,
          reason: "the process table could not be read, so nothing could be proven orphaned",
        });
      }
      return out;
    }
    // Startup already pays for the table, so this hub's own identity is free here.
    this.hubIdentity = table.get(process.pid)?.identity ?? null;

    for (const { record, file } of mine) {
      const verdict = this.judge(record, table);
      if (verdict.kind === "sibling") {
        out.owned_by_live_hub.push({
          agent_id: record.agent_id,
          pid: record.adapter_pid,
          hub_pid: record.hub_pid,
        });
        continue;
      }
      if (verdict.kind === "unproven") {
        out.unproven.push({ agent_id: record.agent_id, pid: record.adapter_pid, reason: verdict.reason });
        continue;
      }
      if (verdict.kind === "orphan") {
        const descendants = descendantsOf(table, record.adapter_pid);
        await killPidTree(record.adapter_pid);
        out.stopped.push({
          agent_id: record.agent_id,
          pid: record.adapter_pid,
          descendants: descendants.length,
        });
        fs.rmSync(file, { force: true });
        continue;
      }
      // Already gone. Its children cannot be proven to be its children any more.
      out.gone.push({ agent_id: record.agent_id, pid: record.adapter_pid, reason: verdict.reason });
      if (verdict.reason === "exited") {
        for (const child of descendantsOf(table, record.adapter_pid)) {
          out.possible_orphan_children.push({
            agent_id: record.agent_id,
            pid: child.pid,
            command: child.command,
          });
        }
      }
      fs.rmSync(file, { force: true });
    }
    return out;
  }

  /**
   * The periodic sweep (src/housekeeping.ts): adapters this hub started whose agent it no longer holds (the agent was
   * stopped, reaped or replaced, and its adapter outlived the stop), and adapters of hubs that have since exited.
   *
   * `heldPid` answers the pid of the adapter this hub runs for an agent now, if any. A record of this hub whose agent
   * holds that very pid is live bookkeeping. Everything else is judged on the process table exactly as at startup: the
   * adapter is killed only when its recorded start identity matches, so a reused pid is never touched. The table is read
   * only when some record is a candidate, so a hub whose records are all live pays nothing.
   */
  async sweepStale(heldPid: (agentId: string) => number | undefined): Promise<RecoveryOutcome> {
    const out = emptyRecovery();
    const host = os.hostname();
    const candidates = this.read().filter(({ record }) => {
      if (record.host !== host) return false;
      if (record.hub_pid === process.pid) return heldPid(record.agent_id) !== record.adapter_pid;
      // Another hub's record is looked at only once that hub's pid is gone; a live sibling keeps its adapters.
      return !pidAlive(record.hub_pid);
    });
    if (!candidates.length) return out;
    const table = await listProcesses();
    if (!table) {
      for (const { record } of candidates) {
        out.unproven.push({ agent_id: record.agent_id, pid: record.adapter_pid, reason: "the process table could not be read" });
      }
      return out;
    }
    this.hubIdentity ??= table.get(process.pid)?.identity ?? null;
    for (const { record, file } of candidates) {
      // Checked again now that the table has been read: a spawn may have finished in the meantime.
      if (record.hub_pid === process.pid && heldPid(record.agent_id) === record.adapter_pid) continue;
      const adapter = table.get(record.adapter_pid);
      if (!adapter) {
        out.gone.push({ agent_id: record.agent_id, pid: record.adapter_pid, reason: "exited" });
        fs.rmSync(file, { force: true });
        continue;
      }
      if (record.adapter_identity === null) {
        out.unproven.push({
          agent_id: record.agent_id,
          pid: record.adapter_pid,
          reason: `pid ${record.adapter_pid} is in use but the record has no adapter identity, so it cannot be shown to be the adapter`,
        });
        continue;
      }
      if (adapter.identity !== record.adapter_identity) {
        out.gone.push({ agent_id: record.agent_id, pid: record.adapter_pid, reason: "pid_reused" });
        fs.rmSync(file, { force: true });
        continue;
      }
      if (record.hub_pid !== process.pid) {
        const verdict = this.judge(record, table);
        if (verdict.kind === "sibling") {
          out.owned_by_live_hub.push({ agent_id: record.agent_id, pid: record.adapter_pid, hub_pid: record.hub_pid });
          continue;
        }
        if (verdict.kind === "unproven") {
          out.unproven.push({ agent_id: record.agent_id, pid: record.adapter_pid, reason: verdict.reason });
          continue;
        }
      }
      const descendants = descendantsOf(table, record.adapter_pid);
      await killPidTree(record.adapter_pid);
      out.stopped.push({ agent_id: record.agent_id, pid: record.adapter_pid, descendants: descendants.length });
      this.starts.delete(record.adapter_pid);
      fs.rmSync(file, { force: true });
    }
    return out;
  }

  /**
   * What one record proves. Every branch that cannot prove an adapter is orphaned must avoid
   * killing: an unproven record costs one leftover process, a wrong one kills a stranger's.
   */
  private judge(
    record: AdapterOwnership,
    table: ProcessTable,
  ):
    | { kind: "sibling" }
    | { kind: "orphan" }
    | { kind: "gone"; reason: "exited" | "pid_reused" }
    | { kind: "unproven"; reason: string } {
    const hub = table.get(record.hub_pid);
    if (hub && record.hub_pid !== process.pid) {
      if (record.hub_identity === null) {
        // The owning hub is still being identified, or died before it could be. A live pid
        // that may be that same hub is not something to take adapters away from.
        return {
          kind: "unproven",
          reason: `hub ${record.hub_pid} is alive but the record has no hub identity to compare, so it may still own this adapter`,
        };
      }
      if (hub.identity === record.hub_identity) return { kind: "sibling" };
      // The pid is live but is a different process: the owning hub is gone.
    } else if (!hub && record.hub_identity === null && pidAlive(record.hub_pid)) {
      return {
        kind: "unproven",
        reason: `hub ${record.hub_pid} answers to a liveness check but is not in the process table`,
      };
    } else if (record.hub_pid === process.pid && record.hub_identity !== null && record.hub_identity === this.hubIdentity) {
      // This very process wrote it. Nothing to recover; it is live bookkeeping.
      return { kind: "sibling" };
    }

    const adapter = table.get(record.adapter_pid);
    if (!adapter) return { kind: "gone", reason: "exited" };
    if (record.adapter_identity === null) {
      return {
        kind: "unproven",
        reason: `pid ${record.adapter_pid} is in use but the record has no adapter identity, so it cannot be shown to be the adapter rather than a process that reused the pid`,
      };
    }
    if (adapter.identity !== record.adapter_identity) return { kind: "gone", reason: "pid_reused" };
    return { kind: "orphan" };
  }
}

/**
 * End a process and its descendants by pid, for a process this hub did not spawn and so has
 * no ChildProcess handle for.
 */
export async function killPidTree(pid: number): Promise<void> {
  if (isWin) {
    const taskkill = path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "taskkill.exe");
    await new Promise<void>((resolve) => {
      const tk = execFile(taskkill, ["/PID", String(pid), "/T", "/F"], { windowsHide: true, timeout: 30_000 }, () =>
        resolve(),
      );
      tk.unref();
    });
    return;
  }
  // The adapter leads its own process group (see treeSpawnOptions), so one signal reaches the
  // whole tree. If it does not, the leader alone is signalled rather than nothing.
  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // Exited in between.
    }
  }
}

/**
 * Children an adapter left behind by exiting on its own, on Windows (example-211).
 *
 * `taskkill /T` walks parent links from a *live* process, so an adapter that crashes while
 * its own children keep running leaves children the hub can no longer reach. On POSIX the
 * process group outlives its leader and the group kill still reaches them, so this is Windows
 * only.
 *
 * Reusing the dead adapter's pid is the hazard, and the exit time closes it: a process that
 * reused the pid can only have started *after* the adapter exited, so a candidate is required
 * to have started while the adapter was alive. Both bounds are exact — Windows reports process
 * creation to 100 ns — so the query can take as long as it likes.
 */
export async function sweepCrashedAdapterChildren(
  pid: number,
  startedAt: Date | null,
  exitedAt: Date,
): Promise<{ killed: number[]; unproven: number[] }> {
  const killed: number[] = [];
  const unproven: number[] = [];
  if (!isWin) return { killed, unproven };

  const table = await listProcesses();
  if (!table) return { killed, unproven };

  const provable = (child: ProcessInfo): boolean => {
    if (!child.startedAt) return false;
    if (child.startedAt > exitedAt) return false;
    return !startedAt || child.startedAt >= startedAt;
  };

  for (const child of descendantsOf(table, pid)) {
    if (provable(child)) {
      await killPidTree(child.pid);
      killed.push(child.pid);
    } else {
      unproven.push(child.pid);
    }
  }
  return { killed, unproven };
}
