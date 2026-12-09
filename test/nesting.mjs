// Nested orchestration, end to end: dispatch a Claude child with orchestration: true
// and make it use the hub's own tools from inside its session. This is the case that
// An earlier report found it broken — the child could not see agent_dispatch/agent_ask at all.
//
// Costs tokens: one Claude session, plus one Codex session that the child starts itself.
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const data = (r) => JSON.parse(r.content.map((c) => c.text).join("\n"));
const PROVIDER = process.env.NESTING_PROVIDER ?? "claude";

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
const client = new Client({ name: "nesting-test", version: "0" });
await client.connect(transport);

const policy = data(await client.callTool({ name: "agent_status", arguments: {} })).orchestration;
console.log("policy:", JSON.stringify(policy));
if (!policy.available) throw new Error(`this hub cannot nest: ${policy.how}`);

console.log("\n--- agent_dispatch(orchestration: true) ---");
const child = data(
  await client.callTool({
    name: "agent_dispatch",
    arguments: {
      provider: PROVIDER,
      name: "lead",
      orchestration: true,
      wait: true,
      timeout_s: 300,
      prompt:
        "You are a sub-orchestrator. Do not read or edit any files. " +
        "List every tool you can call whose name starts with agent_, one per line, exactly as named.",
    },
  }),
);
console.log("agent_id:", child.agent_id, "state:", child.state, "timed_out:", child.timed_out);
console.log("orchestration_tools:", JSON.stringify(child.orchestration_tools));
console.log("reply:\n" + child.reply);

for (const tool of ["agent_dispatch", "agent_ask"]) {
  if (!child.reply.includes(tool)) throw new Error(`child cannot see ${tool}`);
}

console.log("\n--- the child runs an agent of its own ---");
const inner = data(
  await client.callTool({
    name: "agent_send",
    arguments: {
      agent_id: child.agent_id,
      mode: "turn",
      wait: true,
      timeout_s: 600,
      message:
        'Call agent_ask with agent: "inner" and message: "Reply with exactly PONG and nothing else." ' +
        "Then report the reply text you got back, and nothing else.",
    },
  }),
);
console.log("reply:\n" + inner.reply);
if (!/pong/i.test(inner.reply)) throw new Error("the child's own agent never answered");

console.log("\n--- agent_stop ---");
await client.callTool({ name: "agent_stop", arguments: { agent_id: child.agent_id } });

await client.close();
console.log("\nNESTING OK");
process.exit(0);
