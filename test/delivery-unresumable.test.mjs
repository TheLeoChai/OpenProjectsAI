// Audit round 2, N1: a message to a hub-held agent whose hub was killed resumes the session through its vendor's own
// channel (the agent's provider name is "claude-2", the channel is "claude"), and a message no provider can resume is
// failed after a bounded wait instead of blocking the sender's later messages for good.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { SessionDaemon } from "../dist/session-daemon.js";
import { SessionClient } from "../dist/session-client.js";
import { vendorOfProvider } from "../dist/registry.js";

const TOKEN = "unresumable-token-1234567890";
const DEAD_PORT_URL = "http://127.0.0.1:1/never";

async function start(t, { channels, ...options } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "unresumable-"));
  const d = new SessionDaemon({ port: 0, dbPath: path.join(dir, "s.db"), token: TOKEN, comms: true, stateDir: dir, channels, retry: { baseMs: 20, maxMs: 80, maxAttempts: 3 }, ...options });
  await d.start();
  t.after(async () => {
    await d.stop().catch(() => undefined);
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  return { d, c: new SessionClient(d.address, TOKEN) };
}
const reg = (c, id, o = {}) => c.registerSession({ session_id: id, cli_type: "fake", provider: "fake", name: id, status: "idle", ...o });
const toSession = (d, id) => d.db.db.prepare("SELECT * FROM messages WHERE to_session_id = ?").all(id);
async function until(pred, ms = 5000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await pred()) return;
    await new Promise((r) => setTimeout(r, 15));
  }
  assert.fail("condition not met in time");
}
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
async function fakeHub(t) {
  const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 120000)"], { stdio: "ignore" });
  t.after(() => child.kill());
  await new Promise((r) => setTimeout(r, 50));
  return {
    pid: child.pid,
    kill: async () => {
      const exited = new Promise((r) => child.once("exit", r));
      child.kill("SIGKILL");
      await exited;
    },
  };
}

/** A stand-in for the Claude channel: it lists no hub-held agent (as `claude agents --json` would not) and resumes into a CLI-held session. */
function claudeLike() {
  const calls = [];
  return {
    calls,
    channel: {
      key: "claude",
      status: async () => ({ state: "notLoaded" }),
      ops: {
        resume: { supported: true, mechanism: "fake claude --bg --resume", run: async (r) => (calls.push(`resume:${r.session.session_id}:${r.session.account}:${r.message.msg_id}`), { ok: true, session: { pid: process.pid, provider_session_id: r.session.provider_session_id, channel_type: "claude_socket", channel_endpoint: { short_id: "abc12345", socket: null, token: null } } }) },
        wake: { supported: true, mechanism: "fake socket", run: async (r) => (calls.push(`wake:${r.message.msg_id}`), { ok: true }) },
        deliver: { supported: true, mechanism: "fake socket", run: async (r) => (calls.push(`deliver:${r.message.msg_id}`), { ok: true }) },
      },
    },
  };
}

test("the hub registers a configured provider by its vendor, and the Claude account its config dir names", () => {
  assert.deepEqual(vendorOfProvider("claude-2", { CLAUDE_CONFIG_DIR: path.join(os.homedir(), ".claude-second") }), { vendor: "claude", account: "second" });
  assert.deepEqual(vendorOfProvider("claude"), { vendor: "claude" });
  assert.deepEqual(vendorOfProvider("work", { CLAUDE_CONFIG_DIR: path.join(os.homedir(), ".claude-work") }), { vendor: "claude", account: "work" });
  assert.deepEqual(vendorOfProvider("codex"), { vendor: "codex" });
});

test("R1 only a session a hub registered borrows its vendor's channels; a hook-registered one whose provider has none waits for its hook", async () => {
  const { createChannelRegistry } = await import("../dist/wake.js");
  const { providerKey } = await import("../dist/session-db.js");
  const claude = { key: "claude", ops: {} };
  const reg = createChannelRegistry([claude], providerKey, (s) => s.cli_type.toLowerCase().replace(/^acp-/, "").replace(/-code$/, ""));
  const hubHeld = { cli_type: "acp-claude", provider: "claude-2", channel_type: "claude_socket" };
  assert.equal(reg.forSession(hubHeld), claude, "a hub-held agent the vendor resumed is the vendor's");
  assert.equal(reg.forResume({ ...hubHeld, channel_type: "webhook" }), claude);
  assert.equal(reg.forSession({ ...hubHeld, channel_type: "webhook" }), undefined, "while its hub holds it, only resume is borrowed");
  const hooked = { cli_type: "claude-code", provider: "other", channel_type: "hook_inbox" };
  assert.equal(reg.forSession(hooked), undefined, "a hook-registered session is left to its hook");
  assert.equal(reg.forResume(hooked), undefined);
});

test("L2 a hub-held agent on the main Claude account is the hub's while the hub holds it: the vendor's slow listing is not read for it", async () => {
  const { createChannelRegistry } = await import("../dist/wake.js");
  const { providerKey } = await import("../dist/session-db.js");
  const claude = { key: "claude", ops: {} };
  const reg = createChannelRegistry([claude], providerKey, (s) => s.cli_type.toLowerCase().replace(/^acp-/, "").replace(/-code$/, ""));
  const main = { cli_type: "acp-claude", provider: "claude", channel_type: "webhook" };
  assert.equal(reg.forSession(main), undefined, "its liveness and wake are the hub's webhook");
  assert.equal(reg.forResume(main), claude, "once its hub is gone the vendor can still resume it");
  assert.equal(reg.forSession({ ...main, channel_type: "claude_socket" }), claude, "resumed into the CLI it is the vendor's");
  assert.equal(reg.forSession({ cli_type: "claude-code", provider: "claude", channel_type: "claude_socket" }), claude, "a CLI session is the vendor's");
});

test("N1 a message to a claude-2 agent whose hub was killed resumes the session through the Claude channel, once, and it is CLI-held afterwards", async (t) => {
  const fake = claudeLike();
  const { d, c } = await start(t, { channels: [fake.channel] });
  const hook = await webhook(t);
  const hub = await fakeHub(t);
  await reg(c, "A");
  // Registered the way the hub does: provider is the configured name, cli_type the vendor, a webhook channel.
  await reg(c, "w1", { cli_type: "acp-claude", provider: "claude-2", account: "second", provider_session_id: "claude-sess-0001", status: "idle", hub_pid: hub.pid, host: os.hostname(), channel_type: "webhook", channel_endpoint: { url: hook.url, tools: ["parent_message"] } });

  // While the hub lives the vendor's listing ("not loaded") is not consulted and nothing is resumed.
  const live = await c.sendMessage({ from_session_id: "A", to_session_id: "w1", kind: "question", body: "hello while alive" });
  assert.equal(live.delivered, true);
  assert.equal(live.rung, "wake");
  assert.deepEqual(fake.calls, [], "a live hub-held agent is never resumed");

  await hub.kill();
  const sent = await c.sendMessage({ from_session_id: "A", to_session_id: "w1", kind: "question", body: "are you there?" });
  assert.equal(sent.rung, "resume");
  assert.equal(sent.delivered, true);
  assert.equal(fake.calls.length, 1);
  assert.match(fake.calls[0], /^resume:w1:second:/, "the session id and the account reach the channel");
  const row = d.db.getSession("w1");
  assert.equal(row.session_id, "w1", "same session id");
  assert.equal(row.channel_type, "claude_socket");
  assert.equal(row.hub_pid, null, "the dead hub is no longer its owner");
  assert.equal(row.channel_endpoint.url, undefined);

  // The next message goes to the resumed session; the dead hub is not read as a ghost again and nothing is resumed twice.
  const next = await c.sendMessage({ from_session_id: "A", to_session_id: "w1", kind: "question", body: "and again" });
  assert.equal(next.delivered, true);
  assert.equal(fake.calls.filter((x) => x.startsWith("resume:")).length, 1);
});

test("N1 a message no provider can resume is failed after a bounded wait, the sender is told, and its later messages are not blocked", async (t) => {
  const { d, c } = await start(t, { channels: [], unresumableMs: 400 });
  const hook = await webhook(t);
  const hub = await fakeHub(t);
  await reg(c, "A");
  await reg(c, "w1", { cli_type: "acp-mystery", provider: "mystery", status: "idle", hub_pid: hub.pid, host: os.hostname(), channel_type: "webhook", channel_endpoint: { url: DEAD_PORT_URL } });
  await hub.kill();

  const m1 = await c.sendMessage({ from_session_id: "A", to_session_id: "w1", kind: "question", body: "first", notify: ["failed"] });
  assert.equal(m1.delivered, false);
  assert.match(m1.detail, /no resume channel/);
  const m2 = await c.sendMessage({ from_session_id: "A", to_session_id: "w1", kind: "question", body: "second", notify: ["failed"] });
  assert.equal(d.db.getMessage(m2.message.msg_id).delivery_status, "queued", "inside the wait the second message waits behind the first");

  // After the wait the head is settled as failed, with one clear notice to the sender, and the queue moves on.
  await until(() => d.db.getMessage(m1.message.msg_id).delivery_status === "failed");
  assert.match(d.db.getMessage(m1.message.msg_id).delivery_detail, /will not be retried/);
  const finals = toSession(d, "A").filter((m) => m.msg_id === `notice:${m1.message.msg_id}:undeliverable`);
  assert.equal(finals.length, 1);
  assert.match(finals[0].body, /FAILED/);
  await until(() => d.db.getMessage(m2.message.msg_id).delivery_status === "failed");

  // The agent is running again (a new hub registered it): a new message is delivered at once, not held behind the failures.
  await reg(c, "w1", { cli_type: "acp-mystery", provider: "mystery", status: "idle", hub_pid: process.pid, host: os.hostname(), channel_type: "webhook", channel_endpoint: { url: hook.url } });
  const m3 = await c.sendMessage({ from_session_id: "A", to_session_id: "w1", kind: "question", body: "third" });
  assert.equal(m3.delivered, true);
  assert.ok(hook.bodies.some((b) => /third/.test(b.envelope ?? "")));
});

test("F1 a stopped worker is never resumed to deliver a notice; the notices wait for its next real delivery", async (t) => {
  const fake = claudeLike();
  const { d, c } = await start(t, { channels: [fake.channel], unresumableMs: 300 });
  const hub = await fakeHub(t);
  // The hub's own session (nothing can resume it) and a claude-2 worker it started, both held by the same hub.
  await reg(c, "H", { cli_type: "mcp-client", provider: "mystery", status: "idle", hub_pid: hub.pid, host: os.hostname(), channel_type: "webhook", channel_endpoint: { url: DEAD_PORT_URL } });
  await reg(c, "w1", { cli_type: "acp-claude", provider: "claude-2", account: "second", provider_session_id: "claude-sess-f1", status: "idle", hub_pid: hub.pid, host: os.hostname(), channel_type: "webhook", channel_endpoint: { url: DEAD_PORT_URL, tools: ["peer_send", "parent_message"] }, parent_session_id: "H" });
  await hub.kill();

  // The worker's reply reaches a hub that has exited: it fails, and the worker is owed a notice.
  const reply = await c.sendMessage({ from_session_id: "w1", to_session_id: "H", kind: "reply", body: "the answer", notify: ["failed"] });
  await until(() => d.db.getMessage(reply.message.msg_id).delivery_status === "failed");
  const notices = () => toSession(d, "w1").filter((m) => m.msg_id.startsWith(`notice:${reply.message.msg_id}:`));
  await until(() => notices().length >= 1);
  await new Promise((r) => setTimeout(r, 400));
  assert.deepEqual(fake.calls.filter((x) => x.startsWith("resume:")), [], "no resume was run for a notice");
  for (const n of notices()) assert.equal(n.delivery_status, "queued", `${n.msg_id} stays queued`);
  assert.equal(notices().length, 1, "one failed message, one notice");
  const final = notices().find((n) => n.msg_id.endsWith(":undeliverable"));
  assert.ok(final);
  assert.doesNotMatch(final.body, /agent_resume/, "a worker without agent_resume is not told to run it");

  // A real message does resume the worker, once.
  const real = await c.sendMessage({ from_session_id: "A0", to_session_id: "w1", kind: "question", body: "real work" }).catch(() => null);
  if (!real) {
    await reg(c, "A0");
    await c.sendMessage({ from_session_id: "A0", to_session_id: "w1", kind: "question", body: "real work" });
  }
  await until(() => fake.calls.some((x) => x.startsWith("resume:")));
  assert.equal(fake.calls.filter((x) => x.startsWith("resume:")).length, 1);
  assert.ok(!fake.calls.some((x) => x.startsWith("resume:") && x.includes("notice:")), "the resume carried the real message");
});

test("F1-a a finally failed message leaves its sender one notice: the unread interim one is replaced by the final one", async (t) => {
  const { d, c } = await start(t, { channels: [], unresumableMs: 400 });
  const hub = await fakeHub(t);
  await reg(c, "A"); // no channel: what it is told stays queued, unread
  await reg(c, "w1", { cli_type: "acp-mystery", provider: "mystery", status: "idle", hub_pid: hub.pid, host: os.hostname(), channel_type: "webhook", channel_endpoint: { url: DEAD_PORT_URL } });
  await hub.kill();

  const m1 = await c.sendMessage({ from_session_id: "A", to_session_id: "w1", kind: "question", body: "first", notify: ["failed"] });
  const about = () => toSession(d, "A").filter((m) => m.msg_id.startsWith(`notice:${m1.message.msg_id}:`));
  const interim = about().find((m) => m.msg_id.endsWith(":failed"));
  assert.ok(interim, "inside the wait the sender is told it is not delivered yet");
  assert.doesNotMatch(interim.body, /60 s/);
  assert.match(interim.body, /up to 1 s more.*one more notice/);

  await until(() => d.db.getMessage(m1.message.msg_id).delivery_status === "failed");
  const left = about();
  assert.deepEqual(left.map((m) => m.msg_id), [`notice:${m1.message.msg_id}:undeliverable`], "one notice, the final one");
  assert.match(left[0].body, /FAILED/);
});

/** A hub session H (nothing resumes it) on a live hub, a stopped claude-2 worker, and replies from the worker queued to H unread. */
async function hubWithUnreadReplies(t, options) {
  const fake = claudeLike();
  const { d, c } = await start(t, { channels: [fake.channel], unresumableMs: 300, ...options });
  const hub = await fakeHub(t);
  await reg(c, "H", { cli_type: "mcp-client", provider: "mystery", status: "active", hub_pid: hub.pid, host: os.hostname(), channel_type: "webhook", channel_endpoint: { url: DEAD_PORT_URL } });
  await reg(c, "w1", { cli_type: "acp-claude", provider: "claude-2", account: "second", provider_session_id: "claude-sess-f1b", status: "stopped", channel_type: "webhook", channel_endpoint: { url: DEAD_PORT_URL, tools: ["peer_send", "parent_message"] } });
  const replies = [];
  for (const body of ["one", "two", "three"]) replies.push((await c.sendMessage({ from_session_id: "w1", to_session_id: "H", kind: "reply", body, notify: [] })).message.msg_id);
  // The live hub cannot be reached: the replies are retried, then parked, still queued.
  await until(() => replies.every((id) => d.db.getMessage(id).delivery_status === "queued" && d.db.getMessage(id).next_attempt_at === null), 5000);
  await new Promise((r) => setTimeout(r, 350)); // past the unresumable bound: once H is stopped they fail at once
  return { d, c, fake, hub, replies };
}
async function assertSettled(d, fake, replies) {
  await until(() => replies.every((id) => d.db.getMessage(id).delivery_status === "failed"));
  for (const id of replies) assert.match(d.db.getMessage(id).delivery_detail, /no resume channel.*will not be retried/);
  await new Promise((r) => setTimeout(r, 200));
  for (const id of replies) {
    const notices = toSession(d, "w1").filter((m) => m.msg_id.startsWith(`notice:${id}:`));
    assert.deepEqual(notices.map((n) => [n.msg_id.split(":").pop(), n.delivery_status]), [["undeliverable", "queued"]], `one notice for ${id}, parked`);
  }
  assert.deepEqual(fake.calls.filter((x) => x.startsWith("resume:")), [], "nothing was resumed");
}

test("F1-b replies queued to a hub the sweep finds dead are failed, one notice each, and the stopped worker is not resumed", async (t) => {
  const { d, c, fake, hub, replies } = await hubWithUnreadReplies(t, { hubSweepMs: 0 });
  await hub.kill();
  await reg(c, "H2", { cli_type: "mcp-client", provider: "mystery", status: "active", hub_pid: process.pid, host: os.hostname() }); // a new hub registers: the sweep runs
  await until(() => d.db.getSession("H").status === "stopped");
  await assertSettled(d, fake, replies);
});

test("F1-b a hub killed without a word is found by the timed sweep, and its queued messages settle", async (t) => {
  const { d, fake, hub, replies } = await hubWithUnreadReplies(t, { hubSweepMs: 100 });
  await hub.kill();
  await until(() => d.db.getSession("H").status === "stopped", 3000);
  await assertSettled(d, fake, replies);
});

test("F1-a an interim notice the sender already read stays, and promised the final one", async (t) => {
  const { d, c } = await start(t, { channels: [], unresumableMs: 1500 });
  const hook = await webhook(t);
  const hub = await fakeHub(t);
  await reg(c, "A", { channel_type: "webhook", channel_endpoint: { url: hook.url } });
  await reg(c, "w1", { cli_type: "acp-mystery", provider: "mystery", status: "idle", hub_pid: hub.pid, host: os.hostname(), channel_type: "webhook", channel_endpoint: { url: DEAD_PORT_URL } });
  await hub.kill();

  const m1 = await c.sendMessage({ from_session_id: "A", to_session_id: "w1", kind: "question", body: "first", notify: ["failed"] });
  await until(() => d.db.getMessage(`notice:${m1.message.msg_id}:failed`)?.delivery_status === "delivered");
  assert.match(d.db.getMessage(`notice:${m1.message.msg_id}:failed`).body, /held for up to [12] s more in case the agent comes back; if it does not, it is marked failed and you get one more notice/);
  await until(() => d.db.getMessage(`notice:${m1.message.msg_id}:undeliverable`)?.delivery_status === "delivered");
  assert.equal(toSession(d, "A").filter((m) => m.msg_id.startsWith(`notice:${m1.message.msg_id}:`)).length, 2);
});
