import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { WebSocket } from "ws";
import type { SessionRecord } from "../session-db.js";
import type { ChannelOp, ChannelOutcome, ChannelRequest, ControlRequest, ListingReport, ListingStatus, Op, ProviderChannels } from "../wake.js";

/**
 * Codex channels of the communication contract (comms-contract.md 2.2, WP4).
 *
 * Results of the two tests the contract left UNVERIFIED, run against codex-cli 0.165.0 with a real
 * app-server on a sandbox CODEX_HOME (see test/codex-channel.test.mjs, which asserts them):
 *
 * - `codex queue --thread <id> --message <text>` against an idle, loaded thread DOES start a turn. It
 *   is not immediate (the app-server picks the queue up on its own timer, measured ~9 s), and it
 *   reports success whether or not any app-server holds the thread. It has no `--resume` flag in
 *   this version, so a thread that is not loaded is resumed with `exec resume`, never with `queue`.
 * - the app-server's `turn/start` on an idle loaded thread starts the turn at once, and `turn/steer`
 *   (with the active turn id) puts the text into the running turn: it reaches the model as the next
 *   request of that same turn.
 *
 * So: wake = `turn/start` when this thread's app-server is known, else `codex queue`; deliver
 * (running) = `turn/steer`, else `codex queue` (it runs behind the turn); resume (stopped) =
 * `codex exec resume <id> -` with the envelope on stdin. The Stop hook (hooks/codex/hook.mjs) is the
 * inbox drain for everything the live channels cannot carry.
 */

export interface CodexLaunch {
  command: string;
  /** Arguments that come before the subcommand (the script path, when node runs a JS shim). */
  args: string[];
}

/**
 * How to run `codex` without a shell. On Windows `codex` is an npm `.cmd` shim, and a message
 * with newlines cannot go through cmd.exe, so the shim is resolved to the `node codex.js` it runs.
 * `AGENT_HUB_CODEX_BIN` overrides the lookup.
 */
export function resolveCodexLaunch(env: NodeJS.ProcessEnv = process.env): CodexLaunch {
  if (env.AGENT_HUB_CODEX_BIN) return { command: env.AGENT_HUB_CODEX_BIN, args: [] };
  if (process.platform !== "win32") return { command: "codex", args: [] };
  const dirs = (env.PATH ?? env.Path ?? "").split(path.delimiter).filter(Boolean);
  for (const dir of dirs) {
    const exe = path.join(dir, "codex.exe");
    if (fs.existsSync(exe)) return { command: exe, args: [] };
    if (fs.existsSync(path.join(dir, "codex.cmd"))) {
      const js = path.join(dir, "node_modules", "@openai", "codex", "bin", "codex.js");
      if (fs.existsSync(js)) return { command: process.execPath, args: [js] };
    }
  }
  return { command: "codex", args: [] };
}

export interface CodexChannelOptions {
  /** Passed to every `codex` call as CODEX_HOME; unset means the caller's own. Tests use a sandbox. */
  codexHome?: string;
  launch?: CodexLaunch;
  /** The app-server websocket that holds a session's thread. Default: the endpoint the hook registered, or AGENT_HUB_CODEX_APP_SERVER. */
  appServerUrl?: (session: SessionRecord) => string | undefined;
  /** Environment variable holding the bearer token for the app-server websocket, if it wants one. */
  appServerTokenEnv?: string;
  /** How long `exec resume` has to show a turn starting before the outcome is reported ambiguous. */
  resumeStartTimeoutMs?: number;
  /** How long one app-server request may take. */
  requestTimeoutMs?: number;
  /** Called with the pid of a resumed `codex exec`, so a caller can own the process (tests stop it). */
  onResumeSpawn?: (pid: number, session: SessionRecord) => void;
}

function codexEnv(opts: CodexChannelOptions): NodeJS.ProcessEnv {
  return opts.codexHome ? { ...process.env, CODEX_HOME: opts.codexHome } : { ...process.env };
}

function appServerUrlOf(opts: CodexChannelOptions, s: SessionRecord): string | undefined {
  const fromOpt = opts.appServerUrl?.(s);
  if (fromOpt) return fromOpt;
  const ep = s.channel_endpoint?.app_server;
  if (typeof ep === "string" && ep) return ep;
  return process.env.AGENT_HUB_CODEX_APP_SERVER || undefined;
}

function threadIdOf(s: SessionRecord): string {
  return s.provider_session_id ?? s.session_id;
}

// ---------------------------------------------------------------- app-server client

type Pending = { resolve: (v: unknown) => void; reject: (e: Error) => void; timer: NodeJS.Timeout };

/** A minimal JSON-RPC client for `codex app-server --listen ws://...`. One connection per use. */
export class CodexAppServer {
  private id = 0;
  private readonly pending = new Map<number, Pending>();

  private constructor(
    private readonly ws: WebSocket,
    private readonly timeoutMs: number,
  ) {
    ws.on("message", (data) => {
      let msg: { id?: number; result?: unknown; error?: { message?: string }; method?: string };
      try {
        msg = JSON.parse(String(data));
      } catch {
        return;
      }
      if (msg.id === undefined || msg.method) return; // a notification or a server request: not ours
      const p = this.pending.get(msg.id);
      if (!p) return;
      this.pending.delete(msg.id);
      clearTimeout(p.timer);
      if (msg.error) p.reject(new Error(msg.error.message ?? "app-server error"));
      else p.resolve(msg.result);
    });
    ws.on("close", () => this.failAll(new Error("app-server connection closed")));
    ws.on("error", (e) => this.failAll(e));
  }

  static async connect(url: string, token?: string, timeoutMs = 10_000): Promise<CodexAppServer> {
    const ws = new WebSocket(url, token ? { headers: { authorization: `Bearer ${token}` } } : undefined);
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        ws.terminate();
        reject(new Error(`connecting to ${url} timed out`));
      }, timeoutMs);
      ws.once("open", () => {
        clearTimeout(timer);
        resolve();
      });
      ws.once("error", (e) => {
        clearTimeout(timer);
        reject(e);
      });
    });
    const client = new CodexAppServer(ws, timeoutMs);
    await client.request("initialize", {
      clientInfo: { name: "mcp-agent-hub", version: "1" },
      capabilities: { experimentalApi: true },
    });
    ws.send(JSON.stringify({ method: "initialized" }));
    return client;
  }

  request<T = Record<string, unknown>>(method: string, params: Record<string, unknown>): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const id = ++this.id;
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`${method} timed out`));
      }, this.timeoutMs);
      this.pending.set(id, { resolve: resolve as (v: unknown) => void, reject, timer });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  private failAll(e: Error): void {
    for (const [id, p] of this.pending) {
      clearTimeout(p.timer);
      p.reject(e);
      this.pending.delete(id);
    }
  }

  close(): void {
    this.ws.close();
  }
}

async function withAppServer<T>(url: string, opts: CodexChannelOptions, fn: (c: CodexAppServer) => Promise<T>): Promise<T> {
  const token = opts.appServerTokenEnv ? process.env[opts.appServerTokenEnv] : undefined;
  const client = await CodexAppServer.connect(url, token, opts.requestTimeoutMs ?? 10_000);
  try {
    return await fn(client);
  } finally {
    client.close();
  }
}

export interface CodexThreadState {
  status: ListingStatus;
  /** The id of the turn in progress, when there is one. */
  activeTurnId?: string;
}

interface ThreadReadResult {
  thread?: { status?: { type?: string; activeFlags?: string[] } };
}

/** What the app-server says about a thread: not loaded, idle, running, or blocked on a person. */
export async function readThreadState(c: CodexAppServer, threadId: string): Promise<CodexThreadState> {
  const loaded = await c.request<{ data?: string[] }>("thread/loaded/list", {});
  if (!loaded.data?.includes(threadId)) return { status: "notLoaded" };
  const read = await c.request<ThreadReadResult>("thread/read", { threadId });
  const st = read.thread?.status;
  if (st?.type === "active") {
    const waiting = (st.activeFlags ?? []).some((f) => f === "waitingOnApproval" || f === "waitingOnUserInput");
    const turns = await c.request<{ data?: { id: string; status: string }[] }>("thread/turns/list", { threadId, limit: 1 });
    const running = turns.data?.find((t) => t.status === "inProgress");
    return { status: waiting ? "waiting" : "busy", activeTurnId: running?.id };
  }
  // systemError (the last turn failed) leaves the thread usable: it takes another turn.
  return { status: st?.type === "notLoaded" ? "notLoaded" : "idle" };
}

// ---------------------------------------------------------------- CLI calls

interface RunResult {
  code: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

function runCodex(opts: CodexChannelOptions, args: string[], timeoutMs: number, stdin?: string): Promise<RunResult> {
  const launch = opts.launch ?? resolveCodexLaunch();
  return new Promise((resolve) => {
    const child = spawn(launch.command, [...launch.args, ...args], { env: codexEnv(opts), stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill();
    }, timeoutMs);
    child.on("error", (e) => {
      clearTimeout(timer);
      resolve({ code: null, stdout, stderr: stderr + String(e), timedOut });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr, timedOut });
    });
    child.stdin.on("error", () => undefined);
    child.stdin.end(stdin ?? "");
  });
}

/** `codex queue`: the message runs when the thread is idle, or behind the turn that is running. */
export async function codexQueue(opts: CodexChannelOptions, threadId: string, text: string): Promise<ChannelOutcome> {
  const r = await runCodex(opts, ["queue", "--thread", threadId, "--message", text], 30_000);
  if (r.code === 0) return { ok: true, detail: r.stdout.trim().slice(0, 160), mode: "queue" };
  return { ok: false, detail: `codex queue exited ${r.code}: ${(r.stderr || r.stdout).trim().slice(0, 200)}`, ambiguous: r.timedOut };
}
/**
 * `codex exec [resume <id>] -`, prompt on stdin, left running after it has shown a turn starting.
 * Reports the pid and thread id of the process it started, so the engine can write them back (a
 * resumed thread whose row still carries the old, dead pid would be resumed a second time).
 * Ambiguous when it neither failed nor showed a turn in time: it may have started.
 */
/** Let a started process outlive the call that started it without keeping this process alive for it. */
export function detach(child: ChildProcess): void {
  child.unref();
  for (const s of [child.stdin, child.stdout, child.stderr]) (s as unknown as { unref?: () => void } | null)?.unref?.();
}

function codexExec(opts: CodexChannelOptions, session: SessionRecord, prompt: string, resumeId?: string): Promise<ChannelOutcome> {
  const launch = opts.launch ?? resolveCodexLaunch();
  const args = resumeId
    ? ["exec", "resume", "--json", "--skip-git-repo-check", resumeId, "-"]
    : ["exec", "--json", "--skip-git-repo-check", "-"];
  const what = resumeId ? `codex exec resume ${resumeId}` : "codex exec";
  const waitMs = opts.resumeStartTimeoutMs ?? 60_000;
  return new Promise((resolve) => {
    const child = spawn(launch.command, [...launch.args, ...args], {
      env: codexEnv(opts),
      cwd: session.cwd && fs.existsSync(session.cwd) ? session.cwd : undefined,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    let settled = false;
    let buf = "";
    let startedThread: string | undefined;
    let stderr = "";
    const done = (o: ChannelOutcome) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (o.ok) detach(child);
      resolve(o);
    };
    const timer = setTimeout(() => done({ ok: false, ambiguous: true, detail: `${what} showed no turn within ${waitMs} ms (pid ${child.pid})` }), waitMs);
    child.stdout.on("data", (d) => {
      buf += d;
      let nl: number;
      while ((nl = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line.startsWith("{")) continue;
        try {
          const ev = JSON.parse(line) as { type?: string; thread_id?: string };
          if (ev.type === "thread.started") startedThread = ev.thread_id;
          if (ev.type !== "turn.started") continue;
          if (resumeId && startedThread && startedThread !== resumeId) {
            // A different thread id means the resume did not continue this thread: do not call it delivered.
            done({ ok: false, ambiguous: true, detail: `${what} started thread ${startedThread} instead (pid ${child.pid})` });
          } else {
            const thread = startedThread ?? resumeId;
            done({
              ok: true,
              mode: "queue",
              detail: `${what} (pid ${child.pid})`,
              session: {
                pid: child.pid,
                provider_session_id: thread,
                channel_type: "codex_queue",
                channel_endpoint: { thread_id: thread, pid: child.pid },
              },
            });
          }
        } catch {
          // not JSON: ignore
        }
      }
    });
    child.stderr.on("data", (d) => (stderr += d));
    child.on("error", (e) => done({ ok: false, detail: `could not start codex: ${e.message}` }));
    child.on("close", (code) => done({ ok: false, detail: `${what} exited ${code} before a turn started: ${stderr.trim().slice(0, 200)}` }));
    child.stdin.on("error", () => undefined);
    child.stdin.end(prompt);
    if (child.pid) opts.onResumeSpawn?.(child.pid, session);
  });
}

export const codexExecResume = (opts: CodexChannelOptions, session: SessionRecord, envelope: string) =>
  codexExec(opts, session, envelope, threadIdOf(session));
export const codexExecStart = (opts: CodexChannelOptions, session: SessionRecord, prompt: string) => codexExec(opts, session, prompt);

/** Where Codex reads its config: the sandbox home when one is set, else the caller's own. */
function codexHomeDir(opts: CodexChannelOptions): string {
  return opts.codexHome ?? process.env.CODEX_HOME ?? path.join(os.homedir(), ".codex");
}

/**
 * Whether this home reports turn ends to the hub: a `notify = [... notify.mjs]` line in config.toml
 * and/or the hook script in hooks.json. Reports what is missing; installing is the installer's job
 * (scripts/sync-cli-configs.mjs), and this never writes a user's config.
 */
export function checkCodexNotify(opts: CodexChannelOptions): ChannelOutcome {
  const home = codexHomeDir(opts);
  const read = (f: string) => {
    try {
      return fs.readFileSync(path.join(home, f), "utf8");
    } catch {
      return "";
    }
  };
  const viaNotify = /^\s*notify\s*=.*notify\.mjs/m.test(read("config.toml"));
  const viaHook = /hook\.mjs\\?["']?\s+Stop/.test(read("hooks.json"));
  const found = [viaNotify ? "notify" : null, viaHook ? "Stop hook" : null].filter(Boolean);
  return found.length
    ? { ok: true, detail: `turn ends are reported by: ${found.join(", ")} (${home})` }
    : { ok: false, detail: `neither notify nor the Stop hook reports to the hub in ${home}; run scripts/sync-cli-configs.mjs --apply` };
}

// ---------------------------------------------------------------- the channels

export function createCodexChannels(opts: CodexChannelOptions = {}): ProviderChannels {
  const text = (req: ChannelRequest) => req.envelope;
  const msg = (e: unknown) => (e instanceof Error ? e.message : String(e));

  const wake: ChannelOp = {
    supported: true,
    mechanism: "app-server turn/start, else codex queue",
    verified: "confirmed",
    run: async (req) => {
      const threadId = threadIdOf(req.session);
      const url = appServerUrlOf(opts, req.session);
      if (url) {
        try {
          await withAppServer(url, opts, (c) => c.request("turn/start", { threadId, input: [{ type: "text", text: text(req) }] }));
          return { ok: true, detail: "turn/start on the thread's app-server", mode: "queue" };
        } catch (e) {
          // The queue is slower (its app-server picks it up on a timer) but needs no connection of ours.
          const q = await codexQueue(opts, threadId, text(req));
          return q.ok ? { ...q, detail: `turn/start failed (${msg(e)}); ${q.detail}` } : q;
        }
      }
      return codexQueue(opts, threadId, text(req));
    },
  };

  // Splice into the running turn. Without an app-server to ask, the engine falls back to `deliver`.
  const steer: ChannelOp = {
    supported: true,
    mechanism: "app-server turn/steer",
    verified: "confirmed",
    run: async (req) => {
      const threadId = threadIdOf(req.session);
      const url = appServerUrlOf(opts, req.session);
      if (!url) return { ok: false, detail: "no app-server is known for this thread, so there is nothing to steer through" };
      try {
        const skipped = await withAppServer(url, opts, async (c) => {
          const state = await readThreadState(c, threadId);
          if (state.status !== "busy" || !state.activeTurnId) return `thread is ${state.status}, no turn to steer`;
          await c.request("turn/steer", { threadId, expectedTurnId: state.activeTurnId, input: [{ type: "text", text: text(req) }] });
          return null;
        });
        return skipped === null ? { ok: true, detail: "turn/steer into the running turn", mode: "steer" } : { ok: false, detail: skipped };
      } catch (e) {
        return { ok: false, detail: `turn/steer failed: ${msg(e)}` };
      }
    },
  };

  // Queue behind the running turn (confirmed: it runs when the turn ends).
  const deliver: ChannelOp = {
    supported: true,
    mechanism: "codex queue",
    verified: "confirmed",
    run: (req) => codexQueue(opts, threadIdOf(req.session), text(req)),
  };

  const resume: ChannelOp = {
    supported: true,
    mechanism: "codex exec resume <id> -",
    verified: "confirmed",
    run: (req) => codexExecResume(opts, req.session, text(req)),
  };

  const start: ChannelOp = {
    supported: true,
    mechanism: "codex exec -",
    verified: "confirmed",
    run: (req) => codexExecStart(opts, req.session, text(req)),
  };

  const stop: Op<ControlRequest> = {
    supported: true,
    mechanism: "app-server turn/interrupt",
    verified: "confirmed",
    run: async ({ session }) => {
      const url = appServerUrlOf(opts, session);
      if (!url) return { ok: false, detail: "no app-server is known for this thread, so there is nothing to interrupt" };
      try {
        const threadId = threadIdOf(session);
        const note = await withAppServer(url, opts, async (c) => {
          const state = await readThreadState(c, threadId);
          if (!state.activeTurnId) return `thread is ${state.status}, no turn to interrupt`;
          await c.request("turn/interrupt", { threadId, turnId: state.activeTurnId });
          return null;
        });
        return { ok: true, detail: note ?? "turn/interrupt sent" };
      } catch (e) {
        return { ok: false, detail: `turn/interrupt failed: ${msg(e)}` };
      }
    },
  };

  const notify: Op<ControlRequest> = {
    supported: true,
    mechanism: "notify program and Stop hook in CODEX_HOME",
    verified: "confirmed",
    run: async () => checkCodexNotify(opts),
  };

  return {
    key: "codex",
    ops: {
      start,
      wake,
      steer,
      deliver,
      resume,
      cloud_push: { supported: false, fallback: "none", reason: "a running Codex cloud task has no documented way to take a message; start a new cloud task instead" },
      stop,
      notify,
    },
    status: async (session): Promise<ListingReport | null> => {
      const url = appServerUrlOf(opts, session);
      if (!url) return null;
      const state = await withAppServer(url, opts, (c) => readThreadState(c, threadIdOf(session)));
      return { state: state.status, ...(state.status === "waiting" ? { waitingFor: "approval or user input" } : {}) };
    },
  };
}
