import type { AgentEvent } from "./events.js";
import type { SessionRecord } from "./session-db.js";

/**
 * Where to push a completed turn so the orchestrator starts thinking again.
 *
 * Claude Code has no inbound channel — it can only listen outward, which is what
 * the websocket in `events.ts` is for. OpenCode does have one: `opencode serve`
 * exposes `POST /session/:id/prompt_async`, so a finished agent turn can be
 * injected straight into a live session and wake it. Registering a target here
 * is what turns "poll for the reply" into "be told about the reply".
 *
 * `claude_socket`, `codex_queue` and `resume` are the live-wake kinds of the communication
 * contract (comms-contract.md 1.7). Their delivery functions belong to the Claude and Codex
 * channel work packages: they install a handler with `setKindHandler`, and until one is
 * installed a target of that kind reports "no driver" instead of guessing.
 */
export interface WakeTarget {
  kind: "opencode" | "webhook" | WakeKindWithHandler;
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

export type WakeKindWithHandler = "claude_socket" | "codex_queue" | "resume";

type KindHandler = (target: WakeTarget, event: AgentEvent, prompt: string) => Promise<WakeResult>;
const kindHandlers = new Map<string, KindHandler>();

/** Install the delivery function for a live-wake target kind (called by the channel work packages). */
export function setKindHandler(kind: WakeKindWithHandler, handler: KindHandler | null): void {
  if (handler) kindHandlers.set(kind, handler);
  else kindHandlers.delete(kind);
}

// ---------------------------------------------------------------------------
// Delivery ladder channel interface (comms-contract.md 1.3, 1.8).
//
// The shapes mirror the contract's `Op<S>` union so a provider descriptor's ops can be adapted
// to them one to one: an op is either supported, with a mechanism and a `run`, or it declares
// `supported: false` with the op the ladder should fall back to. The daemon never names a
// provider; it asks the registry for the session's provider and reads what that provider declared.
// ---------------------------------------------------------------------------

/** What a provider's own listing says about a session (normalised: busy, waiting, idle, notLoaded). */
export type ListingStatus = "busy" | "waiting" | "idle" | "notLoaded";

export interface ChannelRequest {
  session: SessionRecord;
  message: { msg_id: string; kind: string; body: string; from_session_id: string };
  /** The provider-neutral envelope the receiving model sees (comms-contract.md 1.3, rule 4). */
  envelope: string;
  mode: "steer" | "queue";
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
}

export type ChannelOp =
  | {
      supported: true;
      mechanism: string;
      run: (req: ChannelRequest) => Promise<ChannelOutcome>;
      verified?: "confirmed" | "unverified";
    }
  | { supported: false; fallback: LadderOpName | "none"; reason: string };

export type LadderOpName = "wake" | "deliver" | "resume" | "cloud_push";

export interface ProviderChannels {
  /** Provider key as addresses write it: "claude", "codex", "antigravity", "opencode"... */
  key: string;
  ops: Partial<Record<LadderOpName, ChannelOp>>;
  /** The provider's own listing for a session; null when it has none or could not be read. */
  status?: (session: SessionRecord) => Promise<ListingStatus | null>;
}

export interface ChannelRegistry {
  forSession(session: SessionRecord): ProviderChannels | undefined;
}

export function createChannelRegistry(
  providers: ProviderChannels[],
  keyOf: (s: SessionRecord) => string,
): ChannelRegistry {
  const byKey = new Map(providers.map((p) => [p.key.toLowerCase(), p]));
  return { forSession: (s) => byKey.get(keyOf(s)) };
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

  if (target.kind !== "opencode" && target.kind !== "webhook") {
    const handler = kindHandlers.get(target.kind);
    // 501 is not retryable: waiting will not install a driver.
    if (!handler) return { ok: false, status: 501, detail: `no driver installed for wake kind ${target.kind}` };
    try {
      return await handler(target, event, renderPrompt(event));
    } catch (e) {
      return { ok: false, detail: e instanceof Error ? e.message : String(e) };
    }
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
