import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { SessionRecord } from "../session-db.js";
import { killTree, treeSpawnOptions } from "../process-tree.js";
import { detach } from "./codex.js";
import { spawnDirect } from "../cloud/exec.js";
import { hubSessionEnv, vendorEnv } from "./provider-env.js";
import { agyHome, agyResumeSettings, NO_PROFILE_HUB_ENV, noProfileHubMarker } from "../profile-mcp.js";
import { redactSecrets, redactedTail } from "../redact.js";
import type { ChannelOutcome, ChannelRequest, Op, ProviderChannels, TurnEnd } from "../wake.js";
import { askModeRefusal, isHubStarted, resumePosture, unrecordedPostureNotice } from "./resume-posture.js";
import { AGY_SEND_MECHANISM, AGY_SEND_TIMEOUT_MS } from "../cloud/agy-remote-api.js";
import type { AgySender, AgySendOptions } from "../cloud/agy-remote-send.js";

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
 * - resume (stopped): `agy --conversation <id> --input-format stream-json --output-format stream-json`,
 *   the envelope as one stream-json line on stdin (never on the command line). Needs a signed-in agy; without one this module refuses before spawning anything.
 *   The resumed process has no agent-hub tools, so the turn's final answer (the `result` event's
 *   `response`) is relayed to the sender, and the envelope says to answer in the final reply.
 *   Run live on a signed-in agy 1.5.23.
 * - cloud_push (a lane whose agent is an agy Remote Agent): agy's remote-agent API send, delivered once the
 *   conversation shows the message (cloud/agy-remote-send.ts). The CLI's stdin form is refused with --remote-agent
 *   ("--remote-agent does not support --print yet", agy 1.5.23), and `-i <message>` puts the message on the command line.
 *
 * The unit tests use a fake `agy` that prints the stream-json events agy 1.5.23 prints.
 */

export interface AgyLaunch {
  command: string;
  args: string[];
}

/** `OPENPROJECTS_AGY_BIN`, else `%LOCALAPPDATA%\agy\bin\agy.exe` on Windows, else `agy` on PATH. */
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
  /** How long `agy usage` (the sign-in check) may take. Default 30 s. */
  usageTimeoutMs?: number;
  onResumeSpawn?: (pid: number, session: SessionRecord) => void;
  /** The remote send's API, token and timing (tests point it at a fake API). */
  cloudSend?: AgySendOptions;
}

/**
 * The cloud_push op for agy Remote Agent lanes, and the `confirm` that settles an ambiguous push once the lane's
 * conversation shows it. One sender serves both; it is loaded on first use (it pulls in the cloud poller's modules,
 * which import this one) and keeps one token and backend-id cache for the daemon.
 */
export function agyCloud(send?: AgySendOptions): { cloud_push: Op<ChannelRequest>; confirm: (session: SessionRecord, message: { msg_id: string }) => Promise<boolean> } {
  let sender: Promise<AgySender> | undefined;
  const get = () => (sender ??= import("../cloud/agy-remote-send.js").then((m) => m.agyRemoteSender(send)));
  return {
    cloud_push: {
      supported: true,
      mechanism: AGY_SEND_MECHANISM,
      verified: "confirmed",
      timeoutMs: AGY_SEND_TIMEOUT_MS,
      run: async (req) => (await get())({ session: req.session, envelope: req.envelope, msgId: req.message.msg_id, signal: req.signal }),
    },
    // Only a cloud lane has a remote conversation to read; a local agy conversation still has no readable transcript.
    confirm: async (session, message) => ((session.channel_endpoint as Record<string, unknown> | null)?.cloud === true ? (await get()).confirm(session, message.msg_id) : false),
  };
}

function agyEnv(opts: AntigravityChannelOptions): NodeJS.ProcessEnv {
  // Without the daemon's OPENPROJECTS_* (audit round 20, R20-3); what the hub means agy to have (the no-hub marker, a
  // provider's home) is in opts.env.
  return { ...vendorEnv(process.env), ...(opts.env ?? {}) };
}

/**
 * The one piece of sign-in advice, for resume, summon, doctor and the docs. `agy acp --help` (1.5.23) lists `--login`, "Log
 * in with Google interactively, then exit"; it also works without a browser (over SSH), which launching `agy` does not promise.
 */
export const AGY_SIGN_IN_ADVICE = "a person must run `agy acp --login` (Google sign-in in the terminal, then it exits)";

/** What `agy usage` prints when it wants a sign-in ("Please sign in to use Antigravity CLI."). Not "signed in". */
const ASKS_SIGN_IN = /\bsign in\b|not signed in|\blog ?in\b|authenticat/i;

/**
 * What one `agy usage` run says about the sign-in. Only an answer that asks for a sign-in is "signed out"; quotas with
 * exit 0 are "signed in"; anything else (no output, another non-zero exit, a runner that refused to start it) checked
 * nothing, and must not be reported as signed out. Shared by the resume channel, the summon and `doctor`.
 */
export function agyUsageVerdict(output: string, exitCode: number | null): { signedIn: boolean; checked: boolean; detail: string } {
  const text = output.trim();
  const first = text.split(/\r?\n/).find(Boolean)?.slice(0, 160) ?? "";
  if (ASKS_SIGN_IN.test(text)) return { signedIn: false, checked: true, detail: first };
  if (text && exitCode === 0) return { signedIn: true, checked: true, detail: first };
  return { signedIn: false, checked: false, detail: first || (exitCode === null ? "agy usage printed nothing" : `agy usage exited ${exitCode} and printed nothing`) };
}

/**
 * Whether agy is signed in, from the cheapest read-only command that needs it (`agy usage`).
 * `agy acp --login` is a person's job, never this module's. `checked: false` means the command did not answer (it
 * timed out or could not run): that says nothing about the sign-in, so it must not be reported as signed out.
 */
export async function agySignedIn(opts: AntigravityChannelOptions = {}): Promise<{ signedIn: boolean; checked: boolean; detail: string; refused?: boolean }> {
  const ran = await runAgyUsage(opts);
  if ("failed" in ran) return { signedIn: false, checked: false, detail: ran.failed, ...(ran.refused !== undefined ? { refused: ran.refused } : {}) };
  return agyUsageVerdict(ran.output, ran.code);
}

/** One `agy usage` run: its output and exit code, or why it did not answer. Read-only; it starts no session. */
function runAgyUsage(opts: AntigravityChannelOptions): Promise<{ output: string; code: number | null } | { failed: string; refused?: boolean }> {
  const launch = opts.launch ?? resolveAgyLaunch();
  return new Promise((resolve) => {
    const started = spawnDirect(launch.command, [...launch.args, "usage"], { env: agyEnv(opts), stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    // `refused`: the binary is refused for good (a .cmd that is not an npm shim). No retry can change that.
    if ("refused" in started) return resolve({ failed: started.refused, refused: started.final });
    const { child } = started;
    let out = "";
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (out += d));
    const ms = opts.usageTimeoutMs ?? 30_000;
    const timer = setTimeout(() => {
      void killTree(child, 500);
      resolve({ failed: `agy usage did not answer within ${Math.round(ms / 1000)} s` });
    }, ms);
    child.on("error", (e) => {
      clearTimeout(timer);
      resolve({ failed: `agy not runnable: ${e.message}` });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ output: out, code });
    });
  });
}

/**
 * Whether `agy usage` output says the agent's model group has no quota left. agy 1.5.25 prints one tab-separated row
 * per model group and window: `Gemini Models<TAB>Five Hour Limit Remaining<TAB>0%<TAB>2026-12-08T01:27:56Z`. The group is
 * matched by the model id's first word ("gemini-4-argon-high" is the "Gemini Models" group). Exhausted only when a
 * window of that group shows 0% remaining with a reset still ahead; `resetsAt` is the latest such reset (the one that
 * holds the agent back). Anything else (no row for the group, a model the hub does not know, a percentage above 0, a
 * reset in the past, output it cannot read) is not exhausted.
 */
export function agyQuotaExhausted(output: string, model: string | undefined, nowMs = Date.now()): { exhausted: boolean; resetsAt?: string; detail: string } {
  const family = model?.trim().toLowerCase().split(/[-_\s/]/)[0];
  if (!family) return { exhausted: false, detail: "the agent's model is not known, so its quota group cannot be told" };
  let found = false;
  let resetsAt: number | undefined;
  for (const line of output.split(/\r?\n/)) {
    const cols = line.split("\t").map((c) => c.trim());
    if (cols.length < 4 || !cols[0].toLowerCase().startsWith(family)) continue;
    found = true;
    const pct = /^(\d+(?:\.\d+)?)%$/.exec(cols[2]);
    const reset = Date.parse(cols[3]);
    if (pct && Number(pct[1]) === 0 && Number.isFinite(reset) && reset > nowMs) resetsAt = Math.max(resetsAt ?? 0, reset);
  }
  if (!found) return { exhausted: false, detail: `agy usage lists no quota group for model ${model}` };
  if (resetsAt === undefined) return { exhausted: false, detail: `agy usage shows quota left (or no future reset) for model ${model}` };
  return { exhausted: true, resetsAt: new Date(resetsAt).toISOString(), detail: `agy usage shows 0% left for model ${model} until ${new Date(resetsAt).toISOString()}` };
}

/**
 * Confirm a usage limit an agy turn's error text reported, from agy itself: `agy usage` must show the agent's model
 * group at 0% with a future reset. The error text alone can echo the prompt and proves nothing; this output cannot be
 * shaped by the prompt. A failed or slow check confirms nothing.
 */
export async function confirmAgyRateLimit(model: string | undefined, opts: AntigravityChannelOptions = {}): Promise<{ confirmed: boolean; resetsAt?: string; detail: string }> {
  const ran = await runAgyUsage({ usageTimeoutMs: 15_000, ...opts });
  if ("failed" in ran) return { confirmed: false, detail: ran.failed };
  if (ran.code !== 0) return { confirmed: false, detail: `agy usage exited ${ran.code}` };
  const q = agyQuotaExhausted(ran.output, model);
  return { confirmed: q.exhausted, ...(q.resetsAt ? { resetsAt: q.resetsAt } : {}), detail: q.detail };
}

/**
 * The one stdin line of `agy --input-format stream-json` that carries a user turn. agy 1.5.23 documents no schema; this is
 * the shape it accepts (`{"event":"user","message":{"content":"..."}}`), found from its own errors: without `event` it says
 * "stream input message is missing the \"event\" field", with `event: "user"` and no message "is missing the \"message\"
 * field", with an empty message "has no content". Run live on 3 Dec 2026: a 37,118-character resume answered as asked.
 */
export function agyStdinPrompt(prompt: string): string {
  return JSON.stringify({ event: "user", message: { content: prompt } }) + "\n";
}

/**
 * `agy [--conversation <id>] --input-format stream-json --output-format stream-json`, the prompt on stdin, left running
 * after its first output. Refuses, spawning nothing, when agy is not signed in.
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

/**
 * The flags that give a resumed agy the permission posture its hub gave it. `agy --help` (1.5.25):
 * "--dangerously-skip-permissions  Auto-approve all tool permission requests without prompting", which is what the hub's
 * `auto` does for an ACP worker (allow_always). Without it a resumed (headless) agy runs in `request-review`, cannot prompt,
 * and auto-denies MCP calls (audit agy-resume-hang), but it writes files in the workspace without asking (seen live on
 * 1.5.25: a resume with no flag wrote the file, the same resume with `--mode plan` was denied `write_file`). So `deny` and
 * `auto` with a tool allowlist, whose live ACP worker had edits refused by the hub, get `--mode plan` ("--mode  Set the
 * agent execution mode for this session (accept-edits, auto, plan)"). A hub-started session with no recorded mode resumes as deny (resumePosture); one a person started keeps agy's default.
 * `--mode auto` is no substitute for the flag: agy refused it for a personal account ("not available for this account").
 */
/** agy's warning that it ignored `--mode` for this account and runs in its default mode instead. */
const AGY_MODE_REFUSED = /--mode \S+ is not available|continuing in the default mode/i;

export function agyResumePostureArgs(session: SessionRecord): string[] {
  const posture = resumePosture(session);
  return posture === "full" ? ["--dangerously-skip-permissions"] : posture === "restricted" || posture === "deny" ? ["--mode", "plan"] : [];
}

async function agyRun(baseOpts: AntigravityChannelOptions, session: SessionRecord, prompt: string, conversation?: string, signal?: AbortSignal): Promise<ChannelOutcome> {
  // An `ask` agent's requests go to agent_permission; a headless resume has nowhere to park them. Refused before anything runs.
  if (conversation && resumePosture(session) === "ask") return askModeRefusal(session, "agy");
  // The provider's own env (`providers.agy-b.env.USERPROFILE`, a second account's home): the conversation and the
  // sign-in are under that home's .gemini. An env the caller sets (a test sandbox) still wins.
  let opts: AntigravityChannelOptions = { ...baseOpts, env: { ...hubSessionEnv(session), ...(baseOpts.env ?? {}) } };
  // A conversation the hub started is resumed without the profile's agent-hub, as its live worker ran (audit round 19,
  // R19-1), whatever its posture, in its real home (profile-mcp.ts agyResumeSettings says how and why). One a person
  // started by hand keeps its profile as it is.
  let hubOff: string[] = [];
  let marker: string | undefined;
  if (conversation && isHubStarted(session)) {
    let filtered: ReturnType<typeof agyResumeSettings>;
    try {
      filtered = agyResumeSettings(agyHome(opts.env), session.cwd);
    } catch (e) {
      // Never resumed with an unknown set of servers: its agent-hub could start, and under auto its calls be approved.
      return { ok: false, detail: `agy --conversation ${conversation} not started: its MCP configuration could not be read to leave the agent-hub out (${e instanceof Error ? e.message : String(e)}); nothing was started` };
    }
    if (filtered) {
      hubOff = ["--settings", filtered.settings];
      marker = noProfileHubMarker();
      opts = { ...opts, env: { ...opts.env, [NO_PROFILE_HUB_ENV]: marker } };
    }
  }
  const auth = await agySignedIn(opts);
  // A check that did not answer is retried like any failed resume; only an answer that asks for a sign-in says so.
  // A binary that cannot be started at all fails the message once: retrying the same refusal for a minute changes nothing.
  if (!auth.checked) return { ok: false, ...(auth.refused ? { permanent: true } : {}), detail: `could not check the agy sign-in (${auth.detail}); nothing was started` };
  if (!auth.signedIn) {
    // Final, like Claude's "not signed in": no retry inside the unresumable bound signs agy in, so the sender is told at once.
    return { ok: false, permanent: true, detail: `agy is not signed in (${auth.detail}); ${AGY_SIGN_IN_ADVICE}, then send again` };
  }
  const launch = opts.launch ?? resolveAgyLaunch();
  const waitMs = opts.resumeStartTimeoutMs ?? 60_000;
  // The prompt goes on stdin, never the command line: Windows caps a command line at 32,767 characters, so a long message
  // as `-p <prompt>` could never start (audit round 10 F2). `agy --help` (1.5.23): "--input-format  Input format for print
  // mode (text, stream-json). stream-json reads one NDJSON message per line from stdin and runs a turn for each; it requires
  // --output-format stream-json". One line, then stdin is closed, so agy runs exactly one turn and exits.
  const args = [...launch.args, ...(conversation ? ["--conversation", conversation, ...agyResumePostureArgs(session), ...hubOff] : []), "--input-format", "stream-json", "--output-format", "stream-json"];
  const what = conversation ? `agy --conversation ${conversation}` : "agy";
  // A hub-started conversation with no recorded posture resumes in plan mode, and the sender is told why (R19-2).
  const postureNotice = conversation ? unrecordedPostureNotice(session, "agy's plan mode, --mode plan") : undefined;
  return new Promise((resolve) => {
    const started = spawnDirect(launch.command, args, {
      env: agyEnv(opts),
      cwd: session.cwd && fs.existsSync(session.cwd) ? session.cwd : undefined,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
      ...treeSpawnOptions,
    });
    if ("refused" in started) return resolve({ ok: false, ...(started.final ? { permanent: true } : {}), detail: `${what} could not be started (${started.refused}); nothing was started` });
    const { child } = started;
    // The marker names this agy process, so only the MCP servers it starts itself take it as theirs (src/index.ts).
    if (marker && child.pid) {
      try {
        fs.writeFileSync(marker, JSON.stringify({ pid: child.pid }));
        child.once("exit", () => fs.rmSync(marker!, { force: true }));
      } catch {
        // No marker: a profile agent-hub starts, and its calls are still denied by --settings.
      }
    }
    child.stdin.on("error", () => undefined);
    child.stdin.end(agyStdinPrompt(prompt));
    let settled = false;
    let stderr = "";
    // A resumed conversation runs in a process with no agent-hub tools, so its final answer is handed back
    // as the reply: stream-json ends the turn with a `result` event carrying `response`. Without one (a
    // crash, an older agy) the streamed text of the last agent step is used.
    let buf = "";
    let stepText = "";
    let lastText: string | null = null;
    let endReply: (t: TurnEnd | null) => void = () => undefined;
    const reply = new Promise<TurnEnd | null>((r) => (endReply = r));
    // Headless agy cannot ask, so a denied action ends the turn: the `result` lists `denied_actions` and the failed tool
    // step carries agy's reason. Both, and agy's stderr summary, go to the sender with the (often empty) answer.
    const deniedSteps: string[] = [];
    let deniedActions: string[] = [];
    let resultText: string | null | undefined;
    let replyTimer: NodeJS.Timeout | undefined;
    const finishReply = (code?: number | null) => {
      clearTimeout(replyTimer);
      const text = resultText !== undefined ? resultText : (lastText ?? (stepText.trim() ? stepText : null));
      const denied = deniedSteps.length ? deniedSteps : deniedActions;
      // No `result` event: agy ended (or crashed) before reporting the turn's end, so an empty answer is not known to be one.
      const ended = resultText !== undefined;
      const said = stderr.split(/\r?\n/).find((l) => /denied|permission/i.test(l))?.trim();
      // stderr is redacted before it is cut, so a cut inside a token cannot leave the rest of it readable (R19-5).
      const rest = said ? "" : redactedTail(stderr, 300);
      const tail = said ? `; it said: ${said}` : rest ? `; stderr: ${rest}` : "";
      const note = ended ? said : `agy exited${code === undefined || code === null ? "" : ` ${code}`} without reporting the turn's result${tail}`;
      endReply({ text, ...(ended ? {} : { ended: false }), ...(denied.length ? { denied } : {}), ...(note ? { note } : {}), ...(postureNotice ? { notice: postureNotice } : {}) });
    };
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
    child.stdout.on("data", (d) => {
      noteActions(String(d));
      // A plan-mode resume agy would not run in plan mode is being killed: nothing it prints counts as its answer (R19-7),
      // but a tool step it reports still says the turn acted (R20-5).
      if (modeLost) return;
      buf += d;
      let nl: number;
      while ((nl = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line.startsWith("{")) continue;
        try {
          const ev = JSON.parse(line) as {
            event?: string;
            step_update?: { step_type?: string; text_delta?: string; step_index?: number; state?: string; tool_info?: { error?: { message?: string } } };
            result?: { response?: string; status?: string; denied_actions?: { action?: string; display_name?: string }[] };
          };
          const step = ev.step_update;
          if (ev.event === "step_update" && step?.step_type === "agent_response") {
            stepText += step.text_delta ?? "";
            if (step.state === "DONE") {
              if (stepText.trim()) lastText = stepText;
              stepText = "";
            }
          }
          const err = step?.tool_info?.error?.message;
          if (ev.event === "step_update" && step?.state === "ERROR" && err && /permission/i.test(err)) deniedSteps.push(err.split(/\r?\n/)[0].trim());
          if (ev.event === "result") {
            resultText = typeof ev.result?.response === "string" && ev.result.response.trim() ? ev.result.response : lastText;
            deniedActions = (ev.result?.denied_actions ?? []).map((a) => `${a.display_name ?? a.action ?? "an action"} (${a.action ?? "?"} permission)`);
            // agy prints its denial summary on stderr as it exits; wait for the exit, briefly, so it can be quoted.
            replyTimer = setTimeout(() => finishReply(), 3000);
            replyTimer.unref?.();
          }
        } catch {
          // not JSON: ignore
        }
      }
      done({
        ok: true,
        mode: "queue",
        detail: `${what} (pid ${child.pid})`,
        ...(conversation ? { reply } : {}),
        // The pid is what keeps the next message from resuming this conversation a second time.
        // The conversation id of a fresh start is only known to the SessionStart hook.
        session: {
          pid: child.pid,
          ...(conversation ? { provider_session_id: conversation } : {}),
          channel_type: "hook_inbox",
          channel_endpoint: { pid: child.pid, ...(conversation ? { reply_relay: true } : {}) },
        },
      });
    });
    // A `--mode` agy cannot use for this account is not an error: agy warns on stderr and goes on in its default mode, which
    // writes workspace files without asking (audit agy-resume-hang run 4: "warning: --mode auto is not available for this
    // account; continuing in the default mode."). For a resume pinned to plan mode that is the posture lost, so the process
    // is killed on the warning, before its turn can act, and the sender is told.
    // The turn is treated as ended only once the process has exited (audit round 19, R19-7): killTree returns before
    // taskkill has finished, and a process that is still running could still act.
    const pinned = args.includes("--mode");
    let modeLost = false;
    // The tool steps agy reported (any step that is not the agent's text), so a killed turn is never said to have done
    // nothing when it reported an action (audit round 20, R20-5).
    const acted: string[] = [];
    let scan = "";
    function noteActions(chunk: string): void {
      scan += chunk;
      let nl: number;
      while ((nl = scan.indexOf("\n")) >= 0) {
        const line = scan.slice(0, nl).trim();
        scan = scan.slice(nl + 1);
        if (!line.startsWith("{")) continue;
        try {
          const s = (JSON.parse(line) as { event?: string; step_update?: { step_type?: string; tool_name?: string; tool_info?: { name?: string } } }).step_update;
          if (s && s.step_type && s.step_type !== "agent_response" && (s.tool_name || s.tool_info || /tool/i.test(s.step_type))) acted.push(s.tool_name ?? s.tool_info?.name ?? s.step_type);
        } catch {
          // not JSON
        }
      }
    }
    child.stderr.on("data", (d) => {
      stderr += d;
      const warned = pinned && !modeLost ? stderr.split(/\r?\n/).find((l) => AGY_MODE_REFUSED.test(l))?.trim() : undefined;
      if (!warned) return;
      modeLost = true;
      clearTimeout(timer);
      clearTimeout(replyTimer);
      // Closed, not just exited: what it printed before the kill landed is read to the end first (R20-5).
      const exited = closeOf(child, 15_000);
      // taskkill /T walks the tree; if it fails (not found, refused) the process itself is killed at once.
      void killTree(child, 5_000);
      const said = redactSecrets(warned).slice(0, 300);
      void exited.then((gone) => {
        const names = [...new Set(acted)].slice(0, 5).join(", ");
        const how = !gone
          ? `Its process (pid ${child.pid}) had not exited 15 s after it was killed, so it may still act`
          : acted.length
            ? `It had already reported tool steps (${names}) before it exited, so part of that turn may have run: check the workspace before sending the work again`
            : "It exited without reporting any tool step; a step started just before the kill would not have been reported, so check the workspace before sending the work again";
        const why = `${what} was killed: agy would not run it in plan mode, which this agent's permissions need ("${said}")`;
        endReply({ text: null, notice: `${why}. ${how}` });
        done({ ok: false, permanent: true, detail: `${why}; ${how.charAt(0).toLowerCase()}${how.slice(1)}` });
      });
    });
    child.on("error", (e) => (clearTimeout(replyTimer), endReply(null), done({ ok: false, detail: `could not start agy: ${e.message}` })));
    child.on("close", (code) => {
      if (modeLost) return; // Settled by the kill above, once the exit is seen.
      finishReply(code);
      done({ ok: false, detail: `agy exited ${code} before output: ${redactSecrets(stderr.trim()).slice(0, 200)}` });
    });
    if (child.pid) opts.onResumeSpawn?.(child.pid, session);
  });
}

/** Resolves true once `child` has exited and its output streams have closed, or false after `ms`. */
function closeOf(child: { exitCode: number | null; signalCode: NodeJS.Signals | null; stdout: { readableEnded?: boolean; destroyed?: boolean } | null; once: (ev: "close" | "exit", fn: () => void) => unknown }, ms: number): Promise<boolean> {
  const closed = child.stdout === null || child.stdout.readableEnded === true || child.stdout.destroyed === true;
  if ((child.exitCode !== null || child.signalCode !== null) && closed) return Promise.resolve(true);
  return new Promise((resolve) => {
    const t = setTimeout(() => resolve(false), ms);
    child.once("close", () => (clearTimeout(t), resolve(true)));
  });
}

export const agyResume = (opts: AntigravityChannelOptions, session: SessionRecord, envelope: string, signal?: AbortSignal) =>
  agyRun(opts, session, envelope, session.provider_session_id ?? session.session_id, signal);
export const agyStart = (opts: AntigravityChannelOptions, session: SessionRecord, prompt: string, signal?: AbortSignal) =>
  agyRun(opts, session, prompt, undefined, signal);

const signalOf = (req: object): AbortSignal | undefined => (req as { signal?: AbortSignal }).signal;

/** Where agy reads user hooks. */
function agyHooksFile(opts: AntigravityChannelOptions): string {
  const home = agyHome(opts.env);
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
 * `confirm` (the ambiguous-delivery check, comms-wp2b) answers only for Remote Agent lanes, whose conversation is read
 * from agy's remote-agent API (agyCloud). A local agy conversation has no readable transcript, so an ambiguous message
 * to one still settles at the deadline as unconfirmed.
 */
export function createAntigravityChannels(opts: AntigravityChannelOptions = {}): ProviderChannels {
  const cloud = agyCloud(opts.cloudSend);
  const inboxOnly = (what: string): Op<ChannelRequest> => ({
    supported: false,
    fallback: "deliver",
    reason: `agy has no documented way to ${what} in a conversation open in its TUI; the message waits in the inbox for the Stop hook`,
  });
  return {
    key: "antigravity",
    ops: {
      start: { supported: true, mechanism: "agy --input-format stream-json (prompt on stdin)", verified: "unverified", run: (req) => agyStart(opts, req.session, req.envelope, signalOf(req)) },
      wake: inboxOnly("start a turn"),
      steer: inboxOnly("splice into a running turn (the ACP server advertises no steering)"),
      deliver: {
        supported: false,
        fallback: "none",
        reason: "agy has no queue; the message waits in the inbox for the Stop hook (decision continue)",
      },
      resume: { supported: true, mechanism: "agy --conversation <id> --input-format stream-json (prompt on stdin)", relaysReply: true, verified: "confirmed", run: (req) => agyResume(opts, req.session, req.envelope, signalOf(req)) },
      cloud_push: cloud.cloud_push,
      stop: { supported: false, fallback: "none", reason: "agy documents no stop; a hub-spawned ACP session is closed with session/close by the ACP channel" },
      notify: { supported: true, mechanism: "Stop hook in ~/.gemini/config/hooks.json", verified: "unverified", run: async () => checkAgyNotify(opts) },
    },
    // `agy conversations list` shows saved conversations, not whether one is loaded: liveness comes from the hook-reported pid.
    status: async () => null,
    confirm: cloud.confirm,
  };
}
