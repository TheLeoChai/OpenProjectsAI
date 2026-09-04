// The MCP client abandons a request after 60s by default, whatever timeout_s says. The
// server emits a progress notification every 10s so the client pushes that deadline out,
// which is the only reason a blocking agent_wait can outlive a minute.
//
// This runs one call that genuinely takes longer than the heartbeat interval and asserts
// the notifications actually arrive. Note the client must opt in: the SDK only sends a
// progress token when an onprogress handler is supplied.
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
  env: process.env,
});
const client = new Client({ name: "keepalive-test", version: "0" });
await client.connect(transport);

let progressTicks = 0;
const BLOCKING = {
  timeout: 600_000,
  resetTimeoutOnProgress: true,
  onprogress: () => {
    progressTicks += 1;
  },
};

console.log("--- dispatch a job that outlives the 10s heartbeat interval ---");
const d = data(
  await client.callTool({
    name: "agent_dispatch",
    arguments: {
      prompt:
        "Using the shell tool, run `sleep 5` five times in a row, one command per call, " +
        "printing a short progress note after each. Do not skip any.",
      provider: "codex",
      wait: false,
    },
  }),
);
console.log("agent_id:", d.agent_id, "state:", d.state);

console.log("\n--- blocking agent_wait across the whole job ---");
const t0 = Date.now();
const res = data(
  await client.callTool(
    { name: "agent_wait", arguments: { agent_id: d.agent_id, timeout_s: 300 } },
    undefined,
    BLOCKING,
  ),
);
const secs = (Date.now() - t0) / 1000;

console.log(`blocked for ${secs.toFixed(1)}s`);
console.log("timed_out:", res.timed_out, "stop_reason:", res.stop_reason);
console.log("heartbeat progress notifications:", progressTicks);

if (res.timed_out) throw new Error("agent_wait timed out");
if (secs < 10) {
  throw new Error(`call finished in ${secs.toFixed(1)}s — too fast to exercise the heartbeat`);
}
if (progressTicks === 0) {
  throw new Error("no progress notifications on a long call — the keep-alive heartbeat is broken");
}

await client.callTool({ name: "agent_stop", arguments: { agent_id: d.agent_id } });
await client.close();
console.log("\nKEEPALIVE OK");
process.exit(0);
