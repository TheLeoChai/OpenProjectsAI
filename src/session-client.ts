import { randomUUID } from "node:crypto";
import type {
  EnqueueMessageInput,
  NotifyEvent,
  RegisterSessionInput,
  SessionMessage,
  SessionRecord,
  SessionTreeResult,
  Subscription,
  UpdateSessionPatch,
} from "./session-db.js";

/** What POST /v1/messages answers. The fields after `detail` are only present when the daemon runs with OPENPROJECTS_COMMS=1. */
export interface SendResult {
  message: SessionMessage;
  delivered: boolean;
  detail?: string;
  duplicate?: boolean;
  /** True when the answer came before delivery finished: the message is stored and delivery goes on in the daemon. */
  pending?: boolean;
  /** The ladder rung that was tried last: steer, queue, wake, resume, cloud_push or inbox. */
  rung?: string | null;
  /** The recipient's liveness at that moment. */
  state?: string | null;
  /** What the channel actually did (a steer can degrade to a queue). */
  mode_used?: "steer" | "queue" | null;
  registered?: boolean;
}

export interface SessionStatusReport {
  session_id: string;
  name: string | null;
  provider: string;
  account: string | null;
  human_attended: boolean;
  channel_type: string | null;
  recorded_status: string;
  state: "stopped" | "idle" | "running" | "waiting_input" | "cloud" | "uncertain";
  evidence: { source: string; detail: string }[];
  queued: number;
  waiting: { msg_id: string; attempts: number; next_attempt_at: string | null; why: string | null }[];
}

/** A hook or relay report for POST /v1/notify. */
export interface NotifyReport {
  event: "turn_start" | "turn_end" | "waiting_input" | "completed" | "failed" | "reaped";
  session_id?: string;
  provider?: string;
  provider_session_id?: string;
  agent_id?: string;
  pid?: number;
  last_assistant_message?: string;
  error?: string;
  /** `background_jobs_running`: the turn ended with the agent's background work still running (src/agent-run.ts). */
  warning?: string;
  /** What `warning` is about: one line per job. */
  background_jobs?: string[];
  /** The turn was stopped by a usage or rate limit; the agent stays resumable on the same session. */
  rate_limited?: { resets_at?: string; retry_at?: string; claim_released?: boolean };
  /** Makes a repeated report (a hook that retried) the same notice rather than a second one. */
  event_id?: string;
  /** Messages addressed to this session that it confirms it has read (what a cloud lane sends, as it can only reach /v1/notify). */
  acked_msg_ids?: string[];
}

/** A non-2xx answer from the daemon, with its decoded JSON body (the 404 and 409 bodies list names and candidates). */
/**
 * A send whose outcome the sender cannot know: the daemon did not answer in time. The message may or may not be stored.
 * Sending again with the same `msg_id` is safe (the daemon dedupes by it) and returns the stored row if it exists.
 */
export class SendOutcomeUnknown extends Error {
  constructor(
    readonly msgId: string,
    cause: unknown,
  ) {
    super(
      `unknown whether the message was stored (msg_id ${msgId}): ${cause instanceof Error ? cause.message : String(cause)}. ` +
        "Send it again with the same msg_id: if it was stored you get the stored copy, not a second one.",
    );
  }
}

export class DaemonError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly body: Record<string, unknown> | null,
  ) {
    super(message);
  }
}

/**
 * HTTP client for the local cross-CLI SessionDaemon.
 * Used by openprojects stdio servers and agent-hub-uplink child servers.
 */
/** `GET /v1/health`. `owned_unknown` counts the hook claims that named an adapter the daemon has no record of (W3). */
export interface DaemonHealth {
  ok: boolean;
  pid: number;
  sessions: number;
  comms?: boolean;
  cloud_poll?: string[];
  owned_unknown?: number;
}

export class SessionClient {
  private readonly baseUrl: string;

  /** Sized for a loaded machine: the daemon may be busy waking a session when a request arrives. */
  private readonly timeouts: { request: number; health: number; send: number };

  constructor(
    url: string,
    private readonly token: string,
    timeouts: { request?: number; health?: number; send?: number } = {},
  ) {
    this.baseUrl = url.replace(/\/$/, "");
    this.timeouts = { request: 30_000, health: 10_000, send: 30_000, ...timeouts };
  }

  get url(): string {
    return this.baseUrl;
  }

  get authToken(): string {
    return this.token;
  }

  private async request<T>(method: string, route: string, body?: unknown, timeoutMs = this.timeouts.request): Promise<T> {
    const headers: Record<string, string> = {
      authorization: `Bearer ${this.token}`,
    };
    if (body !== undefined) headers["content-type"] = "application/json";

    const res = await fetch(`${this.baseUrl}${route}`, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(timeoutMs),
    });
    const text = await res.text();
    let parsed: unknown = null;
    if (text) {
      try {
        parsed = JSON.parse(text);
      } catch {
        parsed = text;
      }
    }
    if (!res.ok) {
      const msg =
        typeof parsed === "object" && parsed && "error" in parsed
          ? String((parsed as { error: unknown }).error)
          : `${res.status} ${text.slice(0, 200)}`;
      throw new DaemonError(
        `session-daemon ${method} ${route}: ${msg}`,
        res.status,
        typeof parsed === "object" && parsed ? (parsed as Record<string, unknown>) : null,
      );
    }
    return parsed as T;
  }

  async health(timeoutMs = this.timeouts.health): Promise<DaemonHealth> {
    const res = await fetch(`${this.baseUrl}/v1/health`, { signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) throw new Error(`health HTTP ${res.status}`);
    return (await res.json()) as DaemonHealth;
  }

  /** Tell the daemon a hub-started adapter's ownership token (src/policy/owned.ts). Throws when the daemon refuses it. */
  async registerOwned(token: string, adapterPid: number, vendor: string): Promise<void> {
    await this.request("POST", "/v1/hooks/owned", { token, adapter_pid: adapterPid, vendor }, 25_000);
  }

  async forgetOwned(token: string): Promise<void> {
    await this.request("POST", "/v1/hooks/owned/forget", { token }, 5_000);
  }

  registerSession(input: RegisterSessionInput): Promise<SessionRecord> {
    return this.request<SessionRecord>("POST", "/v1/sessions/register", input);
  }

  updateSession(sessionId: string, patch: UpdateSessionPatch): Promise<SessionRecord> {
    return this.request<SessionRecord>("PATCH", `/v1/sessions/${encodeURIComponent(sessionId)}`, patch);
  }

  getSession(sessionId: string): Promise<SessionRecord> {
    return this.request<SessionRecord>("GET", `/v1/sessions/${encodeURIComponent(sessionId)}`);
  }

  getTree(sessionId: string): Promise<SessionTreeResult> {
    return this.request<SessionTreeResult>("GET", `/v1/sessions/${encodeURIComponent(sessionId)}/tree`);
  }

  listSessions(
    filter: {
      status?: string;
      cli_type?: string;
      root_only?: boolean;
      parent_session_id?: string;
      run_id?: string;
      limit?: number;
    } = {},
  ): Promise<{ sessions: SessionRecord[] }> {
    const qs = new URLSearchParams();
    if (filter.status) qs.set("status", filter.status);
    if (filter.cli_type) qs.set("cli_type", filter.cli_type);
    if (filter.root_only) qs.set("root_only", "1");
    if (filter.parent_session_id) qs.set("parent_session_id", filter.parent_session_id);
    if (filter.run_id) qs.set("run_id", filter.run_id);
    if (filter.limit) qs.set("limit", String(filter.limit));
    const q = qs.toString();
    return this.request<{ sessions: SessionRecord[] }>("GET", `/v1/sessions${q ? `?${q}` : ""}`);
  }

  sendMessage(input: EnqueueMessageInput): Promise<SendResult>;
  /**
   * Idempotent send (daemon with the contract on): the message carries a `msg_id` (made here if the caller has none), a
   * timeout or connection failure is tried once more with the same id, and if that fails too the error is
   * `SendOutcomeUnknown` naming the id, so the caller can send again without making a duplicate.
   * `waitMs` is how long the daemon may spend delivering before it answers; 0 answers once the message is stored.
   */
  sendMessage(input: EnqueueMessageInput, opts: { idempotent: true; waitMs?: number }): Promise<SendResult>;
  async sendMessage(input: EnqueueMessageInput, opts?: { idempotent: true; waitMs?: number }): Promise<SendResult> {
    if (!opts) return this.request("POST", "/v1/messages", input);
    const body = { ...input, msg_id: input.msg_id ?? randomUUID(), wait_ms: opts.waitMs ?? 0 };
    let last: unknown;
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        return await this.request<SendResult>("POST", "/v1/messages", body, this.timeouts.send);
      } catch (e) {
        // An answer from the daemon (a refusal, a conflict) is final; only silence is retried.
        if (e instanceof DaemonError) throw e;
        last = e;
      }
    }
    throw new SendOutcomeUnknown(body.msg_id, last);
  }

  /** Communication contract (daemon with OPENPROJECTS_COMMS=1): the state of a session and why its messages wait. */
  sessionStatus(addressOrId: string): Promise<SessionStatusReport> {
    return this.request("GET", `/v1/sessions/${encodeURIComponent(addressOrId)}/status`);
  }

  /** The Stop-hook drain: every queued message for the session, oldest first, marked delivered by hook_inbox. */
  drainInbox(sessionId: string): Promise<{ messages: (SessionMessage & { envelope: string })[]; text: string }> {
    return this.request("POST", `/v1/sessions/${encodeURIComponent(sessionId)}/drain`);
  }

  /** A turn end, a wait for input or a failure, reported by a provider hook or a relay. */
  notify(report: NotifyReport): Promise<{ ok: boolean; session_id: string; status: string; notified: number }> {
    return this.request("POST", "/v1/notify", report);
  }

  resolveAddress(address: string): Promise<{ session: SessionRecord }> {
    return this.request("GET", `/v1/resolve?address=${encodeURIComponent(address)}`);
  }

  subscribe(input: { subscriber: string; session: string; events: NotifyEvent[]; ttl_s?: number }): Promise<Subscription> {
    return this.request("POST", "/v1/subscriptions", input);
  }

  listSubscriptions(subscriber: string): Promise<{ subscriptions: Subscription[] }> {
    return this.request("GET", `/v1/subscriptions?subscriber=${encodeURIComponent(subscriber)}`);
  }

  unsubscribe(subId: string): Promise<{ ok: boolean }> {
    return this.request("DELETE", `/v1/subscriptions/${encodeURIComponent(subId)}`);
  }

  getInbox(sessionId: string, unreadOnly = true): Promise<{ messages: SessionMessage[] }> {
    const qs = new URLSearchParams({ session_id: sessionId });
    if (unreadOnly) qs.set("unread", "1");
    return this.request("GET", `/v1/messages/inbox?${qs.toString()}`);
  }

  ackMessage(msgId: string): Promise<SessionMessage> {
    return this.request("POST", `/v1/messages/${encodeURIComponent(msgId)}/ack`);
  }

  /** How many wait_for_reply calls the daemon holds for a reply to or from this session (the idle reaper's check). */
  async replyWaits(sessionId: string): Promise<number> {
    const r = await this.request<{ waits: number }>("GET", `/v1/sessions/${encodeURIComponent(sessionId)}/reply-waits`, undefined, 5_000);
    return r.waits;
  }

  waitForReply(msgId: string, timeoutS = 300): Promise<{ timed_out: boolean; reply: SessionMessage | null }> {
    return this.request(
      "GET",
      `/v1/messages/${encodeURIComponent(msgId)}/reply?timeout_s=${encodeURIComponent(String(timeoutS))}`,
      undefined,
      Math.max(5_000, (timeoutS + 10) * 1000),
    );
  }
}
