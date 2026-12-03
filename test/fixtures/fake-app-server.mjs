// A scripted stand-in for `codex app-server --listen ws://...`: answers initialize, thread/loaded/list
// and thread/read from `state`, and answers (or refuses, or never answers, or hangs up on) turn/start
// per `turnStart`. It records every request method, so a test can assert what was never sent.
import { WebSocketServer } from "ws";

/**
 * @param {{ loaded?: string[], status?: string, turnStart?: "ok" | "not-found" | "silent" | "hangup" }} cfg
 */
export async function startFakeAppServer(cfg = {}) {
  const requests = [];
  const wss = new WebSocketServer({ port: 0, host: "127.0.0.1" });
  await new Promise((r) => wss.once("listening", r));
  wss.on("connection", (ws) => {
    ws.on("message", (d) => {
      const m = JSON.parse(String(d));
      if (m.id === undefined) return;
      requests.push({ method: m.method, params: m.params });
      const reply = (result) => ws.send(JSON.stringify({ id: m.id, result }));
      const refuse = (message) => ws.send(JSON.stringify({ id: m.id, error: { code: -32600, message } }));
      switch (m.method) {
        case "initialize":
          return reply({ userAgent: "fake", codexHome: "x" });
        case "thread/loaded/list":
          return reply({ data: cfg.loaded ?? [], nextCursor: null });
        case "thread/read":
          return reply({ thread: { id: m.params.threadId, status: { type: cfg.status ?? "idle" } } });
        case "thread/turns/list":
          return reply({ data: cfg.turns ?? [], nextCursor: null });
        case "turn/start":
          if (cfg.turnStart === "not-found") return refuse(`thread not found: ${m.params.threadId}`);
          if (cfg.turnStart === "silent") return undefined;
          if (cfg.turnStart === "hangup") return ws.terminate();
          return reply({ turn: { id: "turn-1", status: "inProgress" } });
        default:
          return refuse(`unexpected ${m.method}`);
      }
    });
  });
  return {
    url: `ws://127.0.0.1:${wss.address().port}`,
    requests,
    sent: (method) => requests.filter((r) => r.method === method).length,
    close: () => new Promise((r) => (wss.clients.forEach((c) => c.terminate()), wss.close(() => r()))),
  };
}
