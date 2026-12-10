import { randomBytes, randomUUID } from "node:crypto";
import http from "node:http";
import type { AgentRun } from "./agent-run.js";
import { DaemonError, type SessionClient } from "./session-client.js";
import type { MessageKind, NotifyEvent, SessionRecord, Subscription } from "./session-db.js";
import { providerKey } from "./session-db.js";

/**
 * Hub-side half of the communication contract (docs/design/comms-contract.md, WP6): sending by
 * name, subscribing to another agent's events, and the one channel the daemon cannot provide
 * itself, delivery into an agent whose ACP adapter this hub process holds. Everything here is a
 * thin client of the daemon's ladder; it decides nothing about wake, steer or queue.
 */

/**
 * The `notify_on` words `agent_send` takes. The daemon's names are `turn_end`, `completed` and `failed`.
 * `done` is the one an orchestrator needs: the worker finished its task, meaning a turn ended normally and it is
 * idle (a failed turn is `failure`, a turn parked for input is `waiting_for_input`), or it was stopped on purpose.
 */
export const SEND_NOTIFY = ["turn_end", "done", "failure"] as const;
/** The event words `agent_notify` takes. */
export const WATCH_EVENTS = ["turn_end", "waiting_for_input", "done", "failed"] as const;

const EVENT_OF: Record<string, readonly NotifyEvent[]> = {
  turn_end: ["turn_end"],
  // `completed` alone is reported only when an agent is stopped, so on its own it never fires at the end of a task.
  done: ["turn_end", "completed"],
  failure: ["failed"],
  failed: ["failed"],
  waiting_for_input: ["waiting_input"],
};

/**
 * What an agent-to-agent send watches for by default: failure only. The reply arrives as a message anyway, and a
 * turn_end subscription between two peers makes each one's turn wake the other (one ping between two workers became
 * 28 messages and 11 orchestrator turns). turn_end stays an explicit opt-in; an orchestrator watches the workers it
 * dispatched with agent_notify (default turn_end and done).
 */
const DEFAULT_SEND_NOTIFY = ["failure"] as const;

export function toNotifyEvents(words: readonly string[]): NotifyEvent[] {
  return [...new Set(words.flatMap((w) => EVENT_OF[w] ?? []))];
}

/** Whether the hub should use the daemon's contract: the same switch the daemon reads. */
export function commsRequested(configComms: boolean | undefined): boolean {
  return process.env.AGENT_HUB_COMMS === "1" || configComms === true;
}

const FALLBACK_OFF =
  "agent-to-agent messaging needs comms set up: run `node dist/setup.js enable comms` (from npm: `npx openprojects enable comms`), then stop the session daemon so the next hub starts it with comms (docs/learn/02-two-agents-talking.md).";

/** Throws a short, actionable error when the daemon is unreachable or runs without the contract. */
/** A daemon that answered once with the contract on is not asked again for a while: a busy daemon is not an absent one. */
const commsSeen = new WeakMap<SessionClient, number>();
const COMMS_RECHECK_MS = 60_000;

export async function requireComms(client: SessionClient | null): Promise<SessionClient> {
  if (!client) throw new Error("no session daemon: agent messaging needs it (is AGENT_HUB_DAEMON_PORT 0?)");
  const seen = commsSeen.get(client);
  if (seen !== undefined && Date.now() - seen < COMMS_RECHECK_MS) return client;
  let health: { comms?: boolean };
  try {
    health = await client.health();
  } catch (e) {
    throw new Error(`session daemon unreachable: ${e instanceof Error ? e.message : String(e)}`);
  }
  if (!health.comms) throw new Error(FALLBACK_OFF);
  commsSeen.set(client, Date.now());
  return client;
}

function levenshtein(a: string, b: string): number {
  const row = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    let prev = row[0];
    row[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const tmp = row[j];
      row[j] = Math.min(row[j] + 1, row[j - 1] + 1, prev + (a[i - 1] === b[j - 1] ? 0 : 1));
      prev = tmp;
    }
  }
  return row[b.length];
}

/** The registered names closest to what was typed, best first. */
export function nearestNames(wanted: string, names: readonly string[], limit = 5): string[] {
  const w = wanted.toLowerCase().split("@")[0];
  return [...new Set(names)]
    .map((n) => ({ n, d: n.toLowerCase().includes(w) || w.includes(n.toLowerCase()) ? 0 : levenshtein(w, n.toLowerCase()) }))
    .sort((x, y) => x.d - y.d || x.n.localeCompare(y.n))
    .slice(0, limit)
    .map((x) => x.n);
}

interface Candidate {
  session_id: string;
  name: string | null;
  provider: string;
  account: string | null;
}

function qualified(c: Candidate): string {
  return `${c.name ?? "(unnamed)"}@${c.provider}${c.account ? `:${c.account}` : ""} (session:${c.session_id})`;
}

const CONNECTION_CODES = new Set(["ECONNREFUSED", "ECONNRESET", "UND_ERR_SOCKET"]);

/**
 * A refused or dropped connection, worth one more try for a read. Decided by the cause's code, not by "fetch failed":
 * undici reports its own timeouts (UND_ERR_HEADERS_TIMEOUT and the like) as "fetch failed" too, and a timeout means
 * the daemon is slow, which another try right away does not help.
 */
function isConnectionError(e: unknown): boolean {
  if (!(e instanceof TypeError)) return false;
  const cause = e.cause as { code?: unknown; errors?: { code?: unknown }[] } | undefined;
  if (CONNECTION_CODES.has(String(cause?.code))) return true;
  // A connection tried over several addresses fails with an AggregateError of the attempts.
  return Array.isArray(cause?.errors) && cause.errors.length > 0 && cause.errors.every((x) => CONNECTION_CODES.has(String(x?.code)));
}

/** Tries and pauses for a lookup whose connection failed: a daemon busy accepting connections recovers in well under a second. */
const LOOKUP_BACKOFF_MS = [100, 300];

/** The agent an address names, or an error that says what to type instead. Never creates a queue. */
export async function resolveTarget(client: SessionClient, address: string): Promise<SessionRecord> {
  try {
    for (let attempt = 0; ; attempt++) {
      try {
        return (await client.resolveAddress(address)).session;
      } catch (e) {
        // A lookup is a read: retrying one that never connected cannot store or send anything twice.
        if (attempt >= LOOKUP_BACKOFF_MS.length || !isConnectionError(e)) throw e;
        await new Promise((r) => setTimeout(r, LOOKUP_BACKOFF_MS[attempt]));
      }
    }
  } catch (e) {
    if (!(e instanceof DaemonError)) throw e;
    const body = e.body ?? {};
    if (e.status === 409) {
      const list = ((body.candidates as Candidate[] | undefined) ?? []).map(qualified).join("; ");
      throw new Error(`"${address}" is ambiguous: ${list}. Use name@provider, name@provider:account or session:<id>.`);
    }
    if (e.status === 404) {
      const names = (body.nearest as string[] | undefined) ?? [];
      const near = nearestNames(address, names);
      throw new Error(
        `no registered agent is called "${address}"` +
          (near.length ? `. Nearest names: ${near.join(", ")}` : ". No agents are registered yet") +
          ". Nothing was sent.",
      );
    }
    throw e;
  }
}

export interface SendByNameArgs {
  /** The sender's session id. */
  from: string;
  to: string;
  message: string;
  kind?: MessageKind;
  /** msg_id of the message this answers; makes it a reply and wakes whoever waits on that message. */
  replyTo?: string;
  /**
   * This send's idempotency key. Made here when the caller has none, and reused on the one internal retry. Send again with
   * the same id after an "unknown" outcome: the daemon returns the stored message instead of storing a second.
   */
  msgId?: string;
  /** How long the daemon may spend delivering before it answers (default 1000 ms). 0 answers as soon as the message is stored. */
  waitMs?: number;
  /**
   * `turn_end`, `done`, `failure`: which of the recipient's events come back to the sender. Omitted = failure
   * only. Not the daemon's default, which also sends a "delivered" notice: to an agent every notice is a paid turn.
   */
  notifyOn?: readonly string[];
}

export interface SendByNameResult {
  ok: true;
  msg_id: string;
  to: { session_id: string; name: string | null; provider: string; account: string | null };
  /** Whether the message reached the recipient's session now; false means it is queued and will be delivered by an event. */
  delivered: boolean;
  how: { rung: string | null; state: string | null; mode_used: string | null; detail: string | undefined };
  notify_on: NotifyEvent[];
  note?: string;
}

export async function sendByName(client: SessionClient, a: SendByNameArgs): Promise<SendByNameResult> {
  const target = await resolveTarget(client, a.to);
  if (target.session_id === a.from) throw new Error("that address is this session itself; nothing was sent");
  const events = toNotifyEvents(a.notifyOn ?? DEFAULT_SEND_NOTIFY);
  // What the recipient does later (turn end, done, failure, waiting for input) is a subscription on the recipient.
  // It is made before the send, so a recipient that fails at once is still reported. The message's own
  // "notify" only carries `failed`, the notice that the delivery itself failed.
  const watched = events.filter((e) => e === "turn_end" || e === "completed" || e === "failed" || e === "waiting_input");
  if (watched.length) await client.subscribe({ subscriber: a.from, session: target.session_id, events: watched });
  const sent = await client.sendMessage({
    from_session_id: a.from,
    to_session_id: target.session_id,
    kind: a.replyTo ? "reply" : (a.kind ?? "question"),
    body: a.message,
    ...(a.replyTo ? { reply_to_msg_id: a.replyTo } : {}),
    notify: events.includes("failed") ? ["failed"] : [],
    msg_id: a.msgId ?? randomUUID(),
  }, { idempotent: true, waitMs: a.waitMs ?? 1000 });
  return {
    ok: true,
    msg_id: sent.message.msg_id,
    to: { session_id: target.session_id, name: target.name, provider: providerKey(target), account: target.account },
    delivered: sent.delivered,
    ...(sent.duplicate ? { duplicate: true } : {}),
    how: { rung: sent.rung ?? null, state: sent.state ?? null, mode_used: sent.mode_used ?? null, detail: sent.detail },
    notify_on: events,
    ...(sent.delivered
      ? {}
      : {
          note: sent.pending
            ? "Stored. Delivery is still in progress (a slow wake); the message will arrive, and it is stored once however often you retry with this msg_id."
            : "Not delivered yet. It is stored and is delivered when the recipient can take it (a turn end, a registration), " +
              "not by polling. `agent_status` shows why it waits.",
        }),
  };
}

export async function watchAgent(
  client: SessionClient,
  a: { subscriber: string; agent: string; events: readonly string[]; ttlS?: number },
): Promise<{ subscription: Subscription; watching: { session_id: string; name: string | null; provider: string } }> {
  const target = await resolveTarget(client, a.agent);
  if (target.session_id === a.subscriber) throw new Error("an agent cannot subscribe to itself");
  const events = toNotifyEvents(a.events);
  if (!events.length) throw new Error(`events must be some of: ${WATCH_EVENTS.join(", ")}`);
  const subscription = await client.subscribe({
    subscriber: a.subscriber,
    session: target.session_id,
    events,
    ...(a.ttlS ? { ttl_s: a.ttlS } : {}),
  });
  return { subscription, watching: { session_id: target.session_id, name: target.name, provider: providerKey(target) } };
}

// ---------------------------------------------------------------------------
// Delivery into agents this hub holds
// ---------------------------------------------------------------------------

/**
 * The `webhook` channel of agents whose ACP adapter lives in this hub process. The daemon cannot
 * reach such an agent itself; it POSTs the message here and this server does the one thing only
 * the hub can: start a turn. Idle agent: the message becomes a new turn (a wake). Running agent:
 * refused with 409, so the message stays queued in the daemon and its next liveness event (this
 * agent's own turn end) delivers it. Holding it here instead would lose track of which turn a
 * notice caused, and that is what the daemon's ping-pong guard reads.
 */
export class HubInbox {
  private readonly token = randomBytes(24).toString("hex");
  private server: http.Server | null = null;
  private port = 0;
  private readonly seen = new Set<string>();
  /** Messages accepted since start, for tests and `agent_status`. */
  accepted = 0;

  constructor(
    /** May resume an agent the idle reaper stopped, hence the promise. */
    private readonly getRun: (id: string) => AgentRun | undefined | Promise<AgentRun | undefined>,
    private readonly log: (m: string) => void = () => undefined,
  ) {}

  async start(): Promise<void> {
    const server = http.createServer((req, res) => void this.handle(req, res));
    this.server = server;
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => {
        this.port = (server.address() as { port: number }).port;
        resolve();
      });
    });
    server.unref();
  }

  /** What an agent's session row records so the daemon's `webhook` channel reaches this server. */
  get endpoint(): { url: string; token: string } {
    return { url: `http://127.0.0.1:${this.port}/deliver`, token: this.token };
  }

  async stop(): Promise<void> {
    const s = this.server;
    this.server = null;
    if (!s) return;
    // The daemon's fetch keeps connections alive, and close() waits for them.
    s.closeAllConnections();
    await new Promise<void>((r) => s.close(() => r()));
  }

  private reply(res: http.ServerResponse, status: number, body: Record<string, unknown>): void {
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(body));
  }

  private async handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    if (req.method !== "POST" || req.url !== "/deliver") return this.reply(res, 404, { error: "not found" });
    if (req.headers.authorization !== `Bearer ${this.token}`) return this.reply(res, 401, { error: "unauthorized" });
    let body: { to_session_id?: string; msg_id?: string; envelope?: string };
    try {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    } catch {
      return this.reply(res, 400, { error: "bad json" });
    }
    const run = body.to_session_id && typeof body.envelope === "string" ? await this.getRun(body.to_session_id) : undefined;
    if (!run || typeof body.envelope !== "string") {
      return this.reply(res, 404, { error: "this hub holds no such agent" });
    }
    // At-least-once delivery means the same message can arrive twice; one turn is enough.
    if (body.msg_id && this.seen.has(body.msg_id)) return this.reply(res, 200, { ok: true, duplicate: true });
    // A rate_limited agent takes a message like an idle one: the message is what continues its session.
    if (run.state !== "idle" && run.state !== "rate_limited") {
      return this.reply(res, 409, { error: `agent is ${run.state}; it takes the message at its next turn end` });
    }
    try {
      run.startTurn(body.envelope);
    } catch (e) {
      return this.reply(res, 409, { error: e instanceof Error ? e.message : String(e) });
    }
    if (body.msg_id) {
      this.seen.add(body.msg_id);
      if (this.seen.size > 500) this.seen.delete(this.seen.values().next().value as string);
    }
    this.accepted++;
    this.log(`delivered ${body.msg_id ?? "a message"} to ${run.name ?? run.id}: new turn`);
    return this.reply(res, 200, { ok: true, action: "wake" });
  }
}

// ---------------------------------------------------------------------------
// Tool text
// ---------------------------------------------------------------------------

/** One paragraph for the MCP instructions: which tool for which job. Shown only with the contract on. */
export const COMMS_INSTRUCTIONS = [
  "Agents can talk to each other by name, across providers. Pick the tool by job:",
  "- Tell another agent something, or ask it: agent_send with `to` (a name, name@provider, or session:<id>). It wakes the agent if it is idle and queues behind its turn if it is running. Nothing to poll: the reply comes back to you as a message.",
  "- Get told when another agent finishes, waits for input or fails, without sending it anything: agent_notify. It subscribes you; each event reaches you through the same delivery path.",
  "- Push finished turns of hub agents into an OpenCode session or a URL: agent_wake. That is for an orchestrator outside the hub; it is not agent-to-agent.",
  "- A notice you receive is information, not a request. Do not answer one with a message unless you have something to add. Loops between agents are capped, not impossible: a chain of messages and notices caused by replies or notices stops after 8 hops or 24 messages (AGENT_HUB_MAX_CHAIN_HOPS, AGENT_HUB_MAX_CHAIN_MESSAGES), the send is refused with an error, and whoever started the chain is told once.",
].join("\n");

export const AGENT_SEND_COMMS_TEXT =
  " To message ANY registered agent by name instead (any provider, including sessions the hub did not start), " +
  "pass `to` (name, name@provider[:account], or session:<id>) instead of agent_id. The hub never creates a queue for an unknown name: " +
  "it errors and lists the nearest names. An idle recipient is woken, a running one gets the message at its next turn end, a stopped " +
  "one is resumed with the permissions it was dispatched with (an `ask` agent is held for agent_resume while its hub runs, else refused), or reported unreachable. `reply_to` answers a message you were sent, by its msg_id (refused otherwise). `notify_on` (turn_end, done, failure) says which " +
  "of the recipient's events should be delivered back to you as messages; the default is failure only (the reply comes back as a message; ask for turn_end or done only when you will act on it). mode, wait and the other fields below apply only to agent_id. " +
  "A chain of messages caused by replies or notices stops after 8 hops or 24 messages: the send is refused, nothing is delivered on that chain, and whoever started it is told once. " +
  "At most 6 messages a minute, 60 an hour and 200 a day go from one session to one other (sending a seventh task to one worker within a minute is refused; wait, or batch them into one message). When the daily cap is hit both sides are told once. " +
  "The send returns once the message is stored (up to a second of delivery is waited for); a slow wake continues in the daemon. msg_id is this send's idempotency key, " +
  "made for you if omitted: if a send ends 'unknown, msg_id X', send again with that id and it is stored once.";

export const AGENT_NOTIFY_TEXT =
  "Subscribe this session to another agent's events: turn_end, waiting_for_input, done, failed. Each one is delivered to you as a " +
  "message through the delivery path: a wake if you are idle, queued behind your turn if you are running. Nothing polls. Use it when you want to be told " +
  "without sending the agent anything; agent_send(notify_on) does the same while sending. Subscriptions expire (default 12 hours; ttl_s up to 7 days). " +
  "turn_end: it finished a turn. failed: a turn errored or its process died. done: it finished its task, meaning a turn ended normally and it is idle (not failed, not waiting for input), or it was stopped on purpose; this is the one to ask for when you dispatched a worker and want to know it is finished. waiting_for_input: it is parked on a permission request or waiting for a reply. " +
  "A turn you start only because of a notice sends no notice back, but a message you send from it still counts toward the hop limit of the chain (8 hops or 24 messages; then the chain stops and its starter is told once). " +
  "Several permission requests in one turn are one notice, then one summary with the count when the turn ends. " +
  "action 'list' shows yours, 'cancel' removes one by subscription_id.";
