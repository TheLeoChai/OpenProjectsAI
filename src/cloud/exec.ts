import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { cmdInvocation, cmdLine } from "../win-cmd.js";

export interface RunResult {
  code: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  /** The executable was not found on PATH (nothing was started). */
  notFound: boolean;
}

export interface RunOptions {
  env?: Record<string, string>;
  cwd?: string;
  timeoutMs?: number;
}

/** How a cloud adapter runs a CLI. Tests substitute a fake; production uses `runCli`. */
export type CliRunner = (command: string, args: string[], opts?: RunOptions) => Promise<RunResult>;

const WINDOWS = process.platform === "win32";

/** The file `name` resolves to on PATH, trying PATHEXT first on Windows (a bare name last: it may be a POSIX shim). */
export function resolveOnPath(name: string, pathValue = process.env.PATH ?? ""): string | null {
  // A command given as a path (the Antigravity resolver returns one) is used as is, not searched for.
  if (path.isAbsolute(name)) {
    try {
      return fs.statSync(name).isFile() ? name : null;
    } catch {
      return null;
    }
  }
  const exts = WINDOWS
    ? [...(process.env.PATHEXT ?? ".COM;.EXE;.BAT;.CMD").split(";").filter(Boolean).map((e) => e.toLowerCase()), ""]
    : [""];
  for (const dir of pathValue.split(path.delimiter).filter(Boolean)) {
    for (const ext of exts) {
      const candidate = path.join(dir, name + ext);
      try {
        if (fs.statSync(candidate).isFile()) return candidate;
      } catch {
        // Not here.
      }
    }
  }
  return null;
}

/**
 * Run a CLI with its arguments as an argv array: no shell string, so a prompt cannot become a command.
 * A `.cmd` shim on Windows goes through cmd.exe with the quoting `win-cmd.ts` proves correct.
 * stdin is closed so a CLI that wants to prompt fails instead of hanging.
 */
export const runCli: CliRunner = (command, args, opts = {}) =>
  new Promise((resolve) => {
    const file = resolveOnPath(command);
    if (!file) return resolve({ code: null, stdout: "", stderr: `${command} was not found on PATH`, timedOut: false, notFound: true });
    const shim = WINDOWS && /\.(cmd|bat)$/i.test(file);
    const inv = shim ? cmdInvocation(cmdLine(file, args)) : null;
    const child = spawn(inv ? inv.command : file, inv ? inv.args : args, {
      cwd: opts.cwd,
      env: { ...process.env, ...opts.env },
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
      ...(inv ? inv.options : {}),
    });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    const cap = (s: string, d: Buffer) => (s.length > 200_000 ? s : s + d.toString("utf8"));
    child.stdout.on("data", (d: Buffer) => (stdout = cap(stdout, d)));
    child.stderr.on("data", (d: Buffer) => (stderr = cap(stderr, d)));
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill();
    }, opts.timeoutMs ?? 120_000);
    child.on("error", (e) => {
      clearTimeout(timer);
      resolve({ code: null, stdout, stderr: stderr || e.message, timedOut, notFound: false });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr, timedOut, notFound: false });
    });
  });

/** The last JSON object found on a line of the output, for CLIs that print progress and then one result line. */
export function lastJson(output: string): Record<string, unknown> | null {
  const lines = output.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i--) {
    if (!lines[i].startsWith("{")) continue;
    try {
      const v = JSON.parse(lines[i]);
      if (v && typeof v === "object") return v as Record<string, unknown>;
    } catch {
      // Not a whole object on this line.
    }
  }
  try {
    const v = JSON.parse(output);
    return v && typeof v === "object" ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** What a CLI said, for an error message: stderr first, bounded, with the user's home directory hidden. */
export function brief(r: RunResult, max = 300): string {
  const s = (r.stderr.trim() || r.stdout.trim() || (r.timedOut ? "timed out" : `exit ${r.code}`)).replace(/\s+/g, " ");
  return s.split(os.homedir()).join("~").slice(0, max);
}
