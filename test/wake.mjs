// Verifies the OpenCode push path: a finished agent turn is POSTed straight into a
// live orchestrator session via /session/:id/prompt_async, with no listener and no
// polling on the orchestrator's side.
//
// Stands in a minimal server for `opencode serve` so the test needs no OpenCode install.
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const data = (r) => JSON.parse(r.content.map((c) => c.text).join("\n"));

// --- stand-in for `opencode serve` -----------------------------------------
const received = [];
const fake = http.createServer((req, res) => {
  const chunks = [];
  req.on("data", (c) => chunks.push(c));
  req.on("end", () => {
    received.push({
      url: req.url,
      method: req.method,
      body: JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}"),
    });
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true }));
  });
});
await new Promise((r) => fake.listen(0, "127.0.0.1", r));
const fakeUrl = `http://127.0.0.1:${fake.address().port}`;
console.log("stand-in opencode server:", fakeUrl);

// --- the hub ----------------------------------------------------------------
const transport = new StdioClientTransport({
  command: process.execPath,
  args: [path.join(root, "dist", "index.js")],
  cwd: root,
  stderr: "inherit",
  env: process.env,
});
const client = new Client({ name: "wake-test", version: "0" });
await client.connect(transport);

const SESSION = "ses_test123";

console.log("\n=== register ===");
const reg = data(
  await client.callTool({
    name: "agent_wake",
    arguments: { action: "register", kind: "opencode", url: fakeUrl, session_id: SESSION },
  }),
);
console.log("registered:", reg.registered, "->", reg.target.kind, reg.target.session_id);

console.log("\n=== dispatch without waiting ===");
const d = data(
  await client.callTool({
    name: "agent_dispatch",
    arguments: {
      prompt: "Reply with exactly: WOKEN.",
      provider: "codex",
      chat_mode: true,
      wait: false,
    },
  }),
);
console.log("agent_id:", d.agent_id, "state:", d.state);

// The orchestrator does nothing here — no poll, no wait. The push should arrive.
const deadline = Date.now() + 180_000;
while (received.length === 0 && Date.now() < deadline) {
  await new Promise((r) => setTimeout(r, 250));
}
if (received.length === 0) throw new Error("no push arrived within 180s");

const push = received[0];
console.log("\n=== push received ===");
console.log("method + path:", push.method, push.url);
console.log("messageID present:", Boolean(push.body.messageID));
console.log("part type:", push.body.parts?.[0]?.type);
console.log("---- injected prompt ----");
console.log(push.body.parts?.[0]?.text);
console.log("-------------------------");

if (push.method !== "POST") throw new Error(`expected POST, got ${push.method}`);
if (push.url !== `/session/${SESSION}/prompt_async`) throw new Error(`wrong path: ${push.url}`);
if (!push.body.parts?.[0]?.text?.includes(d.agent_id)) {
  throw new Error("injected prompt does not name the agent id");
}
if (!push.body.parts[0].text.includes("agent_transcript")) {
  throw new Error("injected prompt does not tell the orchestrator how to read the reply");
}

console.log("\n=== delivery status ===");
const list = data(await client.callTool({ name: "agent_wake", arguments: { action: "list" } }));
console.log("last_delivery:", list.targets[0].last_delivery);
if (!list.targets[0].last_delivery.startsWith("ok")) {
  throw new Error(`delivery reported failure: ${list.targets[0].last_delivery}`);
}

console.log("\n=== unregister stops the pushes ===");
data(await client.callTool({ name: "agent_wake", arguments: { action: "unregister" } }));
const before = received.length;
await client.callTool({
  name: "agent_send",
  arguments: { agent_id: d.agent_id, message: "Say OK.", mode: "turn", wait: true, timeout_s: 120 },
});
await new Promise((r) => setTimeout(r, 500));
if (received.length !== before) throw new Error("push arrived after unregister");
console.log("no further pushes after unregister — correct");

await client.callTool({ name: "agent_stop", arguments: { agent_id: d.agent_id } });
await client.close();
fake.close();
console.log("\nWAKE OK");
process.exit(0);
