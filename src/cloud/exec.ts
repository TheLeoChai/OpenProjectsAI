import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, type ChildProcessByStdio, type ChildProcessWithoutNullStreams, type SpawnOptions } from "node:child_process";
import type { Readable, Writable } from "node:stream";
import { randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";
import { Worker } from "node:worker_threads";

export interface RunResult {
  code: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  /** The executable was not found on PATH (nothing was started). */
  notFound: boolean;
  /** PTY runner only: stopped because the terminal went quiet (the program is waiting for something, usually a person). */
  idle?: boolean;
  /** The program could not be started at all (not found, refused, or the start itself failed): nothing ran. */
  spawnError?: string;
  /** With spawnError: refused for good before any start (spawnDirect `final`), so every retry is refused the same way. */
  refused?: boolean;
}

export interface RunOptions {
  env?: Record<string, string>;
  cwd?: string;
  timeoutMs?: number;
  /** Environment variables to remove from the child's environment (after `env` is merged in). */
  unsetEnv?: string[];
  /** PTY runner only: end the run, successfully, as soon as the terminal output matches this regular expression. */
  stopOnMatch?: string;
  /** PTY runner only: stop, with `idle: true`, once the terminal has shown nothing new for this many seconds. */
  idleSec?: number;
  /** PTY runner only: text to type into the program once, `sendAfterSec` seconds after it starts. */
  send?: string;
  sendAfterSec?: number;
  /** runCli only: written to the program's stdin, which is then closed (stdin is otherwise closed from the start). */
  input?: string;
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
 * `final` on a refusal: the file is there and is not the npm shape, so every try is refused the same way. A shim that
 * cannot be read (not installed yet) or whose script is missing (an npm install or upgrade part way) is not final: the
 * same check can pass a moment later, like a missing binary's ENOENT.
 */
export type ShimResolution = { command: string; prefixArgs: string[] } | { refused: string; final: boolean };

const isFile = (p: string) => {
  try {
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
};

/**
 * A `.cmd` or `.bat` file is never run through cmd.exe here. cmd.exe reads the arguments again after they were quoted:
 * `&`, `|`, `<`, `>`, `^`, `%VAR%`, `!` and a `"` that closes its own quote all become live, so a prompt or an id could
 * run commands (PR #34 review: `a&echo>%TEMP%\pwned&b` created a file). No quoting rule makes that safe, so the
 * shim is resolved to what it launches instead.
 *
 * npm installs every Node CLI (codex among them) as a `.cmd` whose last line runs `node` on a script beside it:
 * `"%_prog%" "%dp0%\node_modules\@openai\codex\bin\codex.js" %*`. This reads the script's path out of that line, checks
 * that it is a plain path to a file that exists, and returns node plus that script, to be started directly with the
 * arguments as an argv array. A file that is not that shape is refused with a clear error: there is no fallback to cmd.exe.
 */
export function resolveShim(file: string): ShimResolution {
  const refuse = (why: string, final = true): ShimResolution => ({
    final,
    refused:
      `${file} is a .cmd or .bat file. The hub does not run those through cmd.exe, because cmd.exe re-reads &, |, %VAR% and quotes in the arguments ` +
      `and a prompt could run commands. ${why} Run the real program instead (for an npm CLI, its node script or native binary).`,
  });
  let text: string;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch {
    return refuse("It could not be read.", false);
  }
  const lines = text.split(/\r?\n/);
  const last = [...lines].reverse().find((l) => l.includes("%*"));
  if (!last) return refuse("It is not an npm shim (no line forwards its arguments).");
  const tokens = [...last.matchAll(/"([^"]+)"/g)].map((m) => m[1]);
  const token = tokens.find((t) => /\.(c|m)?js$/i.test(t) && /^%~?dp0%?[\\/]/i.test(t));
  if (!token) return refuse("It does not launch a node script next to itself, so it cannot be resolved to a program.");
  const rel = token.replace(/^%~?dp0%?[\\/]+/i, "");
  // Anything but a plain relative path (another variable, a shell metacharacter) means this is not the npm form.
  if (/[%^&|<>!"]/.test(rel) || path.isAbsolute(rel)) return refuse("The script path in it is not a plain path.");
  const dir = path.dirname(file);
  const script = path.resolve(dir, rel);
  if (!isFile(script)) return refuse(`The script it launches, ${script}, does not exist.`, false);
  const beside = path.join(dir, "node.exe");
  const node = isFile(beside) ? beside : resolveOnPath("node") ?? process.execPath;
  return { command: node, prefixArgs: [script] };
}

/**
 * `spawn` for the channels, which start a configured binary (OPENPROJECTS_AGY_BIN and the like) inside a Promise executor.
 * Node throws EINVAL synchronously for a `.cmd`/`.bat` without a shell, so the child's "error" handler never runs and the
 * Promise rejects, which a delivery reads as "may or may not have arrived". Here a `.cmd` gets the same treatment as
 * `runCli` (resolveShim: the node script it launches, or the same refusal), and any other synchronous throw is returned as
 * a refusal too, so the caller can say plainly that nothing was started. Callers always pipe all three streams.
 */
export function spawnDirect(
  command: string,
  args: string[],
  options: SpawnOptions,
): { child: ChildProcessWithoutNullStreams } | { refused: string; final: boolean } {
  let program = command;
  let argv = args;
  if (WINDOWS && /\.(cmd|bat)$/i.test(command)) {
    const shim = resolveShim(resolveOnPath(command) ?? command);
    if ("refused" in shim) return { refused: shim.refused, final: shim.final };
    program = shim.command;
    argv = [...shim.prefixArgs, ...args];
  }
  try {
    return { child: spawn(program, argv, options) as ChildProcessWithoutNullStreams };
  } catch (e) {
    // A command line over the limit is refused the same way every time, so it is final (audit round 10 F1, F2).
    if ((e as NodeJS.ErrnoException).code === "ENAMETOOLONG") {
      return { refused: `${program} could not be started: its command line is longer than the system allows (${(e as Error).message})`, final: true };
    }
    // Not known to repeat (Node throws synchronously for a few errno values), so retried like an async spawn error.
    return { refused: `${program} could not be started: ${(e as Error).message}`, final: false };
  }
}

/** CreateProcess's limit on a whole command line, in characters, counting the terminating null. */
export const WINDOWS_COMMAND_LINE_MAX = 32_767;
/** Linux's limit on one argument (MAX_ARG_STRLEN, 32 pages of 4 KiB), in bytes, counting the terminating null. Used for every
 * non-Windows platform: macOS has no per-argument limit (only ARG_MAX, about 1 MiB in all), so there it is merely cautious. */
const POSIX_ARG_MAX = 131_072;

/**
 * Whether `program args...` can be started at all: Windows refuses a command line over 32,767 characters (Node throws
 * ENAMETOOLONG), Linux an argument over 128 KiB. The Windows length is an upper bound of how Node quotes each argument
 * (wrapped in quotes, every quote and backslash escaped). For a CLI that takes a message only as an argument
 * (`codex queue --message`), so it can say why before trying.
 */
export function fitsCommandLine(program: string, args: string[], windows = WINDOWS): boolean {
  if (!windows) return args.every((a) => Buffer.byteLength(a) < POSIX_ARG_MAX);
  const quoted = (s: string) => s.length + 2 + (s.match(/["\\]/g)?.length ?? 0);
  return quoted(program) + args.reduce((n, a) => n + 1 + quoted(a), 0) < WINDOWS_COMMAND_LINE_MAX;
}

/**
 * Run a CLI with its arguments as an argv array: no shell string, so a prompt cannot become a command.
 * A `.cmd` shim on Windows is resolved to the node script it launches (see resolveShim) and never goes through cmd.exe.
 * stdin is closed so a CLI that wants to prompt fails instead of hanging.
 * Never rejects: a program that cannot be started (missing, a refused `.cmd`, or a `spawn` that throws, such as
 * ENAMETOOLONG for a command line over the limit) comes back as a result with `spawnError` set and nothing run.
 */
export const runCli: CliRunner = (command, args, opts = {}) =>
  new Promise((resolve) => {
    const file = resolveOnPath(command);
    if (!file) {
      const why = `${command} was not found on PATH`;
      return resolve({ code: null, stdout: "", stderr: why, timedOut: false, notFound: true, spawnError: why });
    }
    // No shell: the arguments are an argv array, quoted by Node for the Windows C runtime, which reads them back exactly.
    // spawnDirect resolves a .cmd shim (or refuses it) and returns a synchronous spawn throw as a refusal, never a throw.
    const started = spawnDirect(file, args, {
      cwd: opts.cwd,
      env: childEnv(opts),
      stdio: [opts.input === undefined ? "ignore" : "pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    if ("refused" in started) {
      return resolve({ code: 126, stdout: "", stderr: started.refused, timedOut: false, notFound: false, spawnError: started.refused, refused: started.final });
    }
    const child = started.child as unknown as ChildProcessByStdio<Writable | null, Readable, Readable>;
    if (opts.input !== undefined) {
      child.stdin?.on("error", () => undefined);
      child.stdin?.end(opts.input);
    }
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let settled = false;
    const done = (r: RunResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(r);
    };
    const cap = (s: string, d: Buffer) => (s.length > 200_000 ? s : s + d.toString("utf8"));
    child.stdout.on("data", (d: Buffer) => (stdout = cap(stdout, d)));
    child.stderr.on("data", (d: Buffer) => (stderr = cap(stderr, d)));
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill();
    }, opts.timeoutMs ?? 120_000);
    // An asynchronous start failure (ENOENT for a file removed since it was found, EACCES) arrives here, with no pid.
    child.on("error", (e) =>
      done({ code: null, stdout, stderr: stderr || e.message, timedOut, notFound: false, ...(child.pid === undefined ? { spawnError: e.message } : {}) }),
    );
    child.on("close", (code) => done({ code, stdout, stderr, timedOut, notFound: false }));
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
 * Whether runInPty can start `command args...` at all. Windows: the ConPTY helper hands CreateProcess one command line
 * (32,767 characters at most), built from the resolved program (an npm shim's node and script) and every argument;
 * over that, CreateProcess fails and the helper could only say "not found". Linux: script(1) gets the whole command as
 * one `-c` argument (128 KiB at most); macOS: each argument separately. For a CLI that takes a prompt only as an argument
 * under a terminal (`claude --cloud`, `agy --remote-agent -i`), so it can refuse a too-long one before starting.
 */
export function fitsPtyCommandLine(command: string, args: string[], platform: NodeJS.Platform = process.platform): boolean {
  if (platform === "win32") {
    let program = resolveOnPath(command) ?? command;
    let argv = args;
    if (/\.(cmd|bat)$/i.test(program)) {
      const shim = resolveShim(program);
      // A refused shim is reported by the runner itself; only the length is judged here.
      if (!("refused" in shim)) {
        program = shim.command;
        argv = [...shim.prefixArgs, ...args];
      }
    }
    return fitsCommandLine(program, argv, true);
  }
  if (platform === "darwin") return fitsCommandLine(command, args, false);
  return fitsCommandLine("script", [[command, ...args].map(shellQuote).join(" ")], false);
}

/** The refusal for a prompt that a CLI takes only as a command-line argument and that is too long for one. */
export function tooLongForArgv(what: string, length: number, cli: string, why: string, sent = "nothing was started"): string {
  return (
    `the ${what} is ${length} characters, too long for \`${cli}\`, which takes it only as a command-line argument (${why}), ` +
    `and the system limits a command line (32,767 characters on Windows); ${sent}. Shorten it, for example by putting the detail ` +
    `in a file in the repository and naming that file in the ${what}`
  );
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
    // The helper starts the program itself, never through a shell: a .cmd shim is resolved to node plus its script first.
    let program = command;
    let programArgs = args;
    const found = resolveOnPath(command);
    if (found && /\.(cmd|bat)$/i.test(found)) {
      const shim = resolveShim(found);
      // Refused the way spawnDirect refuses it: final only for a file that is not the npm shape (a half-installed shim is not).
      if ("refused" in shim) return { code: 126, stdout: "", stderr: shim.refused, timedOut: false, notFound: false, spawnError: shim.refused, refused: shim.final };
      program = shim.command;
      programArgs = [...shim.prefixArgs, ...args];
    } else if (found) {
      // The helper puts the resolved path on the command line, so that is what the length check counts.
      program = found;
    }
    // Over the limit CreateProcess fails inside the helper, which can only exit 127 ("not found"): say why instead.
    if (!fitsCommandLine(program, programArgs, true)) {
      const why = `${command} could not be started: its command line is longer than the system allows (32,767 characters)`;
      return { code: 126, stdout: "", stderr: why, timedOut: false, notFound: false, spawnError: why, refused: true };
    }
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), `agent-hub-pty-${process.pid}-`));
    const tag = randomBytes(4).toString("hex");
    const argvFile = path.join(dir, `argv-${tag}.json`);
    const outFile = path.join(dir, `out-${tag}.txt`);
    try {
      fs.writeFileSync(argvFile, JSON.stringify([program, ...programArgs]));
      const psArgs = ["-NoProfile", "-File", CONPTY_SCRIPT, "-OutFile", outFile, "-ArgvFile", argvFile, "-TimeoutSec", String(Math.ceil(timeoutMs / 1000))];
      if (opts.stopOnMatch) psArgs.push("-StopOnMatch", opts.stopOnMatch);
      if (opts.idleSec) psArgs.push("-IdleSec", String(opts.idleSec));
      if (opts.send) psArgs.push("-Send", opts.send, "-SendAfterSec", String(opts.sendAfterSec ?? 3));
      const r = await runCli(shell, psArgs, { ...opts, timeoutMs: timeoutMs + 30_000 });
      // The helper itself could not be started (missing, refused, or the spawn failed): nothing ran.
      if (r.notFound || r.spawnError) return r;
      const text = fs.existsSync(outFile) ? renderScreen(fs.readFileSync(outFile, "utf8")) : "";
      // 125: stopped on a match (success). 124: the helper's own timeout. 123: the terminal went quiet.
      // 127: the program was not found. 126: it could not be supervised.
      return {
        code: r.code === 125 ? 0 : r.code,
        stdout: text,
        stderr: r.code === 127 ? `${command} was not found on PATH` : r.stderr,
        timedOut: r.code === 124 || r.timedOut,
        notFound: r.code === 127,
        idle: r.code === 123,
      };
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
  if (!resolveOnPath("script")) return { code: null, stdout: "", stderr: "script(1) was not found", timedOut: false, notFound: true };
  // script(1) runs the command through sh, which would answer a missing program with exit 127 and no other sign: say so here.
  if (!resolveOnPath(command)) {
    const why = `${command} was not found on PATH`;
    return { code: null, stdout: "", stderr: why, timedOut: false, notFound: true, spawnError: why };
  }
  if (!fitsPtyCommandLine(command, args)) {
    const why = `${command} could not be started: its command line is longer than the system allows`;
    return { code: 126, stdout: "", stderr: why, timedOut: false, notFound: false, spawnError: why, refused: true };
  }
  const invocation = process.platform === "darwin" ? ["-q", "/dev/null", command, ...args] : ["-qec", [command, ...args].map(shellQuote).join(" "), "/dev/null"];
  const r = await runCli("script", invocation, { ...opts, timeoutMs });
  return { ...r, stdout: stripTerminal(r.stdout) };
};

/**
 * What a terminal would be showing after `raw` was written to it: a small virtual screen that follows cursor
 * movement and erasing, so text a full screen program paints piece by piece reads as the words a person would
 * see (stripTerminal cannot do that: it garbles anything drawn with cursor addressing). Colours, modes and
 * titles are ignored. Lines that scrolled off are kept above the visible rows.
 */
export function renderScreen(raw: string, cols = 200, rows = 50): string {
  const lines: string[][] = [[]];
  let top = 0;
  let r = 0;
  let c = 0;
  const truncate = (line: string[], at: number) => {
    const n = Number.isFinite(at) ? Math.max(0, Math.floor(at)) : 0;
    if (n < line.length) line.length = n;
  };
  const ensure = (abs: number) => {
    while (lines.length <= abs) lines.push([]);
  };
  const down = () => {
    if (r < rows - 1) r++;
    else top++;
    ensure(top + r);
  };
  const put = (ch: string) => {
    if (c >= cols) {
      c = 0;
      down();
    }
    ensure(top + r);
    const line = lines[top + r];
    while (line.length < c) line.push(" ");
    line[c] = ch;
    c++;
  };
  const chars = Array.from(raw);
  for (let i = 0; i < chars.length; i++) {
    const ch = chars[i];
    if (ch === "\x1b") {
      const next = chars[i + 1];
      if (next === "[") {
        let j = i + 2;
        let params = "";
        while (j < chars.length && /[0-9;:?<=>]/.test(chars[j])) params += chars[j++];
        while (j < chars.length && /[ -/]/.test(chars[j])) j++;
        const final = chars[j] ?? "";
        i = j;
        if (params.startsWith("?")) continue;
        // A cursor value is clamped to the screen: an escape sequence from a program must not be able to size an array.
        const n = params.split(";").map((x) => (x === "" || !/^[0-9]+$/.test(x) ? NaN : Math.min(Number(x), 10_000)));
        // A missing parameter takes its default (a bare e[H is row 1, column 1), never NaN.
        const arg = (i: number, d: number) => (Number.isFinite(n[i]) ? n[i] : d);
        const a = arg(0, 1);
        switch (final) {
          case "H":
          case "f":
            r = Math.min(rows - 1, Math.max(0, arg(0, 1) - 1));
            c = Math.min(cols * 2, Math.max(0, arg(1, 1) - 1));
            ensure(top + r);
            break;
          case "A": r = Math.max(0, r - a); break;
          case "B": r = Math.min(rows - 1, r + a); ensure(top + r); break;
          case "C": c = Math.min(cols * 2, c + a); break;
          case "D": c = Math.max(0, c - a); break;
          case "G": c = Math.max(0, a - 1); break;
          case "d": r = Math.min(rows - 1, Math.max(0, a - 1)); ensure(top + r); break;
          case "K": {
            const mode = Number.isNaN(n[0]) ? 0 : n[0];
            ensure(top + r);
            const line = lines[top + r];
            if (mode === 0) truncate(line, c);
            else if (mode === 1) for (let k = 0; k <= c && k < line.length; k++) line[k] = " ";
            else lines[top + r] = [];
            break;
          }
          case "J": {
            const mode = Number.isNaN(n[0]) ? 0 : n[0];
            if (mode === 2 || mode === 3) {
              for (let k = 0; k < rows; k++) if (lines[top + k]) lines[top + k] = [];
            } else if (mode === 0) {
              ensure(top + r);
              truncate(lines[top + r], c);
              for (let k = r + 1; k < rows; k++) if (lines[top + k]) lines[top + k] = [];
            }
            break;
          }
          default:
            break;
        }
      } else if (next === "]") {
        let j = i + 2;
        while (j < chars.length && chars[j] !== "\x07" && !(chars[j] === "\x1b" && chars[j + 1] === "\\")) j++;
        i = chars[j] === "\x07" ? j : j + 1;
      } else {
        i += 1; // ESC plus one character (character set selection and the like)
      }
      continue;
    }
    if (ch === "\r") c = 0;
    else if (ch === "\n") down();
    else if (ch === "\b") c = Math.max(0, c - 1);
    else if (ch === "\t") c = (Math.floor(c / 8) + 1) * 8;
    else if (ch < " " || ch === "\x7f") continue;
    else put(ch);
  }
  const out = lines.map((l) => l.join("").replace(/\s+$/, ""));
  while (out.length && out[out.length - 1] === "") out.pop();
  return out.join("\n");
}

/** The last few non-empty lines of a screen, for an error that says what the program was showing. */
export function screenTail(screen: string, count = 8, max = 600): string {
  const lines = screen.split("\n").map((l) => l.trim()).filter(Boolean);
  return lines.slice(-count).join(" | ").slice(-max);
}

/**
 * A regex lookahead (source, valid in JS and .NET) that refuses an id `ids` holds, or the start of one. A
 * pseudo-terminal echoes the prompt, so an id in the task (a session URL to continue, a UUID) would otherwise read as
 * the one the CLI created; a long id the terminal wraps is seen cut short, hence the prefixes. `idChar` is the class
 * an id is made of, so a different id that merely starts the same way still passes.
 */
export function notEchoed(ids: string[], idChar: string): string {
  const prefixes = new Set<string>();
  for (const id of ids) for (let i = 1; i <= id.length; i++) prefixes.add(id.slice(0, i));
  if (!prefixes.size) return "";
  const alt = [...prefixes].map((p) => p.replace(/[.*+?^${}()|[\]\\-]/g, "\\$&")).join("|");
  return `(?!(?:${alt})(?!${idChar}))`;
}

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

/**
 * runCli on a worker thread, for a long-running process's background work (the daemon's cloud poller): the result is
 * the same, but the synchronous part of starting the program (CreateProcess on Windows, which held the daemon's event
 * loop for 1.6 to 3.9 s starting `agy.exe`; audit round 20 item 7) is paid by the worker. A worker that cannot start or
 * that fails is reported as a start failure, never thrown.
 */
export const runCliOffThread: CliRunner = (command, args, opts = {}) =>
  new Promise((resolve) => {
    let done = false;
    const finish = (r: RunResult) => {
      if (done) return;
      done = true;
      resolve(r);
    };
    const failed = (e: unknown) => {
      const why = `could not run ${command} on a worker thread: ${e instanceof Error ? e.message : String(e)}`;
      finish({ code: null, stdout: "", stderr: why, timedOut: false, notFound: false, spawnError: why });
    };
    let worker: Worker;
    try {
      worker = new Worker(new URL("./run-cli-worker.js", import.meta.url), { workerData: { command, args, opts } });
    } catch (e) {
      return failed(e);
    }
    worker.once("message", (r: RunResult) => finish(r));
    worker.once("error", failed);
    worker.once("exit", (code) => failed(new Error(`the worker exited ${code} without a result`)));
  });
