import fs from "node:fs";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileP = promisify(execFile);
const isWin = process.platform === "win32";

/** One live process, enough to tell it apart from a later process that reuses its pid. */
export interface ProcessInfo {
  pid: number;
  ppid: number;
  /**
   * The process's start time, as an opaque string that is only ever compared for *equality*
   * with an earlier reading for the same pid. That is what proves a pid has not been reused:
   * the clock sources differ per platform (`/proc` clock ticks on Linux, `lstart` on macOS,
   * CIM `CreationDate` on Windows) and none of them is comparable across platforms.
   */
  identity: string;
  /**
   * The same start time as a real instant, where the platform gives one precisely enough to
   * order two processes by it. Windows only (100 ns resolution): Linux reports clock ticks
   * since boot, and macOS `lstart` only whole seconds, neither of which is safe to order
   * process creation by. Code that needs ordering must handle `null`.
   */
  startedAt: Date | null;
  /** Null when the platform withholds it (a process owned by another user). */
  command: string | null;
}

export type ProcessTable = Map<number, ProcessInfo>;

/**
 * Every process on this machine. Used at two moments only — recovering orphans at startup
 * and sweeping an adapter's children after it exits on its own — because it costs a spawned
 * tool on every platform (about 1.7 s on Windows, where it is a PowerShell CIM query).
 *
 * Returns null when the platform's source could not be read at all, which callers must treat
 * as "unknown", never as "no such process": killing on an unproven record is the one thing
 * this must not do.
 */
export async function listProcesses(attempts = 2): Promise<ProcessTable | null> {
  for (let attempt = 1; ; attempt++) {
    try {
      const rows = isWin
        ? await windowsRows()
        : process.platform === "linux"
          ? linuxRows()
          : await bsdRows();
      const table: ProcessTable = new Map();
      for (const row of rows) table.set(row.pid, row);
      if (table.size) return table;
    } catch {
      // Spawning the query is itself a process, and on a loaded machine that can fail or time
      // out. Worth one more go, because the caller's fallback is to prove nothing.
    }
    if (attempt >= attempts) return null;
    await new Promise((r) => setTimeout(r, 500).unref());
  }
}

/** Every descendant of `pid` in `table`, found by walking parent links. */
export function descendantsOf(table: ProcessTable, pid: number): ProcessInfo[] {
  const children = new Map<number, ProcessInfo[]>();
  for (const info of table.values()) {
    const siblings = children.get(info.ppid);
    if (siblings) siblings.push(info);
    else children.set(info.ppid, [info]);
  }
  const found: ProcessInfo[] = [];
  const seen = new Set<number>([pid]);
  const queue = [pid];
  while (queue.length) {
    for (const child of children.get(queue.shift()!) ?? []) {
      // A parent link that loops (or a pid that is its own parent) would not terminate.
      if (seen.has(child.pid)) continue;
      seen.add(child.pid);
      found.push(child);
      queue.push(child.pid);
    }
  }
  return found;
}

// ------------------------------------------------------------------- Windows

const PS_PROCESS_QUERY =
  "Get-CimInstance Win32_Process | ForEach-Object { [pscustomobject]@{ " +
  "p = $_.ProcessId; r = $_.ParentProcessId; " +
  // Round-trip format: UTC, 100 ns resolution, culture-independent.
  "s = $_.CreationDate.ToUniversalTime().ToString('o'); c = $_.CommandLine } } | " +
  "ConvertTo-Json -Compress -Depth 2";

async function windowsRows(): Promise<ProcessInfo[]> {
  // The absolute path, and -NoProfile: a user profile can take seconds to load, and `pwsh`
  // may not be installed. Windows PowerShell 5.1 is always there.
  const powershell = path.join(
    process.env.SystemRoot ?? "C:\\Windows",
    "System32",
    "WindowsPowerShell",
    "v1.0",
    "powershell.exe",
  );
  const { stdout } = await execFileP(
    powershell,
    ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", PS_PROCESS_QUERY],
    { windowsHide: true, maxBuffer: 64 * 1024 * 1024, timeout: 60_000 },
  );
  const parsed = JSON.parse(stdout) as { p: number; r: number; s: string; c: string | null }[];
  // ConvertTo-Json collapses a one-element array to a bare object.
  const rows = Array.isArray(parsed) ? parsed : [parsed];
  return rows
    .filter((r) => typeof r?.p === "number")
    .map((r) => ({
      pid: r.p,
      ppid: typeof r.r === "number" ? r.r : 0,
      identity: r.s ?? "",
      startedAt: r.s ? new Date(r.s) : null,
      command: r.c ?? null,
    }));
}

// --------------------------------------------------------------------- Linux

function linuxRows(): ProcessInfo[] {
  const rows: ProcessInfo[] = [];
  for (const entry of fs.readdirSync("/proc")) {
    const pid = Number(entry);
    if (!Number.isInteger(pid) || pid <= 0) continue;
    try {
      const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
      // The second field is the executable name in parentheses and may itself contain spaces
      // and brackets, so the fields after it are counted from the last ')'.
      const after = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
      // Fields from (4) state: ppid is (4), starttime is (22).
      const ppid = Number(after[1]);
      const starttime = after[19];
      if (!Number.isInteger(ppid) || !starttime) continue;
      rows.push({
        pid,
        ppid,
        identity: starttime,
        startedAt: null,
        command: readCmdline(pid),
      });
    } catch {
      // Exited between readdir and read, or belongs to another user.
    }
  }
  return rows;
}

function readCmdline(pid: number): string | null {
  try {
    const raw = fs.readFileSync(`/proc/${pid}/cmdline`, "utf8");
    return raw ? raw.replace(/\0+$/, "").split("\0").join(" ") : null;
  } catch {
    return null;
  }
}

// ----------------------------------------------------------- macOS and other

async function bsdRows(): Promise<ProcessInfo[]> {
  // lstart is the only start time `ps` will print in full; it is whole seconds, which is
  // enough to tell one process from a later one that reused its pid, and not enough to order
  // two processes by — hence startedAt stays null here.
  const { stdout } = await execFileP("ps", ["-axo", "pid=,ppid=,lstart=,command="], {
    maxBuffer: 64 * 1024 * 1024,
    timeout: 60_000,
  });
  const rows: ProcessInfo[] = [];
  for (const line of stdout.split("\n")) {
    // "  123   1 Fri Oct 17 09:12:33 2026 /usr/bin/foo --bar"
    const m = /^\s*(\d+)\s+(\d+)\s+(\S{3}\s+\S{3}\s+\d+\s+\d+:\d+:\d+\s+\d{4})\s*(.*)$/.exec(line);
    if (!m) continue;
    rows.push({
      pid: Number(m[1]),
      ppid: Number(m[2]),
      identity: m[3],
      startedAt: null,
      command: m[4] || null,
    });
  }
  return rows;
}

/**
 * The start-time identity of one pid right now, in the same form as `ProcessInfo.identity`, or null
 * when it cannot be read (no such process, or the platform withholds it). What the delivery daemon
 * records when a resume returns a pid and compares later to tell the resumed process from a stranger
 * that was given the same pid.
 *
 * Lookups made at the same moment share one query (on Windows that is one PowerShell start, about
 * 0.6 s however many pids). Node has no API for a process's start time, and the hub's process table
 * is the same PowerShell/`/proc`/`ps` sources, so on Windows this is the cheapest source there is:
 * `Process.StartTime` is read through .NET (no CIM module load), truncated to the microsecond so it
 * equals the CIM `CreationDate` the table reports. Linux reads `/proc` directly.
 */
export function processIdentity(pid: number): Promise<string | null> {
  if (!Number.isInteger(pid) || pid <= 0) return Promise.resolve(null);
  if (process.platform === "linux") return Promise.resolve(linuxIdentity(pid));
  const waiting = pendingIdentity.get(pid);
  if (waiting) return new Promise((resolve) => waiting.push(resolve));
  return new Promise((resolve) => {
    pendingIdentity.set(pid, [resolve]);
    if (!identityFlush) identityFlush = setTimeout(flushIdentity, 15);
  });
}

const pendingIdentity = new Map<number, ((v: string | null) => void)[]>();
let identityFlush: NodeJS.Timeout | null = null;

function flushIdentity(): void {
  identityFlush = null;
  const batch = new Map(pendingIdentity);
  pendingIdentity.clear();
  void (async () => {
    let found = new Map<number, string>();
    try {
      found = isWin ? await windowsIdentities([...batch.keys()]) : await bsdIdentities([...batch.keys()]);
    } catch {
      // Unreadable is null for everyone waiting: callers treat it as "cannot verify", never "gone".
    }
    for (const [pid, waiters] of batch) for (const w of waiters) w(found.get(pid) ?? null);
  })();
}

function linuxIdentity(pid: number): string | null {
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
    return stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19] || null;
  } catch {
    return null;
  }
}

async function windowsIdentities(pids: number[]): Promise<Map<number, string>> {
  const powershell = path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  // GetProcessById throws for a pid that is gone. Ticks are cut to whole microseconds:
  // the CIM CreationDate the process table records has 6 fractional digits, .NET has 7.
  // A pid .NET cannot open (another user's or a protected process) falls back to CIM inside the same
  // PowerShell start, so an unreadable pid costs one extra query for the whole batch, not one each.
  const script =
    `$miss = @(); foreach ($i in @(${pids.join(",")})) { try { $d = [System.Diagnostics.Process]::GetProcessById($i).StartTime.ToUniversalTime(); ` +
    `"$i " + $d.AddTicks(-($d.Ticks % 10)).ToString('o') } catch { $miss += $i } }; ` +
    `if ($miss.Count) { Get-CimInstance Win32_Process -Filter (($miss | ForEach-Object { "ProcessId=$_" }) -join ' OR ') | ` +
    `ForEach-Object { "$($_.ProcessId) " + $_.CreationDate.ToUniversalTime().ToString('o') } }`;
  const { stdout } = await execFileP(powershell, ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", script], {
    windowsHide: true,
    timeout: 30_000,
  });
  return parseIdentityLines(stdout);
}

async function bsdIdentities(pids: number[]): Promise<Map<number, string>> {
  const { stdout } = await execFileP("ps", ["-o", "pid=,lstart=", "-p", pids.join(",")], { timeout: 30_000 });
  return parseIdentityLines(stdout);
}

function parseIdentityLines(stdout: string): Map<number, string> {
  const out = new Map<number, string>();
  for (const line of stdout.split("\n")) {
    const m = /^\s*(\d+)\s+(\S.*?)\s*$/.exec(line);
    if (m) out.set(Number(m[1]), m[2]);
  }
  return out;
}

/**
 * Whether a pid is a live process, without proving which one. Cheap (no spawned tool), so it
 * is the first filter before a process table is fetched — but a reused pid answers yes, which
 * is why nothing is killed on this alone.
 */
export function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    // EPERM: alive, owned by someone else.
    return (e as NodeJS.ErrnoException)?.code === "EPERM";
  }
}
