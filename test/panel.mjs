// A cross-provider panel: a Codex/GPT agent and a Claude agent argue opposite sides
// of the same question, with the orchestrator relaying each one's point to the other.
//
// This is the case that exercises spawning two different vendor adapters at once, and
// the `claude` provider's env-stripping (its adapter refuses to start when it detects
// Claude Code's session markers, which this server inherits when Claude Code spawns it).
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const data = (r) => JSON.parse(r.content.map((c) => c.text).join("\n"));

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
const client = new Client({ name: "panel-test", version: "0" });
await client.connect(transport);

const QUESTION =
  "Should a small team's internal tool store its state in SQLite or in plain JSON files on disk?";

// The MCP client gives up on a request after 60s by default, regardless of the
// server-side timeout_s. The server heartbeats progress every 10s to push that
// deadline out, but the SDK only sends a progress token when an onprogress handler
// is supplied — so a blocking tool call has to opt in like this.
let progressTicks = 0;
const BLOCKING = {
  timeout: 600_000,
  resetTimeoutOnProgress: true,
  onprogress: () => {
    progressTicks += 1;
  },
};

async function ask(agent, provider, message, persona) {
  const t0 = Date.now();
  const res = data(
    await client.callTool(
      { name: "agent_ask", arguments: { agent, provider, message, persona, timeout_s: 300 } },
      undefined,
      BLOCKING,
    ),
  );
  const secs = ((Date.now() - t0) / 1000).toFixed(1);
  if (res.timed_out) throw new Error(`${agent} timed out`);
  if (!res.reply?.trim()) throw new Error(`${agent} returned an empty reply`);
  console.log(`\n[${agent} / ${provider}] (${secs}s)\n${res.reply.trim().slice(0, 500)}`);
  return res.reply.trim();
}

console.log("=== round 1: opposed opening positions ===");
const gptOpen = await ask(
  "gpt",
  "codex",
  `${QUESTION} Argue for SQLite. At most 3 sentences.`,
  "a pragmatic backend engineer. Be blunt and brief.",
);
const claudeOpen = await ask(
  "cl",
  "claude",
  `${QUESTION} Argue for plain JSON files. At most 3 sentences.`,
  "a pragmatic backend engineer. Be blunt and brief.",
);

console.log("\n=== round 2: each answers the other ===");
await ask("gpt", "codex", `Your opponent argued: "${claudeOpen}"\n\nAnswer it. At most 3 sentences.`);
await ask("cl", "claude", `Your opponent argued: "${gptOpen}"\n\nAnswer it. At most 3 sentences.`);

console.log("\n=== transcripts ===");
for (const name of ["gpt", "cl"]) {
  const tr = data(
    await client.callTool({ name: "agent_transcript", arguments: { agent_id: name, mode: "turns" } }),
  );
  console.log(`${name}: ${tr.turns.length} turns, provider-recorded stop reasons:`,
    tr.turns.map((t) => t.stop_reason).join(", "));
  if (tr.turns.length !== 2) throw new Error(`${name}: expected 2 turns, got ${tr.turns.length}`);
}

// Not asserted here: these turns are deliberately short, so the 10s heartbeat may
// never tick. steer.mjs covers the keep-alive on a genuinely long call.
console.log(`
heartbeat progress notifications received: ${progressTicks}`);

for (const name of ["gpt", "cl"]) {
  await client.callTool({ name: "agent_stop", arguments: { agent_id: name } });
}
await client.close();
console.log("\nPANEL OK");
process.exit(0);
