import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { SessionRecord } from "../session-db.js";
import { killTree, treeSpawnOptions } from "../process-tree.js";
import { detach } from "./codex.js";
import type { ChannelOutcome, ChannelRequest, Op, ProviderChannels } from "../wake.js";

/**
 * Antigravity (`agy`) channels of the communication contract (comms-contract.md 2.3, WP4).
 *
 * What was measured on agy 1.5.22 without a sign-in (`agy acp` `initialize`, in a sandbox home):
 * `loadSession: true` and `sessionCapabilities` resume, load, list, close; there is NO
 * `_meta.steering`, so steering a running turn is unsupported. `agy --help` lists `--resume` as an
 * alias of `--conversation` (the contract said there was none) and `--settings` for inline settings.
 *
 * What agy offers for each ladder step, and what is declared when it offers nothing:
 * - wake (idle): nothing documented for a conversation open in the TUI. Declared unsupported with
 *   fallback `deliver`, which is also unsupported, so the ladder queues the message in the inbox and
 *   the Stop hook (hooks/antigravity/stop.mjs) delivers it at the next turn end, or `resume` runs it
 *   once the conversation has stopped. A hub-spawned `agy acp` session is woken by ACP
 *   `session/prompt`, which is the ACP channel's job, not this module's.
 * - deliver (running): no steer, no queue. Same declared fallback: the inbox and the Stop hook.
 * - resume (stopped): `agy --conversation <id> -p "<envelope>"`, stdin closed, `--output-format
 *   stream-json`. Needs a signed-in agy; without one this module refuses before spawning anything.
 * - cloud_push: `agy --remote-agent --conversation=<id> -p` is UNVERIFIED (needs sign-in), so it is
 *   declared unsupported until a test shows it queues a message.
 *
 * Everything that needs a signed-in agy is UNVERIFIED here: `agy` was not signed in when this was
 * written. The unit tests use a fake `agy`; the live tests are skipped as BLOCKED.
 */

export interface AgyLaunch {
  command: string;
  args: string[];
}

/** `AGENT_HUB_AGY_BIN`, else `%LOCALAPPDATA%\agy\bin\agy.exe` on Windows, else `agy` on PATH. */
export function resolveAgyLaunch(env: NodeJS.ProcessEnv = process.env): AgyLaunch {
  if (env.AGENT_HUB_AGY_BIN) return { command: env.AGENT_HUB_AGY_BIN, args: [] };
  if (process.platform === "win32" && env.LOCALAPPDATA) {
    const exe = path.join(env.LOCALAPPDATA, "agy", "bin", "agy.exe");
    if (fs.existsSync(exe)) return { command: exe, args: [] };
  }
  return { command: "agy", args: [] };
}

export interface AntigravityChannelOptions {
  launch?: AgyLaunch;
  /** Extra environment for every `agy` call (tests point HOME/USERPROFILE at a sandbox). */
  env?: NodeJS.ProcessEnv;
  /** How long `agy -p` has to produce output before the outcome is reported ambiguous. */
  resumeStartTimeoutMs?: number;
  onResumeSpawn?: (pid: number, session: SessionRecord) => void;
}

function agyEnv(opts: AntigravityChannelOptions): NodeJS.ProcessEnv {
  return { ...process.env, ...(opts.env ?? {}) };
}

/**
 * Whether agy is signed in, from the cheapest read-only command that needs it (`agy usage`).
 * `agy acp --login` is a person's job, never this module's.
 */
export function agySignedIn(opts: AntigravityChannelOptions = {}): Promise<{ signedIn: boolean; detail: string }> {
  const launch = opts.launch ?? resolveAgyLaunch();
  return new Promise((resolve) => {
    const child = spawn(launch.command, [...launch.args, "usage"], { env: agyEnv(opts), stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    let out = "";
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (out += d));
    const timer = setTimeout(() => {
      child.kill();
      resolve({ signedIn: false, detail: "agy usage timed out" });
    }, 20_000);
    child.on("error", (e) => {
      clearTimeout(timer);
      resolve({ signedIn: false, detail: `agy not runnable: ${e.message}` });
    });
    child.on("close", () => {
      clearTimeout(timer);
      const text = out.trim();
      resolve({ signedIn: !/sign in|authentication required|not signed in/i.test(text) && text.length > 0, detail: text.slice(0, 160) });
    });
  });
}

/**
 * `agy [--conversation <id>] -p <prompt>`, left running after its first output. The prompt is an
 * argument (agy's `-p` takes it as its value), so it is passed without a shell. Refuses, spawning
 * nothing, when agy is not signed in.
 */
/** Run `fn` if `signal` aborts (the engine's cancellation, when the interface carries one); returns the function that stops listening. */
function onAbortSignal(signal: AbortSignal, fn: () => void): () => void {
  if (signal.aborted) {
    fn();
    return () => undefined;
  }
  signal.addEventListener("abort", fn, { once: true });
  return () => signal.removeEventListener("abort", fn);
}

async function agyRun(opts: AntigravityChannelOptions, session: SessionRecord, prompt: string, conversation?: string, signal?: AbortSignal): Promise<ChannelOutcome> {
  const auth = await agySignedIn(opts);
  if (!auth.signedIn) {
    return { ok: false, detail: `agy is not signed in (${auth.detail}); a person must run \`agy acp --login\`` };
  }
  const launch = opts.launch ?? resolveAgyLaunch();
  const waitMs = opts.resumeStartTimeoutMs ?? 60_000;
  const args = [...launch.args, ...(conversation ? ["--conversation", conversation] : []), "--output-format", "stream-json", "-p", prompt];
  const what = conversation ? `agy --conversation ${conversation}` : "agy";
  return new Promise((resolve) => {
    const child = spawn(launch.command, args, {
      env: agyEnv(opts),
      cwd: session.cwd && fs.existsSync(session.cwd) ? session.cwd : undefined,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
      ...treeSpawnOptions,
    });
    let settled = false;
    let stderr = "";
    const done = (o: ChannelOutcome) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      offAbort();
      if (o.ok) detach(child);
      // A failed or unknown outcome must not leave the process running unowned.
      else void killTree(child, 500);
      resolve(o);
    };
    const offAbort = signal ? onAbortSignal(signal, () => done({ ok: false, ambiguous: true, detail: `${what} was cancelled; killed pid ${child.pid}` })) : () => undefined;
    const timer = setTimeout(() => done({ ok: false, ambiguous: true, detail: `${what} produced no output within ${waitMs} ms; killed pid ${child.pid}` }), waitMs);
    child.stdout.on("data", () =>
      done({
        ok: true,
        mode: "queue",
        detail: `${what} (pid ${child.pid})`,
        // The pid is what keeps the next message from resuming this conversation a second time.
        // The conversation id of a fresh start is only known to the SessionStart hook.
        session: { pid: child.pid, ...(conversation ? { provider_session_id: conversation } : {}), channel_type: "hook_inbox", channel_endpoint: { pid: child.pid } },
      }),
    );
    child.stderr.on("data", (d) => (stderr += d));
    child.on("error", (e) => done({ ok: false, detail: `could not start agy: ${e.message}` }));
    child.on("close", (code) => done({ ok: false, detail: `agy exited ${code} before output: ${stderr.trim().slice(0, 200)}` }));
    if (child.pid) opts.onResumeSpawn?.(child.pid, session);
  });
}

export const agyResume = (opts: AntigravityChannelOptions, session: SessionRecord, envelope: string, signal?: AbortSignal) =>
  agyRun(opts, session, envelope, session.provider_session_id ?? session.session_id, signal);
export const agyStart = (opts: AntigravityChannelOptions, session: SessionRecord, prompt: string, signal?: AbortSignal) =>
  agyRun(opts, session, prompt, undefined, signal);

const signalOf = (req: object): AbortSignal | undefined => (req as { signal?: AbortSignal }).signal;

/** Where agy reads user hooks. */
function agyHooksFile(opts: AntigravityChannelOptions): string {
  const home = opts.env?.USERPROFILE ?? opts.env?.HOME ?? os.homedir();
  return path.join(home, ".gemini", "config", "hooks.json");
}

/** Whether agy's user hooks.json runs the hub's Stop hook. Reports; never writes a user's config. */
export function checkAgyNotify(opts: AntigravityChannelOptions): ChannelOutcome {
  const file = agyHooksFile(opts);
  let text = "";
  try {
    text = fs.readFileSync(file, "utf8");
  } catch {
    // absent: reported below
  }
  return /stop\.mjs\\?["']?\s+Stop/.test(text)
    ? { ok: true, detail: `the Stop hook reports to the hub (${file})` }
    : { ok: false, detail: `${file} does not run the hub's Stop hook; run scripts/sync-cli-configs.mjs --apply` };
}

/**
 * No `confirm` here, deliberately: the optional ambiguous-delivery check (comms-wp2b) needs a readable
 * transcript, and agy's was not inspectable (agy was not signed in, so no conversation exists to read, and
 * `agy conversations list` shows none). An ambiguous agy message therefore settles at the deadline as
 * unconfirmed. Add `confirm` once a signed-in agy shows where a conversation's turns can be read.
 */
export function createAntigravityChannels(opts: AntigravityChannelOptions = {}): ProviderChannels {
  const inboxOnly = (what: string): Op<ChannelRequest> => ({
    supported: false,
    fallback: "deliver",
    reason: `agy has no documented way to ${what} in a conversation open in its TUI; the message waits in the inbox for the Stop hook`,
  });
  return {
    key: "antigravity",
    ops: {
      start: { supported: true, mechanism: "agy -p", verified: "unverified", run: (req) => agyStart(opts, req.session, req.envelope, signalOf(req)) },
      wake: inboxOnly("start a turn"),
      steer: inboxOnly("splice into a running turn (the ACP server advertises no steering)"),
      deliver: {
        supported: false,
        fallback: "none",
        reason: "agy has no queue; the message waits in the inbox for the Stop hook (decision continue)",
      },
      resume: { supported: true, mechanism: "agy --conversation <id> -p", verified: "unverified", run: (req) => agyResume(opts, req.session, req.envelope, signalOf(req)) },
      cloud_push: {
        supported: false,
        fallback: "none",
        reason: "UNVERIFIED: `agy --remote-agent --conversation=<id> -p` is untested until agy is signed in",
      },
      stop: { supported: false, fallback: "none", reason: "agy documents no stop; a hub-spawned ACP session is closed with session/close by the ACP channel" },
      notify: { supported: true, mechanism: "Stop hook in ~/.gemini/config/hooks.json", verified: "unverified", run: async () => checkAgyNotify(opts) },
    },
    // `agy conversations list` shows saved conversations, not whether one is loaded: liveness comes from the hook-reported pid.
    status: async () => null,
  };
}
