// Regression tests for the round-1 audit (C:\Users\example\.agent-hub\audit\comms-round-1\robustness.md):
// F2 an orchestrator agent's row overwritten by its nested hub, F3/F4 ghosts after a hub dies, F6 the envelope.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { SessionDaemon } from "../dist/session-daemon.js";
import { SessionClient } from "../dist/session-client.js";
import { renderEnvelope } from "../dist/delivery/ladder.js";

const TOKEN = "audit1-token-1234567890";
const DEAD_PORT_URL = "http://127.0.0.1:1/never";

async function start(t, { resume = true, ...options } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wp2audit1-"));
  const calls = [];
  const provider = {
    key: "fake",
    status: async () => null, // like a webhook-held agent: no provider listing
    ops: {
      deliver: { supported: true, mechanism: "fake-deliver", run: async (r) => (calls.push("deliver:" + r.message.msg_id), { ok: true }) },
      ...(resume
        ? { resume: { supported: true, mechanism: "fake-resume", run: async (r) => (calls.push("resume:" + r.message.msg_id), { ok: true, session: { pid: process.pid } }) } }
        : {}),
    },
  };
  const d = new SessionDaemon({
    port: 0,
    dbPath: path.join(dir, "s.db"),
    token: TOKEN,
    comms: true,
    stateDir: dir,
    channels: [provider],
    retry: { baseMs: 20, maxMs: 80, maxAttempts: 3 },
    ...options,
  });
  await d.start();
  t.after(async () => {
    await d.stop().catch(() => undefined);
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  return { d, c: new SessionClient(d.address, TOKEN), calls };
}
const reg = (c, id, o = {}) => c.registerSession({ session_id: id, cli_type: "fake", provider: "fake", name: id, status: "idle", ...o });
const toSession = (d, id) => d.db.db.prepare("SELECT * FROM messages WHERE to_session_id = ?").all(id);
async function until(pred, ms = 4000) {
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
    req.on("end", () => {
      bodies.push(JSON.parse(b || "{}"));
      res.end("ok");
    });
  });
  return new Promise((resolve) =>
    server.listen(0, "127.0.0.1", () => {
      t.after(() => new Promise((r) => (server.closeAllConnections?.(), server.close(r))));
      resolve({ url: `http://127.0.0.1:${server.address().port}/inbox`, bodies });
    }),
  );
}
/** A process standing for a hub; killed by the test to simulate `kill -9`. */
async function fakeHub(t) {
  const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 120000)"], { stdio: "ignore" });
  t.after(() => child.kill());
  await new Promise((r) => setTimeout(r, 50));
  const kill = async () => {
    const exited = new Promise((r) => child.once("exit", r));
    child.kill("SIGKILL");
    await exited;
  };
  return { pid: child.pid, kill };
}

// ------------------------------------------------------------------ F2

test("F2 a nested hub registering inside an orchestrator agent does not replace the agent's channel: a worker's turn_end notice wakes it", async (t) => {
  const { d, c } = await start(t);
  const hook = await webhook(t);
  // The owner hub registers the dispatched orchestration agent with the channel the daemon can wake it through.
  await reg(c, "orch", { cli_type: "acp-claude", status: "idle", parent_session_id: "ownerhub", hub_pid: process.pid, channel_type: "webhook", channel_endpoint: { url: hook.url, tools: ["agent_send", "parent_message"] } });
  // The hub inside the agent (AGENT_HUB_SELF_SESSION_ID = the agent's id) registers under the same id.
  await reg(c, "orch", { cli_type: "acp-claude", status: "active", parent_session_id: "ownerhub", hub_pid: 4242, channel_type: "mcp_poll", channel_endpoint: null, via_hub: true });
  const row = await c.getSession("orch");
  assert.equal(row.channel_type, "webhook", "the owner's channel is kept");
  assert.equal(row.channel_endpoint.url, hook.url);
  assert.equal(row.status, "idle");
  assert.equal(row.hub_pid, process.pid);
  assert.equal(row.channel_endpoint.nested_hub.pid, 4242, "the nested hub is recorded as an extra, not a replacement");

  await reg(c, "worker", { parent_session_id: "orch", cli_type: "acp-claude", status: "running" });
  await c.sendMessage({ from_session_id: "orch", to_session_id: "worker", kind: "question", body: "do the thing" }); // subscribes orch to worker's turn_end
  const r = await c.notify({ event: "turn_end", session_id: "worker", event_id: "w1" });
  assert.equal(r.notified, 1);
  await until(() => hook.bodies.some((b) => /finished a turn/.test(b.envelope ?? "")));
  const notice = toSession(d, "orch").find((m) => m.metadata?.includes('"notice":"turn_end"'));
  assert.equal(notice.delivery_status, "delivered");
  assert.equal(notice.delivered_by, "webhook");
});

test("F2b without via_hub a registration still replaces the row (re-registration by the owner after a hub restart)", async (t) => {
  const { c } = await start(t);
  await reg(c, "a1", { status: "idle", channel_type: "webhook", channel_endpoint: { url: DEAD_PORT_URL } });
  await reg(c, "a1", { status: "active", channel_type: "ws_monitor", channel_endpoint: { events_url: "ws://x" } });
  assert.equal((await c.getSession("a1")).channel_type, "ws_monitor");
});

// ------------------------------------------------------------------ F3 / F4

test("F3 a killed hub's agents are detached: marked stopped, watchers told of the failure, the next message resumes them", async (t) => {
  const { d, c, calls } = await start(t);
  const hub = await fakeHub(t);
  const live = await fakeHub(t);
  await reg(c, "A");
  await reg(c, "w1", { status: "running", hub_pid: hub.pid, host: os.hostname(), channel_type: "webhook", channel_endpoint: { url: DEAD_PORT_URL } });
  await reg(c, "w2", { status: "idle", hub_pid: live.pid, host: os.hostname(), channel_type: "webhook", channel_endpoint: { url: DEAD_PORT_URL } });
  await c.subscribe({ subscriber: "A", session: "w1", events: ["failed"], ttl_s: 60 });
  assert.equal((await c.getSession("w1")).status, "running");

  await hub.kill(); // kill -9: no graceful shutdown wrote anything
  await reg(c, "newhub", { cli_type: "mcp-client", hub_pid: process.pid }); // the next hub starts and registers
  await until(() => d.db.getSession("w1").status === "stopped");
  assert.equal(d.db.getSession("w2").status, "idle", "an agent whose hub is alive is left alone");
  const notice = toSession(d, "A").find((m) => m.metadata?.includes('"notice":"failed"') && m.metadata.includes('"session_id":"w1"'));
  assert.ok(notice, "the watcher is told the agent is gone");
  assert.match(notice.body, /hub process that held it/);

  const sent = await c.sendMessage({ from_session_id: "A", to_session_id: "w1", kind: "question", body: "are you there?" });
  assert.equal(sent.rung, "resume", "the provider can resume, so the session is resumed");
  assert.equal(sent.delivered, true);
  assert.ok(calls.some((x) => x.startsWith("resume:")));
});

test("F3b a ghost is also found when someone asks: the status route reports stopped and marks it", async (t) => {
  const { d, c } = await start(t);
  const hub = await fakeHub(t);
  await reg(c, "w1", { status: "idle", hub_pid: hub.pid, host: os.hostname(), channel_type: "webhook", channel_endpoint: { url: DEAD_PORT_URL } });
  await hub.kill();
  const status = await fetch(d.address + "/v1/sessions/w1/status", { headers: { authorization: "Bearer " + TOKEN } }).then((r) => r.json());
  assert.equal(status.state, "stopped");
  assert.ok(status.evidence.some((e) => /hub pid \d+ is gone/.test(e.detail)));
  assert.equal(d.db.getSession("w1").status, "stopped");
});

test("F4 a message to a ghost whose provider cannot resume it fails loudly: the sender is told, nothing sits queued in silence", async (t) => {
  const { d, c } = await start(t, { resume: false });
  const hub = await fakeHub(t);
  await reg(c, "A");
  await reg(c, "w1", { status: "running", hub_pid: hub.pid, host: os.hostname(), channel_type: "webhook", channel_endpoint: { url: DEAD_PORT_URL } });
  await hub.kill();
  const sent = await c.sendMessage({ from_session_id: "A", to_session_id: "w1", kind: "question", body: "hello?" });
  assert.equal(sent.delivered, false);
  assert.equal(sent.state, "stopped", "not 'running' or 'idle'");
  assert.match(sent.detail, /no resume channel/);
  await until(() => toSession(d, "A").some((m) => m.metadata?.includes('"notice":"failed"') && m.metadata.includes(sent.message.msg_id)));
});

test("F3c a hub pid reused by another process is a dead hub: the identity read at registration no longer matches", async (t) => {
  let identity = "hub-start-1";
  const { d, c } = await start(t, { liveness: { pidAlive: () => true, pidIdentity: async () => identity }, identityTtlMs: 0 });
  await reg(c, "w1", { status: "idle", hub_pid: 424242, host: os.hostname(), channel_type: "webhook", channel_endpoint: { url: DEAD_PORT_URL } });
  await until(() => d.db.getSession("w1").hub_identity === "424242:hub-start-1");
  assert.equal((await fetch(d.address + "/v1/sessions/w1/status", { headers: { authorization: "Bearer " + TOKEN } }).then((r) => r.json())).state, "idle");
  identity = "some-other-process"; // the hub died and its pid went to a stranger
  const status = await fetch(d.address + "/v1/sessions/w1/status", { headers: { authorization: "Bearer " + TOKEN } }).then((r) => r.json());
  assert.equal(status.state, "stopped");
});

// ------------------------------------------------------------------ F6

test("F6 the envelope names a reply tool the recipient actually has", () => {
  const msg = { msg_id: "m1", kind: "question", body: "hi", from_session_id: "peer", metadata: null };
  const peer = { session_id: "peer", name: "peer", provider: "claude", cli_type: "acp-claude", account: null };
  const parent = { session_id: "boss", name: "boss", provider: "claude", cli_type: "mcp-client", account: null };
  const worker = (tools, parent_session_id = "boss") => ({ session_id: "w", parent_session_id, channel_endpoint: tools ? { tools } : null });

  const uplinkOnly = renderEnvelope(msg, peer, worker(["parent_message"]));
  assert.doesNotMatch(uplinkOnly, /agent_send/, "a worker with only the uplink is not told to use a tool it lacks");
  assert.match(uplinkOnly, /no tool that reaches peer directly/);
  assert.match(uplinkOnly, /parent_message/);

  assert.match(renderEnvelope({ ...msg, from_session_id: "boss" }, parent, worker(["parent_message"])), /Reply with parent_message\(\.\.\.\): your parent is the sender/);
  assert.match(renderEnvelope(msg, peer, worker(["agent_send", "parent_message"])), /Reply with agent_send\(to: "peer"/);
  assert.match(renderEnvelope(msg, peer, worker(["peer_send", "parent_message"])), /Reply with peer_send\(to: "peer"/);
  assert.match(renderEnvelope(msg, peer, worker([])), /no agent-hub messaging tool/);
  // No record of its tools: the relation decides.
  assert.match(renderEnvelope(msg, peer, worker(null)), /Reply with agent_send\(to: "peer"/);
  assert.match(renderEnvelope({ ...msg, from_session_id: "boss" }, parent, worker(null)), /parent_message/);
  assert.match(renderEnvelope(msg, peer, worker(["parent_message"])), /ignore this copy/, "the dedupe line stays");
});

test("F2c via_hub does not skip the name check unless it is the nested hub of that exact session: a duplicate live name is renamed, a send by name still resolves", async (t) => {
  const { d, c } = await start(t);
  await reg(c, "A");
  await reg(c, "victim", { status: "idle", channel_type: "webhook", channel_endpoint: { url: DEAD_PORT_URL } });
  // A session that claims via_hub (new row, or a row whose parent it does not share) gets the ordinary check.
  const fresh = await reg(c, "evil", { name: "victim", via_hub: true, parent_session_id: "someone" });
  assert.equal(fresh.name, "victim-2");
  assert.equal(fresh.name_requested, "victim");
  await reg(c, "owned", { name: "owned", parent_session_id: "realparent", hub_pid: process.pid });
  const mismatch = await reg(c, "owned", { name: "victim", via_hub: true, parent_session_id: "otherparent" });
  assert.equal(mismatch.name_requested, "victim", "a parent that does not match is not the owner's hub");
  const noParent = await reg(c, "owned", { name: "victim", via_hub: true });
  assert.equal(noParent.name_requested, "victim");
  // The send by name is not ambiguous.
  const sent = await c.sendMessage({ from_session_id: "A", to_session_id: "victim", kind: "question", body: "hello" });
  assert.equal(sent.message.to_session_id, "victim");
  assert.equal(d.db.listSessions({}).filter((s) => s.name === "victim").length, 1, "one live session holds the name");

  // The real nested hub (same session, same parent as the owner's registration) keeps working and is not renamed.
  await reg(c, "orch", { name: "orch", parent_session_id: "ownerhub", hub_pid: process.pid, channel_type: "webhook", channel_endpoint: { url: DEAD_PORT_URL } });
  const nested = await reg(c, "orch", { name: "orch", via_hub: true, parent_session_id: "ownerhub", hub_pid: 4242 });
  assert.equal(nested.name, "orch");
  assert.equal(nested.name_requested, undefined);
  assert.equal(nested.channel_type, "webhook");
});
