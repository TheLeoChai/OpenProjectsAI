import { randomBytes, createHash } from "node:crypto";
import { pidAlive } from "../process-table.js";
import { lookupAncestors, type AncestorLookup, type ProcRow } from "./ancestry.js";

/**
 * Whether a hook runs in a session the hub started (review of PR #10, S4; review of PR #15, T1 to T3 and V1).
 *
 * `OPENPROJECTS_OWNED_SESSION=1` is inherited by everything an agent's shell starts, so the claim has to be proved. The
 * proof is kept in the daemon's memory, never in a file an agent's script could write:
 *
 * - The hub gives each adapter it starts a random token (`OPENPROJECTS_OWNED_TOKEN`) and registers it with the daemon over
 *   the token-authenticated API (`POST /v1/hooks/owned`). The daemon takes the hub's pid from the registering
 *   connection (`peerPid`, the kernel's answer, not the body), reads the adapter's parent itself, and keeps the pids and
 *   start times it saw. A body names only the token, the adapter's pid and the vendor.
 * - A hook's claim (`verifyOwned`) is checked for the token's record, the vendor, and the hook's own pid, which is again
 *   the owner of the hook's connection, never a pid the hook reports. Then only the hook's ancestor chain
 *   (src/policy/ancestry.ts) is read and its shape checked:
 *     hook <- [up to 2 shells: the one the CLI runs the hook in] <- the CLI <- [only cmd or node launchers] <- adapter
 *     <- hub
 *   The adapter's parent must be the registered hub, alive, with the start times the daemon saw (a pid reused by a
 *   later process fails). A Codex an agent runs by hand sits under that agent's tool shell or under a second CLI, which
 *   is neither a launcher nor the adapter, so it fails whatever its executable is called.
 *
 * Unknown means no: no record, a connection whose owner cannot be found, a chain that cannot be read in time, a pid that is gone.
 * Left open: a process that holds the daemon token can register itself as a hub, as it can do anything else the token allows.
 */
export const OWNED_TOKEN_ENV = "AGENT_HUB_OWNED_TOKEN";

/**
 * How long the daemon may spend proving a claim (finding the connection's owner, then the chain). The hook waits longer
 * for a claim (CLAIM_TIMEOUT_MS in the hook), and its own entry allows 10 s in all (V4).
 */
export const OWNED_BUDGET_MS = 4000;

/**
 * Codex's `shell_environment_policy.exclude` keeps the token out of the environment of the shells the agent's tools run
 * (W2), while the hook, which the CLI starts itself, still inherits it. `codexConfig` is the adapter's CODEX_CONFIG (JSON),
 * returned with the exclusion added; undefined when it is not valid JSON (the person's own setting stays as it is).
 */
export function codexConfigExcludingToken(codexConfig: string | undefined): string | undefined {
  let base: Record<string, any> = {};
  if (codexConfig) {
    try {
      base = JSON.parse(codexConfig) as Record<string, any>;
    } catch {
      return undefined;
    }
  }
  const policy = (base.shell_environment_policy ?? {}) as Record<string, any>;
  const exclude = Array.isArray(policy.exclude) ? policy.exclude : [];
  return JSON.stringify({ ...base, shell_environment_policy: { ...policy, exclude: [...exclude, OWNED_TOKEN_ENV] } });
}

const hash = (token: string) => createHash("sha256").update(token).digest("hex").slice(0, 32);

export function newOwnedToken(): string {
  return randomBytes(24).toString("hex");
}

export interface OwnedRecord {
  adapter_pid: number;
  /** As the daemon read it, null when the system gave none. */
  adapter_started_ms: number | null;
  /** The executable of the adapter and of the hub as the daemon read it at registration, null when the system gave none. */
  adapter_image: string | null;
  hub_pid: number;
  hub_started_ms: number | null;
  hub_image: string | null;
  vendor: string;
}

export interface VerifyOptions {
  lookup?: AncestorLookup;
  /** Default OWNED_BUDGET_MS. */
  timeoutMs?: number;
}

/** The hub-started adapters the daemon knows, by the hash of their token. */
export class OwnedRegistry {
  private readonly recs = new Map<string, OwnedRecord>();

  constructor(private readonly alive: (pid: number) => boolean = pidAlive) {}

  get size(): number {
    return this.recs.size;
  }

  /**
   * Register `token` for the adapter `adapterPid` of `vendor`, started by the process `hubPid` (the registering
   * connection's owner). False when the adapter is not a live child of `hubPid`.
   */
  async register(token: unknown, adapterPid: unknown, vendor: unknown, hubPid: number | null, opts: VerifyOptions = {}): Promise<boolean> {
    if (typeof token !== "string" || !/^[0-9a-f]{16,128}$/.test(token) || typeof vendor !== "string" || !vendor) return false;
    if (!Number.isInteger(adapterPid) || (adapterPid as number) <= 0 || !hubPid) return false;
    this.sweep();
    const budget = opts.timeoutMs ?? OWNED_BUDGET_MS;
    const rows = await withTimeout((opts.lookup ?? ((pid, max) => lookupAncestors(pid, max, budget)))(adapterPid as number, 2), budget);
    if (!rows || rows.length < 2 || rows[0].pid !== adapterPid || rows[0].ppid !== hubPid || rows[1].pid !== hubPid) return false;
    this.recs.set(hash(token), {
      adapter_pid: rows[0].pid,
      adapter_started_ms: rows[0].startedMs,
      adapter_image: rows[0].image ?? null,
      hub_pid: rows[1].pid,
      hub_started_ms: rows[1].startedMs,
      hub_image: rows[1].image ?? null,
      vendor,
    });
    return true;
  }

  forget(token: unknown): void {
    if (typeof token === "string") this.recs.delete(hash(token));
  }

  get(token: unknown): OwnedRecord | null {
    return typeof token === "string" ? (this.recs.get(hash(token)) ?? null) : null;
  }

  /** Drop the records whose adapter or hub is no longer running: an adapter killed with its hub leaves one (T3). */
  sweep(alive: (pid: number) => boolean = this.alive): number {
    let removed = 0;
    for (const [k, r] of this.recs) {
      if (alive(r.adapter_pid) && alive(r.hub_pid)) continue;
      this.recs.delete(k);
      removed++;
    }
    return removed;
  }
}

const withTimeout = <T>(p: Promise<T>, ms: number): Promise<T | null> =>
  Promise.race([p, new Promise<null>((r) => setTimeout(() => r(null), ms).unref())]);

const SHELLS = /^(cmd|powershell|pwsh|bash|sh|zsh|dash|ksh|ash|fish|nu|busybox|conhost)$/i;
const LAUNCHERS = /^(cmd|node)$/i;
/** How far a recorded start time may be from the one the system reports. */
const START_SLACK_MS = 15_000;

const sameStart = (recorded: number | null, row: ProcRow) => recorded === null || row.startedMs === null || Math.abs(row.startedMs - recorded) <= START_SLACK_MS;
/** The same executable as at registration (W2): a pid reused by another program, or a parent set by `PROC_THREAD_ATTRIBUTE_PARENT_PROCESS` onto a different image, fails. Unknown on either side is not a mismatch. */
const sameImage = (recorded: string | null, row: ProcRow) => !recorded || !row.image || recorded.toLowerCase() === row.image.toLowerCase();

/** The shape check on an ancestor chain `[hook, parent, ...]` (exported for tests). */
export function ownedByChain(rows: ProcRow[], hookPid: number, rec: OwnedRecord): boolean {
  if (!rows.length || rows[0].pid !== hookPid) return false;
  let i = 1;
  for (let shells = 0; shells < 2 && rows[i] && SHELLS.test(rows[i].name) && rows[i].pid !== rec.adapter_pid; shells++) i++;
  // The CLI that runs the hook: one process that is neither the adapter nor the hub.
  const cli = rows[i];
  if (!cli || cli.pid === rec.adapter_pid || cli.pid === rec.hub_pid) return false;
  for (i++; i < rows.length && rows[i].pid !== rec.adapter_pid; i++) {
    if (!LAUNCHERS.test(rows[i].name)) return false; // an agent's shell or a second CLI, under any name
  }
  const adapter = rows[i];
  const hub = rows[i + 1];
  if (!adapter || !hub) return false;
  if (adapter.ppid !== rec.hub_pid || hub.pid !== rec.hub_pid) return false;
  return sameStart(rec.adapter_started_ms, adapter) && sameStart(rec.hub_started_ms, hub) && sameImage(rec.adapter_image, adapter) && sameImage(rec.hub_image, hub);
}

/**
 * True only when `token` names a live hub-started adapter of `cli` that the process `hookPid` runs under. `hookPid` is the
 * owner of the hook's connection to the daemon, found by the caller; null (not found) is false.
 */
export async function verifyOwned(reg: OwnedRegistry, token: unknown, hookPid: number | null, cli: string, opts: VerifyOptions = {}): Promise<boolean> {
  const rec = reg.get(token);
  if (!rec || rec.vendor !== cli || !hookPid) return false;
  const budget = opts.timeoutMs ?? OWNED_BUDGET_MS;
  const rows = await withTimeout((opts.lookup ?? ((pid, max) => lookupAncestors(pid, max, budget)))(hookPid, 16), budget);
  return rows ? ownedByChain(rows, hookPid, rec) : false;
}
