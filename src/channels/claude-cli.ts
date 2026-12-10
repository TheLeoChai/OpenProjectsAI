import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnDirect } from "../cloud/exec.js";
import { killTree, treeSpawnOptions } from "../process-tree.js";
import { vendorEnv } from "./provider-env.js";
import type { ListingReport } from "../wake.js";
import { hubDirIn } from "../names.js";

/**
 * The `claude` command line the Claude channel drives: `claude agents --json`, `--bg`, `--bg --resume`,
 * `-p --cloud`, `claude stop` (comms-contract.md 2.1). Everything here is a thin wrapper that names its
 * result precisely, so the channel can tell "refused" from "may have started".
 */
export interface ClaudeCommand {
  command: string;
  /** Arguments placed before the ones a call adds (a test points this at `node fake-claude.mjs`). */
  args: string[];
}

export function defaultClaudeCommand(env: NodeJS.ProcessEnv = process.env): ClaudeCommand {
  const command = env.AGENT_HUB_CLAUDE_BIN || "claude";
  let args: string[] = [];
  if (env.AGENT_HUB_CLAUDE_BIN_ARGS) {
    try {
      const parsed: unknown = JSON.parse(env.AGENT_HUB_CLAUDE_BIN_ARGS);
      if (Array.isArray(parsed)) args = parsed.map(String);
    } catch {
      // Not JSON: ignore rather than fail every delivery.
    }
  }
  return { command, args };
}

/** A Claude Code profile: its config directory (null = the default, ~/.claude) and the account label addresses use. */
export interface ClaudeProfile {
  account: string;
  configDir: string | null;
}

/** "~/.claude" is "main"; "~/.claude-second" is "second"; any other directory is named by its last segment. */
export function accountOfConfigDir(configDir: string | null | undefined, home = os.homedir()): string {
  if (!configDir) return "main";
  const norm = path.resolve(configDir);
  if (norm === path.resolve(home, ".claude")) return "main";
  const base = path.basename(norm).replace(/^\.claude-?/, "");
  return base || "main";
}

/**
 * The profiles on this machine: the default one, and every other directory a Claude provider entry
 * of `~/.openprojects/config.json` points CLAUDE_CONFIG_DIR at (`claude-2` is `~/.claude-second`), plus
 * `~/.claude-*` directories that exist.
 */
export function discoverProfiles(home = os.homedir()): ClaudeProfile[] {
  const dirs = new Map<string, ClaudeProfile>();
  const add = (dir: string | null) => {
    const key = dir ? path.resolve(dir).toLowerCase() : "";
    if (!dirs.has(key)) dirs.set(key, { account: accountOfConfigDir(dir, home), configDir: dir ? path.resolve(dir) : null });
  };
  add(null);
  try {
    const cfg = JSON.parse(fs.readFileSync(path.join(hubDirIn(home), "config.json"), "utf8")) as {
      providers?: Record<string, { env?: Record<string, string> }>;
    };
    for (const p of Object.values(cfg.providers ?? {})) {
      const dir = p.env?.CLAUDE_CONFIG_DIR;
      if (dir && path.resolve(dir).toLowerCase() !== path.resolve(home, ".claude").toLowerCase()) add(dir);
    }
  } catch {
    // No config, or not JSON: the directories below still count.
  }
  try {
    for (const name of fs.readdirSync(home)) {
      if (/^\.claude-[\w.-]+$/.test(name) && fs.statSync(path.join(home, name), { throwIfNoEntry: false })?.isDirectory()) add(path.join(home, name));
    }
  } catch {
    // Unreadable home: nothing to add.
  }
  return [...dirs.values()];
}

/** The environment `claude` runs under for a profile: the daemon's own CLAUDE_CONFIG_DIR must not leak into another account. */
export function profileEnv(configDir: string | null, base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  // No OPENPROJECTS_* of the daemon's (R20-3, provider-env.ts vendorEnv), OPENPROJECTS_OWNED_SESSION included.
  const env = vendorEnv(base);
  for (const k of [
    "CLAUDECODE",
    "CLAUDE_CODE_ENTRYPOINT",
    "CLAUDE_CODE_CHILD_SESSION",
    "CLAUDE_CODE_SESSION_ID",
    "CLAUDE_CODE_MESSAGING_SOCKET",
    "CLAUDE_CODE_MESSAGING_TOKEN",
    "CLAUDE_CODE_SESSION_ATTENDED",
  ]) {
    delete env[k];
  }
  if (configDir) env.CLAUDE_CONFIG_DIR = configDir;
  else delete env.CLAUDE_CONFIG_DIR;
  return env;
}

export interface RunResult {
  code: number | null;
  stdout: string;
  stderr: string;
  /** The process was killed for taking too long: it may have done its work anyway. */
  timedOut: boolean;
  /** The process could not be started at all. */
  spawnError?: string;
  /** With spawnError: the binary was refused for good before any start (spawnDirect `final`), so every retry is refused the same way. */
  refused?: boolean;
}

export function runClaude(
  cmd: ClaudeCommand,
  args: string[],
  opts: { env?: NodeJS.ProcessEnv; cwd?: string; timeoutMs?: number; input?: string } = {},
): Promise<RunResult> {
  return new Promise((resolve) => {
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let settled = false;
    const finish = (r: Omit<RunResult, "stdout" | "stderr" | "timedOut">) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ stdout, stderr, timedOut, ...r });
    };
    const started = spawnDirect(cmd.command, [...cmd.args, ...args], {
      cwd: opts.cwd,
      env: opts.env ?? process.env,
      // stdin is closed unless `input` is given: a prompt that may pass the command-line limit goes there instead.
      stdio: [opts.input === undefined ? "ignore" : "pipe", "pipe", "pipe"],
      windowsHide: true,
      ...treeSpawnOptions,
    });
    if ("refused" in started) return resolve({ stdout: "", stderr: "", timedOut: false, code: null, spawnError: started.refused, refused: started.final });
    const { child } = started;
    if (opts.input !== undefined) {
      child.stdin.on("error", () => undefined);
      child.stdin.end(opts.input);
    }
    const timer = setTimeout(() => {
      timedOut = true;
      void killTree(child, 300).finally(() => finish({ code: null }));
    }, opts.timeoutMs ?? 20_000);
    child.stdout?.on("data", (d: Buffer) => (stdout += d.toString()));
    child.stderr?.on("data", (d: Buffer) => (stderr += d.toString()));
    child.once("error", (e) => finish({ code: null, spawnError: e.message }));
    child.once("close", (code) => finish({ code }));
  });
}

/** One entry of `claude agents --json`. */
export interface AgentEntry {
  pid: number;
  sessionId: string;
  /** The short id of a background session (what `claude stop` takes). */
  id?: string;
  cwd?: string;
  kind?: string;
  name?: string;
  status?: string;
  /** `working`, `blocked` (waiting for a human: a permission, a question) or `done`. */
  state?: string;
  waitingFor?: string;
}

/** `claude agents --json` for one profile. Throws when the command fails, so a failed read is never cached as "nothing is running". */
export async function listAgents(
  cmd: ClaudeCommand,
  configDir: string | null,
  opts: { all?: boolean; timeoutMs?: number } = {},
): Promise<AgentEntry[]> {
  const r = await runClaude(cmd, ["agents", "--json", ...(opts.all ? ["--all"] : [])], {
    env: profileEnv(configDir),
    timeoutMs: opts.timeoutMs ?? 15_000,
  });
  if (r.spawnError) throw new Error(`claude could not be started: ${r.spawnError}`);
  if (r.timedOut) throw new Error("claude agents --json timed out");
  if (r.code !== 0) throw new Error(`claude agents --json exited ${r.code}: ${r.stderr.trim().slice(0, 200)}`);
  const parsed: unknown = JSON.parse(r.stdout.trim() || "[]");
  if (!Array.isArray(parsed)) throw new Error("claude agents --json did not return a list");
  return parsed.filter((e): e is AgentEntry => typeof e?.sessionId === "string");
}

export function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

/**
 * `claude agents --json` writes a `status` (busy, idle, waiting) and, for background sessions, a `state`
 * (working, blocked, done). A session that is `blocked` is waiting for a human even though its status
 * reads idle: measured on 2.1.335, a foreground Bash call that needed approval showed `idle`/`blocked`.
 */
export function toReport(e: AgentEntry): ListingReport {
  const waiting = e.status === "waiting" || e.state === "blocked";
  const state = e.status === "busy" && !waiting ? "busy" : waiting ? "waiting" : "idle";
  const waitingFor = e.waitingFor ?? (e.state === "blocked" ? "blocked" : undefined);
  return { state, ...(e.pid > 0 ? { pid: e.pid } : {}), ...(waiting && waitingFor ? { waitingFor } : {}) };
}

/** What `claude --bg ...` prints: `backgrounded · <short id>`, or a `note:` that it started a copy. */
export function parseBackgrounded(stdout: string): { shortId?: string; copyOf?: string; copyId?: string } {
  const copy = /note: session (\S+) is already running[^\n]*started a copy as (\S+)/i.exec(stdout);
  if (copy) return { copyOf: copy[1], copyId: copy[2].replace(/[.,;]+$/, "") };
  const m = /backgrounded\s*[·.\-]\s*(\S+)/i.exec(stdout);
  return { shortId: m?.[1] };
}
