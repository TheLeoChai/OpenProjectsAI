import os from "node:os";
import { randomUUID } from "node:crypto";
import type { Claim, ClaimStore } from "../claims.js";
import {
  providerKey,
  type DeliveryMode,
  type NotifyEvent,
  type SessionDb,
  type SessionMessage,
  type SessionRecord,
} from "../session-db.js";
import type { ChannelOp, ChannelOutcome, ChannelRegistry, LadderOpName } from "../wake.js";
import { probeLiveness, type Evidence, type LiveState, type LivenessDeps } from "./liveness.js";

/** The sender of notices the daemon writes itself. */
export const DAEMON_SENDER = "agent-hub";

export type Rung = "steer" | "queue" | "wake" | "resume" | "cloud_push" | "inbox" | "none";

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
  builtinOps?: (session: SessionRecord) => Partial<Record<LadderOpName, ChannelOp>> | undefined;
  liveness?: LivenessDeps;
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
  modeUsed: DeliveryMode | null;
  state: LiveState;
  evidence: Evidence[];
  detail: string;
  /** Schedule a backoff retry. False = wait for an event instead (a hook drain, a registration, a turn end). */
  retry: boolean;
  /** Nothing on this recipient can carry it right now; the sender is told once. The message stays queued. */
  unreachable: boolean;
}

type Step =
  | { kind: "ok"; mechanism: string; mode?: DeliveryMode; detail?: string }
  | { kind: "unsupported"; fallback: LadderOpName | "none"; reason: string }
  | { kind: "failed"; detail: string; ambiguous: boolean };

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
  onLivenessChange(sessionId: string): void {
    if (this.stopped) return;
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
      this.onLivenessChange(sub.subscriber_session_id);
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
      if (marked && session && (r.rung === "wake" || r.rung === "resume")) {
        // A new turn is now in flight. Without this the next message would wake an already busy session.
        db.updateSession(session.session_id, { status: "running" });
      }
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
    this.onLivenessChange(m.from_session_id);
  }

  // ---------------------------------------------------------------- the ladder

  private livenessDeps(session: SessionRecord): LivenessDeps {
    const provider = this.opts.channels?.forSession(session);
    return { ...this.opts.liveness, listing: this.opts.liveness?.listing ?? provider?.status };
  }

  private opsFor(session: SessionRecord): Partial<Record<LadderOpName, ChannelOp>> {
    const provider = this.opts.channels?.forSession(session);
    return { ...(provider?.ops ?? {}), ...(this.opts.builtinOps?.(session) ?? {}) };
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

  /** Run one op and classify the outcome. A throw is a failure, never an exception to the caller. */
  private async step(
    ops: Partial<Record<LadderOpName, ChannelOp>>,
    name: LadderOpName,
    session: SessionRecord,
    m: SessionMessage,
    mode: DeliveryMode,
    ambiguousOnThrow = false,
  ): Promise<Step> {
    const op = ops[name];
    if (!op) return { kind: "unsupported", fallback: "none", reason: `no ${name} channel for this provider` };
    if (!op.supported) return { kind: "unsupported", fallback: op.fallback, reason: op.reason };
    let out: ChannelOutcome;
    try {
      out = await op.run({
        session,
        message: { msg_id: m.msg_id, kind: m.kind, body: m.body, from_session_id: m.from_session_id },
        envelope: renderEnvelope(m, this.opts.db.getSession(m.from_session_id)),
        mode,
      });
    } catch (e) {
      return { kind: "failed", detail: `${op.mechanism}: ${e instanceof Error ? e.message : String(e)}`, ambiguous: ambiguousOnThrow };
    }
    if (out.ok) return { kind: "ok", mechanism: op.mechanism, mode: out.mode, detail: out.detail };
    return { kind: "failed", detail: `${op.mechanism}: ${out.detail ?? "refused"}`, ambiguous: out.ambiguous === true };
  }

  private async attempt(m: SessionMessage, session: SessionRecord | null): Promise<AttemptResult> {
    if (!session) {
      return this.result("none", {
        state: "stopped",
        detail: "recipient is not registered yet; the message waits until it registers",
      });
    }
    const live = await probeLiveness(session, this.livenessDeps(session));
    const ops = this.opsFor(session);
    const base = { state: live.state, evidence: live.evidence };
    const ok = (rung: Rung, s: Extract<Step, { kind: "ok" }>, fallbackMode: DeliveryMode): AttemptResult => ({
      ...this.result(rung, { ...base, detail: s.detail ?? s.mechanism }),
      delivered: true,
      channel: s.mechanism,
      modeUsed: s.mode ?? fallbackMode,
    });
    const inbox = (detail: string, retry: boolean): AttemptResult =>
      this.result("inbox", { ...base, detail: `${detail}; queued in the inbox for the session's Stop-hook drain`, retry });

    switch (live.state) {
      case "running": {
        let asked: DeliveryMode = m.mode;
        let s = await this.step(ops, "deliver", session, m, asked);
        if (asked === "steer" && s.kind !== "ok" && !(s.kind === "failed" && s.ambiguous)) {
          // The caller asked to steer; fall back to the queue and say so (the mode actually used is returned).
          asked = "queue";
          s = await this.step(ops, "deliver", session, m, asked);
        }
        if (s.kind === "ok") return ok((s.mode ?? asked) === "steer" ? "steer" : "queue", s, asked);
        if (s.kind === "failed") return inbox(`deliver failed (${s.detail})`, true);
        return inbox(`deliver unsupported (${s.reason})`, false);
      }

      case "idle":
      case "waiting_input": {
        const w = await this.step(ops, "wake", session, m, "queue");
        if (w.kind === "ok") return ok("wake", w, "queue");
        if (w.kind === "failed") return inbox(`wake failed (${w.detail})`, true);
        if (w.fallback === "deliver") {
          const d = await this.step(ops, "deliver", session, m, "queue");
          if (d.kind === "ok") return ok("queue", d, "queue");
          if (d.kind === "failed") return inbox(`deliver failed (${d.detail})`, true);
        }
        return inbox(`wake unsupported (${w.reason})`, false);
      }

      case "uncertain": {
        // A pid or a stale status is not proof the session is loaded: never resume, never wake.
        const d = await this.step(ops, "deliver", session, m, "queue");
        if (d.kind === "ok") return ok("queue", d, "queue");
        if (d.kind === "failed") return inbox(`liveness is uncertain and deliver failed (${d.detail})`, true);
        return inbox("liveness is uncertain, so the session is not resumed", false);
      }

      case "cloud": {
        const c = await this.step(ops, "cloud_push", session, m, "queue");
        if (c.kind === "ok") return ok("cloud_push", c, "queue");
        if (c.kind === "failed") return this.result("cloud_push", { ...base, detail: `cloud push failed (${c.detail})`, retry: true });
        return this.result("cloud_push", { ...base, detail: `cloud delivery unsupported (${c.reason})`, unreachable: true });
      }

      case "stopped":
        return this.resumeRung(m, session, ops, base, ok);
    }
  }

  private async resumeRung(
    m: SessionMessage,
    session: SessionRecord,
    ops: Partial<Record<LadderOpName, ChannelOp>>,
    base: { state: LiveState; evidence: Evidence[] },
    ok: (rung: Rung, s: Extract<Step, { kind: "ok" }>, mode: DeliveryMode) => AttemptResult,
  ): Promise<AttemptResult> {
    if (session.human_attended) {
      // A human is typing in this session's own transcript; a resume would run a second copy beside it.
      return this.result("inbox", {
        ...base,
        detail: "the session is attended by a human and not running, so it is not resumed; the message waits for its Stop hook or for it to start again",
      });
    }
    const op = ops.resume;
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
    const s = await this.step(ops, "resume", session, m, "queue", true);
    if (s.kind === "ok") {
      this.opts.claims.remove(key, claimed.claim_id);
      return ok("resume", s, "queue");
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
