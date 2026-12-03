import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { SessionRecord } from "../session-db.js";
import type { ChannelOutcome, ChannelRequest, ControlRequest, ListingReport, Op, ProviderChannels } from "../wake.js";
import { sendToInbox } from "./claude-socket.js";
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
  /** A resume or start prompt is a command-line argument; past this size the message is refused with a reason. */
  maxPromptChars?: number;
  home?: string;
}

/** A session this channel has just resumed or started: live, whatever the listing says yet. */
interface LiveHint {
  at: number;
  pid?: number;
  configDir: string | null;
}

const BYPASS = "bypassPermissions";

function endpointString(s: SessionRecord, key: string): string | undefined {
  const v = s.channel_endpoint?.[key];
  return typeof v === "string" && v ? v : undefined;
}

/** The provider session id Claude Code knows the session by. */
function claudeSessionId(s: SessionRecord): string | undefined {
  return s.provider_session_id ?? undefined;
}

function configDirOf(s: SessionRecord, profiles: ClaudeProfile[]): string | null {
  const dir = endpointString(s, "config_dir");
  if (dir) return dir;
  const byAccount = profiles.find((p) => p.account === (s.account ?? "main"));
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
  const liveHintMs = options.liveHintMs ?? 120_000;
  const pidWaitMs = options.pidWaitMs ?? 8000;
  const maxPrompt = options.maxPromptChars ?? 24_000;
  const hints = new Map<string, LiveHint>();

  let cachedProfiles: { at: number; list: ClaudeProfile[] } | null = null;
  const profiles = (): ClaudeProfile[] => {
    if (options.profiles) return options.profiles();
    if (!cachedProfiles || Date.now() - cachedProfiles.at > 30_000) {
      cachedProfiles = { at: Date.now(), list: discoverProfiles(home) };
    }
    return cachedProfiles.list;
  };

  /** Every live session of every profile, keyed by Claude's session id. A session that is absent is unknown, not "not loaded". */
  async function list(): Promise<Map<string, ListingReport>> {
    const out = new Map<string, ListingReport>();
    const results = await Promise.allSettled(profiles().map((p) => listAgents(cmd, p.configDir)));
    const failures = results.filter((r): r is PromiseRejectedResult => r.status === "rejected");
    if (failures.length === results.length && results.length > 0) throw failures[0].reason;
    for (const r of results) {
      if (r.status !== "fulfilled") continue;
      for (const e of r.value) {
        // A listed entry whose process is gone is a leftover, not a session that can take a message.
        if (e.pid > 0 && !pidAlive(e.pid)) continue;
        out.set(e.sessionId, toReport(e));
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
      const alive = hint.pid ? pidAlive(hint.pid) : now - hint.at < liveHintMs;
      if (!alive || now - hint.at >= liveHintMs * 5) {
        hints.delete(id);
        continue;
      }
      // Resumed a moment ago and not listed yet: it is running the prompt it was resumed with.
      out.set(id, { state: "busy", ...(hint.pid ? { pid: hint.pid } : {}) });
    }
    return out;
  }

  const inboxOp = (verb: "wake" | "deliver"): Op<ChannelRequest> => ({
    supported: true,
    mechanism: "claude inbox socket",
    verified: "confirmed",
    run: async (req) => {
      const socket = endpointString(req.session, "socket");
      if (!socket) {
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
      const r = await sendToInbox({ socket, token: endpointString(req.session, "token") }, req.envelope);
      // The socket splices into a running turn at the next tool call; for an idle session it starts one.
      return r.ok ? { ok: true, detail: r.detail, mode: verb === "wake" ? "queue" : req.mode } : { ok: false, detail: r.detail };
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
    run: async (req): Promise<ChannelOutcome> => {
      const sid = claudeSessionId(req.session);
      if (!sid) return { ok: false, detail: "the session has no Claude session id to resume" };
      if (req.envelope.length > maxPrompt) return { ok: false, detail: `message of ${req.envelope.length} characters is too long for a command line` };
      const configDir = configDirOf(req.session, profiles());
      const r = await runClaude(cmd, ["--bg", "--resume", sid, req.envelope], {
        cwd: req.session.cwd ?? undefined,
        env: profileEnv(configDir),
        timeoutMs: 60_000,
      });
      if (r.spawnError) return { ok: false, detail: `claude could not be started: ${r.spawnError}` };
      const out = parseBackgrounded(r.stdout);
      if (out.copyId) {
        // The session was running after all: `--bg --resume` started a copy. Stop it; the session itself is live.
        await runClaude(cmd, ["stop", out.copyId], { env: profileEnv(configDir), timeoutMs: 15_000 });
        hints.set(sid, { at: Date.now(), configDir });
        return { ok: false, detail: `the session was already running; the copy claude started (${out.copyId}) was stopped and the message was not delivered by this attempt` };
      }
      if (r.timedOut && !out.shortId) {
        return { ok: false, ambiguous: true, detail: "claude --bg --resume did not answer in time and may have started the session" };
      }
      if (!out.shortId) {
        const why = (r.stderr || r.stdout).trim().replace(/\s+/g, " ").slice(0, 240);
        return { ok: false, detail: `claude --bg --resume refused: ${why || `exit ${r.code}`}` };
      }
      // The process exists now. Record it as live before looking for its pid, so a message that arrives
      // while the listing catches up is delivered to it instead of resuming a second copy.
      hints.set(sid, { at: Date.now(), configDir });
      const started = await findStarted(configDir, (e) => e.sessionId === sid || e.id === out.shortId);
      if (started) hints.set(sid, { at: Date.now(), configDir, pid: started.pid > 0 ? started.pid : undefined });
      return {
        ok: true,
        detail: `resumed in the background as ${out.shortId}`,
        session: {
          ...(started && started.pid > 0 ? { pid: started.pid } : {}),
          provider_session_id: sid,
          channel_type: "claude_socket",
          // The old process's socket and token are gone; the resumed session's SessionStart hook registers new ones.
          channel_endpoint: { config_dir: configDir, short_id: out.shortId, socket: null, token: null },
        },
      };
    },
  };

  const start: Op<ChannelRequest> = {
    supported: true,
    mechanism: "claude --bg",
    verified: "confirmed",
    run: async (req): Promise<ChannelOutcome> => {
      if (req.envelope.length > maxPrompt) return { ok: false, detail: `prompt of ${req.envelope.length} characters is too long for a command line` };
      const configDir = configDirOf(req.session, profiles());
      const r = await runClaude(cmd, ["--bg", ...(req.session.name ? ["--name", req.session.name] : []), req.envelope], {
        cwd: req.session.cwd ?? undefined,
        env: profileEnv(configDir),
        timeoutMs: 60_000,
      });
      if (r.spawnError) return { ok: false, detail: `claude could not be started: ${r.spawnError}` };
      const out = parseBackgrounded(r.stdout);
      if (!out.shortId) {
        if (r.timedOut) return { ok: false, ambiguous: true, detail: "claude --bg did not answer in time and may have started a session" };
        return { ok: false, detail: `claude --bg refused: ${(r.stderr || r.stdout).trim().replace(/\s+/g, " ").slice(0, 240) || `exit ${r.code}`}` };
      }
      const started = await findStarted(configDir, (e) => e.id === out.shortId);
      if (started) hints.set(started.sessionId, { at: Date.now(), configDir, pid: started.pid > 0 ? started.pid : undefined });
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
      const configDir = configDirOf(req.session, profiles());
      let target = endpointString(req.session, "short_id");
      if (!target && sid) {
        const e = (await listAgents(cmd, configDir).catch(() => [])).find((a) => a.sessionId === sid);
        if (e && e.kind !== "background") return { ok: false, detail: "an interactive session is ended by whoever owns its terminal; `claude stop` is for background sessions" };
        target = e?.id;
      }
      if (!target) return { ok: false, detail: "no background session id known for this session (not listed by claude agents)" };
      const r = await runClaude(cmd, ["stop", target], { env: profileEnv(configDir), timeoutMs: 20_000 });
      if (r.code !== 0) return { ok: false, detail: `claude stop ${target} failed: ${(r.stderr || r.stdout).trim().slice(0, 200)}` };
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
      const r = await runClaude(cmd, ["-p", req.envelope, "--cloud", cloudId, "--output-format", "json"], {
        env: profileEnv(configDirOf(req.session, profiles())),
        timeoutMs: 60_000,
      });
      if (r.timedOut) return { ok: false, ambiguous: true, detail: "claude -p --cloud did not answer in time" };
      return r.code === 0 ? { ok: true, detail: "queued into the cloud session" } : { ok: false, detail: `claude -p --cloud failed: ${(r.stderr || r.stdout).trim().slice(0, 200)}` };
    },
  };

  const notify: Op<ControlRequest> = {
    supported: true,
    mechanism: "Stop and Notification hooks (hooks/claude)",
    verified: "confirmed",
    run: async (req): Promise<ChannelOutcome> => {
      const dir = configDirOf(req.session, profiles()) ?? path.join(home, ".claude");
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
  };
}
