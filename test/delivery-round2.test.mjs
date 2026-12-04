// Regression tests for the round-2 review of PR #31 (the follow-ups on the merged delivery daemon).
// One test group per finding; each fails against main as of PR #31.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { SessionDaemon } from "../dist/session-daemon.js";
import { SessionClient } from "../dist/session-client.js";

const TOKEN = "round2-token-1234567890";
const DEAD = 2_000_000_000;

/** A provider whose listing, wake, deliver, resume and cloud_push ops the test controls. */
function prov() {
  const p = {
    key: "fake",
    calls: [],
    listing: new Map(), // session_id -> { state, pid? }; absent = idle
    hooks: {},
    status: async (s) => p.listing.get(s.session_id) ?? { state: "idle" },
    ops: {},
  };
  for (const name of ["wake", "deliver", "resume", "cloud_push"]) {
    p.ops[name] = {
      supported: true,
      mechanism: "fake-" + name,
      run: async (r) => {
        p.calls.push(name + ":" + r.message.msg_id);
        return p.hooks[name] ? p.hooks[name](r) : { ok: true };
      },
    };
  }
  return p;
}

async function start(t, options = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wp2round2-"));
  const p = prov();
  const d = new SessionDaemon({
    port: 0,
    dbPath: path.join(dir, "s.db"),
    token: TOKEN,
    comms: true,
    stateDir: dir,
    channels: [p],
    retry: { baseMs: 20, maxMs: 80, maxAttempts: 5 },
    resumeSettleMs: 150,
    ...options,
  });
  await d.start();
  t.after(async () => {
    await d.stop().catch(() => undefined); // a test may have stopped it already
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  return { d, c: new SessionClient(d.address, TOKEN), p };
}
const reg = (c, id, o = {}) => c.registerSession({ session_id: id, cli_type: "fake", provider: "fake", name: id, status: "idle", ...o });
const send = (c, f, to, body, o = {}) => c.sendMessage({ from_session_id: f, to_session_id: to, kind: "question", body, ...o });
const toSession = (d, id) => d.db.db.prepare("SELECT * FROM messages WHERE to_session_id = ?").all(id);
async function until(pred, ms = 3000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await pred()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.fail("condition not met in time");
}

// ------------------------------------------------------------------ 1. listing lag after a resume

test("R1 a listing that still says notLoaded right after a resume does not cause a second resume", async (t) => {
  let alive = true;
  const { c, p } = await start(t, { liveness: { pidAlive: (pid) => (pid === process.pid ? alive : false) } });
  await reg(c, "A");
  await reg(c, "S", { status: "stopped", adapter_pid: DEAD });
  p.listing.set("S", { state: "notLoaded" }); // the provider's listing lags the resume
  p.hooks.resume = async () => ({ ok: true, session: { pid: process.pid } });

  await send(c, "A", "S", "one");
  const two = await send(c, "A", "S", "two");
  const three = await send(c, "A", "S", "three");
  assert.equal(p.calls.filter((x) => x.startsWith("resume")).length, 1, "calls: " + p.calls.join(","));
  assert.notEqual(two.rung, "resume");
  assert.equal(three.delivered, true, "later messages reach the resumed session through its live channel");

  // The listing catches up: from here it is the authority again. A session it then lists as not
  // loaded really stopped, and is resumed (once).
  p.listing.set("S", { state: "idle" });
  await send(c, "A", "S", "four");
  p.listing.set("S", { state: "notLoaded" });
  p.hooks.resume = async () => ({ ok: true, session: { pid: process.pid } });
  await until(async () => {
    await send(c, "A", "S", "five");
    return p.calls.filter((x) => x.startsWith("resume")).length === 2;
  });
});

test("R1b the grace ends with the resumed process: a dead pid and a listing of notLoaded means stopped", async (t) => {
  let alive = true;
  const { c, p } = await start(t, { liveness: { pidAlive: (pid) => (pid === process.pid ? alive : false) } });
  await reg(c, "A");
  await reg(c, "S", { status: "stopped", adapter_pid: DEAD });
  p.listing.set("S", { state: "notLoaded" });
  p.hooks.resume = async () => ({ ok: true, session: { pid: process.pid } });
  await send(c, "A", "S", "one");
  alive = false; // the resumed process exited
  await until(async () => {
    await send(c, "A", "S", "after exit");
    return p.calls.filter((x) => x.startsWith("resume")).length === 2;
  });
});

// ------------------------------------------------------------------ 2. status ordering

test("R2 a wake whose turn ends before run() returns is not overwritten with running", async (t) => {
  const { c, d, p } = await start(t);
  await reg(c, "A");
  await reg(c, "B");
  p.hooks.wake = async (r) => {
    if (r.session.session_id !== "B") return { ok: true }; // A's notice wake is not the turn under test
    await c.notify({ event: "turn_start", session_id: "B" });
    await c.notify({ event: "turn_end", session_id: "B" }); // the whole turn happens inside the call
    return { ok: true };
  };
  await send(c, "A", "B", "go");
  assert.equal(d.db.getSession("B").status, "idle", "the later turn_end event wins over the wake's return");
});

test("R2b a wake with no event in between still records running", async (t) => {
  const { c, d } = await start(t);
  await reg(c, "A");
  await reg(c, "B");
  await send(c, "A", "B", "go");
  assert.equal(d.db.getSession("B").status, "running");
});

// ------------------------------------------------------------------ 3. the notice cap

test("R3 the cap limits turn_end echoes only; waiting_input, failed and completed notices are never dropped", async (t) => {
  const { c } = await start(t, { noticeRate: { max: 2, windowMs: 60_000 } });
  await reg(c, "A");
  await reg(c, "B");
  await c.subscribe({ subscriber: "A", session: "B", events: ["turn_end", "waiting_input", "failed", "completed"], ttl_s: 60 });
  let turnEnds = 0;
  for (let i = 0; i < 6; i++) turnEnds += (await c.notify({ event: "turn_end", session_id: "B", event_id: "t" + i })).notified;
  assert.equal(turnEnds, 2, "only the repeated turn_end echoes are capped");
  assert.equal((await c.notify({ event: "waiting_input", session_id: "B", event_id: "w" })).notified, 1);
  assert.equal((await c.notify({ event: "failed", session_id: "B", event_id: "f", error: "boom" })).notified, 1);
  assert.equal((await c.notify({ event: "completed", session_id: "B", event_id: "c" })).notified, 1);
});

// ------------------------------------------------------------------ 4. chains

test("R4 a turn a notice caused still notifies the orchestrator above it; only the notice's sender is not told back", async (t) => {
  const { c, d } = await start(t);
  for (const id of ["O", "R", "W"]) await reg(c, id);
  await c.subscribe({ subscriber: "R", session: "W", events: ["turn_end"], ttl_s: 60 }); // R watches W
  await c.subscribe({ subscriber: "O", session: "R", events: ["turn_end"], ttl_s: 60 }); // O watches R
  await c.subscribe({ subscriber: "W", session: "R", events: ["turn_end"], ttl_s: 60 }); // W watches R too

  assert.equal((await c.notify({ event: "turn_end", session_id: "W", event_id: "w1" })).notified, 1); // notice to R
  await until(() => d.db.getSession("R").turn_cause === "notice");
  assert.deepEqual(d.db.getSession("R").notice_sources, ["W"]);

  const r = await c.notify({ event: "turn_end", session_id: "R", event_id: "r1" }); // R's turn, caused by W's notice
  assert.equal(r.notified, 1, "O is told; W, whose notice caused the turn, is not");
  assert.equal(toSession(d, "O").filter((m) => m.metadata?.includes('"session_id":"R"')).length, 1);
  assert.equal(toSession(d, "W").length, 0, "no echo back to W");
  assert.equal(d.db.getSession("R").turn_cause, null);
  assert.deepEqual(d.db.getSession("R").notice_sources, []);
});

test("R4b two sessions that watch each other still stop echoing", async (t) => {
  const { c, d } = await start(t);
  await reg(c, "A");
  await reg(c, "B");
  await c.subscribe({ subscriber: "A", session: "B", events: ["turn_end"], ttl_s: 60 });
  await c.subscribe({ subscriber: "B", session: "A", events: ["turn_end"], ttl_s: 60 });
  await c.notify({ event: "turn_end", session_id: "A", event_id: "a1" }); // notice to B
  await until(() => d.db.getSession("B").turn_cause === "notice");
  const r = await c.notify({ event: "turn_end", session_id: "B", event_id: "b1" }); // B's turn was only A's notice
  assert.equal(r.notified, 0);
  assert.equal(toSession(d, "A").length, 0);
});

// ------------------------------------------------------------------ 5. a hung op

test("R5 a hung op is abandoned at the engine timeout: its signal aborts, the lock is released, drainInbox answers", async (t) => {
  const { c, d, p } = await start(t, { opTimeoutMs: 120 });
  await reg(c, "A");
  await reg(c, "B", { status: "running" });
  p.listing.set("B", { state: "busy" });
  let signal;
  p.ops.deliver.run = (req) => {
    signal = req.signal;
    return new Promise(() => {}); // never answers
  };
  const r = await send(c, "A", "B", "stuck?");
  assert.equal(r.delivered, false);
  assert.equal(signal.aborted, true, "the op's signal was aborted");
  const row = d.db.getMessage(r.message.msg_id);
  assert.match(row.delivery_detail, /timed out after 120 ms/);
  assert.equal(row.delivery_status, "pending_confirmation", "a timed-out op may have delivered: the message is not resent");
  const drained = await Promise.race([
    c.drainInbox("B"),
    new Promise((_, rej) => setTimeout(() => rej(new Error("drainInbox hung behind the op")), 2000)),
  ]);
  assert.equal(drained.messages.length, 0, "and the Stop hook is not handed a second copy");
});

test("R5b daemon.stop() does not wait for an op that never answers", async (t) => {
  const { c, d, p } = await start(t, { opTimeoutMs: 60_000 });
  await reg(c, "A");
  await reg(c, "B", { status: "running" });
  p.listing.set("B", { state: "busy" });
  let signal;
  p.ops.deliver.run = (req) => {
    signal = req.signal;
    return new Promise(() => {});
  };
  void send(c, "A", "B", "stuck").catch(() => undefined);
  await until(() => signal !== undefined);
  const t0 = Date.now();
  await Promise.race([d.stop(), new Promise((_, rej) => setTimeout(() => rej(new Error("stop hung")), 5000))]);
  assert.ok(Date.now() - t0 < 5000);
  assert.equal(signal.aborted, true);
});

// ------------------------------------------------------------------ 6. at-least-once on a late ack
// R6 pins documented behaviour (docs/design/comms-contract.md 1.5). It passes on main as well: it guards the
// documentation against drifting from the code, it is not a regression test for a fix.

test("R6 (documentation test: the behaviour is the same on main) a late ack after the lease ran out: the message was handed out twice (same msg_id) and the late ack still settles it", async (t) => {
  const { c, d } = await start(t, { leaseMs: 80 });
  await reg(c, "A");
  await reg(c, "B", { status: "running", adapter_pid: process.pid });
  await c.updateSession("B", { provider: "other" }); // no channel: it goes to the inbox
  const sent = await send(c, "A", "B", "once?");
  const first = await c.drainInbox("B");
  assert.equal(first.messages.length, 1);
  await new Promise((r) => setTimeout(r, 160)); // the hook was slow; the lease ended
  const second = await c.drainInbox("B");
  assert.deepEqual(second.messages.map((m) => m.msg_id), [sent.message.msg_id], "handed out again: at-least-once");
  assert.match(second.messages[0].envelope, new RegExp("msg_id=" + sent.message.msg_id));
  assert.match(second.messages[0].envelope, /already handled this msg_id, ignore this copy/);
  await c.ackMessage(sent.message.msg_id); // the first hook's late ack
  assert.equal(d.db.getMessage(sent.message.msg_id).delivery_status, "acked");
  assert.equal((await c.drainInbox("B")).messages.length, 0, "settled: not handed out a third time");
});

// ------------------------------------------------------------------ 7. cloud terminal state and confirmation

test("R7 a cloud task ends: completed and failed move it out of cloud, and an unconfirmed push is reported to its sender", async (t) => {
  const { c, d } = await start(t);
  await reg(c, "A");
  await reg(c, "lane-7", { status: "cloud" });
  await reg(c, "lane-8", { status: "cloud" });

  const pushed = await send(c, "A", "lane-7", "status?", { notify: ["failed"] });
  assert.equal(pushed.rung, "cloud_push");
  assert.equal(pushed.delivered, true);
  // Turn events from a cloud lane leave it a cloud session.
  assert.equal((await c.notify({ event: "turn_end", session_id: "lane-7" })).status, "cloud");
  assert.equal((await c.notify({ event: "turn_start", session_id: "lane-7" })).status, "cloud");

  const done = await c.notify({ event: "completed", session_id: "lane-7" });
  assert.equal(done.status, "cloud_finished");
  assert.ok(d.db.getSession("lane-7").ended_at);
  const noticeToA = () => toSession(d, "A").filter((m) => m.metadata?.includes('"notice":"failed"') && m.metadata.includes(pushed.message.msg_id));
  assert.equal(noticeToA().length, 1, "the sender is told the push was never confirmed");

  // Terminal: a late event does not reopen it, and a new message is reported, not pushed.
  assert.equal((await c.notify({ event: "turn_end", session_id: "lane-7" })).status, "cloud_finished");
  const late = await send(c, "A", "lane-7", "still there?");
  assert.equal(late.delivered, false);
  assert.match(late.detail, /cloud task finished/);
  const probe = await fetch(d.address + "/v1/sessions/lane-7/status", { headers: { authorization: "Bearer " + TOKEN } }).then((r) => r.json());
  assert.equal(probe.state, "cloud_ended");

  const failed = await c.notify({ event: "failed", session_id: "lane-8", error: "no capacity" });
  assert.equal(failed.status, "cloud_failed");
});

test("R7b a cloud lane confirms a push (acked_msg_ids on /v1/notify, or the ack route): confirmed messages are not reported at the end", async (t) => {
  const { c, d } = await start(t);
  await reg(c, "A");
  await reg(c, "lane-7", { status: "cloud" });
  const m1 = await send(c, "A", "lane-7", "first", { notify: ["failed"] });
  const m2 = await send(c, "A", "lane-7", "second", { notify: ["failed"] });
  assert.equal(d.db.getMessage(m1.message.msg_id).delivery_status, "delivered", "pushed, not yet confirmed");
  await c.notify({ event: "turn_end", session_id: "lane-7", acked_msg_ids: [m1.message.msg_id, "not-a-message"] });
  assert.equal(d.db.getMessage(m1.message.msg_id).delivery_status, "acked");
  await c.ackMessage(m2.message.msg_id);
  assert.equal(d.db.getMessage(m2.message.msg_id).delivery_status, "acked");
  await c.notify({ event: "completed", session_id: "lane-7" });
  const notices = toSession(d, "A").filter((m) => m.metadata?.includes('"notice":"failed"'));
  assert.equal(notices.length, 0, "everything was confirmed, nothing to report");
});

test("R7c acked_msg_ids confirms what was pushed to the reporting session and nothing addressed to another session", async (t) => {
  const { c, d } = await start(t);
  await reg(c, "A");
  await reg(c, "B");
  await reg(c, "lane-7", { status: "cloud" });
  const toLane = await send(c, "A", "lane-7", "for the lane");
  const toB = await send(c, "A", "B", "for B");
  assert.equal(d.db.getMessage(toLane.message.msg_id).delivery_status, "delivered");
  await c.notify({ event: "turn_end", session_id: "lane-7", acked_msg_ids: [toB.message.msg_id, toLane.message.msg_id] });
  assert.equal(d.db.getMessage(toLane.message.msg_id).delivery_status, "acked", "the lane's own message is confirmed");
  assert.notEqual(d.db.getMessage(toB.message.msg_id).delivery_status, "acked", "another session's message is not");
});

// ------------------------------------------------------------------ review of PR #36

test("R1c a reused pid is not the resumed process: pid alive, identity different, listing notLoaded -> resumed again", async (t) => {
  let identity = "boot-1";
  const { c, p } = await start(t, {
    identityTtlMs: 0,
    liveness: { pidAlive: (pid) => pid === process.pid, pidIdentity: async () => identity },
  });
  await reg(c, "A");
  await reg(c, "S", { status: "stopped", adapter_pid: DEAD });
  p.listing.set("S", { state: "notLoaded" });
  p.hooks.resume = async () => ({ ok: true, session: { pid: process.pid, pid_identity: "boot-1" } });
  await send(c, "A", "S", "one");
  await send(c, "A", "S", "two"); // same identity: the resumed process, the listing lags, no second resume
  assert.equal(p.calls.filter((x) => x.startsWith("resume")).length, 1);
  identity = "someone-else"; // the resumed process died and the OS gave its pid to another process
  const three = await send(c, "A", "S", "three");
  assert.equal(p.calls.filter((x) => x.startsWith("resume")).length, 2, "the dead session is resumed again, not 'delivered' to a stranger");
  assert.equal(three.rung, "resume");
});

test("R4c a system message with no source_session_id does not silence the session's other subscribers", async (t) => {
  const { c, d } = await start(t);
  for (const id of ["O", "R", "X"]) await reg(c, id);
  await c.subscribe({ subscriber: "O", session: "R", events: ["turn_end"], ttl_s: 60 });
  await send(c, "X", "R", "system note", { kind: "progress", metadata: { system: true } });
  await until(() => d.db.getSession("R").turn_cause === "notice");
  assert.deepEqual(d.db.getSession("R").notice_sources, []);
  const r = await c.notify({ event: "turn_end", session_id: "R", event_id: "r1" });
  assert.equal(r.notified, 1, "O is told: nobody was recorded as the sender to hold back");
});

test("R1d a resume that finishes after its timeout still has its pid recorded, so the session is not resumed twice", async (t) => {
  const { c, d, p } = await start(t, { resumeTimeoutMs: 80, resumeSettleMs: 400, liveness: { pidAlive: (pid) => pid === process.pid } });
  await reg(c, "A");
  await reg(c, "S", { status: "stopped", adapter_pid: DEAD });
  p.listing.set("S", { state: "notLoaded" });
  p.hooks.resume = async () => {
    await new Promise((r) => setTimeout(r, 160)); // a cold start longer than the timeout
    return { ok: true, session: { pid: process.pid, pid_identity: "boot-1" } };
  };
  const first = await send(c, "A", "S", "wake up");
  assert.equal(first.delivered, false);
  assert.match(d.db.getMessage(first.message.msg_id).delivery_detail, /timed out after 80 ms/);
  await until(() => d.db.getSession("S").adapter_pid === process.pid, 2000); // the late result is recorded
  assert.equal(d.db.getSession("S").channel_endpoint?.pid_identity, "boot-1");
  await until(() => d.db.getMessage(first.message.msg_id).delivery_status === "delivered", 4000); // retried after the settle time, to the live session
  assert.equal(p.calls.filter((x) => x.startsWith("resume")).length, 1, "calls: " + p.calls.join(","));
});

test("R1e an op may declare its own timeoutMs for a cold start that outlasts the engine default", async (t) => {
  const { c, d, p } = await start(t, { resumeTimeoutMs: 50 });
  await reg(c, "A");
  await reg(c, "S", { status: "stopped", adapter_pid: DEAD });
  p.listing.set("S", { state: "notLoaded" });
  p.ops.resume.timeoutMs = 2000;
  p.hooks.resume = async () => {
    await new Promise((r) => setTimeout(r, 150));
    return { ok: true, session: { pid: process.pid } };
  };
  const r = await send(c, "A", "S", "slow start");
  assert.equal(r.delivered, true, "the op's own timeout wins over the engine's resume default");
  assert.equal(d.db.getSession("S").adapter_pid, process.pid);
});

// ------------------------------------------------------------------ review round 2 of PR #36

test("R1f a throwing identity probe fails closed: the message waits, it is neither delivered to a stranger nor resumed again", async (t) => {
  let broken = false;
  const { c, p } = await start(t, {
    identityTtlMs: 0,
    liveness: {
      pidAlive: (pid) => pid === process.pid,
      pidIdentity: async () => {
        if (broken) throw new Error("probe crashed");
        return "boot-1";
      },
    },
  });
  await reg(c, "A");
  await reg(c, "S", { status: "stopped", adapter_pid: DEAD });
  p.listing.set("S", { state: "notLoaded" });
  p.hooks.resume = async () => ({ ok: true, session: { pid: process.pid, pid_identity: "boot-1" } });
  await send(c, "A", "S", "one");
  broken = true;
  const two = await send(c, "A", "S", "two");
  assert.equal(two.delivered, false, "not marked delivered on an unverified pid");
  assert.equal(two.state, "unknown");
  assert.equal(p.calls.filter((x) => x.startsWith("resume")).length, 1);
  assert.equal(p.calls.filter((x) => x.startsWith("deliver")).length, 0, "nothing handed to a process that may be a stranger");
});

test("R1g a hanging identity probe is bounded: send returns, the message waits", async (t) => {
  let hang = false;
  const { c, p } = await start(t, {
    identityTtlMs: 0,
    identityTimeoutMs: 100,
    liveness: { pidAlive: (pid) => pid === process.pid, pidIdentity: () => (hang ? new Promise(() => {}) : Promise.resolve("boot-1")) },
  });
  await reg(c, "A");
  await reg(c, "S", { status: "stopped", adapter_pid: DEAD });
  p.listing.set("S", { state: "notLoaded" });
  p.hooks.resume = async () => ({ ok: true, session: { pid: process.pid, pid_identity: "boot-1" } });
  await send(c, "A", "S", "one");
  hang = true;
  const two = await Promise.race([
    send(c, "A", "S", "two"),
    new Promise((_, rej) => setTimeout(() => rej(new Error("send hung on the identity probe")), 3000)),
  ]);
  assert.equal(two.delivered, false);
  assert.equal(p.calls.filter((x) => x.startsWith("resume")).length, 1);
});

test("R1h a resume that finishes after timeout + settle does not start a duplicate: the claim is held until it ends", async (t) => {
  const { c, d, p } = await start(t, { resumeTimeoutMs: 80, resumeSettleMs: 50, liveness: { pidAlive: (pid) => pid === process.pid } });
  await reg(c, "A");
  await reg(c, "S", { status: "stopped", adapter_pid: DEAD });
  p.listing.set("S", { state: "notLoaded" });
  p.hooks.resume = async () => {
    await new Promise((r) => setTimeout(r, 400));
    return { ok: true, session: { pid: process.pid } };
  };
  const first = await send(c, "A", "S", "wake up");
  assert.equal(first.delivered, false);
  await new Promise((r) => setTimeout(r, 250)); // well past timeout + settle, resume still running
  await d.engine.drain("S", { force: true });
  assert.equal(p.calls.filter((x) => x.startsWith("resume")).length, 1, "no second resume while the first is in flight");
  await until(() => d.db.getMessage(first.message.msg_id).delivery_status === "delivered", 4000);
  assert.equal(d.db.getSession("S").adapter_pid, process.pid);
  assert.equal(p.calls.filter((x) => x.startsWith("resume")).length, 1, "calls: " + p.calls.join(","));
});

test("R1i a resume that fails after its timeout releases the claim: the first message is settled as unconfirmed, a new message resumes again", async (t) => {
  const { c, d, p } = await start(t, { resumeTimeoutMs: 60, resumeSettleMs: 50, confirmMs: 300 });
  await reg(c, "A");
  await reg(c, "S", { status: "stopped", adapter_pid: DEAD });
  p.listing.set("S", { state: "notLoaded" });
  let n = 0;
  p.hooks.resume = async () => {
    if (++n === 1) {
      await new Promise((r) => setTimeout(r, 200));
      return { ok: false, detail: "cli exited" };
    }
    return { ok: true, session: { pid: process.pid } };
  };
  const first = await send(c, "A", "S", "wake up");
  await until(() => d.db.getMessage(first.message.msg_id).delivery_status === "failed", 4000);
  assert.match(d.db.getMessage(first.message.msg_id).delivery_detail, /delivery unconfirmed/);
  assert.equal(p.calls.filter((x) => x.startsWith("resume")).length, 1, "the first message was not resent");
  const second = await send(c, "A", "S", "again");
  await until(() => d.db.getMessage(second.message.msg_id).delivery_status === "delivered", 4000);
  assert.equal(p.calls.filter((x) => x.startsWith("resume")).length, 2, "the released claim let a new message resume");
});

test("R1j the engine records the identity of the pid a resume returns, when the channel gave none", async (t) => {
  const { c, d, p } = await start(t, { liveness: { pidIdentity: async (pid) => "start-of-" + pid } });
  await reg(c, "A");
  await reg(c, "S", { status: "stopped", adapter_pid: DEAD });
  p.listing.set("S", { state: "notLoaded" });
  p.hooks.resume = async () => ({ ok: true, session: { pid: process.pid } });
  await send(c, "A", "S", "one");
  assert.equal(d.db.getSession("S").channel_endpoint.pid_identity, "start-of-" + process.pid);
});

test("R1k a burst of 20 sends to one live recipient costs at most one identity probe", async (t) => {
  let probes = 0;
  const { c, d, p } = await start(t, {
    liveness: { pidAlive: (pid) => pid === process.pid, pidIdentity: async () => (probes++, "boot-1") },
    // Twenty messages from A to the one recipient B are a single pair's traffic, which the default 6 a minute (#38) refuses on purpose.
    pairRate: { max: 1000, windowMs: 60_000 },
  });
  await reg(c, "A");
  p.status = async () => null; // no provider listing: the pid path, where identity decides
  await reg(c, "B", { status: "running", adapter_pid: process.pid, channel_endpoint: { pid_identity: "boot-1" } });
  for (let i = 0; i < 10; i++) await send(c, "A", "B", "seq " + i);
  await Promise.all(Array.from({ length: 10 }, (_, i) => send(c, "A", "B", "burst " + i)));
  assert.equal(probes, 1, "probes: " + probes);
  const toB = d.db.db.prepare("SELECT count(*) n FROM messages WHERE to_session_id = 'B' AND delivery_status = 'delivered'").get().n;
  assert.equal(toB, 20, "all twenty were delivered");
});

test("R1l the identity cache is per pid and not used right after a resume: the identity recorded is the new process's", async (t) => {
  let id = "old-process";
  const { c, d, p } = await start(t, { liveness: { pidIdentity: async () => id } });
  await reg(c, "A");
  p.status = async () => null;
  await reg(c, "B", { status: "running", adapter_pid: process.pid, channel_endpoint: { pid_identity: "old-process" } });
  await send(c, "A", "B", "primes the cache with the old process's identity");
  await reg(c, "S", { status: "stopped", adapter_pid: DEAD });
  p.listing.set("S", { state: "notLoaded" });
  p.status = async (s) => p.listing.get(s.session_id) ?? null;
  id = "new-process"; // the resumed process is a different one under the same pid
  p.hooks.resume = async () => ({ ok: true, session: { pid: process.pid } });
  await send(c, "A", "S", "resume me");
  assert.equal(d.db.getSession("S").channel_endpoint.pid_identity, "new-process");
});

test("R1m when the provider listing says the session is busy, no identity probe runs", async (t) => {
  let probes = 0;
  const { c, p } = await start(t, { liveness: { pidAlive: () => true, pidIdentity: async () => (probes++, "x") } });
  await reg(c, "A");
  await reg(c, "B", { status: "running", adapter_pid: process.pid, channel_endpoint: { pid_identity: "x" } });
  p.listing.set("B", { state: "busy" });
  for (let i = 0; i < 5; i++) await send(c, "A", "B", "m" + i);
  assert.equal(probes, 0);
});

// ------------------------------------------------------------------ audit round 11 F1: nothing is due on every drain

const wakesOf = (p, id) => p.calls.filter((x) => x === "wake:" + id).length;

test("A11 a message whose tries ran out is not tried again by an unrelated drain (another sender's message and timers), only by a liveness change", async (t) => {
  const { c, d, p } = await start(t, { statusTtlMs: 0 });
  await reg(c, "A");
  await reg(c, "B");
  await reg(c, "S");
  p.hooks.wake = async () => ({ ok: false, detail: "wake broke" });
  const id = (await send(c, "A", "S", "one")).message.msg_id;
  await until(() => d.db.getMessage(id).attempts >= 5, 5000); // maxAttempts 5: parked, no retry time
  assert.equal(d.db.getMessage(id).next_attempt_at, null);
  const parked = wakesOf(p, id);

  // Another sender's message to the same recipient, and its own backoff timers: none of them is about A's message.
  const other = (await send(c, "B", "S", "two")).message.msg_id;
  await until(() => d.db.getMessage(other).attempts >= 5, 5000);
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(wakesOf(p, id), parked, `the parked message was not tried again: ${p.calls.join(",")}`);

  // A change of the recipient's liveness is an event: it is tried again, once.
  await c.updateSession("S", { status: "idle" });
  await until(() => wakesOf(p, id) === parked + 1);
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(wakesOf(p, id), parked + 1);
});

test("A11b something new to read (onLivenessChange with changed=false) does not pull a message out of its backoff", async (t) => {
  const { c, d, p } = await start(t, { statusTtlMs: 0, retry: { baseMs: 3000, maxMs: 3000, maxAttempts: 5 } });
  await reg(c, "A");
  await reg(c, "S");
  p.hooks.wake = async () => ({ ok: false, detail: "wake broke" });
  const id = (await send(c, "A", "S", "one")).message.msg_id;
  await until(() => d.db.getMessage(id).attempts === 1);
  assert.ok(Date.parse(d.db.getMessage(id).next_attempt_at) > Date.now() + 1000, "waiting for its backoff");
  d.engine.onLivenessChange("S", false); // what a notice for S, or a released lane, does
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(wakesOf(p, id), 1, `not tried before its time: ${p.calls.join(",")}`);
});

test("A11c the bound restarts after a plain failure: a bounded failure after it gets a full bound, not the rest of an old one", async (t) => {
  const { c, d, p } = await start(t, { statusTtlMs: 0, unresumableMs: 600, retry: { baseMs: 20, maxMs: 40, maxAttempts: 1000 } });
  await reg(c, "A");
  await reg(c, "S", { status: "stopped", adapter_pid: DEAD });
  p.listing.set("S", { state: "notLoaded" });
  p.hooks.resume = async () => ({ ok: false, detail: "resume broke" }); // ran and failed: bounded
  p.hooks.wake = async () => ({ ok: false, detail: "wake broke" }); // a plain failure
  const id = (await send(c, "A", "S", "one")).message.msg_id;
  await new Promise((r) => setTimeout(r, 400)); // 400 of the 600 ms bound used by resume failures
  p.listing.set("S", { state: "idle" }); // loaded again: wake, which fails plainly
  await until(() => p.calls.filter((x) => x === "wake:" + id).length >= 2);
  await new Promise((r) => setTimeout(r, 400)); // the old bound would now have run out
  assert.equal(d.db.getMessage(id).delivery_status, "queued");
  const resumesBefore = p.calls.filter((x) => x === "resume:" + id).length;
  p.listing.set("S", { state: "notLoaded" }); // stopped again: resume refused once more, a new run of bounded failures
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(d.db.getMessage(id).delivery_status, "queued", "the new run has its own 600 ms, not the 0 ms left of the old one");
  assert.ok(p.calls.filter((x) => x === "resume:" + id).length - resumesBefore >= 2, `retried in the new bound: ${p.calls.join(",")}`);
  await until(() => d.db.getMessage(id).delivery_status === "failed", 3000);
  const notes = (await c.getInbox("A", false)).messages.filter((m) => String(m.body).includes(id) && /FAILED/.test(m.body));
  assert.equal(notes.length, 1);
});

test("A11d a parked message handed to a Stop hook that never acks comes back when the lease ends, and is tried again", async (t) => {
  const { c, d, p } = await start(t, { statusTtlMs: 0, leaseMs: 200 });
  await reg(c, "A");
  await reg(c, "S");
  p.hooks.wake = async () => ({ ok: false, detail: "wake broke" });
  const id = (await send(c, "A", "S", "one")).message.msg_id;
  await until(() => d.db.getMessage(id).attempts >= 5, 5000); // parked
  const parked = wakesOf(p, id);
  const held = await d.engine.drainForHook("S");
  assert.deepEqual(held.messages.map((m) => m.msg_id), [id]);
  // No ack: once the lease ends the message is queued again and the ladder looks at it, with no other event.
  await until(() => wakesOf(p, id) > parked, 3000);
});

test("A11e a session that has just become a cloud lane is tried at once, not after its local backoff", async (t) => {
  const { c, d, p } = await start(t, { statusTtlMs: 0, retry: { baseMs: 60_000, maxMs: 60_000, maxAttempts: 5 } });
  await reg(c, "A");
  await reg(c, "S");
  p.hooks.wake = async () => ({ ok: false, detail: "wake broke" });
  const id = (await send(c, "A", "S", "one")).message.msg_id;
  await until(() => d.db.getMessage(id).attempts === 1);
  await c.updateSession("S", { status: "cloud" });
  await until(() => p.calls.includes("cloud_push:" + id));
  assert.equal(d.db.getMessage(id).delivery_status, "delivered");
});
