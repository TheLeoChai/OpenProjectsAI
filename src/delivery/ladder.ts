import os from "node:os";
import { randomUUID } from "node:crypto";
import type { Claim, ClaimStore } from "../claims.js";
import {
  providerKey,
  type DeliveryMode,
  type ModeUsed,
  type NotifyEvent,
  type SessionDb,
  type SessionMessage,
  type SessionRecord,
  type UpdateSessionPatch,
} from "../session-db.js";
import type {
  ChannelOp,
  ChannelOutcome,
  ChannelRegistry,
  DeliveryOpName,
  ListingReport,
  ProviderChannels,
} from "../wake.js";
import { probeLiveness, type Evidence, type LiveState, type LivenessDeps } from "./liveness.js";

/** The delivery ops a channel table can hold; start, stop and notify are control ops, not rungs. */
export type DeliveryOps = Partial<Record<DeliveryOpName, ChannelOp>>;

const LEGAL_ALL = { start: 1, wake: 1, deliver: 1, steer: 1, interrupt: 1, resume: 1, cloud_push: 1 } as const;

/** Which ops may be used for a recipient in each state. A declared fallback to any other op is ignored. */
const LEGAL: Record<LiveState, readonly DeliveryOpName[]> = {
  running: ["deliver", "steer", "interrupt"],
  uncertain: ["deliver"],
  idle: ["wake", "deliver"],
  waiting_input: ["wake", "deliver"],
  stopped: ["resume"],
  cloud: ["cloud_push"],
};

/** The sender of notices the daemon writes itself. */
export const DAEMON_SENDER = "agent-hub";

export type Rung = "steer" | "interrupt" | "queue" | "wake" | "resume" | "cloud_push" | "inbox" | "none";

export interface RetryPolicy {
  /** First retry delay; doubles each attempt. */
  baseMs: number;
  maxMs: number;
  /** After this many attempts the message is parked: no timer, only an event (registration, turn end, hook drain) moves it. */
  maxAttempts: number;
}

export const DEFAULT_RETRY: RetryPolicy = { baseMs: 1000, maxMs: 5 * 60_000, maxAttempts: 8 };

export interface EngineOptions {
  db: SessionDb;
  claims: ClaimStore;
  channels?: ChannelRegistry;
  /** Channels the daemon itself provides (websocket, OpenCode HTTP, webhook), keyed off the session's channel_type. */
  builtinOps?: (session: SessionRecord) => DeliveryOps | undefined;
  liveness?: LivenessDeps;
  /** How long a provider listing is reused before it is read again. Events clear it sooner. Default 1 s. */
  statusTtlMs?: number;
  retry?: Partial<RetryPolicy>;
  /** How long an earlier resume that ended without an answer blocks another one. Default 30 s. */
  resumeSettleMs?: number;
  log?: (message: string) => void;
}

/** What one pass of the ladder did with one message. */
export interface AttemptResult {
  delivered: boolean;
  rung: Rung;
  /** The mechanism that carried it, when delivered. */
  channel: string | null;
  modeUsed: ModeUsed | null;
  state: LiveState;
  evidence: Evidence[];
  detail: string;
  /** Schedule a backoff retry. False = wait for an event instead (a hook drain, a registration, a turn end). */
  retry: boolean;
  /** Nothing on this recipient can carry it right now; the sender is told once. The message stays queued. */
  unreachable: boolean;
}

type Step =
  | { kind: "ok"; via: DeliveryOpName; mechanism: string; mode?: DeliveryMode; detail?: string; outcome: ChannelOutcome }
  | { kind: "unsupported"; fallback: DeliveryOpName | "stop" | "notify" | "none"; reason: string }
  | { kind: "failed"; detail: string; ambiguous: boolean };

interface Ctx {
  session: SessionRecord;
  state: LiveState;
  ops: DeliveryOps;
}

/** The provider-neutral envelope every receiving model sees (comms-contract.md 1.3, rule 4). */
export function renderEnvelope(msg: SessionMessage, sender: SessionRecord | null): string {
  const name = sender?.name ?? msg.from_session_id;
  const who = sender ? `${providerKey(sender)}/${sender.account ?? "main"}` : DAEMON_SENDER;
  const lines = [`[agent-hub] message from ${name} (${who}) msg_id=${msg.msg_id} kind=${msg.kind}`, msg.body];
  if (msg.metadata?.system !== true) {
    lines.push(`Reply with agent_send(to: "${name}", ...) or, if you have only the uplink, parent_message.`);
  }
  lines.push("If you have already handled this msg_id, ignore this copy.");
  return lines.join("\n");
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

/**
 * The delivery ladder and everything that makes it safe to retry (comms-contract.md 1.5, 1.7):
 *
 * - every message is a row before it is a delivery, and stays `queued` until a channel confirms;
 * - one recipient is drained by one task at a time, oldest first, and a message that cannot be
 *   delivered holds the later ones back (steer messages bypass the queue);
 * - the channel is picked from a liveness check, never from the last status alone, and `resume`
 *   is only ever issued to a session that is provably stopped, under a claim;
 * - there is no polling: a retry is an exponential, bounded backoff timer, and a parked message
 *   moves on events (registration, status change, turn end, a hook drain).
 */
export class DeliveryEngine {
  private readonly retry: RetryPolicy;
  private readonly settleMs: number;
  private readonly holder = randomUUID();
  private readonly tails = new Map<string, Promise<void>>();
  private readonly timers = new Map<string, { at: number; timer: NodeJS.Timeout }>();
  private readonly inflight = new Set<string>();
  private readonly last = new Map<string, AttemptResult>();
  private stopped = false;
  private readonly batchCache = new Map<string, { at: number; p: Promise<Map<string, ListingReport>> }>();
  private readonly singleCache = new Map<string, { at: number; p: Promise<ListingReport | null> }>();

  constructor(private readonly opts: EngineOptions) {
    this.retry = { ...DEFAULT_RETRY, ...opts.retry };
    this.settleMs = opts.resumeSettleMs ?? 30_000;
  }

  private log(m: string): void {
    this.opts.log?.(m);
  }

  // ---------------------------------------------------------------- public API

  /** Run a freshly enqueued message through the ladder (in order for its recipient) and return its row. */
  async submit(msgId: string): Promise<SessionMessage | null> {
    const msg = this.opts.db.getMessage(msgId);
    if (!msg || this.stopped) return msg;
    if (msg.mode === "steer") await this.steerNow(msg);
    else await this.drain(msg.to_session_id);
    return this.opts.db.getMessage(msgId);
  }

  /** What the last pass did with a message, for the HTTP response. Consumed once. */
  takeResult(msgId: string): AttemptResult | undefined {
    const r = this.last.get(msgId);
    this.last.delete(msgId);
    return r;
  }

  /** Drain a recipient's queue. `force` ignores backoff times (something changed that may make delivery possible). */
  drain(sessionId: string, opts: { force?: boolean } = {}): Promise<void> {
    return this.withLock(sessionId, () => this.drainLocked(sessionId, opts.force === true));
  }

  /** A recipient's liveness may have changed (registered, status or channel patched, turn ended). */
  onLivenessChange(sessionId: string, changed = true): void {
    if (this.stopped) return;
    // A notice only gives a recipient something new to read; nothing about any session changed.
    if (changed) this.invalidateStatus();
    void this.drain(sessionId, { force: true }).catch((e) => this.log(`drain ${sessionId}: ${String(e)}`));
  }

  /** Daemon start: everything that was queued when the last daemon went away is tried again, once, in order. */
  async recover(): Promise<void> {
    for (const id of this.opts.db.recipientsWithQueued()) {
      if (this.stopped) return;
      await this.drain(id, { force: true }).catch((e) => this.log(`recover ${id}: ${String(e)}`));
    }
  }

  /**
   * The Stop-hook drain: hand the recipient every message still queued, oldest first, and mark
   * them delivered by `hook_inbox`. The hook acks them (POST /v1/messages/:id/ack) after the model
   * has seen them; until then a second drain does not return them again.
   */
  drainForHook(sessionId: string): Promise<{ messages: (SessionMessage & { envelope: string })[] }> {
    return this.withLock(sessionId, async () => {
      const out: (SessionMessage & { envelope: string })[] = [];
      for (const m of this.opts.db.queuedFor(sessionId)) {
        if (this.inflight.has(m.msg_id)) continue;
        if (!this.opts.db.markDelivered(m.msg_id, "hook_inbox", "drained by the session's Stop hook", m.mode_used ?? "queue")) {
          continue;
        }
        const fresh = this.opts.db.getMessage(m.msg_id)!;
        this.tell(fresh, "delivered", `Message ${m.msg_id} was picked up by ${this.nameOf(sessionId)} (hook_inbox).`);
        out.push({ ...fresh, envelope: renderEnvelope(fresh, this.opts.db.getSession(fresh.from_session_id)) });
      }
      this.cancelTimer(sessionId);
      return { messages: out };
    });
  }

  /** The state and evidence `GET /v1/sessions/:id/status` reports. */
  async probe(session: SessionRecord): Promise<{ state: LiveState; evidence: Evidence[] }> {
    return probeLiveness(session, this.livenessDeps(session));
  }

  /**
   * Tell every live subscription on `session` that `event` happened. One notice per subscriber;
   * with an `eventId` a repeated report (a hook that retried) is the same notice, not a second.
   */
  fanout(session: SessionRecord, event: NotifyEvent, text: string, eventId?: string): number {
    let n = 0;
    for (const sub of this.opts.db.activeSubscriptions(session.session_id, event)) {
      const { created } = this.opts.db.enqueueIdempotent({
        msg_id: eventId ? `evt:${sub.sub_id}:${event}:${eventId}` : undefined,
        from_session_id: DAEMON_SENDER,
        to_session_id: sub.subscriber_session_id,
        kind: event === "failed" ? "blocker" : event === "waiting_input" ? "question" : event === "completed" ? "result" : "progress",
        body: text,
        metadata: { system: true, notice: event, session_id: session.session_id },
      });
      if (created) n++;
      this.onLivenessChange(sub.subscriber_session_id, false);
    }
    return n;
  }

  async stop(): Promise<void> {
    this.stopped = true;
    for (const t of this.timers.values()) clearTimeout(t.timer);
    this.timers.clear();
    await Promise.all([...this.tails.values()]);
  }

  // ---------------------------------------------------------------- queue handling

  private withLock<T>(id: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.tails.get(id) ?? Promise.resolve();
    const run = prev.then(fn, fn);
    const tail = run.then(
      () => undefined,
      () => undefined,
    );
    this.tails.set(id, tail);
    void tail.then(() => {
      if (this.tails.get(id) === tail) this.tails.delete(id);
    });
    return run;
  }

  private async steerNow(msg: SessionMessage): Promise<void> {
    this.inflight.add(msg.msg_id);
    try {
      await this.process(msg);
    } finally {
      this.inflight.delete(msg.msg_id);
    }
    const after = this.opts.db.getMessage(msg.msg_id);
    // A steer that could not be delivered becomes an ordinary queued message, so nothing is lost.
    if (after?.delivery_status === "queued") void this.drain(msg.to_session_id).catch(() => undefined);
  }

  private async drainLocked(sessionId: string, force: boolean): Promise<void> {
    if (this.stopped) return;
    for (const m of this.opts.db.queuedFor(sessionId)) {
      if (this.stopped) return;
      if (this.inflight.has(m.msg_id)) continue;
      const due = force || !m.next_attempt_at || Date.parse(m.next_attempt_at) <= Date.now();
      if (!due) {
        if (m.mode === "steer") continue;
        this.schedule(sessionId, Date.parse(m.next_attempt_at!) - Date.now());
        return; // The head is waiting for its backoff; nothing behind it may overtake it.
      }
      const delivered = await this.process(m);
      if (!delivered && m.mode !== "steer") {
        // Say why the rest are not moving, so `status` shows it instead of a bare "queued".
        for (const later of this.opts.db.queuedFor(sessionId)) {
          if (later.msg_id !== m.msg_id && later.mode !== "steer" && !this.inflight.has(later.msg_id)) {
            this.opts.db.noteQueued(later.msg_id, `waiting behind earlier message ${m.msg_id}`);
          }
        }
        return;
      }
    }
  }

  /** One pass of the ladder for one message, with the bookkeeping. Returns whether it was delivered. */
  private async process(m: SessionMessage): Promise<boolean> {
    const db = this.opts.db;
    const session = db.getSession(m.to_session_id);
    let r: AttemptResult;
    try {
      r = await this.attempt(m, session);
    } catch (e) {
      r = this.result("none", { state: "uncertain", detail: `ladder error: ${e instanceof Error ? e.message : String(e)}`, retry: true });
    }
    this.last.set(m.msg_id, r);
    if (this.last.size > 500) this.last.delete(this.last.keys().next().value as string);

    if (r.delivered) {
      const marked = db.markDelivered(m.msg_id, r.channel ?? r.rung, `${r.rung}: ${r.detail}`, r.modeUsed);
      if (marked) {
        this.tell(db.getMessage(m.msg_id)!, "delivered", `Message ${m.msg_id} reached ${this.nameOf(m.to_session_id)} via ${r.channel ?? r.rung} (${r.rung}).`);
      }
      this.cancelTimerIfEmpty(m.to_session_id);
      return true;
    }

    const attempts = m.attempts + 1;
    const exhausted = attempts >= this.retry.maxAttempts;
    const next = r.retry && !exhausted ? Date.now() + this.backoff(attempts) : null;
    db.recordAttempt(m.msg_id, `${r.rung}: ${r.detail}`, next ? new Date(next).toISOString() : null);
    if (next) this.schedule(m.to_session_id, next - Date.now());
    if (r.unreachable || exhausted) {
      this.tell(
        db.getMessage(m.msg_id) ?? m,
        "failed",
        `Message ${m.msg_id} to ${this.nameOf(m.to_session_id)} is not delivered yet: ${r.detail}. It stays queued and is retried when the recipient changes state; nothing was dropped.`,
      );
    }
    return false;
  }

  private backoff(attempts: number): number {
    return Math.min(this.retry.maxMs, this.retry.baseMs * 2 ** Math.max(0, attempts - 1));
  }

  private schedule(sessionId: string, delayMs: number): void {
    if (this.stopped) return;
    const at = Date.now() + Math.max(0, delayMs);
    const existing = this.timers.get(sessionId);
    if (existing && existing.at <= at) return;
    if (existing) clearTimeout(existing.timer);
    const timer = setTimeout(() => {
      this.timers.delete(sessionId);
      void this.drain(sessionId).catch((e) => this.log(`retry ${sessionId}: ${String(e)}`));
    }, Math.max(0, delayMs));
    timer.unref();
    this.timers.set(sessionId, { at, timer });
  }

  private cancelTimer(sessionId: string): void {
    const t = this.timers.get(sessionId);
    if (t) clearTimeout(t.timer);
    this.timers.delete(sessionId);
  }

  private cancelTimerIfEmpty(sessionId: string): void {
    if (this.opts.db.queuedFor(sessionId).length === 0) this.cancelTimer(sessionId);
  }

  // ---------------------------------------------------------------- notices to senders

  private nameOf(sessionId: string): string {
    return this.opts.db.getSession(sessionId)?.name ?? sessionId;
  }

  /** Tell the sender, once per event, if it asked to be told. Notices never produce notices. */
  private tell(m: SessionMessage, event: "delivered" | "failed", text: string): void {
    if (m.metadata?.system === true || m.from_session_id === DAEMON_SENDER) return;
    if (!m.notify.includes(event)) return;
    if (!this.opts.db.markNotified(m.msg_id, event)) return;
    this.opts.db.enqueueIdempotent({
      msg_id: `notice:${m.msg_id}:${event}`,
      from_session_id: DAEMON_SENDER,
      to_session_id: m.from_session_id,
      kind: event === "failed" ? "blocker" : "progress",
      body: text,
      metadata: { system: true, notice: event, about_msg_id: m.msg_id },
    });
    this.onLivenessChange(m.from_session_id, false);
  }

  // ---------------------------------------------------------------- the ladder

  /** Forget cached provider listings: something happened that may have changed them. */
  invalidateStatus(): void {
    this.batchCache.clear();
    this.singleCache.clear();
  }

  private livenessDeps(session: SessionRecord): LivenessDeps {
    if (this.opts.liveness?.listing) return this.opts.liveness;
    const provider = this.opts.channels?.forSession(session);
    return { ...this.opts.liveness, listing: provider ? (s) => this.listing(provider, s) : undefined };
  }

  /**
   * The provider's listing for a session, read at most once per ttl and per event however many
   * messages are in a drain: the batch call (`list`) serves every session of the provider at once,
   * and a failed read is not cached.
   */
  private async listing(provider: ProviderChannels, session: SessionRecord): Promise<ListingReport | null> {
    const ttl = this.opts.statusTtlMs ?? 1000;
    const now = Date.now();
    if (provider.list) {
      let c = this.batchCache.get(provider.key);
      if (!c || now - c.at >= ttl) {
        const p = Promise.resolve(provider.list()).then((r) => (r instanceof Map ? r : new Map(Object.entries(r))));
        c = { at: now, p };
        this.batchCache.set(provider.key, c);
        p.catch(() => {
          if (this.batchCache.get(provider.key) === c) this.batchCache.delete(provider.key);
        });
      }
      const all = await c.p;
      return all.get(session.provider_session_id ?? session.session_id) ?? all.get(session.session_id) ?? null;
    }
    if (!provider.status) return null;
    const key = `${provider.key}:${session.session_id}`;
    let c = this.singleCache.get(key);
    if (!c || now - c.at >= ttl) {
      const p = Promise.resolve(provider.status(session));
      c = { at: now, p };
      this.singleCache.set(key, c);
      p.catch(() => {
        if (this.singleCache.get(key) === c) this.singleCache.delete(key);
      });
    }
    return c.p;
  }

  private opsFor(session: SessionRecord): DeliveryOps {
    const provider = this.opts.channels?.forSession(session);
    const own: DeliveryOps = {};
    for (const name of Object.keys(LEGAL_ALL) as DeliveryOpName[]) {
      const op = provider?.ops[name];
      if (op) own[name] = op;
    }
    return { ...own, ...(this.opts.builtinOps?.(session) ?? {}) };
  }

  /**
   * Stop a session through its provider's `stop` op. The transcript stays resumable; the row says
   * stopped and forgets the old pid, so the next message resumes instead of waking a ghost.
   */
  async stopSession(sessionId: string): Promise<{ ok: boolean; detail: string }> {
    const session = this.opts.db.getSession(sessionId);
    if (!session) return { ok: false, detail: "session not found" };
    const op = this.opts.channels?.forSession(session)?.ops.stop;
    if (!op) return { ok: false, detail: "the provider declares no stop op" };
    if (!op.supported) return { ok: false, detail: `stop unsupported: ${op.reason}` };
    try {
      const out = await op.run({ session });
      if (!out.ok) return { ok: false, detail: out.detail ?? "refused" };
    } catch (e) {
      return { ok: false, detail: e instanceof Error ? e.message : String(e) };
    }
    this.opts.db.updateSession(sessionId, { status: "stopped", adapter_pid: null });
    this.invalidateStatus();
    return { ok: true, detail: op.mechanism };
  }

  private result(
    rung: Rung,
    p: Partial<AttemptResult> & { state: LiveState; detail: string },
  ): AttemptResult {
    return {
      delivered: false,
      rung,
      channel: null,
      modeUsed: null,
      evidence: [],
      retry: false,
      unreachable: false,
      ...p,
    };
  }

  /**
   * Run one op and classify the outcome, following a declared fallback to any op that is legal for
   * the recipient's state. A throw is a failure, never an exception to the caller.
   */
  private async invoke(
    ctx: Ctx,
    name: DeliveryOpName,
    m: SessionMessage,
    mode: DeliveryMode,
    ambiguousOnThrow = false,
    seen: DeliveryOpName[] = [],
  ): Promise<Step> {
    const op = ctx.ops[name];
    if (!op) return { kind: "unsupported", fallback: "none", reason: `no ${name} channel for this provider` };
    if (!op.supported) {
      const fb = op.fallback;
      const next = fb as DeliveryOpName;
      if (fb !== "none" && !seen.includes(next) && next !== name && LEGAL[ctx.state].includes(next)) {
        const r = await this.invoke(ctx, next, m, mode, ambiguousOnThrow, [...seen, name]);
        if (r.kind !== "unsupported") return r;
        return { kind: "unsupported", fallback: r.fallback, reason: `${op.reason}; fallback ${next}: ${r.reason}` };
      }
      return { kind: "unsupported", fallback: fb, reason: op.reason };
    }
    let out: ChannelOutcome;
    try {
      out = await op.run({
        session: ctx.session,
        message: { msg_id: m.msg_id, kind: m.kind, body: m.body, from_session_id: m.from_session_id },
        envelope: renderEnvelope(m, this.opts.db.getSession(m.from_session_id)),
        mode,
      });
    } catch (e) {
      return { kind: "failed", detail: `${op.mechanism}: ${e instanceof Error ? e.message : String(e)}`, ambiguous: ambiguousOnThrow };
    }
    if (out.ok) return { kind: "ok", via: name, mechanism: op.mechanism, mode: out.mode, detail: out.detail, outcome: out };
    return { kind: "failed", detail: `${op.mechanism}: ${out.detail ?? "refused"}`, ambiguous: out.ambiguous === true };
  }

  /** The mode a successful step actually used, for the delivery record. */
  private static modeOf(s: Extract<Step, { kind: "ok" }>, asked: DeliveryMode): ModeUsed {
    if (s.via === "interrupt") return "interrupt";
    if (s.via === "steer") return "steer";
    return s.mode ?? asked;
  }

  /**
   * Write back what a channel learned about the session (pid, handle, channel) and set its status.
   * A resume without a new pid forgets the old one: a dead pid left behind would read as "stopped"
   * to the next message and resume the session a second time.
   */
  private applyOutcome(session: SessionRecord, out: ChannelOutcome, status: UpdateSessionPatch["status"], clearPid: boolean): void {
    const h = out.session;
    const patch: UpdateSessionPatch = { status };
    if (h?.pid !== undefined) patch.adapter_pid = h.pid;
    else if (clearPid) patch.adapter_pid = null;
    if (h?.provider_session_id) patch.provider_session_id = h.provider_session_id;
    if (h?.channel_type) patch.channel_type = h.channel_type;
    if (h || clearPid) {
      const endpoint: Record<string, unknown> = { ...(session.channel_endpoint ?? {}), ...(h?.channel_endpoint ?? {}) };
      if (clearPid) {
        delete endpoint.pid;
        delete endpoint.pid_identity;
      }
      if (h?.pid_identity) endpoint.pid_identity = h.pid_identity;
      patch.channel_endpoint = Object.keys(endpoint).length ? endpoint : null;
    }
    this.opts.db.updateSession(session.session_id, patch);
    this.invalidateStatus();
  }

  private async attempt(m: SessionMessage, session: SessionRecord | null): Promise<AttemptResult> {
    if (!session) {
      return this.result("none", {
        state: "stopped",
        detail: "recipient is not registered yet; the message waits until it registers",
      });
    }
    const live = await probeLiveness(session, this.livenessDeps(session));
    if (live.report?.pid && live.report.pid !== session.adapter_pid && live.state !== "stopped") {
      // The provider says which process holds the session: keep the row in step with it.
      session = this.opts.db.updateSession(session.session_id, { adapter_pid: live.report.pid }) ?? session;
    }
    const ctx: Ctx = { session, state: live.state, ops: this.opsFor(session) };
    const base = { state: live.state, evidence: live.evidence };
    const ok = (s: Extract<Step, { kind: "ok" }>, asked: DeliveryMode): AttemptResult => {
      const used = DeliveryEngine.modeOf(s, asked);
      // A wake starts a turn: without recording that, the next message would wake an already busy
      // session. A channel that reports the process it touched has that written back too.
      if (s.via === "wake") this.applyOutcome(session, s.outcome, "running", false);
      else if (s.via !== "resume" && s.outcome.session) this.applyOutcome(session, s.outcome, undefined, false);
      const rung: Rung =
        s.via === "deliver" ? (used === "steer" ? "steer" : "queue") : (s.via as Rung);
      return {
        ...this.result(rung, { ...base, detail: s.detail ?? s.mechanism }),
        delivered: true,
        channel: s.mechanism,
        modeUsed: used,
      };
    };
    const inbox = (detail: string, retry: boolean): AttemptResult =>
      this.result("inbox", { ...base, detail: `${detail}; queued in the inbox for the session's Stop-hook drain`, retry });

    switch (live.state) {
      case "running": {
        let asked: DeliveryMode = m.mode;
        let s: Step;
        if (asked === "steer") {
          // A provider that declares steer separately (with its own fallback) is asked that way;
          // otherwise a steer is tried as deliver(steer), and a steer nobody can do is queued.
          s = ctx.ops.steer ? await this.invoke(ctx, "steer", m, "steer") : await this.invoke(ctx, "deliver", m, "steer");
          if (s.kind !== "ok" && !(s.kind === "failed" && s.ambiguous)) {
            asked = "queue";
            s = await this.invoke(ctx, "deliver", m, asked);
          }
        } else {
          s = await this.invoke(ctx, "deliver", m, asked);
        }
        if (s.kind === "ok") return ok(s, asked);
        if (s.kind === "failed") return inbox(`deliver failed (${s.detail})`, true);
        return inbox(`deliver unsupported (${s.reason})`, false);
      }

      case "idle":
      case "waiting_input": {
        const w = await this.invoke(ctx, "wake", m, "queue");
        if (w.kind === "ok") return ok(w, "queue");
        if (w.kind === "failed") return inbox(`wake failed (${w.detail})`, true);
        return inbox(`wake unsupported (${w.reason})`, false);
      }

      case "uncertain": {
        // A pid or a stale status is not proof the session is loaded: never resume, never wake.
        const d = await this.invoke(ctx, "deliver", m, "queue");
        if (d.kind === "ok") return ok(d, "queue");
        if (d.kind === "failed") return inbox(`liveness is uncertain and deliver failed (${d.detail})`, true);
        return inbox("liveness is uncertain, so the session is not resumed", false);
      }

      case "cloud": {
        const c = await this.invoke(ctx, "cloud_push", m, "queue");
        if (c.kind === "ok") return ok(c, "queue");
        if (c.kind === "failed") return this.result("cloud_push", { ...base, detail: `cloud push failed (${c.detail})`, retry: true });
        return this.result("cloud_push", { ...base, detail: `cloud delivery unsupported (${c.reason})`, unreachable: true });
      }

      case "stopped":
        return this.resumeRung(m, ctx, base, ok);
    }
  }

  private async resumeRung(
    m: SessionMessage,
    ctx: Ctx,
    base: { state: LiveState; evidence: Evidence[] },
    ok: (s: Extract<Step, { kind: "ok" }>, asked: DeliveryMode) => AttemptResult,
  ): Promise<AttemptResult> {
    const session = ctx.session;
    if (session.human_attended) {
      // A human is typing in this session's own transcript; a resume would run a second copy beside it.
      return this.result("inbox", {
        ...base,
        detail: "the session is attended by a human and not running, so it is not resumed; the message waits for its Stop hook or for it to start again",
      });
    }
    const op = ctx.ops.resume;
    if (!op) {
      return this.result("resume", { ...base, detail: "recipient is stopped and its provider has no resume channel", unreachable: true });
    }
    if (!op.supported) {
      return this.result("resume", { ...base, detail: `recipient is stopped and cannot be resumed automatically: ${op.reason}`, unreachable: true });
    }

    const claimed = this.acquireResumeClaim(session);
    if (!("claim_id" in claimed)) {
      return this.result("resume", { ...base, detail: claimed.refused, retry: claimed.retry });
    }
    const key = session.provider_session_id ?? session.session_id;
    const s = await this.invoke(ctx, "resume", m, "queue", true);
    if (s.kind === "ok") {
      // The claim is held until the row says the session is running again, under its new pid and
      // channel: releasing it first would let the next message read the old row (a dead pid, status
      // stopped) and resume the same session a second time.
      try {
        this.applyOutcome(session, s.outcome, "running", true);
      } finally {
        this.opts.claims.remove(key, claimed.claim_id);
      }
      return ok(s, "queue");
    }
    if (s.kind === "failed" && s.ambiguous) {
      // The provider may have started the session. Keep the claim, stamped now, so no second resume
      // is issued until the session shows itself or the settle period passes with it still stopped.
      try {
        this.opts.claims.rewrite({ ...claimed, status: "unknown", claimed_at: new Date().toISOString(), error: s.detail });
      } catch {
        // The claim as first written still blocks a resume while this daemon lives.
      }
      return this.result("resume", { ...base, detail: `resume outcome unknown (${s.detail}); waiting to see whether the session comes up`, retry: true });
    }
    this.opts.claims.remove(key, claimed.claim_id);
    return this.result("resume", {
      ...base,
      detail: s.kind === "failed" ? `resume failed (${s.detail})` : `resume unsupported (${s.reason})`,
      retry: s.kind === "failed",
      unreachable: s.kind === "unsupported",
    });
  }

  /**
   * One resume at a time per session, across daemons sharing the state dir (the `claims.ts` store the
   * hub's own turns use). The caller has just proven the session stopped, so a claim left by a dead
   * holder, or by an attempt that ended without an answer, is reclaimed once the settle time has passed.
   */
  private acquireResumeClaim(session: SessionRecord): Claim | { refused: string; retry: boolean } {
    const key = session.provider_session_id ?? session.session_id;
    const mine = (): Claim => ({
      claim_id: randomUUID(),
      session_id: key,
      agent_id: session.agent_id ?? session.session_id,
      status: "in_flight",
      host: os.hostname(),
      pid: process.pid,
      holder: this.holder,
      claimed_at: new Date().toISOString(),
    });
    try {
      const first = mine();
      if (this.opts.claims.create(first)) return first;
      const held = this.opts.claims.read(key);
      if (!held) {
        const again = mine();
        return this.opts.claims.create(again) ? again : { refused: "a resume of this session is being claimed elsewhere", retry: true };
      }
      if (held.holder === this.holder && held.status === "in_flight") {
        return { refused: "a resume of this session is already in flight", retry: true };
      }
      const sameHost = held.host === os.hostname();
      if (held.status === "in_flight" && held.holder !== this.holder && sameHost && pidAlive(held.pid)) {
        return { refused: `a resume of this session is in flight in process ${held.pid}`, retry: true };
      }
      const age = Date.now() - Date.parse(held.claimed_at || "");
      if (Number.isFinite(age) && age < this.settleMs) {
        return {
          refused: `an earlier resume of this session ended without an answer; waiting ${Math.ceil((this.settleMs - age) / 1000)}s to see whether it came up`,
          retry: true,
        };
      }
      this.opts.claims.remove(key, held.claim_id);
      const next = mine();
      return this.opts.claims.create(next) ? next : { refused: "a resume of this session is being claimed elsewhere", retry: true };
    } catch (e) {
      return { refused: `could not take the resume claim: ${e instanceof Error ? e.message : String(e)}`, retry: true };
    }
  }
}
