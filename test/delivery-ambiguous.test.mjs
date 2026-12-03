// A live Codex run (audit pr37-review2) showed an ambiguous `codex queue` (no turn within 15 s, "it may still run")
// retried by the ladder as an inbox message: the message ran twice. An ambiguous result must be treated the same
// for every op: the body is never sent again through any rung; the message waits for confirmation and, without
// evidence in time, is settled as "delivery unconfirmed". Also: POST /v1/messages must not block on a slow channel.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { SessionDaemon } from "../dist/session-daemon.js";
import { SessionClient } from "../dist/session-client.js";

const TOKEN = "ambiguous-token-1234567890";

/**
 * A channel whose ops report ambiguous and then, `landAfterMs` later, really carry the message (the queued turn that
 * starts after the confirmation window). `landed` is what the recipient actually received; `runs` what the engine called.
 */
function channel({ landAfterMs = 120, opDelayMs = 0 } = {}) {
  const landed = [];
  const runs = [];
  const mk = (name) => ({
    supported: true,
    mechanism: "fake-" + name,
    run: async (r) => {
      runs.push(name + ":" + r.message.body);
      if (opDelayMs) await new Promise((res) => setTimeout(res, opDelayMs));
      if (r.message.body.startsWith("fast")) return { ok: true };
      if (r.message.body.startsWith("slow")) {
        landed.push(r.message.msg_id);
        return { ok: true };
      }
      setTimeout(() => landed.push(r.message.msg_id), landAfterMs).unref();
      return { ok: false, ambiguous: true, detail: `no turn within ${landAfterMs} ms; it may still run` };
    },
  });
  return {
    key: "fake",
    landed,
    runs,
    listing: new Map(),
    status: async function (s) { return this.listing.get(s.session_id) ?? { state: "idle" }; },
    ops: { wake: mk("wake"), deliver: mk("deliver"), cloud_push: mk("cloud_push") },
    confirm: async (_s, m) => landed.includes(m.msg_id),
  };
}

async function start(t, prov, options = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wp2amb-"));
  prov.status = prov.status.bind(prov);
  const d = new SessionDaemon({
    port: 0,
    dbPath: path.join(dir, "s.db"),
    token: TOKEN,
    comms: true,
    stateDir: dir,
    channels: [prov],
    retry: { baseMs: 20, maxMs: 60, maxAttempts: 6 },
    ...options,
  });
  await d.start();
  t.after(async () => {
    await d.stop().catch(() => undefined);
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  return { d, c: new SessionClient(d.address, TOKEN) };
}
const reg = (c, id, o = {}) => c.registerSession({ session_id: id, cli_type: "fake", provider: "fake", name: id, status: "idle", ...o });
const send = (c, f, to, body, o = {}) => c.sendMessage({ from_session_id: f, to_session_id: to, kind: "question", body, ...o });
const row = (d, id) => d.db.getMessage(id);
const post = (d, body) =>
  fetch(d.address + "/v1/messages", { method: "POST", headers: { authorization: "Bearer " + TOKEN, "content-type": "application/json" }, body: JSON.stringify(body) });
async function until(pred, ms = 5000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await pred()) return;
    await new Promise((r) => setTimeout(r, 15));
  }
  assert.fail("condition not met in time");
}

for (const [label, state, opName] of [
  ["deliver to a running recipient (codex queue)", "busy", "deliver"],
  ["wake an idle recipient", "idle", "wake"],
]) {
  test(`AMB1 ${label}: an ambiguous result that lands late is delivered exactly once, never resent`, async (t) => {
    const prov = channel({ landAfterMs: 150 });
    const { d, c } = await start(t, prov);
    await reg(c, "A");
    await reg(c, "R", { status: state === "busy" ? "running" : "idle" });
    prov.listing.set("R", { state });
    const r = await send(c, "A", "R", "the marker");
    assert.equal(r.delivered, false);
    assert.equal(row(d, r.message.msg_id).delivery_status, "pending_confirmation");
    assert.match(r.detail, /outcome unknown/);
    // Longer than every retry backoff would take, and the late landing included.
    await new Promise((res) => setTimeout(res, 400));
    await d.engine.drain("R", { force: true }); // an event that would resend a queued message
    await c.notify({ event: "waiting_input", session_id: "R" }); // another one
    assert.deepEqual(prov.runs.filter((x) => x.includes("the marker")), [`${opName}:the marker`], "the engine called the channel once");
    assert.equal(prov.landed.length, 1, "the recipient received the message exactly once");
    assert.equal((await c.drainInbox("R")).messages.length, 0, "and the Stop hook was not handed a copy");

    // Evidence arrives (its turn ended and the transcript holds the message): settled as delivered.
    await c.notify({ event: "turn_end", session_id: "R", event_id: "t1" });
    await until(() => row(d, r.message.msg_id).delivery_status === "delivered");
    assert.equal(prov.runs.filter((x) => x.includes("the marker")).length, 1);
  });
}

test("AMB2 no evidence by the deadline: settled as 'delivery unconfirmed', the sender is told, still never resent", async (t) => {
  const prov = channel({ landAfterMs: 60_000 }); // never lands in time
  prov.confirm = async () => false;
  const { d, c } = await start(t, prov, { confirmMs: 200 });
  await reg(c, "A");
  await reg(c, "R");
  const r = await send(c, "A", "R", "lost?");
  await until(() => row(d, r.message.msg_id).delivery_status === "failed");
  assert.match(row(d, r.message.msg_id).delivery_detail, /delivery unconfirmed/);
  const notice = d.db.db.prepare("SELECT * FROM messages WHERE to_session_id = 'A'").all().find((m) => m.metadata?.includes('"notice":"failed"') && m.metadata.includes(r.message.msg_id));
  assert.ok(notice, "the sender is told");
  assert.match(notice.body, /delivery unconfirmed/);
  assert.match(notice.body, /NOT sent again/);
  await new Promise((res) => setTimeout(res, 150));
  assert.equal(prov.runs.filter((x) => x.includes("lost?")).length, 1, "never resent");
});

test("AMB3 the recipient's ack settles a pending message (the Stop-hook confirmation path)", async (t) => {
  const prov = channel({ landAfterMs: 60_000 });
  prov.confirm = undefined;
  const { d, c } = await start(t, prov, { confirmMs: 60_000 });
  await reg(c, "A");
  await reg(c, "R");
  const r = await send(c, "A", "R", "ack me");
  assert.equal(row(d, r.message.msg_id).delivery_status, "pending_confirmation");
  await c.ackMessage(r.message.msg_id);
  assert.equal(row(d, r.message.msg_id).delivery_status, "acked");
  assert.equal(prov.runs.length >= 1 && prov.runs.filter((x) => x.includes("ack me")).length, 1);
});

test("AMB4 a sender's later message waits behind its pending one (order), another sender's does not; released once settled", async (t) => {
  const prov = channel({ landAfterMs: 60_000 });
  prov.confirm = async () => false;
  const { d, c } = await start(t, prov, { confirmMs: 400 });
  for (const id of ["A", "B", "R"]) await reg(c, id);
  const first = await send(c, "A", "R", "ambiguous one");
  const later = await send(c, "A", "R", "fast later from the same sender");
  assert.equal(later.delivered, false);
  assert.match(later.detail, /waiting for confirmation of earlier message/);
  const other = await send(c, "B", "R", "fast from another sender");
  assert.equal(other.delivered, true, "another sender is not held");
  await until(() => row(d, first.message.msg_id).delivery_status === "failed");
  await until(() => row(d, later.message.msg_id).delivery_status === "delivered");
  assert.equal(prov.runs.filter((x) => x.includes("ambiguous one")).length, 1);
});

test("AMB5 an op abandoned at the timeout that succeeds late is delivered once (its late success is the evidence)", async (t) => {
  const prov = channel();
  prov.ops.deliver.run = async (r) => {
    prov.runs.push("deliver:" + r.message.body);
    await new Promise((res) => setTimeout(res, 300));
    prov.landed.push(r.message.msg_id);
    return { ok: true };
  };
  prov.confirm = undefined;
  const { d, c } = await start(t, prov, { opTimeoutMs: 80, confirmMs: 60_000 });
  await reg(c, "A");
  await reg(c, "R", { status: "running" });
  prov.listing.set("R", { state: "busy" });
  const r = await send(c, "A", "R", "slow channel");
  assert.equal(row(d, r.message.msg_id).delivery_status, "pending_confirmation");
  await until(() => row(d, r.message.msg_id).delivery_status === "delivered");
  assert.equal(prov.runs.filter((x) => x.includes("slow channel")).length, 1);
  assert.equal(prov.landed.length, 1);
});

// ------------------------------------------------------------------ the send does not block on a slow channel

test("SEND1 a slow channel: POST /v1/messages answers 202 with the msg_id inside the wait, delivery finishes on its own", async (t) => {
  const prov = channel({ opDelayMs: 600 });
  const { d, c } = await start(t, prov, { sendWaitMs: 100 });
  await reg(c, "A");
  await reg(c, "R");
  const t0 = Date.now();
  const res = await post(d, { from_session_id: "A", to_session_id: "R", kind: "question", body: "slow one", msg_id: "m-slow" });
  assert.equal(res.status, 202);
  assert.ok(Date.now() - t0 < 500, "answered before the channel finished");
  const json = await res.json();
  assert.equal(json.msg_id, "m-slow");
  assert.equal(json.accepted, true);
  assert.equal(json.delivered, false);
  await until(() => row(d, "m-slow").delivery_status === "delivered");
});

test("SEND2 wait:false answers 202 at once; a fast channel without it still answers 200 with the result", async (t) => {
  const prov = channel();
  const { d, c } = await start(t, prov);
  await reg(c, "A");
  await reg(c, "R");
  const now = await post(d, { from_session_id: "A", to_session_id: "R", kind: "question", body: "fast async", wait: false });
  assert.equal(now.status, 202);
  const j = await now.json();
  assert.ok(j.msg_id);
  await until(() => row(d, j.msg_id).delivery_status === "delivered");
  const sync = await send(c, "A", "R", "fast sync");
  assert.equal(sync.delivered, true);
  assert.equal(sync.rung, "wake");
  assert.equal(sync.accepted, true);
});

test("SEND3 a caller that retries with the same msg_id while the first delivery is running does not send a duplicate", async (t) => {
  const prov = channel({ opDelayMs: 500 });
  const { d, c } = await start(t, prov, { sendWaitMs: 50 });
  await reg(c, "A");
  await reg(c, "R");
  const first = await post(d, { from_session_id: "A", to_session_id: "R", kind: "question", body: "slow once", msg_id: "m-once" });
  assert.equal(first.status, 202);
  const retry = await post(d, { from_session_id: "A", to_session_id: "R", kind: "question", body: "slow once", msg_id: "m-once" });
  assert.equal((await retry.json()).duplicate, true);
  await until(() => row(d, "m-once").delivery_status === "delivered");
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(prov.runs.filter((x) => x.includes("slow once")).length, 1, "the channel was called once");
});
