import { type ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { WebSocket } from "ws";
import { killTree, treeSpawnOptions } from "../process-tree.js";
import { fitsCommandLine, spawnDirect } from "../cloud/exec.js";
import { CODEX_CLOUD_NO_FOLLOWUP } from "../cloud/codex-cloud.js";
import { hubSessionEnv, vendorEnv } from "./provider-env.js";
import type { SessionRecord } from "../session-db.js";
import type { ChannelOp, ChannelOutcome, ChannelRequest, ControlRequest, ListingReport, ListingStatus, Op, ProviderChannels, TurnEnd } from "../wake.js";
import { askModeRefusal, isHubStarted, resumePosture, unrecordedPostureNotice } from "./resume-posture.js";
import { codexAgentHubNames } from "../profile-mcp.js";
import { redactSecrets, redactedTail } from "../redact.js";

/**
 * Codex channels of the communication contract (comms-contract.md 2.2, WP4).
 *
 * Results of the two tests the contract left UNVERIFIED, run against codex-cli 0.165.0 with a real
 * app-server on a sandbox CODEX_HOME (see test/codex-channel.test.mjs, which asserts them):
 *
 * - `codex queue --thread <id> --message <text>` against an idle, loaded thread DOES start a turn. It
 *   is not immediate (the app-server picks the queue up on its own timer, measured ~9 s), and it
 *   exits 0 whether or not any app-server holds the thread (a message queued for a thread nobody
 *   holds is never run: no turn, no `thread/queue/changed`, verified). It has no `--resume` flag in
 *   this version, so a thread that is not loaded is resumed with `exec resume`, never with `queue`.
 * - the app-server's `turn/start` on an idle loaded thread starts the turn at once, and `turn/steer`
 *   (with the active turn id) puts the text into the running turn: it reaches the model as the next
 *   request of that same turn.
 *
 * So: wake = `turn/start` on a thread the app-server shows idle and loaded; deliver (running) =
 * `turn/steer`, else `codex queue` behind the turn, used only for a thread shown loaded and believed
 * only once the app-server has taken the message up; resume (stopped, or not loaded) =
 * `codex exec resume <id> -` with the envelope on stdin, under the ladder's claim. Nothing is sent to
 * a thread that cannot be shown loaded, and a failed or unknown turn/start is never retried through
 * `codex queue`. The Stop hook (hooks/codex/hook.mjs) is the inbox drain for everything the live
 * channels cannot carry.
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
  /** The app-server websocket that holds a session's thread. Default: the endpoint the hook registered, or AGENT_HUB_CODEX_APP_SERVER when the session registered no pid. */
  appServerUrl?: (session: SessionRecord) => string | undefined;
  /** Environment variable holding the bearer token for the app-server websocket, if it wants one. */
  appServerTokenEnv?: string;
  /** How long `exec resume` has to show a turn starting before the outcome is reported ambiguous. */
  resumeStartTimeoutMs?: number;
  /** How long one app-server request may take. */
  requestTimeoutMs?: number;
  /** How long a `codex queue` has to be taken up by the app-server before it is reported ambiguous. Default 15 s. */
  queueConfirmMs?: number;
  /** Called with the pid of a resumed `codex exec`, so a caller can own the process (tests stop it). */
  onResumeSpawn?: (pid: number, session: SessionRecord) => void;
}

/**
 * The `env.CODEX_HOME` the hub's config gives this session's provider (`providers.codex-b.env.CODEX_HOME`, a second
 * account), so a thread is resumed in the home it was written in. The thread of a hub-started worker is in the real
 * home: the mirror links its sessions folder there.
 */
function providerCodexHome(session: SessionRecord | undefined): string | undefined {
  return hubSessionEnv(session).CODEX_HOME;
}

function codexEnv(opts: CodexChannelOptions, session?: SessionRecord): NodeJS.ProcessEnv {
  const home = opts.codexHome ?? providerCodexHome(session);
  // Without the daemon's AGENT_HUB_* (audit round 20, R20-3): the thread's MCP servers and hooks see the person's env.
  const env = vendorEnv(process.env);
  return home ? { ...env, CODEX_HOME: home } : env;
}

function appServerUrlOf(opts: CodexChannelOptions, s: SessionRecord): string | undefined {
  const fromOpt = opts.appServerUrl?.(s);
  if (fromOpt) return fromOpt;
  const ep = s.channel_endpoint?.app_server;
  if (typeof ep === "string" && ep) return ep;
  // A session whose hook registered a pid but no address is held by that process (a plain TUI or a hub
  // exec), not by the configured app-server: that server would call it notLoaded and the ladder would
  // resume a thread the live process still writes. Its pid decides liveness instead.
  if (Number(s.channel_endpoint?.pid) > 0 || (s.adapter_pid ?? 0) > 0) return undefined;
  return process.env.AGENT_HUB_CODEX_APP_SERVER || undefined;
}

function threadIdOf(s: SessionRecord): string {
  return s.provider_session_id ?? s.session_id;
}

/** The engine's cancellation signal on a request, when the interface carries one (comms-wp2b adds it). */
const signalOf = (req: object): AbortSignal | undefined => (req as { signal?: AbortSignal }).signal;

/** Run `fn` if `signal` aborts; returns the function that stops listening. */
function onAbort(signal: AbortSignal | undefined, fn: () => void): () => void {
  if (!signal) return () => undefined;
  if (signal.aborted) {
    fn();
    return () => undefined;
  }
  signal.addEventListener("abort", fn, { once: true });
  return () => signal.removeEventListener("abort", fn);
}

/**
 * A Codex session a person started by hand, with nothing the channel can reach: its hook registered
 * it (channel `codex_queue`) without an app-server address. A plain `codex` TUI runs its app-server
 * inside its own process, so there is nothing to `turn/start` into, and `codex queue` for it would
 * report success and run nothing. Such a thread cannot be woken while it is idle; its messages wait
 * for its next turn's Stop hook. Hub-started sessions never look like this: an ACP agent has another
 * channel type, and a session launched attached (`codex --remote`) carries its app-server address.
 */
export function codexCapabilityGap(opts: CodexChannelOptions, s: SessionRecord): string | null {
  if (s.channel_type !== "codex_queue" || appServerUrlOf(opts, s)) return null;
  // The thread runs in a `codex exec resume` the hub started, not a TUI (a TUI's hook registering later records its own pid).
  const execPid = s.channel_endpoint?.exec_pid;
  if (typeof execPid === "number" && execPid === (s.channel_endpoint?.pid ?? s.adapter_pid)) {
    return (
      `the thread is running a turn in a \`codex exec resume\` the hub started (pid ${execPid}), which takes no second message. ` +
      "The message waits and is delivered by the next resume once that turn ends; nothing was dropped"
    );
  }
  return (
    "cannot wake an idle hand-started Codex TUI: its app-server is private to the TUI, so there is nothing to start a turn in. " +
    "The message will be delivered on its next turn (its Stop hook hands it over). To make such a session wakeable, " +
    "start it attached: `codex app-server --listen ws://127.0.0.1:<port>` with AGENT_HUB_CODEX_APP_SERVER set to that address, then `codex --remote ws://127.0.0.1:<port>`"
  );
}

/** The rollout (transcript) file of a thread: the registered path, else found under CODEX_HOME/sessions. */
function findRollout(opts: CodexChannelOptions, s: SessionRecord): string | undefined {
  const registered = s.channel_endpoint?.transcript_path;
  if (typeof registered === "string" && fs.existsSync(registered)) return registered;
  const threadId = threadIdOf(s);
  const walk = (dir: string, depth: number): string | undefined => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return undefined;
    }
    // newest first: year/month/day directories sort by name
    entries.sort((a, b) => (a.name < b.name ? 1 : -1));
    for (const e of entries) {
      if (e.isFile() && e.name.endsWith(".jsonl") && e.name.includes(threadId)) return path.join(dir, e.name);
      if (e.isDirectory() && depth < 4) {
        const hit = walk(path.join(dir, e.name), depth + 1);
        if (hit) return hit;
      }
    }
    return undefined;
  };
  return walk(path.join(codexHomeDir(opts, s), "sessions"), 0);
}

/** The envelope the model saw carries `msg_id=<id>`; match that token, not a prefix of a longer id. */
function msgIdPattern(msgId: string): { needle: string; re: RegExp } {
  const needle = `msg_id=${msgId}`;
  return { needle, re: new RegExp(needle.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "(?![\\w-])") };
}

/** Whether the file holds the message's `msg_id` token, reading it in chunks (a rollout can be large). */
async function fileHasMsgId(file: string, msgId: string): Promise<boolean> {
  const { needle, re } = msgIdPattern(msgId);
  const handle = await fs.promises.open(file, "r");
  try {
    const buf = Buffer.alloc(1 << 20);
    let carry = "";
    for (;;) {
      const { bytesRead } = await handle.read(buf, 0, buf.length, null);
      if (bytesRead === 0) return re.test(carry); // end of file: a token ending here is complete
      const text = carry + buf.subarray(0, bytesRead).toString("utf8");
      const m = re.exec(text);
      // A match that ends the chunk may continue in the next one ("m-fou" then "nd"): keep it and read on.
      if (m && m.index + m[0].length < text.length) return true;
      carry = m ? text.slice(m.index) : text.slice(-needle.length);
    }
  } finally {
    await handle.close();
  }
}

// ---------------------------------------------------------------- app-server client

type Pending = { resolve: (v: unknown) => void; reject: (e: Error) => void; timer: NodeJS.Timeout };

/** The app-server answered with a JSON-RPC error: the request was refused, nothing happened. */
export class AppServerRpcError extends Error {}

/**
 * The connection ended or the answer never came after the request was sent. The request may have
 * been carried out, so a caller must not retry it by another route.
 */
export class AppServerLost extends Error {}

export interface AppServerNotification {
  method: string;
  params?: { threadId?: string } & Record<string, unknown>;
}

/** A minimal JSON-RPC client for `codex app-server --listen ws://...`. One connection per use. */
export class CodexAppServer {
  private id = 0;
  private readonly pending = new Map<number, Pending>();
  private readonly listeners = new Set<(n: AppServerNotification) => void>();

  private constructor(
    private readonly ws: WebSocket,
    private readonly timeoutMs: number,
  ) {
    ws.on("message", (data) => {
      let msg: { id?: number; result?: unknown; error?: { message?: string }; method?: string; params?: AppServerNotification["params"] };
      try {
        msg = JSON.parse(String(data));
      } catch {
        return;
      }
      if (msg.method && msg.id === undefined) {
        for (const l of this.listeners) l({ method: msg.method, params: msg.params });
        return;
      }
      if (msg.id === undefined || msg.method) return; // a server request: not ours
      const p = this.pending.get(msg.id);
      if (!p) return;
      this.pending.delete(msg.id);
      clearTimeout(p.timer);
      if (msg.error) p.reject(new AppServerRpcError(msg.error.message ?? "app-server error"));
      else p.resolve(msg.result);
    });
    ws.on("close", () => this.failAll(new AppServerLost("app-server connection closed")));
    ws.on("error", (e) => this.failAll(new AppServerLost(e.message)));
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
    try {
      await client.request("initialize", {
        clientInfo: { name: "mcp-agent-hub", version: "1" },
        capabilities: { experimentalApi: true },
      });
    } catch (e) {
      client.close();
      throw e;
    }
    ws.send(JSON.stringify({ method: "initialized" }));
    return client;
  }

  /** Be told of every notification on this connection until the returned function is called. */
  onNotification(fn: (n: AppServerNotification) => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  request<T = Record<string, unknown>>(method: string, params: Record<string, unknown>): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const id = ++this.id;
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new AppServerLost(`${method} timed out`));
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

/**
 * Turn what went wrong with a request into a channel outcome. A refusal (the app-server answered
 * with an error) or a failure before anything was sent changes nothing, so it is not ambiguous. A
 * timeout or a close after the request went out may have been carried out: ambiguous, and the
 * caller must not try another route for the same message.
 */
function failed(what: string, e: unknown, sent: boolean): ChannelOutcome {
  const m = e instanceof Error ? e.message : String(e);
  if (e instanceof AppServerLost && sent) return { ok: false, ambiguous: true, detail: `${what} outcome unknown: ${m}` };
  return { ok: false, detail: `${what} failed: ${m}` };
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

function runCodex(opts: CodexChannelOptions, session: SessionRecord | undefined, args: string[], timeoutMs: number, stdin?: string, signal?: AbortSignal): Promise<RunResult> {
  const launch = opts.launch ?? resolveCodexLaunch();
  return new Promise((resolve) => {
    const started = spawnDirect(launch.command, [...launch.args, ...args], { env: codexEnv(opts, session), stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
    if ("refused" in started) return resolve({ code: null, stdout: "", stderr: started.refused, timedOut: false });
    const { child } = started;
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill();
    }, timeoutMs);
    const off = onAbort(signal, () => {
      timedOut = true; // cancelled: the call may have gone through, so the caller treats it as ambiguous
      child.kill();
    });
    child.on("error", (e) => {
      clearTimeout(timer);
      off();
      resolve({ code: null, stdout, stderr: stderr + String(e), timedOut });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      off();
      resolve({ code, stdout, stderr, timedOut });
    });
    child.stdin.on("error", () => undefined);
    child.stdin.end(stdin ?? "");
  });
}

/** Let a started process outlive the call that started it without keeping this process alive for it. */
export function detach(child: ChildProcess): void {
  child.unref();
  for (const s of [child.stdin, child.stdout, child.stderr]) (s as unknown as { unref?: () => void } | null)?.unref?.();
}

/**
 * `codex queue` for a thread that an app-server holds. The CLI exits 0 whether or not anything
 * holds the thread (a message queued for a thread nobody holds is never run), so it is used only
 * when `readThreadState` says the thread is loaded, and it is not believed until the app-server
 * shows the message taken up: a new turn appears on the thread (a queued message runs as its own
 * turn). A connection of ours is not subscribed to the thread and so receives no notifications for
 * it, so the turn list is read instead, a few times a second for at most `queueConfirmMs` (15 s).
 * Without a new turn in that time it is ambiguous: a turn still running may take the message later.
 */
export async function codexQueue(opts: CodexChannelOptions, session: SessionRecord, text: string, signal?: AbortSignal): Promise<ChannelOutcome> {
  const url = appServerUrlOf(opts, session);
  const threadId = threadIdOf(session);
  // `codex queue` takes the message only as `--message <TEXT>` (codex-cli 0.165.0 `codex queue --help`: no stdin or file
  // form), so a message over the command-line limit cannot go this way (audit round 10). Said before anything is started;
  // the message stays queued for the thread's Stop hook or, once stopped, `exec resume`, which reads it from stdin.
  if (!url) {
    return {
      ok: false,
      detail: codexCapabilityGap(opts, session) ?? "no app-server address for this thread, so it cannot be shown to be loaded; codex queue would be lost if nothing holds it",
    };
  }
  const launch = opts.launch ?? resolveCodexLaunch();
  if (!fitsCommandLine(launch.command, [...launch.args, "queue", "--thread", threadId, "--message", text])) {
    return {
      ok: false,
      detail: `the message is ${text.length} characters, too long for the command line \`codex queue --message\` needs; it waits for the thread's turn end (Stop hook) or a resume, which take it on stdin`,
    };
  }
  let client: CodexAppServer;
  try {
    const token = opts.appServerTokenEnv ? process.env[opts.appServerTokenEnv] : undefined;
    client = await CodexAppServer.connect(url, token, opts.requestTimeoutMs ?? 10_000);
  } catch (e) {
    return failed("connecting to the app-server", e, false);
  }
  try {
    let state: CodexThreadState;
    try {
      state = await readThreadState(client, threadId);
    } catch (e) {
      return failed("reading the thread state", e, false);
    }
    if (state.status === "notLoaded") {
      return { ok: false, detail: "the thread is not loaded by its app-server, so codex queue would be lost; a stopped thread is resumed with exec resume" };
    }
    const latestTurn = async () => (await client.request<{ data?: { id: string }[] }>("thread/turns/list", { threadId, limit: 1 })).data?.[0]?.id;
    let baseline: string | undefined;
    try {
      baseline = await latestTurn();
    } catch (e) {
      return failed("reading the thread's turns", e, false);
    }
    const offAbort = onAbort(signal, () => client.close());
    const r = await runCodex(opts, session, ["queue", "--thread", threadId, "--message", text], 30_000, undefined, signal).finally(offAbort);
    if (r.code !== 0) {
      return { ok: false, detail: `codex queue exited ${r.code}: ${redactSecrets((r.stderr || r.stdout).trim()).slice(0, 200)}`, ambiguous: r.timedOut };
    }
    const wait = opts.queueConfirmMs ?? 15_000;
    const deadline = Date.now() + wait;
    while (Date.now() < deadline && !signal?.aborted) {
      await new Promise((resolve) => setTimeout(resolve, 250));
      try {
        const now = await latestTurn();
        if (now !== undefined && now !== baseline) {
          return { ok: true, mode: "queue", detail: `codex queue; a new turn started on the thread (${r.stdout.trim().slice(0, 120)})` };
        }
      } catch {
        // Keep looking until the deadline: a lost connection here does not undo the queue.
      }
    }
    return {
      ok: false,
      ambiguous: true,
      detail: `codex queue accepted the message but no new turn started within ${wait} ms; it may still run`,
    };
  } finally {
    client.close();
  }
}

/**
 * The flags that give a resumed Codex thread the permission posture its hub gave it. Under `auto` the hub approves every
 * request the ACP worker makes, sandbox escalations included; `codex exec resume --help` (0.165.0) offers one flag for
 * that and no `--sandbox` or approval switch: "--dangerously-bypass-approvals-and-sandbox  Skip all confirmation prompts
 * and execute commands without sandboxing". `auto` with a tool allowlist ran in Codex's `read-only` mode live (the hub
 * switches an allowlisted worker into it, src/agent-run.ts gateTools), so its resume is pinned to the read-only sandbox with
 * `-c sandbox_mode="read-only"` (the one override `exec resume` takes), whatever the user's config.toml says. `deny` is
 * pinned the same way: under deny the hub refused every request, and a config.toml with `danger-full-access` would
 * otherwise run the resumed turn's commands unsandboxed. Only a session a person started by hand keeps Codex's own config; a hub-started one with no recorded mode is deny.
 */
export function codexResumePostureArgs(session: SessionRecord): string[] {
  const posture = resumePosture(session);
  return posture === "full" ? ["--dangerously-bypass-approvals-and-sandbox"] : posture === "restricted" || posture === "deny" ? ["-c", 'sandbox_mode="read-only"'] : [];
}

/**
 * `-c` turning off every agent-hub entry of the Codex home's config.toml, for a thread the hub started (audit round 19,
 * R19-1). The live worker ran on a copy of the home without those entries (profile-mcp.ts codexHomeMirror), so it never
 * had a second, top-level hub; a resume under the approve-everything flag would otherwise start one and have its calls
 * approved. `codex exec` is a single process, so the override reaches every thread it opens, unlike codex-acp's own
 * title thread that made the live worker need the copy. A nested table merges into config.toml (checked with
 * `codex -c 'mcp_servers={"agent-hub"={enabled=false}}' mcp list` on 0.165.0: the entry is listed disabled, the others
 * unchanged). A session a person started by hand keeps its profile as it is. No config.toml means no entry; one that is
 * there but cannot be read or parsed throws, and the resume is refused and retried rather than run unfiltered.
 */
export function codexResumeHubOffArgs(session: SessionRecord, codexHome: string): string[] {
  if (!isHubStarted(session)) return [];
  const file = path.join(codexHome, "config.toml");
  let toml: string;
  try {
    toml = fs.readFileSync(file, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw new Error(`${file} could not be read (${(e as NodeJS.ErrnoException).code ?? (e as Error).message})`);
  }
  let names: string[];
  try {
    names = codexAgentHubNames(toml);
  } catch (e) {
    throw new Error(`${file} could not be parsed (${e instanceof Error ? e.message : String(e)})`);
  }
  if (names.length === 0) return [];
  const key = (k: string) => (/^[A-Za-z0-9_-]+$/.test(k) ? k : JSON.stringify(k));
  return ["-c", `mcp_servers={${names.map((n) => `${key(n)}={enabled=false}`).join(",")}}`];
}

/** A completed item that Codex declined or cancelled because nobody could approve it, in Codex's own words. */
function codexDenial(item: { type?: string; status?: string; error?: { message?: string } | null; server?: string; tool?: string; command?: string } | undefined): string | undefined {
  if (!item || (item.status !== "failed" && item.status !== "declined")) return undefined;
  const why = item.error?.message ?? item.status;
  if (item.status !== "declined" && !/cancel|denied|declin|reject|approv|permission/i.test(why)) return undefined;
  const what = item.type === "mcp_tool_call" ? `${item.server ?? "?"}/${item.tool ?? "?"}` : (item.command ?? item.type ?? "an action");
  return `${what}: ${why}`;
}

/**
 * `codex exec [resume <id>] -`, prompt on stdin, left running after it has shown a turn starting.
 * Reports the pid and thread id of the process it started, so the engine can write them back (a
 * resumed thread whose row still carries the old, dead pid would be resumed a second time).
 * Ambiguous when it neither failed nor showed a turn in time: it may have started. The process is
 * killed then (and when it started a different thread), so nothing is left running that nothing
 * tracks; the transcript keeps whatever it had done.
 */
function codexExec(opts: CodexChannelOptions, session: SessionRecord, prompt: string, resumeId?: string, signal?: AbortSignal): Promise<ChannelOutcome> {
  // An `ask` agent's requests go to agent_permission; `codex exec` never prompts, so a resume could only deny them.
  if (resumeId && resumePosture(session) === "ask") return Promise.resolve(askModeRefusal(session, "codex exec"));
  const launch = opts.launch ?? resolveCodexLaunch();
  let hubOff: string[] = [];
  if (resumeId) {
    try {
      hubOff = codexResumeHubOffArgs(session, codexHomeDir(opts, session));
    } catch (e) {
      // Never resumed with an unknown set of servers: its agent-hub could start, and under auto its calls be approved.
      return Promise.resolve({ ok: false, detail: `codex exec resume ${resumeId} not started: its config could not be read to leave the agent-hub out (${e instanceof Error ? e.message : String(e)}); nothing was started` });
    }
  }
  const args = resumeId
    ? ["exec", "resume", "--json", "--skip-git-repo-check", ...codexResumePostureArgs(session), ...hubOff, resumeId, "-"]
    : ["exec", "--json", "--skip-git-repo-check", "-"];
  const what = resumeId ? `codex exec resume ${resumeId}` : "codex exec";
  const waitMs = opts.resumeStartTimeoutMs ?? 60_000;
  // A hub-started thread with no recorded posture resumes read-only, and the sender is told why (audit round 19, R19-2).
  const postureNotice = resumeId ? unrecordedPostureNotice(session, `Codex's read-only sandbox, -c sandbox_mode="read-only"`) : undefined;
  return new Promise((resolve) => {
    const started = spawnDirect(launch.command, [...launch.args, ...args], {
      env: codexEnv(opts, session),
      cwd: session.cwd && fs.existsSync(session.cwd) ? session.cwd : undefined,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
      ...treeSpawnOptions,
    });
    // A final refusal (a .cmd that is not an npm shim) repeats on every try, so the message fails once, with one notice.
    if ("refused" in started) return resolve({ ok: false, ...(started.final ? { permanent: true } : {}), detail: `${what} could not be started (${started.refused}); nothing was started` });
    const { child } = started;
    let settled = false;
    let buf = "";
    let startedThread: string | undefined;
    let stderr = "";
    // The resumed process has no agent-hub tools, so the turn's last agent message is handed back as the reply.
    let lastText: string | null = null;
    // `codex exec` cannot ask anyone: a call it would have asked about is declined or cancelled, and the item says so.
    const denied: string[] = [];
    let failure: string | undefined;
    let endReply: (t: TurnEnd | null) => void = () => undefined;
    const reply = new Promise<TurnEnd | null>((r) => (endReply = r));
    // `closed`: the process ended before `turn.completed` or `turn.failed`, so the turn's end was never reported.
    const finishReply = (closed?: { code: number | null }) => {
      // stderr is redacted before it is cut, so a cut inside a token cannot leave the rest of it readable (R19-5).
      const tail = closed ? redactedTail(stderr, 300) : "";
      const note = closed ? `codex exited${closed.code === null ? "" : ` ${closed.code}`} without reporting the turn's end${tail ? `; stderr: ${tail}` : ""}` : failure;
      endReply({ text: lastText, ...(closed ? { ended: false } : {}), ...(denied.length ? { denied } : {}), ...(note ? { note } : {}), ...(postureNotice ? { notice: postureNotice } : {}) });
    };
    const done = (o: ChannelOutcome) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      offAbort();
      if (o.ok) detach(child);
      // An outcome that is not a success must not leave the process running unowned.
      else void killTree(child, 500);
      resolve(o);
    };
    const timer = setTimeout(() => done({ ok: false, ambiguous: true, detail: `${what} showed no turn within ${waitMs} ms; killed pid ${child.pid}` }), waitMs);
    const offAbort = onAbort(signal, () => done({ ok: false, ambiguous: true, detail: `${what} was cancelled; killed pid ${child.pid}` }));
    child.stdout.on("data", (d) => {
      buf += d;
      let nl: number;
      while ((nl = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line.startsWith("{")) continue;
        try {
          const ev = JSON.parse(line) as {
            type?: string;
            thread_id?: string;
            message?: string;
            error?: { message?: string };
            item?: { type?: string; text?: string; status?: string; error?: { message?: string } | null; server?: string; tool?: string; command?: string };
          };
          if (ev.type === "thread.started") startedThread = ev.thread_id;
          if (ev.type === "item.completed" && (ev.item?.type === "agent_message" || ev.item?.type === "assistant_message") && ev.item.text) lastText = ev.item.text;
          const refusal = ev.type === "item.completed" ? codexDenial(ev.item) : undefined;
          if (refusal) denied.push(refusal);
          if (ev.type === "turn.completed") finishReply();
          if (ev.type === "turn.failed" || ev.type === "error") {
            failure = ev.error?.message ?? ev.message;
            lastText = null;
            finishReply();
          }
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
              ...(resumeId ? { reply } : {}),
              session: {
                pid: child.pid,
                provider_session_id: thread,
                channel_type: "codex_queue",
                // exec_pid: the thread runs in an exec the hub started, not a TUI; reply_relay: its reply is handed back.
                channel_endpoint: { thread_id: thread, pid: child.pid, exec_pid: child.pid, ...(resumeId ? { reply_relay: true } : {}) },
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
    child.on("close", (code) => (finishReply({ code }), done({ ok: false, detail: `${what} exited ${code} before a turn started: ${redactedTail(stderr, 300)}` })));
    child.stdin.on("error", () => undefined);
    child.stdin.end(prompt);
    if (child.pid) opts.onResumeSpawn?.(child.pid, session);
  });
}

export const codexExecResume = (opts: CodexChannelOptions, session: SessionRecord, envelope: string, signal?: AbortSignal) =>
  codexExec(opts, session, envelope, threadIdOf(session), signal);
export const codexExecStart = (opts: CodexChannelOptions, session: SessionRecord, prompt: string, signal?: AbortSignal) =>
  codexExec(opts, session, prompt, undefined, signal);

/** Where Codex reads its config: the sandbox home when one is set, else the session's provider's, else the caller's own. */
function codexHomeDir(opts: CodexChannelOptions, session?: SessionRecord): string {
  return opts.codexHome ?? providerCodexHome(session) ?? process.env.CODEX_HOME ?? path.join(os.homedir(), ".codex");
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

/**
 * `ProviderChannels` plus the optional `confirm` of the ambiguous-delivery contract (comms-wp2b,
 * PR #36): evidence that a message whose delivery was ambiguous reached the session. It is declared
 * here so this module builds before and after that interface lands; the signature is the same.
 */
export type CodexChannels = ProviderChannels & {
  confirm: (session: SessionRecord, message: { msg_id: string; body: string }) => Promise<boolean>;
};

/**
 * Did this message reach the thread? True when the thread's transcript holds its `msg_id` (the
 * envelope the model saw carries `msg_id=<id>`). The rollout file is read first (the path the hook
 * registered, else CODEX_HOME/sessions); a thread an app-server holds can also answer from its turn
 * list. False when there is no evidence, which is not proof it did not arrive.
 */
export async function codexConfirm(opts: CodexChannelOptions, session: SessionRecord, message: { msg_id: string }): Promise<boolean> {
  const rollout = findRollout(opts, session);
  if (rollout && (await fileHasMsgId(rollout, message.msg_id))) return true;
  const url = appServerUrlOf(opts, session);
  if (!url) return false;
  const threadId = threadIdOf(session);
  return withAppServer(url, opts, async (c) => {
    const turns = await c.request<{ data?: unknown[] }>("thread/turns/list", { threadId, limit: 20, itemsView: "full" });
    return msgIdPattern(message.msg_id).re.test(JSON.stringify(turns.data ?? []));
  }).catch(() => false);
}

export function createCodexChannels(opts: CodexChannelOptions = {}): CodexChannels {
  const text = (req: ChannelRequest) => req.envelope;

  /**
   * Connect, read the thread, and run `fn` only when the thread is in one of the `wanted` states.
   * Anything else is a plain refusal with the reason: nothing was sent, so nothing is ambiguous and
   * no other route is tried from here (an unloaded thread is the ladder's `resume`, under its claim).
   */
  async function onThread(
    what: string,
    session: SessionRecord,
    wanted: ListingStatus[],
    fn: (c: CodexAppServer, state: CodexThreadState, threadId: string) => Promise<ChannelOutcome>,
    signal?: AbortSignal,
  ): Promise<ChannelOutcome> {
    const url = appServerUrlOf(opts, session);
    if (!url) {
      return { ok: false, detail: codexCapabilityGap(opts, session) ?? `no app-server address for this thread, so ${what} cannot tell whether it is loaded; nothing was sent` };
    }
    const threadId = threadIdOf(session);
    let client: CodexAppServer;
    try {
      const token = opts.appServerTokenEnv ? process.env[opts.appServerTokenEnv] : undefined;
      client = await CodexAppServer.connect(url, token, opts.requestTimeoutMs ?? 10_000);
    } catch (e) {
      return failed("connecting to the app-server", e, false);
    }
    const offAbort = onAbort(signal, () => client.close());
    try {
      let state: CodexThreadState;
      try {
        state = await readThreadState(client, threadId);
      } catch (e) {
        return failed("reading the thread state", e, false);
      }
      if (!wanted.includes(state.status)) {
        return {
          ok: false,
          detail:
            state.status === "notLoaded"
              ? `the thread is not loaded by its app-server; ${what} does not apply, and a stopped thread is resumed with exec resume`
              : `the thread is ${state.status}, not ${wanted.join(" or ")}; ${what} does not apply`,
        };
      }
      return await fn(client, state, threadId);
    } finally {
      offAbort();
      client.close();
    }
  }

  // An idle, loaded thread: turn/start starts the turn at once. A refusal (thread not found) is a
  // refusal; a timeout or close after the request went out is ambiguous. Neither falls back to
  // `codex queue`, which would report success for a thread nobody holds or start a second turn.
  const wake: ChannelOp = {
    supported: true,
    mechanism: "app-server turn/start",
    verified: "confirmed",
    run: (req) =>
      onThread("turn/start", req.session, ["idle"], async (c, _state, threadId) => {
        try {
          await c.request("turn/start", { threadId, input: [{ type: "text", text: text(req) }] });
          return { ok: true, detail: "turn/start on the thread's app-server", mode: "queue" };
        } catch (e) {
          return failed("turn/start", e, true);
        }
      }, signalOf(req)),
  };

  // Splice into the running turn. A steer that was refused falls back to `deliver`; one whose
  // outcome is unknown does not (the ladder keeps it from being queued as well).
  const steer: ChannelOp = {
    supported: true,
    mechanism: "app-server turn/steer",
    verified: "confirmed",
    run: (req) =>
      onThread("turn/steer", req.session, ["busy"], async (c, state, threadId) => {
        if (!state.activeTurnId) return { ok: false, detail: "no turn in progress to steer" };
        try {
          await c.request("turn/steer", { threadId, expectedTurnId: state.activeTurnId, input: [{ type: "text", text: text(req) }] });
          return { ok: true, detail: "turn/steer into the running turn", mode: "steer" };
        } catch (e) {
          return failed("turn/steer", e, true);
        }
      }, signalOf(req)),
  };

  // Queue behind the running turn: only for a thread shown to be loaded, and believed only once the
  // app-server has taken the message up (see codexQueue).
  const deliver: ChannelOp = {
    supported: true,
    mechanism: "codex queue (thread shown loaded; confirmed by the app-server)",
    verified: "confirmed",
    run: (req) => codexQueue(opts, req.session, text(req), signalOf(req)),
  };

  const resume: ChannelOp = {
    supported: true,
    mechanism: "codex exec resume <id> -",
    relaysReply: true,
    verified: "confirmed",
    run: (req) => codexExecResume(opts, req.session, text(req), signalOf(req)),
  };

  const start: ChannelOp = {
    supported: true,
    mechanism: "codex exec -",
    verified: "confirmed",
    run: (req) => codexExecStart(opts, req.session, text(req), signalOf(req)),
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
        return failed("turn/interrupt", e, true);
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
    confirm: (session, message) => codexConfirm(opts, session, message),
    ops: {
      start,
      wake,
      steer,
      deliver,
      resume,
      cloud_push: { supported: false, fallback: "none", reason: CODEX_CLOUD_NO_FOLLOWUP },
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
