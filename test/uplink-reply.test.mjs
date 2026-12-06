// Audit round 3, F2: an answered parent_message(wait_for_reply) must cost the agent no extra turn. The send asks for
// failure notices only (no "delivered" receipt that wakes it), and the reply the waiting call returned is not handed
// over a second time by the ladder.
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { SessionDaemon } from "../dist/session-daemon.js";
import { SessionClient } from "../dist/session-client.js";

const repoRoot = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const TOKEN = "uplink-reply-token-1234567890";

function webhook(t) {
  const bodies = [];
  const server = http.createServer((req, res) => {
    let b = "";
    req.on("data", (x) => (b += x));
    req.on("end", () => (bodies.push(JSON.parse(b || "{}")), res.end("ok")));
  });
  return new Promise((resolve) =>
    server.listen(0, "127.0.0.1", () => {
      t.after(() => new Promise((r) => (server.closeAllConnections?.(), server.close(r))));
      resolve({ url: `http://127.0.0.1:${server.address().port}/inbox`, bodies });
    }),
  );
}

test("F2 parent_message(wait_for_reply): no delivered receipt, and the reply is delivered once, to the waiting call", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "uplink-reply-"));
  const daemon = new SessionDaemon({ port: 0, dbPath: path.join(dir, "s.db"), token: TOKEN, comms: true, stateDir: dir, retry: { baseMs: 20, maxMs: 80, maxAttempts: 3 } });
  await daemon.start();
  t.after(async () => {
    await daemon.stop().catch(() => undefined);
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  const c = new SessionClient(daemon.address, TOKEN);
  const parentHook = await webhook(t);
  const childHook = await webhook(t);
  await c.registerSession({ session_id: "P", cli_type: "fake", provider: "fake", name: "P", status: "idle", hub_pid: process.pid, host: os.hostname(), channel_type: "webhook", channel_endpoint: { url: parentHook.url } });
  await c.registerSession({ session_id: "C", cli_type: "fake", provider: "fake", name: "C", status: "running", parent_session_id: "P", hub_pid: process.pid, host: os.hostname(), channel_type: "webhook", channel_endpoint: { url: childHook.url, tools: ["parent_message"] } });

  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [path.join(repoRoot, "dist", "uplink.js")],
    env: { ...process.env, AGENT_HUB_COMMS: "1", AGENT_HUB_DAEMON_URL: daemon.address, AGENT_HUB_DAEMON_TOKEN: TOKEN, AGENT_HUB_SELF_SESSION_ID: "C", AGENT_HUB_PARENT_SESSION_ID: "P" },
  });
  const client = new Client({ name: "uplink-reply-test", version: "0" });
  await client.connect(transport);
  t.after(() => client.close().catch(() => undefined));

  const call = client.callTool({ name: "parent_message", arguments: { kind: "question", message: "which colour?", wait_for_reply: true, timeout_s: 20 } });
  let question;
  for (const end = Date.now() + 10_000; !question && Date.now() < end; await new Promise((r) => setTimeout(r, 25))) {
    question = daemon.db.db.prepare("SELECT * FROM messages WHERE from_session_id = 'C' AND to_session_id = 'P'").get();
  }
  assert.ok(question, "the question was stored");
  // Give the waiting call time to register before the parent answers.
  await new Promise((r) => setTimeout(r, 300));
  await c.registerSession({ session_id: "C", cli_type: "fake", provider: "fake", name: "C", status: "idle", parent_session_id: "P", hub_pid: process.pid, host: os.hostname(), channel_type: "webhook", channel_endpoint: { url: childHook.url, tools: ["parent_message"] } });
  const answer = await c.sendMessage({ from_session_id: "P", to_session_id: "C", kind: "reply", body: "blue", reply_to_msg_id: question.msg_id });

  const result = await call;
  const out = JSON.parse(result.content[0].text);
  assert.equal(out.reply.body, "blue");
  assert.equal(out.timed_out, false);

  await new Promise((r) => setTimeout(r, 300));
  const toChild = daemon.db.db.prepare("SELECT * FROM messages WHERE to_session_id = 'C'").all();
  assert.deepEqual(toChild.filter((m) => m.msg_id.endsWith(":delivered")).map((m) => m.msg_id), [], "no delivered receipt was queued for the asker");
  const reply = daemon.db.getMessage(answer.message.msg_id);
  assert.equal(reply.delivery_status, "delivered");
  assert.equal(reply.delivered_by, "reply waiter");
  assert.equal(childHook.bodies.length, 0, `the asker was not woken again: ${JSON.stringify(childHook.bodies.map((b) => b.envelope?.slice(0, 80)))}`);
});
