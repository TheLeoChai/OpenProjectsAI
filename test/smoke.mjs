// End-to-end smoke test: drives the built MCP server over stdio exactly the way
// Claude Code does, then exercises dispatch -> wait -> transcript -> steer.
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

function text(res) {
  return res.content.map((c) => c.text).join("\n");
}
function data(res) {
  return JSON.parse(text(res));
}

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
const client = new Client({ name: "smoke", version: "0" });
await client.connect(transport);

const tools = await client.listTools();
console.log("TOOLS:", tools.tools.map((t) => t.name).join(", "));

console.log("\n--- agent_models(codex) ---");
const models = data(await client.callTool({ name: "agent_models", arguments: { provider: "codex" } }));
console.log("auth methods:", models.auth_methods?.map((m) => m.id).join(", "));
console.log("models:", models.models?.slice(0, 3).map((m) => m.modelId).join(", "), "...");

console.log("\n--- agent_dispatch (wait) ---");
const d = data(
  await client.callTool({
    name: "agent_dispatch",
    arguments: {
      prompt: "You are debating. State in one short sentence why static typing beats dynamic typing. No tools.",
      provider: "codex",
      name: "gpt-debater",
      wait: true,
      timeout_s: 180,
    },
  }),
);
console.log("agent_id:", d.agent_id, "state:", d.state, "timed_out:", d.timed_out);
console.log("reply:", JSON.stringify(d.reply));
if (!d.reply) throw new Error("dispatch produced no reply");

console.log("\n--- agent_status ---");
const s = data(await client.callTool({ name: "agent_status", arguments: { agent_id: d.agent_id } }));
console.log("state:", s.state, "turns:", s.turns, "model:", s.model);

console.log("\n--- agent_send (rebuttal, wait) ---");
const r = data(
  await client.callTool({
    name: "agent_send",
    arguments: {
      agent_id: d.agent_id,
      message: "Rebuttal: dynamic typing ships faster. Answer in one short sentence.",
      mode: "turn",
      wait: true,
      timeout_s: 180,
    },
  }),
);
console.log("outcome:", r.outcome, "reply:", JSON.stringify(r.reply));
if (!r.reply) throw new Error("follow-up produced no reply");

console.log("\n--- agent_transcript(turns) ---");
const t = data(
  await client.callTool({ name: "agent_transcript", arguments: { agent_id: d.agent_id, mode: "turns" } }),
);
console.log("turns:", t.turns.length, t.turns.map((x) => `#${x.index}:${x.stop_reason}`).join(" "));
if (t.turns.length !== 2) throw new Error(`expected 2 turns, got ${t.turns.length}`);

console.log("\n--- agent_stop ---");
console.log(text(await client.callTool({ name: "agent_stop", arguments: { agent_id: d.agent_id } })));

await client.close();
console.log("\nSMOKE OK");
process.exit(0);
