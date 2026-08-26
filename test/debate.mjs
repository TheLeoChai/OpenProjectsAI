// Exercises the conversation feature the way an orchestrator would use it:
// several short exchanges with the same named agent, thinking between rounds.
// Also verifies the wake-up event bus (websocket push + long-poll).
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { WebSocket } from "ws";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const data = (res) => JSON.parse(res.content.map((c) => c.text).join("\n"));

const transport = new StdioClientTransport({
  command: process.execPath,
  args: [path.join(root, "dist", "index.js")],
  cwd: root,
  stderr: "inherit",
  // The SDK otherwise passes only a small allowlist of environment variables, which
  // starves the spawned adapters of their credentials. Claude Code hands its MCP
  // servers the full user environment, so mirror that here.
  env: process.env,
});
const client = new Client({ name: "debate-test", version: "0" });
await client.connect(transport);

console.log("=== agent_events ===");
const ev = data(await client.callTool({ name: "agent_events", arguments: {} }));
if (!ev.enabled) throw new Error("event bus did not start");
console.log("bus:", ev.address);
console.log("ws :", ev.endpoints.websocket);

// Subscribe the way Monitor({ws:{url}}) would.
const frames = [];
const ws = new WebSocket(ev.endpoints.websocket);
await new Promise((r, j) => {
  ws.once("open", r);
  ws.once("error", j);
});
ws.on("message", (m) => frames.push(JSON.parse(m.toString())));
console.log("websocket subscribed");

// ---------------------------------------------------------------------------
// The debate itself. Each agent_ask is one exchange; between them is where
// the orchestrator would be doing its own thinking.
// ---------------------------------------------------------------------------
const rounds = [
  {
    persona:
      "a pragmatic staff engineer who pushes back hard on over-engineering. Be blunt and brief.",
    msg:
      "I want to add a Redis cache in front of our Postgres read queries to cut p99 latency. " +
      "Do you agree? Answer in at most 3 sentences.",
  },
  {
    msg:
      "Counter: our read:write ratio is 50:1 and the hot set is small. Does that change your view? " +
      "At most 3 sentences.",
  },
  {
    msg:
      "Final: give me the single most important thing to measure before building anything. One sentence.",
  },
];

let agentId = null;
for (const [i, r] of rounds.entries()) {
  const t0 = Date.now();
  const res = data(
    await client.callTool({
      name: "agent_ask",
      arguments: {
        agent: "gpt",
        message: r.msg,
        persona: r.persona,
        model: "gpt-5.6-sol[low]",
        timeout_s: 240,
      },
    }),
  );
  agentId = res.agent_id;
  console.log(`\n--- round ${i + 1} (${((Date.now() - t0) / 1000).toFixed(1)}s, created=${res.created}) ---`);
  console.log("GPT:", res.reply.trim().slice(0, 400));
  if (res.timed_out) throw new Error(`round ${i + 1} timed out`);
  if (!res.reply.trim()) throw new Error(`round ${i + 1} produced an empty reply`);
  if (res.round !== i + 1) throw new Error(`expected round ${i + 1}, got ${res.round}`);
}

console.log("\n=== transcript ===");
const tr = data(
  await client.callTool({ name: "agent_transcript", arguments: { agent_id: "gpt", mode: "turns" } }),
);
console.log("turns recorded:", tr.turns.length);
if (tr.turns.length !== rounds.length) {
  throw new Error(`expected ${rounds.length} turns, got ${tr.turns.length}`);
}

console.log("\n=== websocket wake-up frames ===");
await new Promise((r) => setTimeout(r, 300));
const turnFrames = frames.filter((f) => f.type === "turn_end");
console.log(`frames: ${frames.length} (turn_end: ${turnFrames.length})`);
if (turnFrames.length !== rounds.length) {
  throw new Error(`expected ${rounds.length} turn_end frames, got ${turnFrames.length}`);
}
console.log("sample frame:", JSON.stringify({ ...turnFrames[0], preview: turnFrames[0].preview.slice(0, 60) + "..." }));

console.log("\n=== long-poll wake-up ===");
// A background `curl` on this URL is what makes Claude Code wake up once.
const poll = fetch(`${ev.address}/wait?agent_id=${agentId}&timeout_s=120`).then((r) => r.json());
await new Promise((r) => setTimeout(r, 500));
void client.callTool({
  name: "agent_send",
  arguments: { agent_id: "gpt", message: "Say OK.", mode: "turn", wait: false },
});
const woken = await poll;
console.log("long-poll returned:", { type: woken.type, agent_id: woken.agent_id, stop_reason: woken.stop_reason });
if (woken.agent_id !== agentId) throw new Error("long-poll returned the wrong agent");

console.log("\n=== inbound webhook ===");
await fetch(`${ev.address}/notify`, {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ type: "external", message: "deploy finished" }),
});
await new Promise((r) => setTimeout(r, 300));
const ext = frames.find((f) => f.type === "external");
if (!ext) throw new Error("inbound webhook was not fanned out to the websocket");
console.log("republished:", ext.message);

ws.close();
await client.callTool({ name: "agent_stop", arguments: { agent_id: "gpt" } });
await client.close();
console.log("\nDEBATE OK");
process.exit(0);
