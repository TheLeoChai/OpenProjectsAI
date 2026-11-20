import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { AgentRegistry } from "../dist/registry.js";
import { SessionDaemon } from "../dist/session-daemon.js";
import { SessionClient } from "../dist/session-client.js";
import { UPLINK_SERVER_NAME } from "../dist/nesting.js";

const repoRoot = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const fakeAgent = path.join(repoRoot, "test", "fixtures", "fake-acp-agent.mjs");

test("every spawned subagent receives agent-hub-uplink and can message its parent end-to-end", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-hub-uplink-"));
  const dbPath = path.join(dir, "sessions.db");
  const token = "uplink-test-token-9876543210";
  const daemon = new SessionDaemon({ port: 0, dbPath, token });
  await daemon.start();
  t.after(async () => {
    await daemon.stop();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  const sessionClient = new SessionClient(daemon.address, token);
  const parent = await sessionClient.registerSession({
    session_id: "parent-claude-1",
    cli_type: "claude-code",
    cwd: dir,
    status: "active",
  });

  const providerState = path.join(dir, "fake.json");
  const registry = new AgentRegistry({
    providers: {
      fake: { command: process.execPath, args: [fakeAgent], env: { FAKE_ACP_STATE: providerState } },
    },
    defaultProvider: "fake",
    permissionMode: "auto",
    stateDir: path.join(dir, "runs"),
    maxEvents: 1000,
    eventsPort: 0,
    updateCheck: false,
    autoUpdate: false,
    hubDepth: 0,
    maxNestingDepth: 1,
  });
  registry.setSessionContext(sessionClient, parent.session_id);
  t.after(() => registry.shutdown());

  // Spawn a plain leaf worker (orchestration: false)
  const worker = await registry.spawn({ name: "leaf-worker" });
  const calls = JSON.parse(fs.readFileSync(providerState, "utf8")).calls;
  const sessionNew = calls.find((c) => c.method === "session/new");
  const uplink = (sessionNew.mcpServers ?? []).find((s) => s.name === UPLINK_SERVER_NAME);
  assert.ok(uplink, "plain worker must receive agent-hub-uplink MCP server");
  assert.ok(!("type" in uplink), "stdio MCP server entry must omit type");

  // Drive the injected agent-hub-uplink server directly over stdio as the child would
  const uplinkEnv = Object.fromEntries(uplink.env.map((e) => [e.name, e.value]));
  const transport = new StdioClientTransport({
    command: uplink.command,
    args: uplink.args,
    env: { ...process.env, ...uplinkEnv },
    stderr: "ignore",
  });
  const mcp = new Client({ name: "child-sim", version: "0" });
  await mcp.connect(transport);
  t.after(() => mcp.close().catch(() => undefined));

  const tools = await mcp.listTools();
  const names = tools.tools.map((x) => x.name).sort();
  assert.deepEqual(names, ["parent_inbox", "parent_message", "session_whoami"]);

  const whoamiRes = await mcp.callTool({ name: "session_whoami", arguments: {} });
  const whoami = JSON.parse(whoamiRes.content[0].text);
  assert.equal(whoami.connected, true);
  assert.equal(whoami.session.session_id, worker.id);
  assert.equal(whoami.session.parent_session_id, parent.session_id);

  // Child sends a blocker to parent and waits for reply
  const pendingAsk = mcp.callTool({
    name: "parent_message",
    arguments: { kind: "blocker", message: "Need API key decision", wait_for_reply: true, timeout_s: 15 },
  });

  // Poll parent inbox briefly until message lands
  let inboxMsg = null;
  for (let i = 0; i < 30; i++) {
    const { messages } = await sessionClient.getInbox(parent.session_id, true);
    if (messages.length > 0) {
      inboxMsg = messages[0];
      break;
    }
    await new Promise((r) => setTimeout(r, 50));
  }
  assert.ok(inboxMsg, "parent should receive child's blocker message");
  assert.equal(inboxMsg.from_session_id, worker.id);
  assert.equal(inboxMsg.body, "Need API key decision");

  // Parent replies
  await sessionClient.sendMessage({
    from_session_id: parent.session_id,
    to_session_id: worker.id,
    kind: "reply",
    body: "Use OAuth mode.",
    reply_to_msg_id: inboxMsg.msg_id,
  });

  const askOut = JSON.parse((await pendingAsk).content[0].text);
  assert.equal(askOut.ok, true);
  assert.equal(askOut.timed_out, false);
  assert.equal(askOut.reply.body, "Use OAuth mode.");
});
