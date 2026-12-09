import type { AgentEvent } from "./events.js";
import type { ChannelType, SessionRecord } from "./session-db.js";

/**
 * Where to push a completed turn so the orchestrator starts thinking again.
 *
 * Claude Code has no inbound channel — it can only listen outward, which is what
 * the websocket in `events.ts` is for. OpenCode does have one: `opencode serve`
 * exposes `POST /session/:id/prompt_async`, so a finished agent turn can be
 * injected straight into a live session and wake it. Registering a target here
 * is what turns "poll for the reply" into "be told about the reply".
 *
 * The live-wake channels of the communication contract (claude_socket, codex_queue, resume) are not
 * wake targets: they are ops of a provider's `ProviderChannels` below, used by the delivery ladder.
 */
export interface WakeTarget {
  kind: "opencode" | "webhook";
  /** Base URL of the orchestrator's server, e.g. http://127.0.0.1:4096 */
  url: string;
  /** OpenCode session to inject into. Required for kind "opencode". */
  sessionId?: string;
  /** Optional OpenCode agent/model overrides for the injected message. */
  agent?: string;
  model?: string;
  /** Only wake for this agent. Omit to wake on every agent's turn. */
  onlyAgentId?: string;
  /** Bearer token, if the orchestrator's server wants one. */
  token?: string;
  registeredAt: string;
}

export interface WakeResult {
  ok: boolean;
  status?: number;
  detail?: string;
}

// ---------------------------------------------------------------------------
// Delivery ladder channel interface (comms-contract.md 1.3, 1.8), version 2.
//
// The shapes mirror the contract's `Op<S>` union so a provider descriptor's ops adapt to them one
// to one: an op is either supported, with a mechanism and a `run`, or it declares
// `supported: false` with the op the ladder should fall back to. A fallback is honoured for EVERY
// op, not only deliver (for example `steer` unsupported, fallback `interrupt`; `wake` unsupported,
// fallback `deliver`), but only to an op that is legal for the recipient's state: nothing but
// `resume` is ever used on a stopped session, and `resume` is never used on a live one.
//
// This is the one registry: the daemon asks `ChannelRegistry.forSession` for the provider of a
// session and never names a provider itself. Provider modules (src/channels/*) export a
// `ProviderChannels[]` from src/channels/index.ts, which daemon-entry loads (delivery/channels.ts).
// ---------------------------------------------------------------------------

/** What a provider's own listing says about a session (normalised: busy, waiting, idle, notLoaded). */
export type ListingStatus = "busy" | "waiting" | "idle" | "notLoaded";

/** One session as the provider's listing reports it (`claude agents --json`, the Codex app-server...). */
export interface ListingReport {
  state: ListingStatus;
  /** The process that holds the session, when the listing says. Written back to the session row. */
  pid?: number;
  /** What a `waiting` session is blocked on (a permission, a question). */
  waitingFor?: string;
}

/**
 * What a channel learned about the session it just touched, written back to the session row by the
 * engine before the claim on a resume is released: the pid and channel of a resumed or started
 * process are what keep the next message from resuming it again.
 */
export interface SessionHandle {
  pid?: number;
  /** Start-time identity of the pid, so a reused pid is not mistaken for the session. */
  pid_identity?: string;
  provider_session_id?: string;
  channel_type?: ChannelType;
  /** Merged into the session's channel_endpoint (socket path, token, URL...). */
  channel_endpoint?: Record<string, unknown>;
}

/** Ops that carry a message to a session. `start` carries the first prompt of a new session. */
export type DeliveryOpName = "wake" | "deliver" | "steer" | "interrupt" | "resume" | "cloud_push" | "start";
/** Ops that act on the session itself. `notify` installs or checks how this provider reports turn ends. */
export type ControlOpName = "stop" | "notify";
export type LadderOpName = DeliveryOpName | ControlOpName;

/** A stdio MCP server: what a CLI's own MCP config file names (`command`, `args`, `env`). */
export interface StdioServerSpec {
  name: string;
  command: string;
  args: string[];
  env: Record<string, string>;
}

export interface ChannelRequest {
  session: SessionRecord;
  /** `system`: a notice or receipt the daemon wrote, which must never start a session that is not running. */
  message: { msg_id: string; kind: string; body: string; from_session_id: string; system?: boolean };
  /** The provider-neutral envelope the receiving model sees (comms-contract.md 1.3, rule 4). */
  envelope: string;
  mode: "steer" | "queue";
  /**
   * For a resume of an agent a hub started: the one MCP server the resumed process should have, its uplink to the
   * daemon that resumed it. A channel that can choose the process's MCP servers gives it this and nothing else, so the
   * vendor profile's own servers (which may include another agent-hub) are not loaded into a worker.
   */
  uplink?: StdioServerSpec;
  /**
   * Aborted when the engine's timeout for the op runs out or the daemon stops. An op that can be
   * cancelled (a spawned process, a socket) must stop its work on abort; one that cannot is still
   * abandoned by the engine, so a hung op never holds the recipient's queue.
   */
  signal: AbortSignal;
}

export interface ControlRequest {
  session: SessionRecord;
  signal: AbortSignal;
}

export interface ChannelOutcome {
  ok: boolean;
  detail?: string;
  /** The mode the channel actually used (a steer can degrade to a queue). */
  mode?: "steer" | "queue";
  /**
   * The attempt may have reached the provider even though it reports failure (a timeout after
   * a spawn). The ladder then holds further resumes for a settle period instead of retrying.
   */
  ambiguous?: boolean;
  /**
   * The provider refused for a reason no retry fixes (a signed-out account, a session
   * it no longer has). `detail` says why and what to do. The ladder fails the message at once and tells its sender, so
   * the sender's later messages are not held behind it.
   */
  permanent?: boolean;
  /**
   * The vendor's own resume refused for a reason the hub's ACP resume does not have (Claude's folder trust: the hub
   * dispatched the agent in that folder over ACP). While the hub that started the agent still runs, `agent_resume` there
   * brings it back, so the ladder holds the message for that instead of failing it; otherwise it is an ordinary
   * refused resume, retried inside the `unresumableMs` bound.
   */
  hubCanResume?: boolean;
  /**
   * The program that carries the message could not be started, so nothing was sent, and the cause may pass (a binary
   * missing part way through an upgrade, an npm shim whose script is not there yet). Without `permanent` it is retried
   * inside the same bound as a failed resume (`unresumableMs`), then failed with one notice.
   */
  notStarted?: boolean;
  /**
   * The final reply of the turn this delivery started, for a channel whose recipient has no agent-hub tools (a session the
   * provider resumed in a process of its own). The engine sends it back to the sender as a reply. Never rejects; null when
   * the turn ended without text or could not be read. A TurnEnd also says what the vendor denied in that turn; the
   * engine tells the sender about denials and about a turn that ended with no answer, so neither is silence.
   */
  reply?: Promise<string | TurnEnd | null>;
  /** pid, handle and channel of the session after the op (required in practice for resume and start). */
  session?: SessionHandle;
}

/** How a relayed turn ended. */
export interface TurnEnd {
  text: string | null;
  /** The vendor's own words for each action it denied in the turn (a headless resume cannot ask anyone). */
  denied?: string[];
  /** false when the turn was not seen to end before the channel stopped waiting; the turn may still be running. */
  ended?: boolean;
  /** The vendor's own explanation (its stderr, an error event), quoted to the sender with the notice. */
  note?: string;
  /** How the turn ran that the sender must hear even when it answered (the resume could not get the agent's posture). */
  notice?: string;
}

export type Op<R> =
  | {
      supported: true;
      mechanism: string;
      run: (req: R) => Promise<ChannelOutcome>;
      /** Longer (or shorter) than the engine's default per-op timeout, for an op that legitimately takes a while (a resume that spawns a CLI). */
      timeoutMs?: number;
      verified?: "confirmed" | "unverified";
      /** The op hands the turn's final reply back (ChannelOutcome.reply), so the envelope tells the agent to answer in its reply. */
      relaysReply?: boolean;
    }
  | { supported: false; fallback: LadderOpName | "none"; reason: string };

export type ChannelOp = Op<ChannelRequest>;

export interface ProviderChannels {
  /** Provider key as addresses write it: "claude", "codex", "antigravity", "opencode"... */
  key: string;
  ops: {
    start?: Op<ChannelRequest>;
    wake?: Op<ChannelRequest>;
    deliver?: Op<ChannelRequest>;
    /** Splice into the in-flight turn. When absent a steer is tried as `deliver` with mode steer, then queued. */
    steer?: Op<ChannelRequest>;
    /** Cancel the current turn and prompt again: the usual fallback of an unsupported steer. */
    interrupt?: Op<ChannelRequest>;
    resume?: Op<ChannelRequest>;
    cloud_push?: Op<ChannelRequest>;
    stop?: Op<ControlRequest>;
    notify?: Op<ControlRequest>;
  };
  /**
   * Evidence that a message whose delivery was ambiguous reached the session (its transcript holds the
   * message's `msg_id`, the thread's turn list shows it). True = it did. False or a throw = no evidence.
   * Called when the recipient reports a turn end and once at the confirmation deadline; never to resend.
   */
  confirm?: (session: SessionRecord, message: { msg_id: string; body: string }) => Promise<boolean>;
  /** One session's listing. The engine caches it per tick and per event; it is not re-run per message. */
  status?: (session: SessionRecord) => Promise<ListingReport | null>;
  /**
   * Every loaded session in one call (`claude agents --json` is one process however many sessions
   * there are). Preferred over `status`: one call serves every message in a drain. Keyed by the
   * provider session id, or the daemon session id when the provider has none. A session missing
   * from the result is "unknown", not "not loaded".
   */
  list?: () => Promise<ReadonlyMap<string, ListingReport> | Record<string, ListingReport>>;
}

export interface ChannelRegistry {
  forSession(session: SessionRecord): ProviderChannels | undefined;
  /**
   * The channels that can resume a session whose hub is gone, found through the vendor behind its provider name
   * ("claude-2" is Claude). Unlike `forSession` it applies to a session a hub still names as its channel
   * (`webhook`), for which only `resume` is borrowed: the vendor's listing and its wake and steer ops describe
   * CLI-held sessions and would misread an agent a live hub holds as "not loaded".
   */
  forResume?(session: SessionRecord): ProviderChannels | undefined;
}

/**
 * `keyOf` is the provider an address names ("claude-2" for a second Claude account the hub started). A session
 * the hub registered under a configured provider name has no channels of that name, so `vendorOf` (the vendor
 * behind it, "claude") is tried next: the vendor's channel is the one that can resume or wake it.
 */
export function createChannelRegistry(
  providers: ProviderChannels[],
  keyOf: (s: SessionRecord) => string,
  vendorOf?: (s: SessionRecord) => string,
): ChannelRegistry {
  const byKey = new Map(providers.map((p) => [p.key.toLowerCase(), p]));
  // Only a session a hub registered (cli_type `acp-<vendor>`) borrows its vendor's channels. A session its own hooks
  // registered whose provider has no channel waits for its hook to collect the inbox (lease, ack); the vendor named by
  // its cli_type must not wake or resume it behind that hook's back.
  const hubHeld = (s: SessionRecord) => s.channel_type === "webhook" && /^acp-/i.test(s.cli_type);
  const vendor = (s: SessionRecord) => (vendorOf && /^acp-/i.test(s.cli_type) ? byKey.get(vendorOf(s)) : undefined);
  return {
    // A session the vendor's own channel holds now (it was resumed there: channel_type is no longer `webhook`) is theirs fully.
    // While a hub holds it, it is the hub's even when its provider name is the vendor's ("claude"): the vendor's listing
    // (`claude agents --json`, seconds) cannot see it and only slows its wake.
    forSession: (s) => (hubHeld(s) ? undefined : byKey.get(keyOf(s)) ?? vendor(s)),
    forResume: (s) => byKey.get(keyOf(s)) ?? vendor(s),
  };
}

/** How a turn-end reads when it lands in the orchestrator's session. */
function renderPrompt(event: AgentEvent): string {
  const who = event.name ? `"${event.name}" (${event.agent_id})` : String(event.agent_id ?? "an agent");
  if (event.type !== "turn_end") {
    return `[agent-hub] ${event.type}: ${JSON.stringify(event.message ?? event)}`;
  }
  const lines = [
    `[agent-hub] Agent ${who} finished turn ${event.turn_index} (${event.stop_reason ?? "done"}).`,
  ];
  if (event.error) lines.push(`It errored: ${event.error}`);
  if (event.warning === "background_jobs_running") {
    const jobs = Array.isArray(event.background_jobs) ? event.background_jobs.map(String).join(", ") : "";
    lines.push(
      `Warning (background_jobs_running): the turn ended while background work it started is still running${jobs ? `: ${jobs}` : ""}. ` +
        "Its reply may not be the real result; send it back to wait for that work and report.",
    );
  }
  if (event.preview) lines.push("", "Reply preview:", String(event.preview));
  lines.push(
    "",
    `Read the full reply with agent_transcript(agent_id: "${event.agent_id}", mode: "latest"), ` +
      "then decide what to do next.",
  );
  return lines.join("\n");
}

export async function deliverWake(target: WakeTarget, event: AgentEvent): Promise<WakeResult> {
  if (target.onlyAgentId && event.agent_id !== target.onlyAgentId) {
    return { ok: true, detail: "skipped (different agent)" };
  }

  const headers: Record<string, string> = { "content-type": "application/json" };
  if (target.token) headers.authorization = `Bearer ${target.token}`;

  let url: string;
  let body: unknown;

  if (target.kind === "opencode") {
    if (!target.sessionId) return { ok: false, detail: "opencode target has no session_id" };
    url = `${target.url.replace(/\/$/, "")}/session/${encodeURIComponent(target.sessionId)}/prompt_async`;
    body = {
      // OpenCode generates its own prefixed message ID when this optional field is omitted.
      ...(target.agent ? { agent: target.agent } : {}),
      ...(target.model ? { model: target.model } : {}),
      parts: [{ type: "text", text: renderPrompt(event) }],
    };
  } else {
    url = target.url;
    body = { ...event, prompt: renderPrompt(event) };
  }

  try {
    const res = await fetch(url, { method: "POST", headers, body: JSON.stringify(body) });
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      return { ok: false, status: res.status, detail: text.slice(0, 300) };
    }
    return { ok: true, status: res.status };
  } catch (e) {
    return { ok: false, detail: e instanceof Error ? e.message : String(e) };
  }
}

/**
 * Listening TCP ports owned by `opencode` processes on this machine. `opencode serve`
 * picks a new port on every restart, and a wake target pinned to the old one fails
 * with "fetch failed" forever. Linux-only: reads /proc, and answers [] elsewhere.
 */
export async function discoverOpenCodePorts(): Promise<number[]> {
  const fs = await import("node:fs/promises");
  let pids: string[];
  try {
    pids = (await fs.readdir("/proc")).filter((d) => /^\d+$/.test(d));
  } catch {
    return [];
  }

  const inodes = new Set<string>();
  for (const pid of pids) {
    try {
      const argv = (await fs.readFile(`/proc/${pid}/cmdline`, "utf8")).split("\0");
      if (!argv.some((a) => /(^|[\/\\])opencode(\.exe|\.js)?$/.test(a) || a === "opencode")) continue;
      for (const fd of await fs.readdir(`/proc/${pid}/fd`)) {
        const link = await fs.readlink(`/proc/${pid}/fd/${fd}`).catch(() => "");
        const m = /^socket:\[(\d+)\]$/.exec(link);
        if (m) inodes.add(m[1]);
      }
    } catch {
      // Process exited mid-scan, or belongs to another user.
    }
  }
  if (!inodes.size) return [];

  const ports = new Set<number>();
  for (const table of ["/proc/net/tcp", "/proc/net/tcp6"]) {
    const text = await fs.readFile(table, "utf8").catch(() => "");
    for (const line of text.split("\n").slice(1)) {
      const cols = line.trim().split(/\s+/);
      // st 0A = LISTEN; inode is column 10.
      if (cols.length < 10 || cols[3] !== "0A" || !inodes.has(cols[9])) continue;
      ports.add(parseInt(cols[1].split(":").pop()!, 16));
    }
  }
  return [...ports].sort((a, b) => a - b);
}

/** Candidate base URLs for a moved OpenCode server: same host, each port OpenCode listens on. */
export async function discoverOpenCodeUrls(target: WakeTarget): Promise<string[]> {
  const base = new URL(target.url);
  return (await discoverOpenCodePorts()).map((p) => `${base.protocol}//${base.hostname}:${p}`);
}

/**
 * Only an OpenCode instance that actually holds the session counts as the moved
 * server — a second, unrelated `opencode serve` must not start receiving wake-ups.
 */
async function holdsSession(base: string, target: WakeTarget): Promise<boolean> {
  const headers: Record<string, string> = {};
  if (target.token) headers.authorization = `Bearer ${target.token}`;
  try {
    const res = await fetch(`${base}/session/${encodeURIComponent(target.sessionId ?? "")}`, {
      headers,
      signal: AbortSignal.timeout(3000),
    });
    return res.ok;
  } catch {
    return false;
  }
}

/**
 * Point a target at the OpenCode server that currently holds its session, when the one
 * it was registered against has gone. Returns the new base URL, or undefined if the
 * target is already reachable (or nothing on this machine holds the session).
 *
 * Called both when a delivery failed and at hub startup, so a registration that was
 * persisted against a now-dead port is repaired before the next turn ends rather than
 * after it has already failed once.
 */
export async function reattachTarget(
  target: WakeTarget,
  opts: { discover?: (t: WakeTarget) => Promise<string[]>; verifyCurrent?: boolean } = {},
): Promise<string | undefined> {
  if (target.kind !== "opencode" || !target.sessionId) return undefined;
  const current = target.url.replace(/\/$/, "");
  if (opts.verifyCurrent && (await holdsSession(current, target))) return undefined;

  const discover = opts.discover ?? discoverOpenCodeUrls;
  for (const candidate of await discover(target).catch(() => [])) {
    if (candidate.replace(/\/$/, "") === current) continue;
    if (!(await holdsSession(candidate, target))) continue;
    target.url = candidate;
    return candidate;
  }
  return undefined;
}

export interface RetryOptions {
  /** Total delivery attempts, first included. */
  attempts?: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
  /** Finds where a vanished OpenCode server went. Defaults to scanning local processes. */
  discover?: (target: WakeTarget) => Promise<string[]>;
  /** Progress lines — each retry and re-discovery — so a failing target is visible while it retries. */
  onProgress?: (message: string) => void;
  /** Called when the target's URL was rewritten, so the change can be persisted. */
  onRediscovered?: (from: string, to: string) => void;
}

export interface RetryResult extends WakeResult {
  attempts: number;
  rediscovered?: string;
}

/** Connection failures and server-side trouble can clear up; a 4xx means the request itself is wrong. */
function retryable(r: WakeResult): boolean {
  return r.status === undefined || r.status === 408 || r.status === 429 || r.status >= 500;
}

/**
 * `deliverWake` with exponential backoff, and — for OpenCode targets whose server has
 * stopped answering — a re-discovery of the port it restarted on. The target is
 * updated in place, so later deliveries go straight to the new address.
 */
export async function deliverWakeWithRetry(
  target: WakeTarget,
  event: AgentEvent,
  opts: RetryOptions = {},
): Promise<RetryResult> {
  const attempts = Math.max(1, opts.attempts ?? 5);
  const base = opts.baseDelayMs ?? 1000;
  const cap = opts.maxDelayMs ?? 30_000;
  const discover = opts.discover ?? discoverOpenCodeUrls;
  let rediscovered: string | undefined;
  let triedDiscovery = false;

  let result: WakeResult = { ok: false };
  for (let attempt = 1; attempt <= attempts; attempt++) {
    result = await deliverWake(target, event);
    if (result.ok) return { ...result, attempts: attempt, rediscovered };
    if (!retryable(result)) return { ...result, attempts: attempt, rediscovered };

    // A refused connection is the signature of a restarted server, not a busy one.
    if (target.kind === "opencode" && result.status === undefined && target.sessionId && !triedDiscovery) {
      triedDiscovery = true;
      const current = target.url.replace(/\/$/, "");
      const moved = await reattachTarget(target, { discover });
      if (moved) {
        opts.onProgress?.(`rediscovered OpenCode server: ${current} -> ${moved}`);
        rediscovered = moved;
        opts.onRediscovered?.(current, moved);
      }
      if (rediscovered) {
        result = await deliverWake(target, event);
        if (result.ok || !retryable(result)) return { ...result, attempts: attempt + 1, rediscovered };
      }
    }

    if (attempt === attempts) break;
    const delay = Math.min(cap, base * 2 ** (attempt - 1));
    opts.onProgress?.(
      `RETRYING (attempt ${attempt + 1}/${attempts} in ${delay}ms): ${result.detail ?? result.status}`,
    );
    await new Promise((r) => setTimeout(r, delay));
  }
  return { ...result, attempts, rediscovered };
}
