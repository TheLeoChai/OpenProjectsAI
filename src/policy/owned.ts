import fs from "node:fs";
import path from "node:path";
import { createHash, randomBytes } from "node:crypto";
import { defaultConfigPath } from "../remote/callers.js";
import { pidAlive } from "../process-table.js";
import { lookupAncestors, type AncestorLookup, type ProcRow } from "./ancestry.js";

/**
 * Whether a hook runs in a session the hub started (review of PR #10, S4; review of PR #15, T1 to T3).
 *
 * `AGENT_HUB_OWNED_SESSION=1` is inherited by everything an agent's shell starts, so the claim has to be proved:
 *
 * - The hub gives each adapter it starts a random token (`AGENT_HUB_OWNED_TOKEN`) and writes a record named by the
 *   token's hash: the adapter's pid and start time, the hub's pid and start time, the vendor. Agents may not write or
 *   read that folder (the `hub-secrets` default rule, fail closed).
 * - The daemon (`verifyOwned`) reads the record for the token the hook sent, checks the vendor is the hook's CLI, then
 *   reads only the hook's ancestor chain (src/policy/ancestry.ts) and checks its shape:
 *     hook <- [up to 2 shells: the one the CLI runs the hook in] <- the CLI <- [only cmd or node launchers] <- adapter
 *     <- hub
 *   The adapter's parent must be the recorded hub, alive, and both must have the recorded start times (a pid reused by a
 *   later process fails). A Codex an agent runs by hand sits under that agent's tool shell or under a second CLI, which
 *   is neither a launcher nor the adapter, so it fails whatever its executable is called.
 *
 * Unknown means no: a missing record, a chain that cannot be read in time, a pid that is gone.
 */
export const OWNED_TOKEN_ENV = "AGENT_HUB_OWNED_TOKEN";

/** How long the daemon may spend proving a claim. The hook waits longer for a claim (CLAIM_TIMEOUT_MS in the hook). */
export const OWNED_BUDGET_MS = 6000;

export function defaultOwnedDir(env: NodeJS.ProcessEnv = process.env): string {
  return env.AGENT_HUB_OWNED_DIR ?? path.join(path.dirname(defaultConfigPath(env)), "owned");
}

const hash = (token: string) => createHash("sha256").update(token).digest("hex").slice(0, 32);

export function newOwnedToken(): string {
  return randomBytes(24).toString("hex");
}

export interface OwnedRecord {
  adapter_pid: number;
  adapter_started_ms: number;
  hub_pid: number;
  hub_started_ms: number;
  vendor: string;
}

/** `vendor` is the CLI behind the adapter (`codex` for a `codex-b` provider), as the hook names itself. */
export function recordOwned(token: string, adapterPid: number, vendor: string, dir = defaultOwnedDir()): void {
  fs.mkdirSync(dir, { recursive: true });
  sweepOwned(dir);
  const rec: OwnedRecord = {
    adapter_pid: adapterPid,
    adapter_started_ms: Date.now(),
    hub_pid: process.pid,
    hub_started_ms: Math.round(performance.timeOrigin),
    vendor,
  };
  fs.writeFileSync(path.join(dir, `${hash(token)}.json`), JSON.stringify(rec) + "\n");
}

export function forgetOwned(token: string, dir = defaultOwnedDir()): void {
  fs.rmSync(path.join(dir, `${hash(token)}.json`), { force: true });
}

/** Remove the records whose adapter or hub is no longer running (T3): an adapter killed with its hub leaves one. */
export function sweepOwned(dir = defaultOwnedDir(), alive: (pid: number) => boolean = pidAlive): number {
  let removed = 0;
  let names: string[];
  try {
    names = fs.readdirSync(dir).filter((n) => /^[0-9a-f]{32}\.json$/.test(n));
  } catch {
    return 0;
  }
  for (const n of names) {
    const file = path.join(dir, n);
    try {
      const r = JSON.parse(fs.readFileSync(file, "utf8"));
      if (alive(Number(r?.adapter_pid)) && alive(Number(r?.hub_pid))) continue;
    } catch {
      // An unreadable record is removed too.
    }
    fs.rmSync(file, { force: true });
    removed++;
  }
  return removed;
}

function readOwned(token: string, dir: string): OwnedRecord | null {
  if (!/^[0-9a-f]{16,128}$/.test(token)) return null;
  try {
    const r = JSON.parse(fs.readFileSync(path.join(dir, `${hash(token)}.json`), "utf8"));
    const ints = ["adapter_pid", "hub_pid", "adapter_started_ms", "hub_started_ms"].every((k) => Number.isInteger(r?.[k]) && r[k] > 0);
    return ints && typeof r.vendor === "string" ? (r as OwnedRecord) : null;
  } catch {
    return null;
  }
}

const SHELLS = /^(cmd|powershell|pwsh|bash|sh|zsh|dash|ksh|ash|fish|nu|busybox|conhost)$/i;
const LAUNCHERS = /^(cmd|node)$/i;
/** How far a recorded start time may be from the one the system reports (the hub records its own at spawn). */
const START_SLACK_MS = 15_000;

const sameStart = (recorded: number, row: ProcRow) => row.startedMs === null || Math.abs(row.startedMs - recorded) <= START_SLACK_MS;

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
  return sameStart(rec.adapter_started_ms, adapter) && sameStart(rec.hub_started_ms, hub);
}

export interface VerifyOptions {
  dir?: string;
  lookup?: AncestorLookup;
  /** Default OWNED_BUDGET_MS. */
  timeoutMs?: number;
}

/** True only when `token` names a live hub-started adapter of `cli` that the hook process `hookPid` runs under. */
export async function verifyOwned(token: unknown, hookPid: unknown, cli: string, opts: VerifyOptions = {}): Promise<boolean> {
  if (typeof token !== "string" || !Number.isInteger(hookPid)) return false;
  const dir = opts.dir ?? defaultOwnedDir();
  const rec = readOwned(token, dir);
  if (!rec || rec.vendor !== cli) return false;
  const budget = opts.timeoutMs ?? OWNED_BUDGET_MS;
  const rows = await Promise.race([
    (opts.lookup ?? ((pid, max) => lookupAncestors(pid, max, budget)))(hookPid as number, 16),
    new Promise<null>((r) => setTimeout(() => r(null), budget).unref()),
  ]);
  return rows ? ownedByChain(rows, hookPid as number, rec) : false;
}
