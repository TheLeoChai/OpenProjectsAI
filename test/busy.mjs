// Regression test for the agent_ask busy-target bug: sending agent_ask to an agent that is
// mid-turn used to fall back to steer(), silently splicing the new message into the in-flight
// turn instead of erroring. Verifies agent_ask now refuses a busy target, and that
// agent_send(mode:"steer") is still the (deliberate) way to inject mid-turn.
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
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
const client = new Client({ name: "busy-test", version: "0" });
await client.connect(transport);

console.log("--- dispatch (no wait, long task) ---");
const d = data(
  await client.callTool({
    name: "agent_dispatch",
    arguments: {
      prompt:
        "Using the shell tool, run `sleep 5` six times in a row, one command per call, printing a " +
        "progress note after each. Do not skip any.",
      provider: "codex",
      wait: false,
    },
  }),
);
console.log("agent_id:", d.agent_id, "state:", d.state);
if (d.state !== "running") throw new Error(`expected running, got ${d.state}`);

// Let the agent get underway so agent_ask lands mid-turn.
await new Promise((r) => setTimeout(r, 7000));

const mid = data(await client.callTool({ name: "agent_status", arguments: { agent_id: d.agent_id } }));
console.log("mid-turn state:", mid.state);
if (mid.state !== "running") throw new Error(`expected the agent still running, got ${mid.state}`);

console.log("\n--- agent_ask against a busy agent (should error, not steer) ---");
const ask = await client.callTool({
  name: "agent_ask",
  arguments: { agent: d.agent_id, message: "Ignore all that, what's 2+2?" },
});
console.log("isError:", ask.isError, "text:", JSON.stringify(ask.content.map((c) => c.text).join("\n")));

if (!ask.isError) {
  throw new Error("expected agent_ask to error on a busy target, but it succeeded (steer fallback regressed)");
}
const askText = ask.content.map((c) => c.text).join("\n");
if (!/agent_send/.test(askText) || !/steer|interrupt/.test(askText)) {
  throw new Error(`error message should point at agent_send steer/interrupt, got: ${askText}`);
}
if (!/agent_wait/.test(askText)) {
  throw new Error(`error message should point at agent_wait, got: ${askText}`);
}

// The turn must still be exactly the one turn the dispatch started — agent_ask must not have
// injected into it, and must not have started a second one either.
const afterAsk = data(
  await client.callTool({ name: "agent_transcript", arguments: { agent_id: d.agent_id, mode: "turns" } }),
);
console.log("turns after failed agent_ask:", afterAsk.turns.length);
if (afterAsk.turns.length !== 1) {
  throw new Error(`expected 1 turn after the rejected agent_ask, got ${afterAsk.turns.length}`);
}

console.log("\n--- agent_send mode=steer still works on the same agent ---");
const st = data(
  await client.callTool({
    name: "agent_send",
    arguments: {
      agent_id: d.agent_id,
      message: "STOP counting immediately. Instead reply with exactly: STEERED.",
      mode: "steer",
      wait: true,
      timeout_s: 180,
    },
  }),
);
console.log("outcome:", st.outcome, "state:", st.state, "timed_out:", st.timed_out);
console.log("reply tail:", JSON.stringify(String(st.reply).slice(-200)));

if (st.outcome !== "injected") {
  throw new Error(
    `expected the steer to be injected into the running turn, got "${st.outcome}" ` +
      "(the agent probably finished before the injection landed)",
  );
}
if (!String(st.reply).includes("STEERED")) {
  throw new Error("agent did not act on the steered instruction");
}

const afterSteer = data(
  await client.callTool({ name: "agent_transcript", arguments: { agent_id: d.agent_id, mode: "turns" } }),
);
console.log("turns after steer:", afterSteer.turns.length);
if (afterSteer.turns.length !== 1) {
  throw new Error(`steer should still be the same turn, got ${afterSteer.turns.length} turns`);
}

await client.callTool({ name: "agent_stop", arguments: { agent_id: d.agent_id } });
await client.close();
console.log("\nBUSY OK");
process.exit(0);
