import fs from "node:fs";
import path from "node:path";
import { createHash, randomBytes } from "node:crypto";
import { defaultConfigPath } from "../remote/callers.js";
import { listProcesses, type ProcessTable } from "../process-table.js";

/**
 * Whether a hook runs in a session the hub started (review of PR #10, S4).
 *
 * `AGENT_HUB_OWNED_SESSION=1` is inherited by everything an agent's shell starts, so a Codex that a hub-started agent
 * runs by hand would also claim it. The claim now has to be proved:
 *
 * - The hub gives each adapter it starts a random token (`AGENT_HUB_OWNED_TOKEN`) and writes a record named by the
 *   token's hash with the adapter's pid (`recordOwned`), in `<hub home>/owned/`. The record goes when the agent stops.
 * - The daemon (`verifyOwned`) reads the record for the token the hook sent. The record's vendor must be the hook's CLI
 *   (a Codex run by hand under a hub-started Claude carries Claude's token). Then it walks the process tree up from the
 *   hook's pid to the recorded adapter, and fails if the path holds more than one agent CLI process: the hub's adapter
 *   runs one Codex (`codex app-server`), and a Codex that agent runs by hand from its shell is a second one. Shells and
 *   node launchers on the way are allowed, because codex-acp itself starts Codex through a shell on Windows.
 *
 * Unknown means no: a missing record, an unreadable process table, a pid that is gone, or a walk that runs out.
 */
export const OWNED_TOKEN_ENV = "AGENT_HUB_OWNED_TOKEN";

export function defaultOwnedDir(env: NodeJS.ProcessEnv = process.env): string {
  return env.AGENT_HUB_OWNED_DIR ?? path.join(path.dirname(defaultConfigPath(env)), "owned");
}

const hash = (token: string) => createHash("sha256").update(token).digest("hex").slice(0, 32);

export function newOwnedToken(): string {
  return randomBytes(24).toString("hex");
}

/** `vendor` is the CLI behind the adapter (`codex` for a `codex-b` provider), as the hook names itself. */
export function recordOwned(token: string, adapterPid: number, vendor: string, dir = defaultOwnedDir()): void {
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${hash(token)}.json`);
  fs.writeFileSync(file, JSON.stringify({ adapter_pid: adapterPid, vendor, hub_pid: process.pid, created_at: new Date().toISOString() }) + "\n");
}

export function forgetOwned(token: string, dir = defaultOwnedDir()): void {
  fs.rmSync(path.join(dir, `${hash(token)}.json`), { force: true });
}

function readOwned(token: string, dir: string): { adapter_pid: number; vendor?: string } | null {
  if (!/^[0-9a-f]{16,128}$/.test(token)) return null;
  try {
    const r = JSON.parse(fs.readFileSync(path.join(dir, `${hash(token)}.json`), "utf8"));
    return Number.isInteger(r?.adapter_pid) && r.adapter_pid > 0 ? r : null;
  } catch {
    return null;
  }
}

/** An agent CLI's own process (`codex`, or the native `codex-x86_64-pc-windows-msvc`), not a node launcher. */
const AGENT_CLIS = /^(codex|claude|agy|gemini|cursor-agent|opencode)([-_.].*)?$/i;
const ADAPTERS = /-acp$/i;

/** The program name of a process from its command line: `"C:\x\codex.exe" app-server` is `codex`. */
export function processName(command: string | null): string {
  if (!command) return "";
  const first = /^\s*("([^"]+)"|(\S+))/.exec(command);
  const exe = (first?.[2] ?? first?.[3] ?? "").split(/[\\/]/).pop() ?? "";
  return exe.replace(/\.(exe|cmd|bat|ps1|com)$/i, "").toLowerCase();
}

/** The walk itself, on a given table (exported for tests). */
export function ownedByWalk(table: ProcessTable, hookPid: number, adapterPid: number): boolean {
  const hook = table.get(hookPid);
  if (!hook) return false;
  let p = table.get(hook.ppid);
  let clis = 0;
  for (let steps = 0; p && steps < 16; steps++) {
    if (p.pid === adapterPid) return true;
    const name = processName(p.command);
    if (AGENT_CLIS.test(name) && !ADAPTERS.test(name) && ++clis > 1) return false; // a CLI inside the agent's CLI
    if (p.ppid === p.pid) return false;
    p = table.get(p.ppid);
  }
  return false;
}

export interface VerifyOptions {
  dir?: string;
  list?: () => Promise<ProcessTable | null>;
  timeoutMs?: number;
}

/** True only when `token` names a live hub-started adapter that the hook process `hookPid` runs under. */
export async function verifyOwned(token: unknown, hookPid: unknown, cli: string, opts: VerifyOptions = {}): Promise<boolean> {
  if (typeof token !== "string" || !Number.isInteger(hookPid)) return false;
  const rec = readOwned(token, opts.dir ?? defaultOwnedDir());
  if (!rec || rec.vendor !== cli) return false;
  const table = await Promise.race([
    (opts.list ?? (() => listProcesses(1)))(),
    new Promise<null>((r) => setTimeout(() => r(null), opts.timeoutMs ?? 2500).unref()),
  ]);
  return table ? ownedByWalk(table, hookPid as number, rec.adapter_pid) : false;
}
