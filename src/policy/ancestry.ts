import fs from "node:fs";
import { execFile, spawn, type ChildProcessByStdio } from "node:child_process";
import type { Readable, Writable } from "node:stream";

type Worker = ChildProcessByStdio<Writable, Readable, null>;
import { promisify } from "node:util";

/**
 * The ancestor chain of one process: the process itself, its parent, its grandparent, up to `max` rows (review of PR
 * #15, T1). The ownership proof needs only this chain, not the whole process table, which on Windows is a WMI query
 * that took 5 to 8 s on a busy machine.
 *
 * - Windows: a long-lived PowerShell 7 worker walks `Get-Process`'s `.Parent` (no WMI), one request per line on stdin.
 *   Its startup is paid once; a lookup then takes tens of milliseconds. Started by the daemon (warmAncestry) it stays up and is restarted if it dies; started by a lookup alone, it stops after a quiet minute. Where
 *   PowerShell 7 is missing, Windows PowerShell answers with a filtered CIM query per pid (slower, still correct).
 * - Linux: `/proc/<pid>/stat`. Other systems: `ps -o ppid=,comm=,etimes= -p <pid>` per pid.
 *
 * `startedMs` is the process's start as epoch milliseconds when the system gives it, to tell a live process from a
 * later one that reuses its pid.
 */
export interface ProcRow {
  pid: number;
  ppid: number;
  /** The executable's base name, lower case, without `.exe`. */
  name: string;
  startedMs: number | null;
  /** The executable's full path, or null when the system gave none (a protected process, a platform without it). */
  image?: string | null;
}

export type AncestorLookup = (pid: number, max?: number) => Promise<ProcRow[] | null>;

const execFileP = promisify(execFile);

// ------------------------------------------------------------------ Windows worker

const WORKER_SCRIPT = [
  "$ErrorActionPreference = 'SilentlyContinue'",
  "$hasParent = [bool]((Get-Process -Id $PID).PSObject.Properties['Parent'])",
  // The owner of a loopback connection (peerPid): one call into the TCP table, ms even on a busy machine (netstat took 0.2 to 6.6 s).
  "Add-Type -TypeDefinition @'",
  "using System; using System.Runtime.InteropServices;",
  "public static class AhTcp {",
  "  [DllImport(\"iphlpapi.dll\")] static extern uint GetExtendedTcpTable(IntPtr p, ref int size, bool sort, int af, int cls, int reserved);",
  "  static int Port(int v) { return ((v & 0xFF) << 8) | ((v >> 8) & 0xFF); }",
  "  public static int Owner(int lport, int rport) {",
  "    int size = 0; GetExtendedTcpTable(IntPtr.Zero, ref size, false, 2, 5, 0);",
  "    IntPtr buf = Marshal.AllocHGlobal(size + 65536);",
  "    try {",
  "      size += 65536;",
  "      if (GetExtendedTcpTable(buf, ref size, false, 2, 5, 0) != 0) return 0;",
  "      int n = Marshal.ReadInt32(buf);",
  "      for (int i = 0; i < n; i++) {",
  "        IntPtr row = IntPtr.Add(buf, 4 + i * 24);",
  "        if (Port(Marshal.ReadInt32(row, 8)) == lport && Port(Marshal.ReadInt32(row, 16)) == rport) return Marshal.ReadInt32(row, 20);",
  "      }",
  "    } finally { Marshal.FreeHGlobal(buf); }",
  "    return 0;",
  "  }",
  "}",
  "'@",
  "[Console]::Out.WriteLine('<<READY>>'); [Console]::Out.Flush()",
  "while ($null -ne ($line = [Console]::In.ReadLine())) {",
  "  $parts = $line.Split(' ')",
  "  if ($parts[0] -eq 'P') { $o = [AhTcp]::Owner([int]$parts[1], [int]$parts[2]); [Console]::Out.WriteLine(\"$o`t0`tpeer`t\"); [Console]::Out.WriteLine('<<END>>'); [Console]::Out.Flush(); continue }",
  "  $id = [int]$parts[0]; $max = [int]$parts[1]",
  "  $p = Get-Process -Id $id",
  "  for ($i = 0; $i -lt $max -and $p; $i++) {",
  "    if ($hasParent) { $q = $p.Parent; $ppid = if ($q) { $q.Id } else { 0 } }",
  "    else { $ppid = [int](Get-CimInstance Win32_Process -Filter \"ProcessId=$($p.Id)\" -Property ParentProcessId).ParentProcessId; $q = if ($ppid) { Get-Process -Id $ppid } else { $null } }",
  "    $s = try { [string]$p.StartTime.ToUniversalTime().Subtract([datetime]'1970-01-01').TotalMilliseconds } catch { '' }",
  "    $img = try { [string]$p.Path } catch { '' }",
  "    [Console]::Out.WriteLine(\"$($p.Id)`t$ppid`t$($p.ProcessName)`t$s`t$img\")",
  "    if ($ppid -eq $p.Id) { break }",
  "    $p = $q",
  "  }",
  "  [Console]::Out.WriteLine('<<END>>'); [Console]::Out.Flush()",
  "}",
].join("\n");

class WindowsWorker {
  private proc: Worker | null = null;
  private buffer = "";
  private waiting: { resolve: (rows: ProcRow[] | null) => void; rows: ProcRow[] }[] = [];
  private chain: Promise<unknown> = Promise.resolve();
  private idle: NodeJS.Timeout | null = null;
  /** Set by warm(): the worker stays up (no idle stop) and comes back if it dies (V3). Cleared by stop(). */
  private keep = false;
  private startedAt = 0;
  /** The worker has compiled its helper and reads requests. A busy machine can take seconds to get there. */
  private ready = false;
  private restart: NodeJS.Timeout | null = null;

  private start(): Worker {
    const exe = process.env.AGENT_HUB_PWSH ?? (hasPwsh() ? "pwsh.exe" : "powershell.exe");
    // The script goes in -EncodedCommand, so stdin carries only the requests the script reads.
    const encoded = Buffer.from(WORKER_SCRIPT, "utf16le").toString("base64");
    this.startedAt = Date.now();
    this.ready = false;
    const proc = spawn(exe, ["-NoProfile", "-NonInteractive", "-EncodedCommand", encoded], { windowsHide: true, stdio: ["pipe", "pipe", "ignore"] });
    proc.stdout.setEncoding("utf8");
    proc.stdout.on("data", (d: string) => {
      this.buffer += d;
      let nl: number;
      while ((nl = this.buffer.indexOf("\n")) >= 0) {
        const line = this.buffer.slice(0, nl).replace(/\r$/, "");
        this.buffer = this.buffer.slice(nl + 1);
        if (line === "<<READY>>") {
          this.ready = true;
          continue;
        }
        const head = this.waiting[0];
        if (!head) continue;
        if (line === "<<END>>") {
          this.waiting.shift();
          head.resolve(head.rows);
          continue;
        }
        const [pid, ppid, name, started, image] = line.split("\t");
        if (/^\d+$/.test(pid ?? "")) head.rows.push({ pid: Number(pid), ppid: Number(ppid) || 0, name: (name ?? "").toLowerCase(), startedMs: started ? Math.round(Number(started)) || null : null, image: image || null });
      }
    });
    const fail = () => {
      // Only the current worker's own waiters: an old worker's late exit must not fail a newer worker's lookups.
      if (this.proc !== proc) return;
      this.proc = null;
      for (const w of this.waiting.splice(0)) w.resolve(null);
      this.scheduleRestart();
    };
    proc.on("exit", fail);
    proc.on("error", fail);
    proc.stdin.on("error", fail); // EPIPE when the worker has just died
    proc.unref();
    (proc.stdout as unknown as { unref?: () => void }).unref?.();
    (proc.stdin as unknown as { unref?: () => void }).unref?.();
    this.proc = proc;
    return proc;
  }

  /** One attempt; null when the worker died, did not answer in time, or could not start. */
  private attempt(request: string, timeoutMs: number): Promise<ProcRow[] | null> {
    const run = async () => {
      const proc = this.proc ?? this.start();
      if (this.idle) clearTimeout(this.idle);
      return new Promise<ProcRow[] | null>((resolve) => {
        const timer = setTimeout(() => {
          // A worker that is up and does not answer in time is ended, so the next lookup starts clean. One still starting is
          // left to finish (ending it would restart the startup, and under load that never completes).
          if (this.ready || Date.now() - this.startedAt > 30_000) this.kill();
          resolve(null);
        }, timeoutMs);
        // Held while the answer is pending (the caller awaits it); idle, the worker keeps nothing alive.
        const out = proc.stdout as unknown as { ref?: () => void; unref?: () => void };
        out.ref?.();
        this.waiting.push({ rows: [], resolve: (rows) => (clearTimeout(timer), out.unref?.(), resolve(rows)) });
        proc.stdin.write(`${request}\n`);
      }).finally(() => this.armIdle());
    };
    const p = this.chain.then(run, run);
    this.chain = p.catch(() => undefined);
    return p;
  }

  /** A request whose worker died mid-call is tried once more, on a fresh worker, inside the same budget (V3). */
  private async retrying(request: string, timeoutMs: number): Promise<ProcRow[] | null> {
    const deadline = Date.now() + timeoutMs;
    const first = await this.attempt(request, timeoutMs);
    const left = deadline - Date.now();
    return first ?? (left > 300 ? this.attempt(request, left) : null);
  }

  lookup(pid: number, max: number, timeoutMs: number): Promise<ProcRow[] | null> {
    return this.retrying(`${pid} ${max}`, timeoutMs);
  }

  async peer(clientPort: number, serverPort: number, timeoutMs: number): Promise<number | null> {
    return (await this.retrying(`P ${clientPort} ${serverPort}`, timeoutMs))?.[0]?.pid || null;
  }

  private armIdle(): void {
    if (this.idle) clearTimeout(this.idle);
    this.idle = null;
    if (this.keep) return;
    this.idle = setTimeout(() => this.stop(), 60_000);
    this.idle.unref();
  }

  private scheduleRestart(): void {
    if (!this.keep || this.restart) return;
    // A worker that dies at once (no PowerShell, a bad exe) is retried slowly, not in a loop.
    const delay = Date.now() - this.startedAt < 5000 ? 10_000 : 300;
    this.restart = setTimeout(() => {
      this.restart = null;
      if (this.keep && !this.proc) this.start();
    }, delay);
    this.restart.unref();
  }

  /** Start the worker ahead of the first lookup and keep it up (restarting it if it dies) until stop(). */
  warm(): void {
    this.keep = true;
    if (!this.proc) this.start();
    this.armIdle();
  }

  /** Ends the worker; it is not restarted. */
  stop(): void {
    this.keep = false;
    if (this.restart) clearTimeout(this.restart);
    this.restart = null;
    this.kill();
  }

  /** Ends the current worker only (a hung one); a warm worker comes back. */
  private kill(): void {
    const p = this.proc;
    this.proc = null;
    for (const w of this.waiting.splice(0)) w.resolve(null);
    if (p && p.exitCode === null) {
      try {
        p.stdin.end();
        p.kill();
      } catch {
        // Gone already.
      }
    }
    this.scheduleRestart();
  }

  /** The worker's pid, for tests. */
  get pid(): number | undefined {
    return this.proc?.pid;
  }
}

let pwshKnown: boolean | null = null;
function hasPwsh(): boolean {
  if (pwshKnown !== null) return pwshKnown;
  const dirs = (process.env.PATH ?? "").split(";");
  pwshKnown = dirs.some((d) => d && fs.existsSync(`${d.replace(/[\\/]+$/, "")}\\pwsh.exe`));
  return pwshKnown;
}

const worker = process.platform === "win32" ? new WindowsWorker() : null;

/** Start the Windows worker and keep it up until stopAncestry (the daemon does it when the policy is set up). A no-op elsewhere. */
export function warmAncestry(): void {
  worker?.warm();
}

export function stopAncestry(): void {
  worker?.stop();
}

/** The Windows worker's pid, for tests. */
export const ancestryWorkerPid = (): number | undefined => worker?.pid;

// ------------------------------------------------------------------ Linux and others

function linuxChain(pid: number, max: number): ProcRow[] | null {
  let btime = 0;
  try {
    btime = Number(/^btime (\d+)/m.exec(fs.readFileSync("/proc/stat", "utf8"))?.[1] ?? 0);
  } catch {
    // Without it, no start times.
  }
  const rows: ProcRow[] = [];
  for (let p = pid; p > 0 && rows.length < max; ) {
    let stat: string;
    try {
      stat = fs.readFileSync(`/proc/${p}/stat`, "utf8");
    } catch {
      break;
    }
    const close = stat.lastIndexOf(")");
    const name = stat.slice(stat.indexOf("(") + 1, close).toLowerCase();
    const fields = stat.slice(close + 2).split(" ");
    const ppid = Number(fields[1]);
    const ticks = Number(fields[19]);
    let image: string | null = null;
    try {
      image = fs.readlinkSync(`/proc/${p}/exe`);
    } catch {
      // Not ours to read.
    }
    rows.push({ pid: p, ppid, name, startedMs: btime && ticks ? Math.round(btime * 1000 + (ticks * 1000) / 100) : null, image });
    if (ppid === p) break;
    p = ppid;
  }
  return rows.length ? rows : null;
}

async function psChain(pid: number, max: number): Promise<ProcRow[] | null> {
  const rows: ProcRow[] = [];
  for (let p = pid; p > 0 && rows.length < max; ) {
    try {
      const { stdout } = await execFileP("ps", ["-o", "ppid=,etimes=,comm=", "-p", String(p)], { timeout: 2000 });
      const m = /^\s*(\d+)\s+(\d+)\s+(.+)$/.exec(stdout.trim());
      if (!m) break;
      const name = (m[3].split("/").pop() ?? "").toLowerCase();
      rows.push({ pid: p, ppid: Number(m[1]), name, startedMs: Date.now() - Number(m[2]) * 1000, image: m[3] });
      if (Number(m[1]) === p) break;
      p = Number(m[1]);
    } catch {
      break;
    }
  }
  return rows.length ? rows : null;
}

/** The chain from `pid` up, at most `max` rows; null when it cannot be read in `timeoutMs`. */
export const lookupAncestors = (pid: number, max = 16, timeoutMs = 5000): Promise<ProcRow[] | null> => {
  if (worker) return worker.lookup(pid, max, timeoutMs);
  if (process.platform === "linux") return Promise.resolve(linuxChain(pid, max));
  return psChain(pid, max);
};

// ------------------------------------------------------------------ who owns a connection

/**
 * The pid of the process on the other end of a local TCP connection (V1): the kernel's answer, so a hook or a hub cannot
 * name another process by writing a pid in a request. `clientPort` is the peer's port, `serverPort` the daemon's.
 * Null when it cannot be found in `timeoutMs`; the caller treats that as "not proved".
 * - Windows: the PowerShell worker reads the TCP table (`GetExtendedTcpTable`; `netstat` took 0.2 to 6.6 s under load). Linux: `/proc/net/tcp*` for the socket's inode, then the `/proc/<pid>/fd` that holds it.
 * - Others: `lsof` (UNVERIFIED: not run on macOS).
 */
export async function peerPid(clientPort: number | undefined, serverPort: number | undefined, timeoutMs = 3000): Promise<number | null> {
  if (!clientPort || !serverPort) return null;
  try {
    if (worker) return await worker.peer(clientPort, serverPort, timeoutMs);
    if (process.platform === "linux") return linuxPeer(clientPort, serverPort);
    const { stdout } = await execFileP("lsof", ["-nP", `-iTCP:${clientPort}`, "-sTCP:ESTABLISHED", "-Fpn"], { timeout: timeoutMs });
    let pid = 0;
    for (const line of stdout.split("\n")) {
      if (line.startsWith("p")) pid = Number(line.slice(1));
      else if (line.startsWith("n") && new RegExp(String.raw`:${clientPort}->\S*:${serverPort}$`).test(line.trim())) return pid || null;
    }
  } catch {
    // Not found in time, or the tool is missing.
  }
  return null;
}

function linuxPeer(clientPort: number, serverPort: number): number | null {
  const hex = (n: number) => n.toString(16).toUpperCase().padStart(4, "0");
  let inode = "";
  for (const f of ["/proc/net/tcp", "/proc/net/tcp6"]) {
    try {
      for (const line of fs.readFileSync(f, "utf8").split("\n").slice(1)) {
        const c = line.trim().split(/\s+/);
        if (c[3] === "01" && c[1]?.endsWith(`:${hex(clientPort)}`) && c[2]?.endsWith(`:${hex(serverPort)}`)) inode = c[9];
      }
    } catch {
      // No such table.
    }
  }
  if (!inode || inode === "0") return null;
  for (const p of fs.readdirSync("/proc").filter((n) => /^\d+$/.test(n))) {
    try {
      for (const fd of fs.readdirSync(`/proc/${p}/fd`)) if (fs.readlinkSync(`/proc/${p}/fd/${fd}`) === `socket:[${inode}]`) return Number(p);
    } catch {
      // A process that is gone or not ours.
    }
  }
  return null;
}
