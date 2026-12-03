import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";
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
  /** Environment variables to remove from the child's environment (after `env` is merged in). */
  unsetEnv?: string[];
  /** PTY runner only: end the run, successfully, as soon as the terminal output matches this regular expression. */
  stopOnMatch?: string;
  /** PTY runner only: text to type into the program once, `sendAfterSec` seconds after it starts. */
  send?: string;
  sendAfterSec?: number;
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
      env: childEnv(opts),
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

function childEnv(opts: RunOptions): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, ...opts.env };
  for (const name of opts.unsetEnv ?? []) delete env[name];
  return env;
}

/** Terminal output as text: cursor-forward becomes a space, cursor moves a newline, every other escape sequence is dropped. */
export function stripTerminal(raw: string): string {
  return raw
    .replace(/\x1b\[\d*C/g, " ")
    .replace(/\x1b\[[\d;]*[Hd]/g, "\n")
    .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "")
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, "")
    .replace(/\r/g, "\n");
}

const CONPTY_SCRIPT = fileURLToPath(new URL("../../src/cloud/conpty-run.ps1", import.meta.url));

function shellQuote(s: string): string {
  return "'" + s.replace(/'/g, "'\\''") + "'";
}

/**
 * Run a program with a real terminal on its stdout, for the CLIs that refuse to do their job when piped
 * (`claude --cloud "<prompt>"`: "--cloud requires an interactive terminal"). Windows: a ConPTY pseudo-console
 * through `conpty-run.ps1` (PowerShell 7 or Windows PowerShell; nothing to install). Linux and macOS: script(1)
 * (UNVERIFIED: not run on this machine). The returned stdout is the screen text with escapes removed. A
 * `stopOnMatch` hit counts as success: an interactive program may stay open after doing what was asked.
 * `notFound` means no PTY helper exists here, so the caller can fall back.
 */
export const runInPty: CliRunner = async (command, args, opts = {}) => {
  const timeoutMs = opts.timeoutMs ?? 120_000;
  if (WINDOWS) {
    const shell = resolveOnPath("pwsh") ? "pwsh" : resolveOnPath("powershell") ? "powershell" : null;
    if (!shell) return { code: null, stdout: "", stderr: "no PowerShell found for the pseudo-terminal helper", timedOut: false, notFound: true };
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-hub-pty-"));
    const tag = randomBytes(4).toString("hex");
    const argvFile = path.join(dir, `argv-${tag}.json`);
    const outFile = path.join(dir, `out-${tag}.txt`);
    try {
      fs.writeFileSync(argvFile, JSON.stringify([command, ...args]));
      const psArgs = ["-NoProfile", "-File", CONPTY_SCRIPT, "-OutFile", outFile, "-ArgvFile", argvFile, "-TimeoutSec", String(Math.ceil(timeoutMs / 1000))];
      if (opts.stopOnMatch) psArgs.push("-StopOnMatch", opts.stopOnMatch);
      if (opts.send) psArgs.push("-Send", opts.send, "-SendAfterSec", String(opts.sendAfterSec ?? 3));
      const r = await runCli(shell, psArgs, { ...opts, timeoutMs: timeoutMs + 30_000 });
      if (r.notFound) return r;
      const text = fs.existsSync(outFile) ? stripTerminal(fs.readFileSync(outFile, "utf8")) : "";
      // 125: stopped on a match (success). 124: the helper's own timeout. 127: the program was not found.
      return {
        code: r.code === 125 ? 0 : r.code,
        stdout: text,
        stderr: r.code === 127 ? `${command} was not found on PATH` : r.stderr,
        timedOut: r.code === 124 || r.timedOut,
        notFound: r.code === 127,
      };
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
  if (!resolveOnPath("script")) return { code: null, stdout: "", stderr: "script(1) was not found", timedOut: false, notFound: true };
  const invocation = process.platform === "darwin" ? ["-q", "/dev/null", command, ...args] : ["-qec", [command, ...args].map(shellQuote).join(" "), "/dev/null"];
  const r = await runCli("script", invocation, { ...opts, timeoutMs });
  return { ...r, stdout: stripTerminal(r.stdout) };
};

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
