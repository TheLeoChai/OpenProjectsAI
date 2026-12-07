import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { resolveAntigravityCommand } from "../config.js";
import { AGY_SIGN_IN_ADVICE, agyUsageVerdict } from "../channels/antigravity.js";
import { brief, fitsPtyCommandLine, notEchoed, runCli, runInPty, screenTail, tooLongForArgv, type CliRunner } from "./exec.js";
import type { CloudProvider, CloudStarted } from "./types.js";
import { AGY_SEND_MECHANISM, AGY_SEND_TIMEOUT_MS } from "./agy-remote-api.js";
import type { AgySendOptions, AgySendSpec, AgySent } from "./agy-remote-send.js";

/**
 * Antigravity Remote Agents (comms-contract.md 2.3, 4.2). From `agy --help` on agy 1.5.22 (read on this machine):
 * `--remote-agent` "Run this session's conversations using remote agents; --project then names a remote project by ID
 * or name, otherwise they open in this machine's default remote project"; `--print`/`-p` "Run a single prompt
 * non-interactively and print the response"; `-i`/`--prompt-interactive` "Run an initial prompt interactively and
 * continue the session"; `--output-format` applies to print mode; `--conversation <id>` (`--resume`, `-r` aliases).
 *
 * FINDING (audit round 1, run for real): `agy --remote-agent -p ...` fails with "--remote-agent does not support
 * --print yet". So a remote agent is started the interactive way: `agy --remote-agent [--project <p>] -i "<prompt>"`,
 * which needs a terminal, so it runs under a pseudo terminal like Claude's `--cloud` does, and has no JSON output.
 *
 * PRECONDITION: before anything starts, `agy usage` (a read-only quota listing that needs a sign-in and starts no
 * session) must answer with quotas; a signed-out agy answers "Please sign in" and the summon stops there.
 *
 * FINDING (one real summon, 3 Dec 2026, agy 1.5.23): a first interactive run shows a "Choose your color scheme"
 * onboarding picker over everything else, yet agy has already created the remote conversation and sent the prompt
 * behind it; no conversation id reaches the screen. agy's own log does name it ("Created conversation <id>
 * (backend=BACKEND_TYPE_REMOTE_AICODE)", then "Sending user message to conversation <id>"), and `--log-file` puts that
 * log where the hub can read it, so the id comes from the log first and the screen second.
 * FINDING (audit agy-pull, 3-4 Dec 2026): the remote agent answers within seconds and its replies can be read from
 * agy's undocumented API; the daemon's cloud reply poller delivers them as turn_end notices (poller.ts).
 * FINDING (4 Dec 2026, agy 1.5.23): a follow-up cannot go in through the CLI's stdin (`--remote-agent --conversation <id>
 * --input-format stream-json` exits 2, "--remote-agent does not support --print yet"), so cloud_deliver sends it with the
 * same API (agy-remote-send.ts) and counts it delivered once the conversation shows it.
 */

/** `agy` on PATH, else where the installer puts it on Windows (`%LOCALAPPDATA%\agy\bin`), which a fresh shell may not list yet. */
export function agyCommand(): string {
  const onPath = resolveAntigravityCommand();
  if (path.isAbsolute(onPath) && fs.existsSync(onPath)) return onPath;
  const local = process.env.LOCALAPPDATA ?? path.join(os.homedir(), "AppData", "Local");
  const installed = path.join(local, "agy", "bin", process.platform === "win32" ? "agy.exe" : "agy");
  return fs.existsSync(installed) ? installed : onPath;
}

const UUID = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi;

/** A conversation UUID, as a regex source that never matches one the prompt names: the terminal echoes the prompt first. */
export function agyStarted(prompt: string): string {
  return `\\b${notEchoed(prompt.match(UUID) ?? [], "[0-9a-fA-F-]")}${UUID.source.slice(2)}`;
}

/** The last conversation id and URL on the screen that the prompt itself does not name. */
export function parseAntigravityOutput(screen: string, prompt = ""): { cloudSessionId: string | null; url: string | null } {
  const id = [...screen.matchAll(new RegExp(agyStarted(prompt), "gi"))].at(-1)?.[0] ?? null;
  const urls = screen.match(/https:\/\/[^\s"']*(?:antigravity|remote-agent)[^\s"']*/gi) ?? [];
  const url = urls.filter((u) => !prompt.includes(u)).at(-1) ?? null;
  return { cloudSessionId: id, url };
}

/** The arguments of a remote agent start: the interactive prompt flag, never `--print` (agy rejects it with `--remote-agent`). */
export function antigravityStartArgs(prompt: string, project?: string, logFile?: string): string[] {
  return ["--remote-agent", ...(project ? ["--project", project] : []), ...(logFile ? ["--log-file", logFile] : []), "-i", prompt];
}

/**
 * The remote conversation agy's log says it created and sent the prompt to. Both lines are required: a conversation
 * created but never sent the prompt has no task. A local (non remote) backend is not a remote agent.
 */
export function parseAntigravityLog(log: string, prompt = ""): { cloudSessionId: string | null; createdOnly: boolean } {
  const created = new RegExp(`Created conversation (${agyStarted(prompt)}) \\(backend=BACKEND_TYPE_REMOTE_[A-Z_]+\\)`, "i").exec(log)?.[1] ?? null;
  if (!created) return { cloudSessionId: null, createdOnly: false };
  const sent = log.includes(`Sending user message to conversation ${created}`);
  return sent ? { cloudSessionId: created, createdOnly: false } : { cloudSessionId: null, createdOnly: true };
}

/**
 * Remove the folder agy's log was written to, and never throw. On Windows agy (or a scanner) can still hold the log
 * for a moment after the terminal run ends, and `rmSync` then fails with EPERM or EBUSY; a leftover log folder must
 * not turn a started remote agent into a failed summon.
 */
export function removeLogDir(dir: string, rm: typeof fs.rmSync = fs.rmSync): void {
  try {
    rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  } catch {
    // Left for the OS temp cleaner.
  }
}

/** Why a remote agent's prompt cannot go on stdin (agy --help 1.5.23; audit round 1 for --print). */
const AGY_REMOTE_NO_STDIN = "its stdin form, --input-format stream-json, is for print mode only, and agy rejects --print with --remote-agent";

const NOT_SIGNED_IN =/sign in|signed in|log ?in|authenticat/i;

/**
 * Whether agy is signed in, from `agy usage`: it lists quotas when signed in and asks to sign in otherwise, and it
 * starts no session. Used as the summon's precondition and by `doctor`.
 */
export async function agySignInCheck(run: CliRunner = runCli, command: string = agyCommand()): Promise<{ ok: boolean; notFound: boolean; detail: string }> {
  const r = await run(command, ["usage"], { timeoutMs: 30_000 });
  if (r.notFound) return { ok: false, notFound: true, detail: brief(r) };
  if (r.timedOut) return { ok: false, notFound: false, detail: "agy usage did not answer within 30 s" };
  const text = r.stdout + r.stderr;
  const v = agyUsageVerdict(text, r.code);
  if (!v.checked) return { ok: false, notFound: false, detail: `could not check the agy sign-in (agy usage: ${v.detail.slice(0, 120)})` };
  if (!v.signedIn) return { ok: false, notFound: false, detail: `agy is not signed in (agy usage: ${v.detail.slice(0, 120)}): ${AGY_SIGN_IN_ADVICE}, then summon again` };
  return { ok: true, notFound: false, detail: `signed in (agy usage lists ${text.split(/\r?\n/).filter((l) => l.trim()).length} quota lines)` };
}

/**
 * The agy CLI has no way to read a remote conversation (audit `cloud-verify`, step 2): `--remote-agent --conversation
 * <id>` streams nothing for it, ACP `session/load` answers "Session not found" and `session/list` lists local sessions
 * only. The daemon's cloud reply poller reads them from agy's undocumented API instead (poller.ts, agy-remote-api.ts);
 * this note is shown only when that poller is not running for agy lanes (poller.ts agyPollerActive).
 */
export const AGY_NO_REPLY_PATH =
  "reply path: none without a tunnel; the cloud reply poller that reads agy remote conversations is off (it needs Windows, cloud set up (node dist/setup.js cloud), and AGENT_HUB_CLOUD_POLL not 0)";

export function antigravityRemote(run: CliRunner = runCli, command: string | (() => string) = agyCommand, pty: CliRunner = runInPty, send?: AgySendOptions): CloudProvider {
  const cmd = () => (typeof command === "function" ? command() : command);
  // Loaded on first use: the sender imports the poller, which imports this module.
  let sender: Promise<(spec: AgySendSpec) => Promise<AgySent>> | undefined;
  // A test that substitutes only `run` gets its recorder used for the terminal run too.
  const term = run === runCli ? pty : run;
  return {
    key: "antigravity",
    accounts: () => ["main"],
    start_cloud: {
      supported: true,
      mechanism: "agy --remote-agent [--project <p>] -i <prompt> under a pseudo terminal (agy rejects --print with --remote-agent)",
      verified: "unverified",
      run: async (spec) => {
        // A remote agent takes its first prompt only as `-i <prompt>`: `--input-format stream-json` (the stdin form the local
        // resume uses) is "Input format for print mode" (agy --help, 1.5.23), and agy rejects --print with --remote-agent.
        // Over the command-line limit nothing could start, so it is refused before anything runs, the sign-in check included.
        if (!fitsPtyCommandLine(cmd(), antigravityStartArgs(spec.prompt, spec.environmentId, path.join(os.tmpdir(), "agent-hub-agy-XXXXXX", "agy.log")))) {
          return { ok: false, cloudSessionId: null, url: null, unavailable: true, detail: tooLongForArgv("task", spec.prompt.length, "agy --remote-agent -i", AGY_REMOTE_NO_STDIN) };
        }
        // The precondition, checked before anything starts on the provider's side.
        const auth = await agySignInCheck(run, cmd());
        if (!auth.ok) return { ok: false, cloudSessionId: null, url: null, detail: auth.detail, unavailable: true };
        // agy's log is the reliable witness: a first-run picker can cover the screen while the remote start goes ahead.
        const logDir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-hub-agy-"));
        const logFile = path.join(logDir, "agy.log");
        let r;
        let fromLog: ReturnType<typeof parseAntigravityLog>;
        try {
          // `environmentId` carries the remote project id or name here (agy has no environment concept).
          r = await term(cmd(), antigravityStartArgs(spec.prompt, spec.environmentId, logFile), {
            cwd: spec.cwd,
            timeoutMs: 180_000,
            idleSec: 30,
            stopOnMatch: agyStarted(spec.prompt),
          });
          fromLog = parseAntigravityLog(fs.existsSync(logFile) ? fs.readFileSync(logFile, "utf8") : "", spec.prompt);
        } finally {
          removeLogDir(logDir);
        }
        const screen = r.stdout + r.stderr;
        const parsed = parseAntigravityOutput(screen, spec.prompt);
        if (fromLog.cloudSessionId) {
          return { ok: true, cloudSessionId: fromLog.cloudSessionId, url: parsed.url, detail: "started under a pseudo terminal (conversation id from agy's log)" };
        }
        // A conversation id on the screen wins over a log that shows the conversation created but no prompt sent yet:
        // agy stopped (idle limit, timeout) between the two log lines still showed the start on its screen.
        if (fromLog.createdOnly && !parsed.cloudSessionId) {
          return { ok: false, cloudSessionId: null, url: null, detail: `agy created a remote conversation but its log shows no prompt sent to it. Its screen ended with: ${screenTail(screen)}`, unavailable: false };
        }
        const signedOut = NOT_SIGNED_IN.test(screen) && !parsed.cloudSessionId;
        const out: CloudStarted = {
          ok: false,
          cloudSessionId: null,
          url: null,
          detail: signedOut
            ? `agy is not signed in: ${AGY_SIGN_IN_ADVICE}, then summon again`
            : r.notFound || r.spawnError
              ? brief(r)
              : `agy stopped without naming a remote conversation. Its screen ended with: ${screenTail(screen)}`,
          unavailable: r.notFound || r.spawnError !== undefined || signedOut,
        };
        if (r.notFound || r.spawnError) return out;
        // A conversation id on the screen is the only sign a remote agent was started; without one this reports a failure.
        return parsed.cloudSessionId ? { ...out, ...parsed, ok: true, detail: "started under a pseudo terminal" } : out;
      },
    },
    cloud_deliver: {
      supported: true,
      mechanism: AGY_SEND_MECHANISM,
      verified: "confirmed",
      timeoutMs: AGY_SEND_TIMEOUT_MS,
      // The same send as the provider module's cloud_push (channels/antigravity.ts): the CLI cannot take a message for a
      // remote agent off the command line, and gives no sign it arrived.
      run: async (spec) => {
        if (!spec.session) return { ok: false, permanent: true, detail: "the lane is unknown, so its remote conversation cannot be found; nothing was sent" };
        sender ??= import("./agy-remote-send.js").then((m) => m.agyRemoteSender(send));
        return (await sender)({ session: spec.session, envelope: spec.message, msgId: spec.msgId, signal: spec.signal });
      },
    },
    callback: "webhook_relay",
    noReplyPathWithoutTunnel: AGY_NO_REPLY_PATH,
    needs: ["agy installed and signed in (`agy acp --login`)", "a Remote Agents test session to learn whether MCP headers and egress are honoured"],
  };
}
