// Regression tests for the adversarial review of PR #31 (docs: C:\Users\example\.agent-hub\audit\pr31-review.md).
// F1-F6 are the review's repro tests, moved here from %TEMP%\wp2repro\repro.test.mjs. Where a repro asserted
// the symptom in a way that would also forbid the feature, the assertion is the root-cause property instead
// (F3: an unknown name now fails fast, and a held one reaches the session that takes the name; F4: a turn that
// notices caused does not notify back, so two sessions cannot echo; the per-pair rate limit is tested apart).
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { SessionDaemon } from "../dist/session-daemon.js";
import { SessionClient } from "../dist/session-client.js";
import { EventBus } from "../dist/events.js";

const TOKEN = "repro-token-1234567890";
const DEAD = 2_000_000_000;

function prov() {
  const calls = [];
  const op = (name) => ({
    supported: true,
    mechanism: "fake-" + name,
    run: async (r) => {
      calls.push(name + ":" + r.message.msg_id);
      return { ok: true };
    },
  });
  return { key: "fake", calls, status: async () => null, ops: { wake: op("wake"), deliver: op("deliver"), resume: op("resume") } };
}

async function start(t, comms = true, options = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wp2review-"));
  const p = prov();
  const d = new SessionDaemon({
    port: 0,
    dbPath: path.join(dir, "s.db"),
    token: TOKEN,
    comms,
    stateDir: dir,
    channels: [p],
    retry: { baseMs: 20, maxMs: 80, maxAttempts: 5 },
    resumeSettleMs: 150,
    ...options,
  });
  await d.start();
  t.after(async () => {
    await d.stop();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  return { d, c: new SessionClient(d.address, TOKEN), p, dir };
}
const reg = (c, id, o = {}) => c.registerSession({ session_id: id, cli_type: "fake", provider: "fake", name: id, status: "idle", ...o });
const send = (c, f, to, body, o = {}) => c.sendMessage({ from_session_id: f, to_session_id: to, kind: "question", body, ...o });
const count = (d) => d.db.db.prepare("SELECT count(*) n FROM messages").get().n;
async function until(pred, ms = 3000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await pred()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.fail("condition not met in time");
}

test("F1 second message after a successful resume does not resume again (no duplicate session)", async (t) => {
  const { c, p } = await start(t);
  await reg(c, "A");
  await reg(c, "S", { status: "stopped", adapter_pid: DEAD });
  await send(c, "A", "S", "one");
  await send(c, "A", "S", "two");
  const resumes = p.calls.filter((x) => x.startsWith("resume"));
  assert.equal(resumes.length, 1, "resume of the same session issued " + resumes.length + " times");
  assert.equal((await c.getSession("S")).adapter_pid, null, "the dead pid is gone from the row");
});

test("F1b a hook event from the resumed process clears a stale pid, so the next message still does not resume", async (t) => {
  const { c, p } = await start(t);
  await reg(c, "A");
  await reg(c, "S", { status: "idle", adapter_pid: DEAD });
  await c.notify({ event: "turn_start", session_id: "S" });
  assert.equal((await c.getSession("S")).adapter_pid, null);
  await send(c, "A", "S", "hello");
  assert.equal(p.calls.filter((x) => x.startsWith("resume")).length, 0);
});

test("F2 a drained message is not delivered until the hook acks; a hook that dies loses nothing", async (t) => {
  const { c, d } = await start(t);
  await reg(c, "A");
  await reg(c, "B", { status: "running", adapter_pid: process.pid, channel_type: "hook_inbox" });
  await c.updateSession("B", { provider: "other" });
  const r = await send(c, "A", "B", "important");
  assert.equal(r.delivered, false);
  const drained = await c.drainInbox("B"); // the hook receives it, then crashes before acking
  assert.equal(drained.messages.length, 1);
  await d.engine.drain("B", { force: true });
  await d.engine.recover(); // a daemon restart ends every lease
  const m = d.db.getMessage(r.message.msg_id);
  assert.equal(m.delivery_status, "queued", "status " + m.delivery_status);
  assert.equal(m.lease_until, null);
  // And it is handed out again.
  assert.equal((await c.drainInbox("B")).messages.length, 1);
});

test("F2b a lease that runs out re-queues the message without anyone polling, and later messages wait behind it", async (t) => {
  const { c, d } = await start(t, true, { leaseMs: 120 });
  await reg(c, "A");
  await reg(c, "B", { status: "running", adapter_pid: process.pid });
  await c.updateSession("B", { provider: "other" });
  const first = await send(c, "A", "B", "first");
  assert.equal((await c.drainInbox("B")).messages.length, 1);
  const second = await send(c, "A", "B", "second");
  assert.match(second.detail, /waiting behind messages its Stop hook holds/);
  assert.equal((await c.drainInbox("B")).messages.length, 0, "nothing is handed out while the first is leased");
  await new Promise((r) => setTimeout(r, 200));
  const again = await c.drainInbox("B");
  assert.deepEqual(again.messages.map((m) => m.msg_id), [first.message.msg_id, second.message.msg_id], "order kept");
  await c.ackMessage(first.message.msg_id);
  await c.ackMessage(second.message.msg_id);
  assert.equal(d.db.getMessage(first.message.msg_id).delivery_status, "acked");
});

test("F3 a message to an unknown name fails fast with a clear error; hold: true keeps it for the session that takes the name", async (t) => {
  const { c, p, d } = await start(t);
  await reg(c, "A");
  await assert.rejects(() => send(c, "A", "reviewr", "typo"), /unknown recipient "reviewr".*hold: true/s);
  assert.equal(count(d), 0, "nothing was stored for a typo");

  const r = await send(c, "A", "reviewer", "hello", { hold: true });
  assert.equal(r.delivered, false);
  assert.equal(r.registered, false);
  await reg(c, "sess-123", { name: "reviewer" });
  await until(() => d.db.getMessage(r.message.msg_id).delivery_status === "delivered");
  const m = d.db.getMessage(r.message.msg_id);
  assert.equal(m.to_session_id, "sess-123");
  assert.ok(p.calls.some((x) => x.endsWith(r.message.msg_id)));
});

test("F4 sessions that watch each other do not echo: a turn that notices caused notifies no one", async (t) => {
  const { c, d } = await start(t);
  await reg(c, "A");
  await reg(c, "B");
  await send(c, "A", "B", "do X"); // A subscribed to B's turn_end; B has something to answer
  await send(c, "B", "A", "need input", { kind: "question" }); // B subscribed to A's turn_end
  const before = count(d);

  // Simulate real sessions: one runs a turn only if something was delivered to it since its last turn.
  const mark = { A: 0, B: 0 };
  const unseen = (id) =>
    d.db.db.prepare("SELECT max(rowid) m FROM messages WHERE to_session_id = ? AND delivery_status IN ('delivered','acked')").get(id).m ?? 0;
  let turns = 0;
  for (let i = 0; i < 20; i++) {
    let ran = false;
    for (const id of ["B", "A"]) {
      const top = unseen(id);
      if (top > mark[id]) {
        mark[id] = top;
        turns++;
        ran = true;
        await c.notify({ event: "turn_end", session_id: id, event_id: id + i });
      }
    }
    if (!ran) break;
  }
  assert.ok(turns <= 4, "the echo ran " + turns + " turns");
  assert.ok(count(d) - before <= 2, "notices created: " + (count(d) - before));
});

test("F4b a turn a peer's message caused still notifies, a human-driven turn too", async (t) => {
  const { c, d } = await start(t);
  await reg(c, "A");
  await reg(c, "B");
  await send(c, "A", "B", "do X");
  const r = await c.notify({ event: "turn_end", session_id: "B", event_id: "e1" });
  assert.equal(r.notified, 1);
  const human = await c.notify({ event: "turn_end", session_id: "B", event_id: "e2" }); // nothing delivered since: a person typed
  assert.equal(human.notified, 1);
  assert.equal(d.db.getSession("B").turn_cause, null);
});

test("F4c safety net: one subscription never produces more than the configured notices per window", async (t) => {
  const { c } = await start(t, true, { noticeRate: { max: 3, windowMs: 60_000 } });
  await reg(c, "A");
  await reg(c, "B");
  await send(c, "A", "B", "watch me");
  let total = 0;
  for (let i = 0; i < 8; i++) total += (await c.notify({ event: "turn_end", session_id: "B", event_id: "r" + i })).notified;
  assert.equal(total, 3);
});

test("F5 no auth -> 401 on every comms route", async (t) => {
  const { d } = await start(t);
  for (const [m, p] of [
    ["POST", "/v1/notify"],
    ["POST", "/v1/sessions/x/drain"],
    ["GET", "/v1/sessions/x/status"],
    ["GET", "/v1/resolve?address=x"],
    ["GET", "/v1/subscriptions"],
    ["GET", "/v1/wait?timeout_s=1"],
    ["GET", "/v1/recent"],
    ["GET", "/v1/events"],
    ["POST", "/v1/messages"],
  ]) {
    const r = await fetch(d.address + p, { method: m, headers: { "content-type": "application/json" }, body: m === "POST" ? "{}" : undefined });
    assert.equal(r.status, 401, m + " " + p + " -> " + r.status);
  }
});

test("F6 switch off: comms routes 404, messages path unchanged", async (t) => {
  const { d, c } = await start(t, false);
  const r = await fetch(d.address + "/v1/notify", { method: "POST", headers: { authorization: "Bearer " + TOKEN }, body: "{}" });
  assert.equal(r.status, 404);
  await reg(c, "A");
  await reg(c, "B");
  await send(c, "A", "B", "hi", { msg_id: "dup1" });
  await assert.rejects(() => send(c, "A", "B", "hi", { msg_id: "dup1" }), /session-daemon POST \/v1\/messages/);
  // Unknown recipients are still accepted and queued, exactly as before the contract.
  const legacy = await send(c, "A", "nobody-yet", "queued as before");
  assert.equal(legacy.delivered, false);
});

test("retention: old delivered messages, rows past the cap, stale subscriptions go; a never-registered recipient expires and its sender is told", async (t) => {
  const { c, d } = await start(t, true, { retention: { maxAgeMs: 50, maxRows: 3, pendingMaxAgeMs: 50 } });
  await reg(c, "A");
  await reg(c, "B");
  await send(c, "A", "B", "old one");
  const held = await send(c, "A", "ghost", "to nobody", { hold: true, notify: ["failed"] });
  await c.subscribe({ subscriber: "A", session: "B", events: ["turn_end"], ttl_s: 1 });
  await new Promise((r) => setTimeout(r, 1200));
  d.engine.pruneNow();
  assert.equal(d.db.getMessage(held.message.msg_id).delivery_status, "failed");
  assert.match(d.db.getMessage(held.message.msg_id).delivery_detail, /never registered/);
  assert.equal((await c.getInbox("A", false)).messages.some((m) => m.metadata?.notice === "failed" && m.metadata.about_msg_id === held.message.msg_id), true);
  assert.equal(d.db.listSubscriptions().length, 0);
  // Past maxAge the delivered ones are deleted; the cap bounds what remains.
  await new Promise((r) => setTimeout(r, 80));
  d.engine.pruneNow();
  assert.ok(count(d) <= 3, "rows left: " + count(d));
});

test("event bus: the embedded bus runs no interval and re-arms one backoff timer only while a wake is queued", async (t) => {
  const bus = new EventBus(0, "127.0.0.1", undefined, undefined, { attempts: 1, baseDelayMs: 1, queueIntervalMs: 50 });
  bus.startEmbedded();
  t.after(() => bus.stop());
  assert.equal(bus.queueTimer, null, "no setInterval");
  assert.equal(bus.flushTimer, null, "nothing queued, so no timer");
  bus.registerWake("w1", { kind: "webhook", url: "http://127.0.0.1:1/never", registeredAt: new Date().toISOString() });
  bus.publish({ type: "turn_end", agent_id: "x" });
  await until(() => bus.flushTimer !== null);
  assert.ok(bus.listWake()[0].queued >= 1);
});
