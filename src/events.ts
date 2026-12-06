import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { WebSocketServer, type WebSocket } from "ws";
import { deliverWakeWithRetry, reattachTarget, type RetryOptions, type WakeTarget } from "./wake.js";
import { replaceFileSync } from "./fs-retry.js";
import type { PersistFailure } from "./store.js";

export interface AgentEvent {
  type: string;
  agent_id?: string;
  [k: string]: unknown;
}

interface Waiter {
  agentId?: string;
  resolve: (e: AgentEvent | null) => void;
  timer: NodeJS.Timeout;
}

/**
 * A turn-end waiting for another try. `owner` is the hub that queued it: while that
 * process is alive it owns the retry, so hubs sharing a state directory cannot each
 * deliver the same wake. When the owner is gone, whoever finds the queue adopts it —
 * that is what makes a wake queued by a hub that then died still arrive.
 */
interface QueuedWake {
  event: AgentEvent;
  owner: number;
  queuedAt: string;
}

/** A registration plus everything about it worth surviving a restart. */
interface WakeEntry {
  target: WakeTarget;
  /** Last delivery outcome, so agent_wake can report failures. */
  last?: string;
  /** Turn-ends that could not be delivered yet. Retried until they land. */
  pending: QueuedWake[];
}

export interface WakeOptions extends RetryOptions {
  /** How often queued deliveries are retried. */
  queueIntervalMs?: number;
  /** Cap on queued events per target; the oldest are dropped past it. */
  maxQueued?: number;
}

interface WakeFile {
  version?: number;
  targets?: Record<string, WakeEntry>;
}

/**
 * Local event bus that gives an orchestrator a way to be *woken* by an agent
 * instead of polling for it.
 *
 * An MCP server has no push channel back to its client, so the wake-up has to
 * arrive over a transport the client can listen on. Three are exposed:
 *
 *   WS   ws://host:port/events          one frame per event  (Claude Code:
 *                                       `Monitor({ws:{url}})` turns each frame
 *                                       into a notification that wakes it)
 *   GET  /wait?agent_id=&timeout_s=     long-poll; the request hangs until the
 *                                       named agent finishes a turn, then
 *                                       returns it (Claude Code: a background
 *                                       Bash curl exits -> session wakes once)
 *   POST /notify                        inbound webhook; the posted body is
 *                                       fanned out to both of the above
 *
 * Binds to 127.0.0.1 by default: this is a local orchestration channel, not a
 * public endpoint.
 */
export class EventBus {
  private server: http.Server | null = null;
  private wss: WebSocketServer | null = null;
  private sockets = new Set<WebSocket>();
  private waiters = new Set<Waiter>();
  private sseClients = new Set<http.ServerResponse>();
  private recent: AgentEvent[] = [];
  private seq = 0;
  private wakeEntries = new Map<string, WakeEntry>();
  /** The last wake-target write that did not reach disk; reported by agent_wake(action: "list"). */
  private wakePersistFailure: PersistFailure | null = null;
  private queueTimer: NodeJS.Timeout | null = null;
  private flushing: Promise<void> | null = null;
  /** Extra consumers of every published event (the daemon's own websocket subscribers when the bus is embedded). */
  private sinks = new Set<(line: string) => void>();
  /** Set by startEmbedded: failed wakes are retried by a one-shot backoff timer, not by the standalone bus's 60 s interval. */
  private embedded = false;
  private flushTimer: NodeJS.Timeout | null = null;
  private flushDelayMs = 0;

  constructor(
    private readonly port: number,
    private readonly host = "127.0.0.1",
    private readonly token?: string,
    /**
     * Where wake registrations are kept. They describe the orchestrator, not this
     * process, so they have to outlive a hub restart like the agents do.
     *
     * Several hubs can share one state directory (one per MCP client), so the file —
     * not this process's memory — is the source of truth: every read re-reads it and
     * every write merges into what is already there. A whole-map overwrite used to let
     * one hub's registration silently erase another's.
     */
    private readonly wakeFile?: string,
    private readonly wakeOptions: WakeOptions = {},
  ) {
    this.reloadWake();
  }

  /** Re-read the shared file, so targets another hub registered are honoured here too. */
  private reloadWake(): void {
    if (!this.wakeFile) return;
    this.wakeEntries = this.readWake();
  }

  private readWake(): Map<string, WakeEntry> {
    const entries = new Map<string, WakeEntry>();
    if (!this.wakeFile) return entries;
    let raw: WakeFile | Record<string, WakeTarget>;
    try {
      raw = JSON.parse(fs.readFileSync(this.wakeFile, "utf8")) as WakeFile;
    } catch (e) {
      if ((e as NodeJS.ErrnoException)?.code !== "ENOENT") {
        // Keep the damaged file instead of overwriting it on the next save: losing a
        // registration without a trace is the failure this whole file exists to avoid.
        const kept = `${this.wakeFile}.corrupt`;
        fs.rename(this.wakeFile, kept, () => undefined);
        console.error(`[agent-hub] unreadable wake targets, moved to ${kept}:`, e);
      }
      return entries;
    }
    const targets = (raw as WakeFile).version
      ? ((raw as WakeFile).targets ?? {})
      : // v1 wrote a bare id -> target map.
        Object.fromEntries(
          Object.entries(raw as Record<string, WakeTarget>).map(([id, t]) => [id, { target: t, pending: [] }]),
        );
    for (const [id, entry] of Object.entries(targets)) {
      if (entry?.target?.url) entries.set(id, { ...entry, pending: entry.pending ?? [] });
    }
    return entries;
  }

  /**
   * Apply a change to the shared file under a read-modify-write, so concurrent hubs
   * keep each other's registrations. `mutate` sees the on-disk state and returns it.
   */
  private editWake(mutate: (entries: Map<string, WakeEntry>) => void): void {
    const entries = this.wakeFile ? this.readWake() : this.wakeEntries;
    mutate(entries);
    this.wakeEntries = entries;
    if (!this.wakeFile) return;
    try {
      fs.mkdirSync(path.dirname(this.wakeFile), { recursive: true });
      const body: WakeFile = { version: 2, targets: Object.fromEntries(entries) };
      // Atomic replacement, retried past a transient Windows lock (example-216). The read above
      // is what keeps a concurrent hub's registrations, so losing this write would silently
      // drop a wake target: a permanent failure is reported by agent_wake(action: "list").
      replaceFileSync(this.wakeFile, JSON.stringify(body, null, 2));
      this.wakePersistFailure = null;
    } catch (e) {
      this.wakePersistFailure = {
        file: this.wakeFile,
        at: new Date().toISOString(),
        code: (e as NodeJS.ErrnoException)?.code ?? null,
        message: e instanceof Error ? e.message : String(e),
      };
      console.error(`[agent-hub] could not persist wake targets ${this.wakeFile}:`, e);
    }
  }

  get address(): string {
    return `http://${this.host}:${this.port}`;
  }

  /** Receive every published event as a JSON line. Returns the remover. */
  addSink(fn: (line: string) => void): () => void {
    this.sinks.add(fn);
    return () => this.sinks.delete(fn);
  }

  /**
   * Run inside the session daemon instead of on its own port (comms-contract.md, WP2): no listener
   * is opened; the daemon routes `/v1/wait`, `/v1/events` and `/v1/recent` to `serve()` and feeds
   * websocket subscribers through `addSink`. Persisted wake targets are repaired and drained once at
   * start. After that nothing runs on an interval: a turn-end that could not be delivered arms one
   * backoff timer (2 s, doubling, capped at 5 min), which re-arms only while something is still
   * queued and is not running at all when nothing is.
   */
  startEmbedded(): void {
    this.embedded = true;
    void this.recoverWake().catch((e) => console.error("[agent-hub] wake recovery failed:", e));
  }

  /** Arm the single retry timer if a queued wake needs one. */
  private armFlush(): void {
    if (!this.embedded || this.flushTimer) return;
    const queued = [...this.wakeEntries.values()].some((e) => e.pending.length > 0);
    if (!queued) {
      this.flushDelayMs = 0;
      return;
    }
    this.flushDelayMs = Math.min(300_000, this.flushDelayMs ? this.flushDelayMs * 2 : (this.wakeOptions.queueIntervalMs ?? 2000));
    this.flushTimer = setTimeout(() => {
      this.flushTimer = null;
      void this.flushQueued().catch(() => undefined);
    }, this.flushDelayMs);
    this.flushTimer.unref();
  }

  async start(): Promise<void> {
    const server = http.createServer((req, res) => this.handle(req, res));
    this.server = server;
    const wss = new WebSocketServer({ server, path: "/events" });
    this.wss = wss;
    wss.on("connection", (ws) => {
      this.sockets.add(ws);
      ws.on("close", () => this.sockets.delete(ws));
      ws.on("error", () => this.sockets.delete(ws));
      ws.send(JSON.stringify({ type: "connected", address: this.address }));
    });

    await new Promise<void>((resolve, reject) => {
      const onError = (e: Error) => {
        // WebSocketServer re-emits the http server's listen errors. Without a
        // handler here an EADDRINUSE becomes an unhandled 'error' event and
        // kills the process before the caller can try the next port.
        cleanup();
        server.close();
        reject(e);
      };
      const cleanup = () => {
        server.removeListener("error", onError);
        wss.removeListener("error", onError);
      };
      server.once("error", onError);
      wss.once("error", onError);
      server.listen(this.port, this.host, () => {
        cleanup();
        // Past startup, a socket-level error must not take the server down.
        server.on("error", (e) => console.error("[agent-hub] event bus error:", e));
        wss.on("error", (e) => console.error("[agent-hub] event bus ws error:", e));
        resolve();
      });
    });

    // Repair and drain persisted registrations in the background: startup must not
    // wait on an OpenCode server that may be gone.
    void this.recoverWake().catch((e) => console.error("[agent-hub] wake recovery failed:", e));
    const every = this.wakeOptions.queueIntervalMs ?? 60_000;
    this.queueTimer = setInterval(() => {
      void this.flushQueued().catch(() => undefined);
    }, every);
    this.queueTimer.unref();
  }

  async stop(): Promise<void> {
    if (this.queueTimer) clearInterval(this.queueTimer);
    this.queueTimer = null;
    if (this.flushTimer) clearTimeout(this.flushTimer);
    this.flushTimer = null;
    for (const w of this.waiters) {
      clearTimeout(w.timer);
      w.resolve(null);
    }
    this.waiters.clear();
    for (const s of this.sockets) s.close();
    this.sockets.clear();
    for (const c of this.sseClients) c.end();
    this.sseClients.clear();
    await new Promise<void>((resolve) => {
      if (!this.server) return resolve();
      this.server.close(() => resolve());
    });
  }

  registerWake(id: string, target: WakeTarget): void {
    this.editWake((entries) => entries.set(id, { target, pending: [] }));
  }

  unregisterWake(id: string): boolean {
    let removed = false;
    this.editWake((entries) => {
      removed = entries.delete(id);
    });
    return removed;
  }

  /** A wake-target write that never reached disk, so the registration is this hub's only copy. */
  wakeFailure(): PersistFailure | null {
    return this.wakePersistFailure;
  }

  listWake(): { id: string; target: WakeTarget; last?: string; queued: number }[] {
    this.reloadWake();
    return [...this.wakeEntries.entries()].map(([id, e]) => ({
      id,
      target: e.target,
      last: e.last,
      queued: e.pending.length,
    }));
  }

  /**
   * Bring persisted registrations back in line with reality after a restart: an OpenCode
   * server that came back on a different port is found again, and anything that was still
   * queued when the hub died is delivered now. Called on start; safe to call again.
   */
  async recoverWake(): Promise<void> {
    this.reloadWake();
    for (const [id, entry] of this.wakeEntries) {
      const from = entry.target.url;
      const moved = await reattachTarget(entry.target, {
        discover: this.wakeOptions.discover,
        verifyCurrent: true,
      }).catch(() => undefined);
      if (!moved) continue;
      console.error(`[agent-hub] wake target ${id}: OpenCode moved ${from} -> ${moved}`);
      this.editWake((entries) => {
        const live = entries.get(id);
        if (live) live.target = { ...live.target, url: moved };
      });
    }
    await this.flushQueued();
  }

  /** Retry everything that failed to land, oldest first. One flush at a time, so a wake is sent once. */
  async flushQueued(): Promise<void> {
    if (this.flushing) return this.flushing;
    this.flushing = (async () => {
      this.reloadWake();
      for (const [id, entry] of [...this.wakeEntries]) {
        const mine = entry.pending.filter((q) => q.owner === process.pid || EventBus.orphaned(q.owner));
        if (mine.length !== entry.pending.length || mine.some((q) => q.owner !== process.pid)) {
          // Adopt the dead hub's queue so no other live hub picks it up as well.
          this.editWake((entries) => {
            const live = entries.get(id);
            if (live) {
              for (const q of live.pending) {
                if (EventBus.orphaned(q.owner)) q.owner = process.pid;
              }
            }
          });
        }
        for (const q of mine) {
          const ok = await this.deliver(id, entry.target, q.event, { queued: true });
          if (!ok) break; // Still unreachable; keep the rest queued in order.
        }
      }
    })().finally(() => {
      this.flushing = null;
      this.armFlush();
    });
    return this.flushing;
  }

  /** Fan an event out to every listening transport. */
  publish(event: AgentEvent): void {
    const enriched = { seq: this.seq++, ts: new Date().toISOString(), ...event };
    this.recent.push(enriched);
    if (this.recent.length > 200) this.recent.shift();

    const line = JSON.stringify(enriched);
    for (const ws of this.sockets) {
      try {
        ws.send(line);
      } catch {
        this.sockets.delete(ws);
      }
    }
    for (const res of this.sseClients) {
      try {
        res.write(`data: ${line}\n\n`);
      } catch {
        this.sseClients.delete(res);
      }
    }
    for (const sink of this.sinks) {
      try {
        sink(line);
      } catch {
        this.sinks.delete(sink);
      }
    }
    for (const w of [...this.waiters]) {
      if (w.agentId && w.agentId !== enriched.agent_id) continue;
      this.waiters.delete(w);
      clearTimeout(w.timer);
      w.resolve(enriched);
    }

    // Push into any orchestrator that accepts inbound messages (OpenCode does).
    this.reloadWake();
    for (const [id, entry] of this.wakeEntries) {
      void this.deliver(id, entry.target, enriched);
    }
  }

  /** Same event twice — once from the live publish, once off the queue — must not wake twice. */
  private static same(a: AgentEvent, b: AgentEvent): boolean {
    if (a.seq !== undefined && b.seq !== undefined) return a.seq === b.seq;
    return JSON.stringify(a) === JSON.stringify(b);
  }

  /** Has the hub that queued this wake gone away, leaving its queue to us? */
  private static orphaned(owner: number): boolean {
    if (owner === process.pid) return false;
    try {
      process.kill(owner, 0);
      return false;
    } catch (e) {
      return (e as NodeJS.ErrnoException)?.code !== "EPERM";
    }
  }

  /**
   * Delivered in the background, so a retrying target never holds up the others.
   * A turn-end that cannot be delivered is queued on disk and retried later rather
   * than dropped — a missed wake leaves the orchestrator waiting forever.
   */
  async deliver(
    id: string,
    target: WakeTarget,
    event: AgentEvent,
    opts: { queued?: boolean } = {},
  ): Promise<boolean> {
    // Queued before the first attempt, not after the last one: a hub that is restarted
    // while a delivery is still retrying would otherwise take the turn-end down with it.
    if (!opts.queued) {
      this.editWake((entries) => {
        const live = entries.get(id);
        if (!live) return;
        live.pending.push({ event, owner: process.pid, queuedAt: new Date().toISOString() });
        const cap = this.wakeOptions.maxQueued ?? 50;
        if (live.pending.length > cap) live.pending.splice(0, live.pending.length - cap);
      });
    }

    const note = (text: string) =>
      this.editWake((entries) => {
        const live = entries.get(id);
        if (live) live.last = text;
      });

    const r = await deliverWakeWithRetry(target, event, {
      ...this.wakeOptions,
      onProgress: (msg) => {
        note(`${msg} (turn event seq ${event.seq})`);
        console.error(`[agent-hub] wake target ${id}: ${msg}`);
      },
      onRediscovered: (_from, to) =>
        this.editWake((entries) => {
          const live = entries.get(id);
          if (live) live.target = { ...live.target, url: to };
        }),
    });

    const tries = r.attempts > 1 ? ` after ${r.attempts} attempts` : "";
    const moved = r.rediscovered ? `, url rediscovered -> ${r.rediscovered}` : "";
    const queueSize = (n: number) => (n ? `, ${n} queued for retry` : "");

    this.editWake((entries) => {
      const live = entries.get(id);
      if (!live) return; // Unregistered while this delivery was in flight.
      if (r.ok) live.pending = live.pending.filter((q) => !EventBus.same(q.event, event));
      live.last = r.ok
        ? `ok${r.status ? " " + r.status : ""} at ${event.ts}${tries}${moved}${queueSize(live.pending.length)}`
        : `FAILED${tries}: ${r.detail ?? r.status}${moved}${queueSize(live.pending.length)}`;
    });

    if (!r.ok) {
      console.error(`[agent-hub] wake target ${id} failed${tries}:`, r.detail ?? r.status);
      this.armFlush();
    }
    return r.ok;
  }

  private waitFor(agentId: string | undefined, timeoutMs: number): Promise<AgentEvent | null> {
    return new Promise((resolve) => {
      const waiter: Waiter = {
        agentId,
        resolve,
        timer: setTimeout(() => {
          this.waiters.delete(waiter);
          resolve(null);
        }, timeoutMs),
      };
      this.waiters.add(waiter);
    });
  }

  private authorized(req: http.IncomingMessage, url: URL): boolean {
    if (!this.token) return true;
    const header = req.headers.authorization?.replace(/^Bearer\s+/i, "");
    return header === this.token || url.searchParams.get("token") === this.token;
  }

  private async handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const url = new URL(req.url ?? "/", this.address);
    const send = (code: number, body: unknown) => {
      res.writeHead(code, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    };

    if (url.pathname === "/health") return send(200, { ok: true, address: this.address });

    if (!this.authorized(req, url)) return send(401, { error: "unauthorized" });

    if (await this.serve(url.pathname, req, res, url)) return;

    // Inbound webhook: anything POSTed here is republished to every listener,
    // so external systems can wake the orchestrator through the same path.
    if (url.pathname === "/notify" && req.method === "POST") {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      const text = Buffer.concat(chunks).toString("utf8") || "{}";
      let body: AgentEvent;
      try {
        body = JSON.parse(text) as AgentEvent;
      } catch {
        body = { type: "external", message: text };
      }
      this.publish({ ...body, type: body.type ?? "external" });
      return send(202, { ok: true });
    }

    send(404, { error: "not found" });
  }

  /**
   * The read side of the bus: `/wait` (long-poll), `/events` (server-sent events) and `/recent`.
   * Shared by the standalone bus and the daemon, which calls it with the path stripped of `/v1`.
   * The caller has already authorised the request. Returns false when the path is not one of these.
   */
  async serve(pathname: string, req: http.IncomingMessage, res: http.ServerResponse, url: URL): Promise<boolean> {
    const send = (code: number, payload: unknown) => {
      res.writeHead(code, { "content-type": "application/json" });
      res.end(JSON.stringify(payload));
    };

    // Long-poll: hangs until the next matching turn ends. A background
    // `curl` on this URL exits exactly when the agent replies.
    if (pathname === "/wait" && req.method === "GET") {
      const agentId = url.searchParams.get("agent_id") ?? undefined;
      const timeoutS = Number(url.searchParams.get("timeout_s") ?? 600);
      const after = url.searchParams.get("after_seq");
      if (after !== null) {
        // Replay first so a caller that reconnects cannot miss an event.
        const missed = this.recent.find(
          (e) => Number(e.seq) > Number(after) && (!agentId || e.agent_id === agentId),
        );
        if (missed) {
          send(200, missed);
          return true;
        }
      }
      const event = await this.waitFor(agentId, Math.min(Math.max(timeoutS, 1), 3600) * 1000);
      send(event ? 200 : 408, event ?? { error: "timeout", agent_id: agentId });
      return true;
    }

    if (pathname === "/events" && req.method === "GET") {
      // Server-sent events, for clients that prefer SSE to a WebSocket.
      res.writeHead(200, {
        "content-type": "text/event-stream",
        "cache-control": "no-cache",
        connection: "keep-alive",
      });
      res.write(`data: ${JSON.stringify({ type: "connected" })}\n\n`);
      this.sseClients.add(res);
      req.on("close", () => this.sseClients.delete(res));
      return true;
    }

    if (pathname === "/recent" && req.method === "GET") {
      send(200, { events: this.recent });
      return true;
    }

    return false;
  }
}
