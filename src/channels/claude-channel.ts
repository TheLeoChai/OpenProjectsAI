import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { SessionRecord } from "../session-db.js";
import type { ChannelOutcome, ChannelRequest, ControlRequest, ListingReport, Op, ProviderChannels, TurnEnd } from "../wake.js";
import { claudeProfileMcpServers } from "../profile-mcp.js";
import { hubSessionEnv, providerEnv } from "./provider-env.js";
import { askModeRefusal, resumePosture, unrecordedPostureNotice } from "./resume-posture.js";
import { redactSecrets } from "../redact.js";
import { hubDirIn } from "../names.js";
import { fitEnvelope, MAX_SOCKET_ENVELOPE_CHARS, sendToInbox } from "./claude-socket.js";
import { appearsInTranscript, finalReply, sessionTranscriptIn, sizeOf, transcriptPathOf, transcriptShows } from "./claude-transcript.js";
import {
  accountOfConfigDir,
  defaultClaudeCommand,
  discoverProfiles,
  listAgents,
  parseBackgrounded,
  pidAlive,
  profileEnv,
  runClaude,
  toReport,
  type AgentEntry,
  type ClaudeCommand,
  type ClaudeProfile,
} from "./claude-cli.js";

export interface ClaudeChannelOptions {
  command?: ClaudeCommand;
  /** Profiles whose sessions `list` reads. Defaults to the ones found on this machine (claude-cli.ts). */
  profiles?: () => ClaudeProfile[];
  /**
   * How long a session the channel just resumed or started counts as live while `claude agents --json`
   * has not listed it yet. The process exists the moment `claude --bg` returns; the listing can trail it.
   * Without this a message sent right after a resume reads "not loaded" and resumes the session a second time.
   */
  liveHintMs?: number;
  /** How long to look for the new process's pid in the listing after `claude --bg` returns. */
  pidWaitMs?: number;
  /** A resume or start prompt is a command-line argument; past this size the rest goes to a file and the prompt points at it. */
  maxPromptChars?: number;
  /** The same for a message sent to the inbox socket (Claude Code drops a connection whose line is over 1,048,576 characters). */
  socketMaxChars?: number;
  /** Where the full text of a message that did not fit is written. Default `~/.openprojects/messages`. */
  spillDir?: string;
  /**
   * How long to wait, after writing to the socket, for the message to show up in the session's transcript. The socket
   * gives no receipt, so this is the only evidence of delivery; without it the attempt is reported as ambiguous.
   */
  confirmMs?: number;
  /** The Claude Code versions whose socket wire format this channel was written against. A newer one is refused into the fallback. */
  wireRange?: WireRange;
  /** Told once per distinct reason when the socket is refused (an unverified Claude Code version). Default: one line on stderr. */
  onWarning?: (message: string) => void;
  /** How long a retry of a message already written to the socket looks at the transcript again (it never writes it a second time). */
  recheckMs?: number;
  /**
   * How long a background session this channel resumed or started may take to register its inbox socket (its SessionStart
   * hook) before an idle one is stopped and resumed with the next message instead. Without the hook in its profile there
   * is no wait. Default 15 s.
   */
  registerWaitMs?: number;
  /** How long such a second resume has to show the message in the session's transcript before it is reported ambiguous. Default 30 s. */
  resumeConfirmMs?: number;
  /** How long the reply of a turn a resume started is waited for in the transcript before it is given up. Default 30 min. */
  replyWaitMs?: number;
  /**
   * After the turn a resume started ends, how often the background session is looked at until it is idle and stopped
   * (audit round 20, R20-6), and for how long in all. Defaults 30 s and 2 h.
   */
  idleStopPollMs?: number;
  idleStopMaxMs?: number;
  home?: string;
}

/** Socket support: from `min` (cross-session messaging on native Windows, v2.1.234) up to the last major.minor whose line format was checked. */
export interface WireRange {
  min: [number, number, number];
  maxMinor: [number, number];
  /** The newest version actually exercised live (documentation; shown in refusals). */
  tested: string;
}

export const WIRE_RANGE: WireRange = { min: [2, 1, 234], maxMinor: [2, 1], tested: "2.1.335" };

export function parseClaudeVersion(text: string): [number, number, number] | null {
  const m = /(\d+)\.(\d+)\.(\d+)/.exec(text);
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}

/** Why a Claude Code version is outside the range whose socket format is known, or null when it is inside. */
export function wireRefusal(version: [number, number, number], range: WireRange = WIRE_RANGE): string | null {
  const v = version.join(".");
  const [maj, min, patch] = version;
  if (maj < range.min[0] || (maj === range.min[0] && (min < range.min[1] || (min === range.min[1] && patch < range.min[2])))) {
    return `Claude Code ${v} is older than ${range.min.join(".")}, which introduced the inbox socket`;
  }
  if (maj > range.maxMinor[0] || (maj === range.maxMinor[0] && min > range.maxMinor[1])) {
    return `Claude Code ${v} is newer than ${range.maxMinor.join(".")}.x, the line format this channel was verified on (last exercised on ${range.tested}); the format may have changed`;
  }
  return null;
}

/**
 * What `claude --bg --resume` refusing means. Some answers are final until a person changes something (sign in, the
 * session is gone): those fail the message now, with what to do, instead of being retried for minutes while the sender's
 * later messages wait behind it. An untrusted folder is not final: the hub dispatched the agent there over ACP, which
 * asks for no trust, so a hub that still runs can bring it back with agent_resume (the ladder holds the message for
 * that); without such a hub it is retried inside the ladder's bound like anything else.
 */
export function classifyResumeRefusal(why: string, session: SessionRecord, sid: string): ChannelOutcome {
  const who = session.provider ?? `claude (${session.account ?? "main"})`;
  const cwd = session.cwd ?? "its working directory";
  const base = `claude --bg --resume refused: ${why}`;
  if (/workspace not trusted|trust prompt|trust this folder/i.test(why)) {
    return {
      ok: false,
      hubCanResume: true,
      detail: `${who} does not trust ${cwd}; open it once in ${who} (run \`claude\` in that folder and accept the trust prompt) or dispatch the agent with a cwd ${who} already trusts (${base})`,
    };
  }
  if (/not logged in|please log ?in|\/login|authentication required|invalid api key|oauth token (has )?expired|login required/i.test(why)) {
    return { ok: false, permanent: true, detail: `${who} is not signed in; run \`claude\` with that profile and sign in (/login), then send again (${base})` };
  }
  if (/no conversation found|session .*not found|could not find (a )?session|no session (found|with)/i.test(why)) {
    return { ok: false, permanent: true, detail: `${who} has no session ${sid} any more (its transcript is gone or belongs to another profile); dispatch a new agent (${base})` };
  }
  return { ok: false, detail: base };
}

/** A session this channel has just resumed or started: live, whatever the listing says yet. */
interface LiveHint {
  at: number;
  pid?: number;
  configDir: string | null;
}

const BYPASS = "bypassPermissions";

/**
 * The flags that give a resumed hub agent the permission posture its hub gave it. A `claude --bg` session has no ACP
 * client: a request it would ask about waits for a person at its terminal, and nobody comes. `claude --help` (2.1.337):
 * `--permission-mode` choices include "auto" and "dontAsk". The hub's `auto` becomes Claude's "auto": approved without asking,
 * Claude's own classifier still refusing what it finds risky (a refusal reaches the sender as a notice). "bypassPermissions"
 * would match more closely but `--bg` refuses it until a person accepts its disclaimer interactively ("--bg with
 * bypassPermissions requires accepting the disclaimer first", seen live), and the hub never accepts one. The hub's `deny`
 * becomes "dontAsk", which denies anything not pre-approved without asking. `auto` with a tool allowlist becomes "dontAsk"
 * too: Claude's tool names do not map exactly onto the hub's ACP kinds, and dontAsk still runs what Claude never asks
 * about (Read, Grep, Glob), which are the kinds an allowlist cannot exclude anyway. A session a person started keeps Claude's own mode; a hub-started one with no recorded mode is deny.
 */
export function claudeResumePostureArgs(session: SessionRecord): string[] {
  const posture = resumePosture(session);
  return posture === "full" ? ["--permission-mode", "auto"] : posture === "restricted" || posture === "deny" ? ["--permission-mode", "dontAsk"] : [];
}

/** Claude saying the permission mode it was given cannot be used for this account (it refused, or it warned and went on). */
const MODE_UNAVAILABLE = /(?:permission[- ]mode|\bauto mode\b)[^\n]{0,160}\b(?:not available|unavailable|not enabled|disabled|not supported|requires)\b/i;

function endpointString(s: SessionRecord, key: string): string | undefined {
  const v = s.channel_endpoint?.[key];
  return typeof v === "string" && v ? v : undefined;
}

/** The provider session id Claude Code knows the session by. */
function claudeSessionId(s: SessionRecord): string | undefined {
  return s.provider_session_id ?? undefined;
}

/**
 * The profile a session runs in: the one it recorded (its resume, or the CLI hook), else, for a session the hub started,
 * its provider's own CLAUDE_CONFIG_DIR in the hub's config (a provider of any name whose command is claude-agent-acp),
 * else the account's. A hook-registered session takes the hub provider's dir only when it names the same account.
 */
export function configDirOf(s: SessionRecord, profiles: ClaudeProfile[], home = os.homedir()): string | null {
  const dir = endpointString(s, "config_dir");
  if (dir) return dir;
  const account = s.account ?? "main";
  if (s.channel_endpoint?.cloud === true) {
    // A cloud lane the hub summoned: like a hub row, it runs in the profile the summon used. Since the review of fa48646 the
    // summon records it (`config_dir`, above); an older lane is looked up as the summon does (src/cloud/claude-cloud.ts,
    // claudeAccountDirs): a hub provider's CLAUDE_CONFIG_DIR that names this account, else the account's own profile.
    const named = providerEnv(s.provider).CLAUDE_CONFIG_DIR;
    if (named && accountOfConfigDir(named, home) === account) return named;
  } else if (/^acp-/i.test(s.cli_type ?? "")) {
    // A session the hub started. It recorded the dir it ran with (`config_dir`, null for the default profile) since R18-2;
    // an older row falls back to its provider's dir in the hub's config.
    if (s.channel_endpoint && "config_dir" in s.channel_endpoint && s.channel_endpoint.config_dir === null) return null;
    const own = hubSessionEnv(s).CLAUDE_CONFIG_DIR;
    if (own) return own;
  } else {
    // A session the person's own CLI hook registered keeps the profile it recorded: no `config_dir` means the default
    // `~/.claude` for the main account, whatever a hub provider of the same name points at (R18-4). A second-account hook
    // row without a dir (no socket) is looked up by its account, the person's own `~/.claude-<account>` first.
    if (account === "main") return null;
    const own = path.join(home, `.claude-${account}`);
    if (fs.existsSync(own)) return own;
  }
  const byAccount = profiles.find((p) => p.account === account);
  return byAccount?.configDir ?? null;
}

/**
 * The Claude channel of the delivery ladder (comms-contract.md 2.1), for every account:
 *
 *   wake / deliver  the session's inbox socket (named pipe on Windows): an idle session starts a turn,
 *                   a busy one reads the message between tool calls. No polling.
 *   resume          `claude --bg --resume <id> "<envelope>"`, only ever for a session the ladder proved stopped.
 *   status / list   `claude agents --json`, one process per profile for every session at once.
 *   start           `claude --bg "<prompt>"`.
 *   stop            `claude stop <id>` for a background session.
 *   cloud_push      `claude -p "<msg>" --cloud <id>`.
 *   notify          checks that the profile's Stop hook is installed (hooks/claude/*, scripts/sync-cli-configs.mjs).
 *
 * `steer` and `interrupt` are not declared: the socket splices into the running turn, so a steer is a
 * `deliver` with mode steer (the ladder then queues if that fails), and a Claude session the hub did not
 * start has no cancel.
 */
export function createClaudeChannels(options: ClaudeChannelOptions = {}): ProviderChannels {
  const cmd = options.command ?? defaultClaudeCommand();
  const home = options.home ?? os.homedir();
  const liveHintMs = options.liveHintMs ?? 30_000;
  const pidWaitMs = options.pidWaitMs ?? 3000;
  const maxPrompt = options.maxPromptChars ?? 8000;
  const socketMax = options.socketMaxChars ?? MAX_SOCKET_ENVELOPE_CHARS;
  const spillDir = options.spillDir ?? process.env.AGENT_HUB_SPILL_DIR ?? path.join(process.env.AGENT_HUB_HOME || hubDirIn(home), "messages");
  const confirmMs = options.confirmMs ?? 10_000;
  // OPENPROJECTS_CLAUDE_WIRE_MAX=2.2 widens the range to that major.minor without a release, once the live test has passed on it.
  const widened = /^(\d+)\.(\d+)$/.exec(process.env.AGENT_HUB_CLAUDE_WIRE_MAX ?? "");
  const wireRange = options.wireRange ?? (widened ? { ...WIRE_RANGE, maxMinor: [Number(widened[1]), Number(widened[2])] as [number, number] } : WIRE_RANGE);
  const recheckMs = options.recheckMs ?? 1500;
  const registerWaitMs = options.registerWaitMs ?? 15_000;
  const resumeConfirmMs = options.resumeConfirmMs ?? 30_000;
  const replyWaitMs = options.replyWaitMs ?? 30 * 60_000;
  const idleStopPollMs = options.idleStopPollMs ?? 30_000;
  const idleStopMaxMs = options.idleStopMaxMs ?? 2 * 60 * 60_000;
  /**
   * Stop a background session a resume started once its turn is over and `claude agents` lists it idle (audit round 20,
   * R20-6): left running, every resumed session kept its process and MCP servers until someone ran `claude stop`. A busy
   * or waiting one (a message reached it over its socket, or it asks a person) is looked at again every idleStopPollMs, for
   * up to idleStopMaxMs; one no longer listed is already gone. The next message resumes it again.
   */
  const stopWhenIdle = (sid: string, configDir: string | null, shortId: string): void => {
    const until = Date.now() + idleStopMaxMs;
    const look = async (): Promise<void> => {
      let entry: AgentEntry | undefined;
      try {
        // Only the background session this resume started, by the id `claude --bg` printed: never another session of the
        // same conversation, such as one the person resumed by hand after this one ended (review of PR #14, L3).
        entry = (await listAgents(cmd, configDir)).find((e) => e.id === shortId && e.sessionId === sid);
      } catch {
        if (Date.now() < until) return void setTimeout(() => void look(), idleStopPollMs).unref?.();
        return;
      }
      if (!entry || entry.kind !== "background") return;
      if (toReport(entry).state !== "idle") {
        if (Date.now() < until) setTimeout(() => void look(), idleStopPollMs).unref?.();
        else warn(`the resumed background session ${entry.id} (${sid}) was still ${toReport(entry).state} ${Math.round(idleStopMaxMs / 60_000)} min after its turn ended; it was left running`);
        return;
      }
      const r = await runClaude(cmd, ["stop", shortId], { env: profileEnv(configDir), timeoutMs: 20_000 });
      if (r.code === 0) hints.delete(sid);
      else warn(`claude stop ${shortId} failed after its resumed turn ended: ${redactSecrets((r.stderr || r.stdout).trim()).slice(0, 200)}`);
    };
    void look();
  };
  /** Whether a profile's settings install the hub's SessionStart hook: only then can a resumed session register a socket. */
  const hasSessionStartHook = (configDir: string | null): boolean => {
    try {
      return fs.readFileSync(path.join(configDir ?? path.join(home, ".claude"), "settings.json"), "utf8").includes("hooks/claude/session-start.mjs");
    } catch {
      return false;
    }
  };
  const warned = new Set<string>();
  const warn = (message: string) => {
    if (warned.has(message)) return;
    warned.add(message);
    (options.onWarning ?? ((m: string) => console.error(`[claude-channel] WARNING: ${m}`)))(message);
  };
  /**
   * Messages already written to a session's socket whose delivery was not seen: msg_id to where the transcript ended before
   * the write. They are never written again (a late message would show twice); a retry only looks at the transcript again.
   */
  const written = new Map<string, { at: number; offset: number }>();
  const noteWritten = (msgId: string, offset: number) => {
    const now = Date.now();
    for (const [id, w] of written) if (now - w.at > 60 * 60_000) written.delete(id);
    if (written.size >= 2000) written.delete(written.keys().next().value as string);
    written.set(msgId, { at: now, offset });
  };
  const hints = new Map<string, LiveHint>();
  /** Sessions this channel resumed whose process never showed up in the listing and is not known to be alive: not loaded. */
  const released = new Set<string>();
  /** Profiles of sessions this channel touched, scanned even when discovery would not find them: a session must be looked for where it was resumed. */
  const extraProfiles = new Map<string, ClaudeProfile>();
  const markLive = (id: string, hint: LiveHint) => {
    hints.set(id, hint);
    released.delete(id);
    if (hint.configDir) extraProfiles.set(hint.configDir.toLowerCase(), { account: accountOfConfigDir(hint.configDir, home), configDir: hint.configDir });
  };

  let versionCache: { at: number; refusal: string | null } | null = null;
  /** Whether the installed Claude Code is one whose socket line format is known. An unreadable version is not a refusal: the transcript check still guards. */
  async function socketRefusal(): Promise<string | null> {
    if (versionCache && Date.now() - versionCache.at < 10 * 60_000) return versionCache.refusal;
    let refusal: string | null = null;
    const r = await runClaude(cmd, ["--version"], { env: profileEnv(null), timeoutMs: 10_000 });
    const v = r.code === 0 ? parseClaudeVersion(r.stdout) : null;
    if (v) refusal = wireRefusal(v, wireRange);
    if (refusal) warn(`the Claude inbox socket is not being used: ${refusal}. Messages to Claude sessions wait for their Stop hook until the range is widened (AGENT_HUB_CLAUDE_WIRE_MAX) after the live test passes.`);
    versionCache = { at: Date.now(), refusal };
    return refusal;
  }

  let cachedProfiles: { at: number; list: ClaudeProfile[] } | null = null;
  const profiles = (): ClaudeProfile[] => {
    if (options.profiles) return options.profiles();
    if (!cachedProfiles || Date.now() - cachedProfiles.at > 30_000) {
      cachedProfiles = { at: Date.now(), list: discoverProfiles(home) };
    }
    return cachedProfiles.list;
  };

  /**
   * Every live session of every profile, keyed by Claude's session id. A session that is absent is unknown, not
   * "not loaded", with one exception: a session this channel resumed whose process never appeared and is not
   * known to be alive is reported `notLoaded`, so the next message resumes it instead of waiting forever.
   */
  async function list(): Promise<Map<string, ListingReport>> {
    const out = new Map<string, ListingReport>();
    const scan = new Map<string, ClaudeProfile>();
    for (const p of [...profiles(), ...extraProfiles.values()]) scan.set((p.configDir ?? "").toLowerCase(), p);
    const results = await Promise.allSettled([...scan.values()].map((p) => listAgents(cmd, p.configDir)));
    const failures = results.filter((r): r is PromiseRejectedResult => r.status === "rejected");
    if (failures.length === results.length && results.length > 0) throw failures[0].reason;
    for (const r of results) {
      if (r.status !== "fulfilled") continue;
      for (const e of r.value) {
        // A listed entry whose process is gone is a leftover, not a session that can take a message.
        if (e.pid > 0 && !pidAlive(e.pid)) continue;
        out.set(e.sessionId, toReport(e));
        released.delete(e.sessionId);
      }
    }
    const now = Date.now();
    for (const [id, hint] of hints) {
      const listed = out.get(id);
      if (listed) {
        // The listing has caught up: it is the authority again.
        if (listed.pid && (!hint.pid || listed.pid === hint.pid || !pidAlive(hint.pid))) hints.delete(id);
        continue;
      }
      if (hint.pid) {
        // A known process: live while it runs. When it is gone the engine reads the dead pid as stopped.
        if (!pidAlive(hint.pid) || now - hint.at >= liveHintMs * 5) hints.delete(id);
        else out.set(id, { state: "busy", pid: hint.pid });
      } else if (now - hint.at < liveHintMs) {
        // Resumed a moment ago and not listed yet: it is running the prompt it was resumed with.
        out.set(id, { state: "busy" });
      } else {
        // No process was ever seen and the window is over: it did not come up, or it died. Release it.
        hints.delete(id);
        released.add(id);
      }
    }
    for (const id of released) if (!out.has(id)) out.set(id, { state: "notLoaded" });
    if (released.size > 1000) released.delete(released.values().next().value as string);
    return out;
  }

  const inboxOp = (verb: "wake" | "deliver"): Op<ChannelRequest> => ({
    supported: true,
    mechanism: "claude inbox socket",
    verified: "confirmed",
    run: async (req) => {
      const socket = endpointString(req.session, "socket");
      if (!socket) {
        // An idle background session that will never register a socket is resumed again instead; a busy one (deliver) waits.
        const again = verb === "wake" ? await reResume(req) : null;
        if (again) return again;
        return {
          ok: false,
          detail: "no inbox socket registered for this session (its SessionStart hook has not reported one, or it was resumed and has not re-registered yet)",
        };
      }
      // Claude Code holds a message from a sender that does not identify as bypassing for a session that does,
      // and drops it unanswered after five minutes when no human is at the terminal.
      if (req.session.channel_endpoint?.permission_mode === BYPASS && !req.session.human_attended) {
        return { ok: false, detail: "the session bypasses permission prompts, so Claude Code would hold a socket message for approval; left for its Stop hook" };
      }
      const msgId = req.message.msg_id;
      const mode = verb === "wake" ? "queue" : req.mode;
      const transcript = transcriptPathOf(req.session, home);

      // A copy that is already in the transcript (a late write, an earlier attempt, a daemon restart, a Stop-hook drain) is the
      // delivery: never write the same message twice.
      if (transcript && transcriptShows(transcript, msgId)) {
        written.delete(msgId);
        return { ok: true, detail: "already in the session's transcript; not written again", mode };
      }
      const prior = written.get(msgId);
      if (prior) {
        // Written before and not seen. Writing it again would show it twice if the first one is only late. Look again, from
        // where the transcript ended before the first write (from the start if it has been compacted since).
        if (transcript && (await appearsInTranscript(transcript, prior.offset, msgId, recheckMs))) {
          written.delete(msgId);
          return { ok: true, detail: "seen in the session's transcript (it arrived late); not written again", mode };
        }
        return {
          ok: false,
          ambiguous: true,
          detail: `already written to the inbox socket ${Math.round((Date.now() - prior.at) / 1000)} s ago and not seen in the transcript; not written again. The ladder keeps it pending and asks confirm(), which looks in the transcript`,
        };
      }

      const refusal = await socketRefusal();
      if (refusal) return { ok: false, detail: `not using the inbox socket: ${refusal}; left for the Stop-hook drain` };

      const fit = fitEnvelope(req.envelope, socketMax, msgId, spillDir);
      const from = transcript ? sizeOf(transcript) : 0;
      const sent = await sendToInbox({ socket, token: endpointString(req.session, "token") }, fit.text);
      if (!sent.ok) return { ok: false, detail: sent.detail };
      // Written. From here on this id is never written to a socket again by this channel.
      noteWritten(msgId, from);
      // The socket sends no receipt. Delivered means the message is in the session's own transcript.
      if (!transcript) {
        return { ok: false, ambiguous: true, detail: "written to the inbox socket, but the session's transcript is unknown, so there is no evidence it was received; not written again" };
      }
      const seen = await appearsInTranscript(transcript, from, msgId, confirmMs);
      if (!seen) {
        return {
          ok: false,
          ambiguous: true,
          detail: `written to the inbox socket, but the message did not appear in the session's transcript within ${Math.round(confirmMs / 1000)} s (a changed wire format, a session that does not accept cross-session messages, a message held for approval, or just late); it is not written again; the ladder keeps it pending until confirm() finds it in the transcript or the deadline settles it as unconfirmed`,
        };
      }
      written.delete(msgId);
      // The socket splices into a running turn at the next tool call; for an idle session it starts one.
      return {
        ok: true,
        detail: `seen in the session's transcript${fit.spilled ? `; ${req.envelope.length} characters, the rest is in ${fit.spilled}` : ""}`,
        mode,
        // A session the channel resumed was told its final reply goes back to the sender (it has no hub tools).
        ...(req.session.channel_endpoint?.reply_relay === true ? { reply: finalReply(transcript, from, msgId, replyWaitMs) } : {}),
      };
    },
  });

  /** The pid of the process `claude --bg` just started, from the listing; undefined if it does not show up in time. */
  async function findStarted(configDir: string | null, match: (e: AgentEntry) => boolean): Promise<AgentEntry | undefined> {
    const deadline = Date.now() + pidWaitMs;
    for (;;) {
      try {
        const hit = (await listAgents(cmd, configDir, { timeoutMs: 8000 })).find(match);
        if (hit) return hit;
      } catch {
        // The listing trailing or failing is what the hint is for.
      }
      if (Date.now() >= deadline) return undefined;
      await new Promise((r) => setTimeout(r, 250));
    }
  }

  const resume: Op<ChannelRequest> = {
    supported: true,
    mechanism: "claude --bg --resume",
    verified: "confirmed",
    relaysReply: true,
    run: (req) => runResume(req),
  };

  /**
   * A resumed hub agent gets its uplink to the daemon that resumed it, and the profile's own MCP servers except any
   * agent-hub (design rule 2, src/profile-mcp.ts). `--strict-mcp-config` stays: without it Claude Code loads every
   * server in the profile, which on a machine with agent-hub installed is a second, unrelated hub (seen in a resumed
   * transcript). The config holds a secret scoped to this session, so it goes in a file under the hub's home (one per
   * session, replaced on the next resume) rather than on the command line.
   */
  function mcpArgs(req: ChannelRequest, sid: string, configDir: string | null): string[] {
    if (!req.uplink) return [];
    const dir = path.join(path.dirname(spillDir), "resume-mcp");
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, `${sid.replace(/[^\w.-]/g, "_")}.json`);
    const { name, ...server } = req.uplink;
    const profile = claudeProfileMcpServers(configDir ?? undefined, req.session.cwd ?? undefined, home).servers;
    const servers = { ...profile, [name]: { type: "stdio", ...server } };
    fs.writeFileSync(file, JSON.stringify({ mcpServers: servers }, null, 2), { mode: 0o600 });
    return ["--strict-mcp-config", "--mcp-config", file];
  }

  /** `claude --bg --resume <id> "<envelope>"`: the resume op, and the second resume of a background session that never registered a socket. */
  async function runResume(req: ChannelRequest): Promise<ChannelOutcome> {
    {
      const sid = claudeSessionId(req.session);
      if (!sid) return { ok: false, detail: "the session has no Claude session id to resume" };
      // An `ask` agent's requests go to agent_permission; a background session can only wait for a person at its terminal.
      if (resumePosture(req.session) === "ask") return askModeRefusal(req.session, "claude --bg session");
      const prompt = fitEnvelope(req.envelope, maxPrompt, req.message.msg_id, spillDir).text;
      const configDir = configDirOf(req.session, profiles(), home);
      // `claude --bg --resume` answers with a short id before it looks for the session, so a session that is not in this
      // profile would be reported resumed and the message lost (R18-2). Claude Code keeps every session's transcript in
      // `<profile>/projects/<folder>/<id>.jsonl`: without one here there is nothing to resume, and the sender is told.
      // The transcript path a hook recorded is Claude Code's own file for this session, in the profile it recorded.
      const given = endpointString(req.session, "transcript_path");
      const own = (given && fs.existsSync(given) ? given : undefined) ?? sessionTranscriptIn(configDir ?? path.join(home, ".claude"), sid);
      if (!own) {
        const where = configDir ?? path.join(home, ".claude");
        return { ok: false, permanent: true, detail: `${req.session.provider ?? "claude"} (${accountOfConfigDir(configDir, home)}) has no session ${sid} in ${where} (no transcript under its projects folder), so it cannot be resumed there; the message was not delivered. Dispatch a new agent` };
      }
      const before: string | undefined = own;
      const from = before ? sizeOf(before) : 0;
      // `--mcp-config` takes several values: before `--resume`, or it swallows the prompt (seen live).
      const posture = claudeResumePostureArgs(req.session);
      const resumeWith = (flags: string[]) =>
        runClaude(cmd, ["--bg", ...flags, ...mcpArgs(req, sid, configDir), "--resume", sid, prompt], {
          cwd: req.session.cwd ?? undefined,
          env: profileEnv(configDir),
          timeoutMs: 60_000,
        });
      let r = await resumeWith(posture);
      // A permission mode this account cannot use: refused before anything started, so resumed once more with Claude's
      // default, and the sender told (a request in that mode waits for a person). Warned and run anyway: told the same.
      let modeNotice: string | undefined;
      const said = (x: { stdout: string; stderr: string }) => `${x.stderr}\n${x.stdout}`.match(MODE_UNAVAILABLE)?.[0]?.trim();
      const unavailable = posture.length && !r.spawnError ? said(r) : undefined;
      if (unavailable) {
        const why = `claude refused or ignored ${posture.join(" ")} for this account ("${redactSecrets(unavailable).slice(0, 200)}")`;
        // A deny or allowlisted agent must not fall back: Claude's default is the profile's defaultMode, which may be
        // acceptEdits. Refused instead, and a session that started anyway in another mode is stopped.
        if (posture.includes("dontAsk")) {
          const startedId = parseBackgrounded(r.stdout).shortId;
          if (startedId) await runClaude(cmd, ["stop", startedId], { env: profileEnv(configDir), timeoutMs: 15_000 });
          return {
            ok: false,
            permanent: true,
            detail: `${why}; this agent's permissions (deny, or a tool allowlist) need that mode, so it was not resumed${startedId ? ` (the session claude started, ${startedId}, was stopped)` : ""}`,
          };
        }
        if (!parseBackgrounded(r.stdout).shortId) {
          r = await resumeWith([]);
          modeNotice = `${why}, so it was resumed in Claude's default permission mode, where a permission request waits for a person at its terminal`;
        } else modeNotice = `${why}; it is running in whatever mode claude chose instead`;
      }
      if (r.spawnError) return { ok: false, ...(r.refused ? { permanent: true } : {}), detail: `claude could not be started (${r.spawnError}); nothing was started` };
      const out = parseBackgrounded(r.stdout);
      if (out.copyId) {
        // The session was running after all: `--bg --resume` started a copy. Stop it; the session itself is live.
        await runClaude(cmd, ["stop", out.copyId], { env: profileEnv(configDir), timeoutMs: 15_000 });
        markLive(sid, { at: Date.now(), configDir });
        return { ok: false, detail: `the session was already running; the copy claude started (${out.copyId}) was stopped and the message was not delivered by this attempt` };
      }
      if (r.timedOut && !out.shortId) {
        return { ok: false, ambiguous: true, detail: "claude --bg --resume did not answer in time and may have started the session" };
      }
      if (!out.shortId) {
        const why = redactSecrets((r.stderr || r.stdout).trim()).replace(/\s+/g, " ").slice(0, 240);
        return classifyResumeRefusal(why || `exit ${r.code}`, req.session, sid);
      }
      // The process exists now. Record it as live before looking for its pid, so a message that arrives
      // while the listing catches up is delivered to it instead of resuming a second copy.
      markLive(sid, { at: Date.now(), configDir });
      const started = await findStarted(configDir, (e) => e.sessionId === sid || e.id === out.shortId);
      // The window for a process that never shows up starts now, after the look for its pid, not when claude exited.
      markLive(sid, { at: Date.now(), configDir, pid: started && started.pid > 0 ? started.pid : undefined });
      // The resumed process has at most its uplink, and the envelope says to answer in the final reply: that goes back to the sender.
      const transcript = before ?? transcriptPathOf({ ...req.session, channel_endpoint: { ...(req.session.channel_endpoint ?? {}), config_dir: configDir } }, home);
      return {
        ok: true,
        reply: (transcript
          ? finalReply(transcript, before ? from : 0, req.message.msg_id, replyWaitMs)
          : Promise.resolve<TurnEnd>({ text: null, ended: false, note: "the session's transcript could not be found, so the turn was not observed" })
        ).then((end) => {
          // The turn it was resumed for is over (or no longer watched): the background session is stopped once idle, not
          // left running with its MCP servers (R20-6).
          stopWhenIdle(sid, configDir, out.shortId!);
          // A hub-started session with no recorded posture resumes in dontAsk, and the sender is told why (R19-2).
          const notice = [unrecordedPostureNotice(req.session, "Claude's dontAsk mode, --permission-mode dontAsk"), modeNotice].filter(Boolean).join(". ");
          return notice ? { ...end, notice } : end;
        }),
        detail: `resumed in the background as ${out.shortId}`,
        session: {
          ...(started && started.pid > 0 ? { pid: started.pid } : {}),
          provider_session_id: sid,
          channel_type: "claude_socket",
          // The old process's socket and token are gone; the resumed session's SessionStart hook registers new ones.
          // When it was resumed, so a message to it can tell how long it has had to register a socket.
          channel_endpoint: { config_dir: configDir, short_id: out.shortId, socket: null, token: null, resumed_at: new Date().toISOString(), reply_relay: true },
        },
      };
    }
  }

  /**
   * A background session (`claude --bg`) with no inbox socket. Its socket only reaches the hub through the SessionStart
   * hook, so on a profile without that hook it never does, and the idle session is never stopped either (so it is never
   * resumed): the message would wait for good. After `registerWaitMs` (at once without the hook) an idle one is stopped and
   * resumed with this message. Exactly once: a copy already in the transcript is the delivery, and the new resume counts as
   * delivered only when the message shows up in the transcript; otherwise it is ambiguous and the ladder's confirm() decides.
   */
  async function reResume(req: ChannelRequest): Promise<ChannelOutcome | null> {
    const s = req.session;
    // Stopping and resuming the session is a real model turn; a notice is not worth one and waits for the next real message.
    if (req.message.system === true) return { ok: false, detail: "the background session has no inbox socket, and a notice never resumes a session; it waits for the next real message" };
    const shortId = endpointString(s, "short_id");
    const sid = claudeSessionId(s);
    if (!shortId || !sid || s.channel_type !== "claude_socket") return null;
    const configDir = configDirOf(s, profiles(), home);
    const resumedAt = Date.parse(endpointString(s, "resumed_at") ?? "");
    const waitMs = hasSessionStartHook(configDir) ? registerWaitMs : 0;
    if (Number.isFinite(resumedAt) && Date.now() - resumedAt < waitMs) {
      return { ok: false, detail: `the resumed background session has not registered its inbox socket yet; waiting up to ${Math.round(waitMs / 1000)} s for its SessionStart hook, then it is resumed again with this message` };
    }
    const msgId = req.message.msg_id;
    let transcript = transcriptPathOf(s, home);
    if (transcript && transcriptShows(transcript, msgId)) return { ok: true, detail: "already in the session's transcript; not sent again", mode: "queue" };
    let listed: AgentEntry | undefined;
    try {
      listed = (await listAgents(cmd, configDir)).find((e) => e.sessionId === sid);
    } catch (e) {
      return { ok: false, detail: `cannot read claude agents to check the background session is idle: ${e instanceof Error ? e.message : String(e)}` };
    }
    if (listed && toReport(listed).state !== "idle") {
      return { ok: false, detail: `the background session has no inbox socket and is ${toReport(listed).state}; it is resumed with this message once it is idle` };
    }
    const target = listed?.id ?? shortId;
    if (listed) {
      const r = await runClaude(cmd, ["stop", target], { env: profileEnv(configDir), timeoutMs: 20_000 });
      if (r.code !== 0) return { ok: false, detail: `claude stop ${target} failed before resuming again: ${redactSecrets((r.stderr || r.stdout).trim()).slice(0, 200)}` };
      // `--bg --resume` of a session that is still running starts a copy instead: wait for the process to end.
      for (const end = Date.now() + 5000; listed.pid > 0 && pidAlive(listed.pid) && Date.now() < end; ) await new Promise((r) => setTimeout(r, 100));
    }
    hints.delete(sid);
    const from = transcript ? sizeOf(transcript) : 0;
    const out = await runResume(req);
    if (!out.ok) return out;
    transcript ??= transcriptPathOf(s, home);
    if (transcript && (await appearsInTranscript(transcript, from, msgId, resumeConfirmMs))) {
      return { ...out, mode: "queue", detail: `stopped idle background session ${target} (no inbox socket) and ${out.detail}; seen in the transcript` };
    }
    return {
      ...out,
      ok: false,
      ambiguous: true,
      detail: `stopped idle background session ${target} (no inbox socket) and ${out.detail}, but the message did not appear in its transcript within ${Math.round(resumeConfirmMs / 1000)} s; not sent again, the ladder's confirm() looks for it`,
    };
  }

  const start: Op<ChannelRequest> = {
    supported: true,
    mechanism: "claude --bg",
    verified: "confirmed",
    run: async (req): Promise<ChannelOutcome> => {
      const prompt = fitEnvelope(req.envelope, maxPrompt, req.message.msg_id, spillDir).text;
      const configDir = configDirOf(req.session, profiles(), home);
      const r = await runClaude(cmd, ["--bg", ...(req.session.name ? ["--name", req.session.name] : []), prompt], {
        cwd: req.session.cwd ?? undefined,
        env: profileEnv(configDir),
        timeoutMs: 60_000,
      });
      if (r.spawnError) return { ok: false, ...(r.refused ? { permanent: true } : {}), detail: `claude could not be started (${r.spawnError}); nothing was started` };
      const out = parseBackgrounded(r.stdout);
      if (!out.shortId) {
        if (r.timedOut) return { ok: false, ambiguous: true, detail: "claude --bg did not answer in time and may have started a session" };
        return { ok: false, detail: `claude --bg refused: ${redactSecrets((r.stderr || r.stdout).trim()).replace(/\s+/g, " ").slice(0, 240) || `exit ${r.code}`}` };
      }
      const started = await findStarted(configDir, (e) => e.id === out.shortId);
      if (started) markLive(started.sessionId, { at: Date.now(), configDir, pid: started.pid > 0 ? started.pid : undefined });
      return {
        ok: true,
        detail: `started in the background as ${out.shortId}`,
        session: {
          ...(started && started.pid > 0 ? { pid: started.pid } : {}),
          ...(started ? { provider_session_id: started.sessionId } : {}),
          channel_type: "claude_socket",
          channel_endpoint: { config_dir: configDir, short_id: out.shortId },
        },
      };
    },
  };

  const stop: Op<ControlRequest> = {
    supported: true,
    mechanism: "claude stop",
    verified: "confirmed",
    run: async (req): Promise<ChannelOutcome> => {
      const sid = claudeSessionId(req.session);
      const configDir = configDirOf(req.session, profiles(), home);
      let target = endpointString(req.session, "short_id");
      if (!target && sid) {
        const e = (await listAgents(cmd, configDir).catch(() => [])).find((a) => a.sessionId === sid);
        if (e && e.kind !== "background") return { ok: false, detail: "an interactive session is ended by whoever owns its terminal; `claude stop` is for background sessions" };
        target = e?.id;
      }
      if (!target) return { ok: false, detail: "no background session id known for this session (not listed by claude agents)" };
      const r = await runClaude(cmd, ["stop", target], { env: profileEnv(configDir), timeoutMs: 20_000 });
      if (r.code !== 0) return { ok: false, detail: `claude stop ${target} failed: ${redactSecrets((r.stderr || r.stdout).trim()).slice(0, 200)}` };
      if (sid) hints.delete(sid);
      return { ok: true, detail: `stopped ${target}` };
    },
  };

  const cloudPush: Op<ChannelRequest> = {
    supported: true,
    mechanism: "claude -p --cloud",
    verified: "unverified",
    run: async (req): Promise<ChannelOutcome> => {
      const cloudId = claudeSessionId(req.session);
      if (!cloudId) return { ok: false, detail: "no cloud session id" };
      // The message goes on stdin, never the command line: Windows caps a command line at 32,767 characters, so a long
      // message as an argument could never start (audit round 10 F1). "You can also pipe the message on stdin instead of
      // passing it as an argument: echo "your message" | claude -p --cloud <session-id>" (code.claude.com/docs/en/claude-code-on-the-web).
      const r = await runClaude(cmd, ["-p", "--cloud", cloudId, "--output-format", "json"], {
        env: profileEnv(configDirOf(req.session, profiles(), home)),
        timeoutMs: 60_000,
        input: req.envelope,
      });
      // Nothing was started, so nothing reached the session. The rule of a local resume or start: only a refused binary
      // (a .cmd that is not an npm shim) is final; anything else (claude missing part way through an upgrade, an npm shim
      // whose script is not there yet) is retried inside the ladder's bound, then failed with one notice.
      if (r.spawnError) {
        return { ok: false, ...(r.refused ? { permanent: true } : { notStarted: true }), detail: `claude could not be started (${r.spawnError}); nothing was sent to the cloud session` };
      }
      if (r.timedOut) return { ok: false, ambiguous: true, detail: "claude -p --cloud did not answer in time" };
      return r.code === 0 ? { ok: true, detail: "queued into the cloud session" } : { ok: false, detail: `claude -p --cloud failed: ${redactSecrets((r.stderr || r.stdout).trim()).slice(0, 200) || `exit ${r.code}`}` };
    },
  };

  const notify: Op<ControlRequest> = {
    supported: true,
    mechanism: "Stop and Notification hooks (hooks/claude)",
    verified: "confirmed",
    run: async (req): Promise<ChannelOutcome> => {
      const dir = configDirOf(req.session, profiles(), home) ?? path.join(home, ".claude");
      try {
        const settings = fs.readFileSync(path.join(dir, "settings.json"), "utf8");
        const has = (name: string) => settings.includes(`hooks/claude/${name}`);
        const missing = ["session-start.mjs", "stop.mjs", "notification.mjs"].filter((n) => !has(n));
        return missing.length
          ? { ok: false, detail: `${accountOfConfigDir(dir, home)} profile lacks hooks: ${missing.join(", ")}; run: node scripts/sync-cli-configs.mjs --claude-hooks --apply` }
          : { ok: true, detail: `all three hooks are installed in ${path.join(dir, "settings.json")}` };
      } catch (e) {
        return { ok: false, detail: `cannot read ${path.join(dir, "settings.json")}: ${e instanceof Error ? e.message : String(e)}` };
      }
    },
  };

  return {
    key: "claude",
    ops: { wake: inboxOp("wake"), deliver: inboxOp("deliver"), resume, start, stop, cloud_push: cloudPush, notify },
    list,
    // The ladder never resends an ambiguous write; it parks the message and asks here. The socket sends no receipt, so the
    // only evidence is the session's own transcript, read the same way the write itself checks it.
    confirm: async (session, message) => {
      const transcript = transcriptPathOf(session, home);
      if (!transcript || !transcriptShows(transcript, message.msg_id)) return false;
      written.delete(message.msg_id);
      return true;
    },
  };
}
