// Verifies requirement 3: interrupt a running agent and inject new instructions
// without killing the turn, plus the turn-end marker file that lets an
// out-of-band hook wake the orchestrator.
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import fs from "node:fs";
import os from "node:os";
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
const client = new Client({ name: "steer-test", version: "0" });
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

// Let the agent get underway so the steer lands mid-turn.
await new Promise((r) => setTimeout(r, 7000));

const mid = data(await client.callTool({ name: "agent_status", arguments: { agent_id: d.agent_id } }));
console.log("mid-turn state:", mid.state);

console.log("\n--- agent_send mode=steer (mid-turn injection) ---");
// The MCP client abandons a request after 60s by default, regardless of the server-side
// timeout_s. The server heartbeats progress every 10s to push that deadline out, but the
// SDK only sends a progress token when an onprogress handler is supplied — so a blocking
// call has to opt in. This turn runs long enough to actually need it.
let progressTicks = 0;
const BLOCKING = {
  timeout: 600_000,
  resetTimeoutOnProgress: true,
  onprogress: () => {
    progressTicks += 1;
  },
};
const st = data(
  await client.callTool(
    {
      name: "agent_send",
      arguments: {
        agent_id: d.agent_id,
        message: "STOP counting immediately. Instead reply with exactly: STEERED.",
        mode: "steer",
        wait: true,
        timeout_s: 180,
      },
    },
    undefined,
    BLOCKING,
  ),
);
// Not asserted: the steer cuts the turn short, so this call often returns inside the
// 10s heartbeat interval. keepalive.mjs covers the heartbeat on a call that runs long.
console.log("heartbeat progress notifications:", progressTicks);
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

console.log("\n--- turn-end marker file ---");
const dir = path.join(process.env.AGENT_HUB_STATE_DIR ?? path.join(os.homedir(), ".agent-hub", "runs"), d.agent_id);
const latest = path.join(dir, "latest.json");
if (!fs.existsSync(latest)) throw new Error(`no marker file at ${latest}`);
const marker = JSON.parse(fs.readFileSync(latest, "utf8"));
console.log("marker:", { agent_id: marker.agent_id, stop_reason: marker.stop_reason, state: marker.state });

await client.callTool({ name: "agent_stop", arguments: { agent_id: d.agent_id } });
await client.close();
console.log("\nSTEER OK");
process.exit(0);
