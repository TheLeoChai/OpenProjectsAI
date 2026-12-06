import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import WebSocket from "ws";
import { SessionDaemon } from "../dist/session-daemon.js";
import { SessionClient } from "../dist/session-client.js";

test("SessionDaemon persists cross-CLI parent/child trees and routes messages + replies", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-hub-daemon-"));
  const dbPath = path.join(dir, "sessions.db");
  const token = "test-secret-token-1234567890";
  const daemon = new SessionDaemon({ port: 0, dbPath, token });
  await daemon.start();
  t.after(async () => {
    await daemon.stop();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  const client = new SessionClient(daemon.address, token);
  const health = await client.health();
  assert.equal(health.ok, true);

  // Register 3-level cross-CLI hierarchy: Claude Code -> Codex lead -> Antigravity reviewer
  const root = await client.registerSession({
    session_id: "root-claude",
    cli_type: "claude-code",
    cwd: "F:\\Github\\mcp-agent-hub",
    status: "active",
  });
  assert.equal(root.depth, 0);
  assert.equal(root.root_session_id, "root-claude");

  const lead = await client.registerSession({
    session_id: "child-codex",
    parent_session_id: "root-claude",
    cli_type: "acp-codex",
    provider: "codex",
    name: "lead",
    status: "active",
  });
  assert.equal(lead.depth, 1);
  assert.equal(lead.root_session_id, "root-claude");

  const reviewer = await client.registerSession({
    session_id: "grandchild-agy",
    parent_session_id: "child-codex",
    cli_type: "acp-antigravity",
    provider: "antigravity",
    name: "argon-reviewer",
    status: "active",
  });
  assert.equal(reviewer.depth, 2);
  assert.equal(reviewer.root_session_id, "root-claude");

  // Query recursive tree from root and from leaf
  const rootTree = await client.getTree("root-claude");
  assert.equal(rootTree.ancestors.length, 0);
  assert.deepEqual(
    rootTree.descendants.map((d) => d.session_id),
    ["child-codex", "grandchild-agy"],
  );

  const leafTree = await client.getTree("grandchild-agy");
  assert.deepEqual(
    leafTree.ancestors.map((a) => a.session_id),
    ["root-claude", "child-codex"],
  );

  // Subscribe parent to WS /v1/events?session_id=root-claude
  const wsEvents = [];
  const ws = new WebSocket(`${daemon.address.replace(/^http/, "ws")}/v1/events?session_id=root-claude&token=${token}`);
  await new Promise((resolve, reject) => {
    ws.once("open", resolve);
    ws.once("error", reject);
  });
  ws.on("message", (d) => wsEvents.push(JSON.parse(d.toString())));
  t.after(() => ws.close());

  // Child sends question to parent and waits for reply
  const sent = await client.sendMessage({
    from_session_id: "child-codex",
    to_session_id: "root-claude",
    kind: "question",
    body: "Should I prune clean worktrees older than 30 days?",
  });
  assert.equal(sent.delivered, true);

  const waitPromise = client.waitForReply(sent.message.msg_id, 10);

  // Parent reads unread inbox, sees question, and replies
  const inbox = await client.getInbox("root-claude", true);
  assert.equal(inbox.messages.length, 1);
  assert.equal(inbox.messages[0].msg_id, sent.message.msg_id);

  await client.ackMessage(sent.message.msg_id);
  const inboxAfterAck = await client.getInbox("root-claude", true);
  assert.equal(inboxAfterAck.messages.length, 0);

  await client.sendMessage({
    from_session_id: "root-claude",
    to_session_id: "child-codex",
    kind: "reply",
    body: "Yes, prune >30d clean worktrees.",
    reply_to_msg_id: sent.message.msg_id,
  });

  const waited = await waitPromise;
  assert.equal(waited.timed_out, false);
  assert.equal(waited.reply?.body, "Yes, prune >30d clean worktrees.");
  assert.ok(wsEvents.some((e) => e.type === "session_message" && e.message.msg_id === sent.message.msg_id));
});
