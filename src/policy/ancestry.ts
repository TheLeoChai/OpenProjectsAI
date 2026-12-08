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
 *   Its startup is paid once; a lookup then takes tens of milliseconds. The worker stops after a quiet minute. Where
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
}

export type AncestorLookup = (pid: number, max?: number) => Promise<ProcRow[] | null>;

const execFileP = promisify(execFile);

// ------------------------------------------------------------------ Windows worker

const WORKER_SCRIPT = [
  "$ErrorActionPreference = 'SilentlyContinue'",
  "$hasParent = [bool]((Get-Process -Id $PID).PSObject.Properties['Parent'])",
  "while ($null -ne ($line = [Console]::In.ReadLine())) {",
  "  $parts = $line.Split(' '); $id = [int]$parts[0]; $max = [int]$parts[1]",
  "  $p = Get-Process -Id $id",
  "  for ($i = 0; $i -lt $max -and $p; $i++) {",
  "    if ($hasParent) { $q = $p.Parent; $ppid = if ($q) { $q.Id } else { 0 } }",
  "    else { $ppid = [int](Get-CimInstance Win32_Process -Filter \"ProcessId=$($p.Id)\" -Property ParentProcessId).ParentProcessId; $q = if ($ppid) { Get-Process -Id $ppid } else { $null } }",
  "    $s = try { [string]$p.StartTime.ToUniversalTime().Subtract([datetime]'1970-01-01').TotalMilliseconds } catch { '' }",
  "    [Console]::Out.WriteLine(\"$($p.Id)`t$ppid`t$($p.ProcessName)`t$s\")",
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

  private start(): Worker {
    const exe = process.env.AGENT_HUB_PWSH ?? (hasPwsh() ? "pwsh.exe" : "powershell.exe");
    // The script goes in -EncodedCommand, so stdin carries only the requests the script reads.
    const encoded = Buffer.from(WORKER_SCRIPT, "utf16le").toString("base64");
    const proc = spawn(exe, ["-NoProfile", "-NonInteractive", "-EncodedCommand", encoded], { windowsHide: true, stdio: ["pipe", "pipe", "ignore"] });
    proc.stdout.setEncoding("utf8");
    proc.stdout.on("data", (d: string) => {
      this.buffer += d;
      let nl: number;
      while ((nl = this.buffer.indexOf("\n")) >= 0) {
        const line = this.buffer.slice(0, nl).replace(/\r$/, "");
        this.buffer = this.buffer.slice(nl + 1);
        const head = this.waiting[0];
        if (!head) continue;
        if (line === "<<END>>") {
          this.waiting.shift();
          head.resolve(head.rows);
          continue;
        }
        const [pid, ppid, name, started] = line.split("\t");
        if (/^\d+$/.test(pid ?? "")) head.rows.push({ pid: Number(pid), ppid: Number(ppid) || 0, name: (name ?? "").toLowerCase(), startedMs: started ? Math.round(Number(started)) || null : null });
      }
    });
    const fail = () => {
      if (this.proc === proc) this.proc = null;
      for (const w of this.waiting.splice(0)) w.resolve(null);
    };
    proc.on("exit", fail);
    proc.on("error", fail);
    proc.unref();
    (proc.stdout as unknown as { unref?: () => void }).unref?.();
    (proc.stdin as unknown as { unref?: () => void }).unref?.();
    this.proc = proc;
    return proc;
  }

  lookup(pid: number, max: number, timeoutMs: number): Promise<ProcRow[] | null> {
    const run = async () => {
      const proc = this.proc ?? this.start();
      if (this.idle) clearTimeout(this.idle);
      return new Promise<ProcRow[] | null>((resolve) => {
        const timer = setTimeout(() => {
          // A worker that does not answer in time is ended, so the next lookup starts clean.
          this.stop();
          resolve(null);
        }, timeoutMs);
        // Held while the answer is pending (the caller awaits it); idle, the worker keeps nothing alive.
        const out = proc.stdout as unknown as { ref?: () => void; unref?: () => void };
        out.ref?.();
        this.waiting.push({ rows: [], resolve: (rows) => (clearTimeout(timer), out.unref?.(), resolve(rows)) });
        proc.stdin.write(`${pid} ${max}\n`);
      }).finally(() => {
        this.idle = setTimeout(() => this.stop(), 60_000);
        this.idle.unref();
      });
    };
    const p = this.chain.then(run, run);
    this.chain = p.catch(() => undefined);
    return p;
  }

  /** Start the worker ahead of the first lookup, so that lookup does not pay PowerShell's startup. */
  warm(): void {
    if (!this.proc) this.start();
    if (this.idle) clearTimeout(this.idle);
    this.idle = setTimeout(() => this.stop(), 60_000);
    this.idle.unref();
  }

  stop(): void {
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

/** Start the Windows worker early (the daemon does it when the policy is set up). A no-op elsewhere. */
export function warmAncestry(): void {
  worker?.warm();
}

export function stopAncestry(): void {
  worker?.stop();
}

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
    rows.push({ pid: p, ppid, name, startedMs: btime && ticks ? Math.round(btime * 1000 + (ticks * 1000) / 100) : null });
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
      rows.push({ pid: p, ppid: Number(m[1]), name, startedMs: Date.now() - Number(m[2]) * 1000 });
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
