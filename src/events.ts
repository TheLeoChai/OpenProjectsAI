import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { WebSocketServer, type WebSocket } from "ws";
import { deliverWakeWithRetry, type RetryOptions, type WakeTarget } from "./wake.js";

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
  private wakeTargets = new Map<string, WakeTarget>();
  /** Last delivery outcome per target, so agent_wake can report failures. */
  private lastWake = new Map<string, string>();

  constructor(
    private readonly port: number,
    private readonly host = "127.0.0.1",
    private readonly token?: string,
    /**
     * Where wake registrations are kept. They describe the orchestrator, not this
     * process, so they have to outlive a hub restart like the agents do.
     */
    private readonly wakeFile?: string,
    private readonly retry: RetryOptions = {},
  ) {
    if (!wakeFile) return;
    try {
      const raw = JSON.parse(fs.readFileSync(wakeFile, "utf8")) as Record<string, WakeTarget>;
      for (const [id, target] of Object.entries(raw)) this.wakeTargets.set(id, target);
    } catch (e) {
      if ((e as NodeJS.ErrnoException)?.code !== "ENOENT") {
        console.error(`[agent-hub] ignoring unreadable wake targets ${wakeFile}:`, e);
      }
    }
  }

  private saveWake(): void {
    if (!this.wakeFile) return;
    try {
      fs.mkdirSync(path.dirname(this.wakeFile), { recursive: true });
      const tmp = `${this.wakeFile}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(Object.fromEntries(this.wakeTargets), null, 2));
      fs.renameSync(tmp, this.wakeFile);
    } catch (e) {
      console.error(`[agent-hub] could not persist wake targets ${this.wakeFile}:`, e);
    }
  }

  get address(): string {
    return `http://${this.host}:${this.port}`;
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
  }

  async stop(): Promise<void> {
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
    this.wakeTargets.set(id, target);
    this.lastWake.delete(id);
    this.saveWake();
  }

  unregisterWake(id: string): boolean {
    this.lastWake.delete(id);
    const removed = this.wakeTargets.delete(id);
    if (removed) this.saveWake();
    return removed;
  }

  listWake(): { id: string; target: WakeTarget; last?: string }[] {
    return [...this.wakeTargets.entries()].map(([id, target]) => ({
      id,
      target,
      last: this.lastWake.get(id),
    }));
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
    for (const w of [...this.waiters]) {
      if (w.agentId && w.agentId !== enriched.agent_id) continue;
      this.waiters.delete(w);
      clearTimeout(w.timer);
      w.resolve(enriched);
    }

    // Push into any orchestrator that accepts inbound messages (OpenCode does).
    for (const [id, target] of this.wakeTargets) {
      void this.deliver(id, target, enriched);
    }
  }

  /** Delivered in the background, so a retrying target never holds up the others. */
  async deliver(id: string, target: WakeTarget, event: AgentEvent): Promise<void> {
    const r = await deliverWakeWithRetry(target, event, {
      ...this.retry,
      onProgress: (msg) => {
        this.lastWake.set(id, `${msg} (turn event seq ${event.seq})`);
        console.error(`[agent-hub] wake target ${id}: ${msg}`);
      },
      onRediscovered: () => this.saveWake(),
    });
    const tries = r.attempts > 1 ? ` after ${r.attempts} attempts` : "";
    const moved = r.rediscovered ? `, url rediscovered -> ${r.rediscovered}` : "";
    this.lastWake.set(
      id,
      r.ok
        ? `ok${r.status ? " " + r.status : ""} at ${event.ts}${tries}${moved}`
        : `FAILED${tries}: ${r.detail ?? r.status}${moved}`,
    );
    if (!r.ok) console.error(`[agent-hub] wake target ${id} failed${tries}:`, r.detail ?? r.status);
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

    // Long-poll: hangs until the next matching turn ends. A background
    // `curl` on this URL exits exactly when the agent replies.
    if (url.pathname === "/wait" && req.method === "GET") {
      const agentId = url.searchParams.get("agent_id") ?? undefined;
      const timeoutS = Number(url.searchParams.get("timeout_s") ?? 600);
      const after = url.searchParams.get("after_seq");
      if (after !== null) {
        // Replay first so a caller that reconnects cannot miss an event.
        const missed = this.recent.find(
          (e) => Number(e.seq) > Number(after) && (!agentId || e.agent_id === agentId),
        );
        if (missed) return send(200, missed);
      }
      const event = await this.waitFor(agentId, Math.min(Math.max(timeoutS, 1), 3600) * 1000);
      return send(event ? 200 : 408, event ?? { error: "timeout", agent_id: agentId });
    }

    if (url.pathname === "/events" && req.method === "GET") {
      // Server-sent events, for clients that prefer SSE to a WebSocket.
      res.writeHead(200, {
        "content-type": "text/event-stream",
        "cache-control": "no-cache",
        connection: "keep-alive",
      });
      res.write(`data: ${JSON.stringify({ type: "connected" })}\n\n`);
      this.sseClients.add(res);
      req.on("close", () => this.sseClients.delete(res));
      return;
    }

    if (url.pathname === "/recent" && req.method === "GET") {
      return send(200, { events: this.recent });
    }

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
}
