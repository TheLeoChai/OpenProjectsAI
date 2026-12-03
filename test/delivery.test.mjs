// The communication contract's delivery ladder (WP2): every rung, idempotency, ordering,
// liveness, and the failure modes (recipient dead, crash mid-delivery, duplicate, daemon restart).
// Providers are fakes: nothing here starts a CLI or touches the live hub's state or ports.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import WebSocket from "ws";
import { SessionDaemon } from "../dist/session-daemon.js";
import { SessionClient } from "../dist/session-client.js";
import { ClaimStore } from "../dist/claims.js";
import { probeLiveness } from "../dist/delivery/liveness.js";

const TOKEN = "delivery-test-token-1234567890";
const DEAD_PID = 2_000_000_000;

/** A provider whose ops record every call and whose behaviour a test can replace per op. */
function fakeProvider(key = "fake") {
  const calls = [];
  const listing = new Map();
  const hooks = {};
  const op = (name, mechanism) => ({
    supported: true,
    mechanism,
    run: async (req) => {
      calls.push({ op: name, msg_id: req.message.msg_id, mode: req.mode, to: req.session.session_id, envelope: req.envelope });
      return hooks[name] ? hooks[name](req) : { ok: true };
    },
  });
  const p = {
    key,
    calls,
    listing,
    hooks,
    statusCalls: 0,
    status: async (s) => {
      p.statusCalls++;
      const v = listing.get(s.session_id);
      return v ? { state: v } : null;
    },
    ops: {
      wake: op("wake", "fake-wake"),
      deliver: op("deliver", "fake-deliver"),
      resume: op("resume", "fake-resume"),
    },
    names: () => calls.map((c) => `${c.op}:${c.msg_id}`),
    of: (name) => calls.filter((c) => c.op === name),
  };
  return p;
}

async function startDaemon(t, extra = {}) {
  const dir = extra.dir ?? fs.mkdtempSync(path.join(os.tmpdir(), "agent-hub-delivery-"));
  const prov = extra.prov ?? fakeProvider();
  const daemon = new SessionDaemon({
    port: 0,
    dbPath: path.join(dir, "sessions.db"),
    token: TOKEN,
    comms: true,
    stateDir: dir,
    channels: [prov],
    retry: { baseMs: 20, maxMs: 80, maxAttempts: 5 },
    resumeSettleMs: 150,
    ...extra.options,
  });
  await daemon.start();
  const client = new SessionClient(daemon.address, TOKEN);
  let stopped = false;
  const stop = async () => {
    if (stopped) return;
    stopped = true;
    await daemon.stop();
  };
  t.after(async () => {
    await stop();
    if (!extra.keepDir) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  return { daemon, client, prov, dir, stop };
}

const reg = (client, id, over = {}) =>
  client.registerSession({ session_id: id, cli_type: "fake", provider: "fake", name: id, status: "idle", ...over });

const send = (client, from, to, body, over = {}) =>
  client.sendMessage({ from_session_id: from, to_session_id: to, kind: "question", body, ...over });

async function until(pred, ms = 3000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await pred()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.fail("condition not met in time");
}

// ---------------------------------------------------------------- the ladder, rung by rung

test("running: queue by default, steer when asked, and the mode used is reported", async (t) => {
  const { client, prov } = await startDaemon(t);
  await reg(client, "sender");
  await reg(client, "runner", { status: "running" });
  prov.listing.set("runner", "busy");

  const q = await send(client, "sender", "runner", "queue me");
  assert.equal(q.delivered, true);
  assert.equal(q.rung, "queue");
  assert.equal(q.state, "running");
  assert.equal(q.mode_used, "queue");
  assert.equal(prov.calls.find((c) => c.msg_id === q.message.msg_id).mode, "queue");
  assert.equal(prov.of("wake").length, 0);

  const s = await send(client, "sender", "runner", "steer me", { mode: "steer" });
  assert.equal(s.rung, "steer");
  assert.equal(s.mode_used, "steer");
  assert.equal(prov.calls.find((c) => c.msg_id === s.message.msg_id).mode, "steer");
  assert.equal(s.message.delivered_by, "fake-deliver");
});

test("running: a channel that cannot steer degrades to queue and says so", async (t) => {
  const { client, prov } = await startDaemon(t);
  await reg(client, "sender");
  await reg(client, "runner");
  prov.listing.set("runner", "busy");
  prov.hooks.deliver = async (req) => (req.mode === "steer" ? { ok: false, detail: "steering not supported" } : { ok: true });

  const r = await send(client, "sender", "runner", "steer please", { mode: "steer" });
  assert.equal(r.delivered, true);
  assert.equal(r.mode_used, "queue");
  // (delivery notices to the sender also go through deliver, so look at this message only)
  assert.deepEqual(prov.calls.filter((c) => c.msg_id === r.message.msg_id).map((c) => c.mode), ["steer", "queue"]);
});

test("idle: wake, then the next message sees a running session and queues instead of waking twice", async (t) => {
  const { client, prov, daemon } = await startDaemon(t);
  await reg(client, "sender");
  await reg(client, "napper");
  prov.listing.delete("napper");
  prov.listing.set("napper", "idle");

  const first = await send(client, "sender", "napper", "wake up");
  assert.equal(first.rung, "wake");
  assert.equal(first.state, "idle");
  assert.equal(daemon.db.getSession("napper").status, "running");

  // The provider now reports busy, as it would for the turn the wake started.
  prov.listing.set("napper", "busy");
  const second = await send(client, "sender", "napper", "and another");
  assert.equal(second.rung, "queue");
  assert.equal(prov.of("wake").length, 1);
});

test("waiting_input: wakes the live channel", async (t) => {
  const { client, prov } = await startDaemon(t);
  await reg(client, "sender");
  await reg(client, "asker", { status: "waiting_input" });
  prov.listing.set("asker", "waiting");
  const r = await send(client, "sender", "asker", "answer arrived");
  assert.equal(r.state, "waiting_input");
  assert.equal(r.rung, "wake");
});

test("wake unsupported with a declared fallback uses deliver(queue); with none it waits in the inbox", async (t) => {
  const { client, prov } = await startDaemon(t);
  await reg(client, "sender");
  await reg(client, "tui");
  prov.listing.set("tui", "idle");
  prov.ops.wake = { supported: false, fallback: "deliver", reason: "no live wake for a TUI" };

  const viaDeliver = await send(client, "sender", "tui", "one");
  assert.equal(viaDeliver.delivered, true);
  assert.equal(viaDeliver.rung, "queue");

  prov.ops.deliver = { supported: false, fallback: "none", reason: "no queue either" };
  const held = await send(client, "sender", "tui", "two");
  assert.equal(held.delivered, false);
  assert.equal(held.rung, "inbox");
  assert.match(held.detail, /Stop-hook drain/);
});

test("inbox rung: the hook drain returns queued messages in order once, then ack ends it", async (t) => {
  const { client, prov } = await startDaemon(t);
  await reg(client, "sender");
  await reg(client, "hooked");
  prov.listing.set("hooked", "idle");
  prov.ops.wake = { supported: false, fallback: "none", reason: "nothing live" };

  const a = await send(client, "sender", "hooked", "first");
  const b = await send(client, "sender", "hooked", "second");
  assert.equal(a.delivered, false);
  assert.equal(b.delivered, false);

  const drained = await client.drainInbox("hooked");
  assert.deepEqual(drained.messages.map((m) => m.body), ["first", "second"]);
  assert.match(drained.messages[0].envelope, /msg_id=/);
  // Drained is not delivered: the hook may die before it shows the model anything.
  assert.equal((await client.getInbox("hooked", false)).messages.every((m) => m.delivery_status === "queued"), true);
  assert.equal((await client.drainInbox("hooked")).messages.length, 0, "a leased message is not handed out twice");

  await client.ackMessage(a.message.msg_id);
  const after = await client.getInbox("hooked", false);
  const row = after.messages.find((m) => m.msg_id === a.message.msg_id);
  assert.equal(row.delivery_status, "acked");
  assert.equal(row.delivered_by, "hook_inbox");
  // The sender hears "delivered" at the ack, not at the drain.
  assert.ok((await client.getInbox("sender", false)).messages.some((m) => m.metadata?.notice === "delivered" && m.metadata.about_msg_id === a.message.msg_id));
  assert.ok(!(await client.getInbox("sender", false)).messages.some((m) => m.metadata?.notice === "delivered" && m.metadata.about_msg_id === b.message.msg_id));
});

test("stopped: resume carries the message as the first prompt, under a claim that is released", async (t) => {
  const { client, prov, dir } = await startDaemon(t);
  await reg(client, "sender");
  await reg(client, "sleeper", { status: "stopped", provider_session_id: "prov-sleeper" });
  prov.listing.set("sleeper", "notLoaded");
  prov.hooks.resume = async () => {
    prov.listing.set("sleeper", "busy"); // the resumed process now holds the session
    return { ok: true };
  };

  const r = await send(client, "sender", "sleeper", "get up");
  assert.equal(r.rung, "resume");
  assert.equal(r.state, "stopped");
  assert.equal(r.delivered, true);
  assert.equal(prov.of("resume").length, 1);
  assert.equal(new ClaimStore(path.join(dir, "claims")).read("prov-sleeper"), null);

  // The next message sees a live session and never resumes again.
  const next = await send(client, "sender", "sleeper", "still there?");
  assert.equal(next.rung, "queue");
  assert.equal(prov.of("resume").length, 1);
});

test("stopped and a human is typing in it: never resumed, the message waits for its hook", async (t) => {
  const { client, prov } = await startDaemon(t);
  await reg(client, "sender");
  await reg(client, "example", { status: "stopped", human_attended: true });
  prov.listing.set("example", "notLoaded");
  const r = await send(client, "sender", "example", "hello example");
  assert.equal(r.delivered, false);
  assert.equal(r.rung, "inbox");
  assert.match(r.detail, /attended by a human/);
  assert.equal(prov.of("resume").length, 0);
});

test("uncertain liveness (a pid with no listing) never resumes and never wakes", async (t) => {
  const { client, prov } = await startDaemon(t);
  await reg(client, "sender");
  // Row says idle, a pid is alive, the provider has no listing for it: could be a different process.
  await reg(client, "maybe", { status: "idle", adapter_pid: process.pid });
  const r = await send(client, "sender", "maybe", "are you there");
  assert.equal(r.state, "uncertain");
  assert.equal(r.rung, "queue");
  assert.equal(prov.of("resume").length, 0);
  assert.equal(prov.of("wake").length, 0);

  prov.ops.deliver = { supported: false, fallback: "none", reason: "no queue" };
  const held = await send(client, "sender", "maybe", "still there");
  assert.equal(held.rung, "inbox");
  assert.equal(prov.of("resume").length, 0);
});

test("a message held only by a live pid without a listing moves once that process exits, with no other event", async (t) => {
  const prov = fakeProvider();
  prov.ops.deliver = { supported: false, fallback: "none", reason: "no queue" };
  const { client } = await startDaemon(t, { prov, options: { uncertainRecheckMs: 100 } });
  const child = (await import("node:child_process")).spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { stdio: "ignore" });
  t.after(() => child.kill());
  await reg(client, "sender");
  await reg(client, "held", { status: "idle", adapter_pid: child.pid });
  const r = await send(client, "sender", "held", "after you finish");
  assert.equal(r.rung, "inbox");
  assert.equal(prov.of("resume").length, 0);
  await new Promise((x) => setTimeout(x, 400));
  assert.equal(prov.of("resume").length, 0, "never resumed while the pid lives");
  const before = (await client.getInbox("held", false)).messages[0];
  child.kill();
  const end = Date.now() + 5_000;
  while (prov.of("resume").length === 0 && Date.now() < end) await new Promise((x) => setTimeout(x, 50));
  assert.equal(prov.of("resume").length, 1, "resumed once the pid exited, without another send or event");
  assert.ok(before.attempts <= 1, `rechecks are not counted as attempts (attempts ${before.attempts})`);
});

test("a message that waited behind a live pid longer than the resume bound still gets its own retries when its first resume fails", async (t) => {
  const prov = fakeProvider();
  prov.ops.deliver = { supported: false, fallback: "none", reason: "no queue" };
  let resumes = 0;
  prov.hooks.resume = async () => (++resumes === 1 ? { ok: false, detail: "transient: agy usage did not answer" } : { ok: true });
  const { client } = await startDaemon(t, { prov, options: { uncertainRecheckMs: 50, unresumableMs: 300 } });
  const child = (await import("node:child_process")).spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { stdio: "ignore" });
  t.after(() => child.kill());
  await reg(client, "sender");
  await reg(client, "held", { status: "idle", adapter_pid: child.pid });
  const r = await send(client, "sender", "held", "after the running turn");
  assert.equal(r.rung, "inbox");
  // Held by the live pid for longer than the whole bound.
  await new Promise((x) => setTimeout(x, 600));
  child.kill();
  const end = Date.now() + 5_000;
  let row;
  while (Date.now() < end) {
    row = (await client.getInbox("held", false)).messages.find((m) => m.msg_id === r.message.msg_id);
    if (row.delivery_status !== "queued") break;
    await new Promise((x) => setTimeout(x, 50));
  }
  assert.equal(row.delivery_status, "delivered", `not failed at its first refused resume: ${row.delivery_detail}`);
  assert.equal(resumes, 2);
});

test("a dead pid is stopped evidence: resume, not wake", async (t) => {
  const { client, prov } = await startDaemon(t);
  await reg(client, "sender");
  await reg(client, "ghost", { status: "idle", adapter_pid: DEAD_PID });
  const status = await client.sessionStatus("ghost");
  assert.equal(status.state, "stopped");
  assert.ok(status.evidence.some((e) => e.source === "pid" && /not running/.test(e.detail)));
  const r = await send(client, "sender", "ghost", "knock knock");
  assert.equal(r.state, "stopped");
  assert.equal(r.rung, "resume");
});

test("cloud sessions use the provider push, and report unsupported instead of guessing", async (t) => {
  const { client, prov } = await startDaemon(t);
  await reg(client, "sender");
  await reg(client, "lane-7", { status: "cloud" });
  prov.ops.cloud_push = {
    supported: true,
    mechanism: "claude -p --cloud",
    run: async () => ({ ok: true }),
  };
  const ok = await send(client, "sender", "lane-7", "status?");
  assert.equal(ok.rung, "cloud_push");
  assert.equal(ok.delivered, true);

  prov.ops.cloud_push = { supported: false, fallback: "none", reason: "codex cloud has no push" };
  const no = await send(client, "sender", "lane-7", "status again?");
  assert.equal(no.delivered, false);
  assert.match(no.detail, /codex cloud has no push/);
});

// ---------------------------------------------------------------- failure modes

test("recipient dead and not resumable: reported once, stays queued, delivered once when it comes back", async (t) => {
  const { client, prov } = await startDaemon(t);
  await reg(client, "sender");
  await reg(client, "gone", { status: "stopped" });
  prov.listing.set("gone", "notLoaded");
  prov.ops.resume = { supported: false, fallback: "none", reason: "resume it by hand: fake --resume gone" };

  const r = await send(client, "sender", "gone", "anyone?");
  assert.equal(r.delivered, false);
  assert.match(r.detail, /resume it by hand/);
  assert.equal(r.message.delivery_status, "queued");

  // The sender was told it failed, once, even if the ladder runs again. The second message waits behind the first.
  const second = await send(client, "sender", "gone", "second try");
  assert.match(second.detail, /waiting behind earlier message/);
  await client.updateSession("gone", { status: "stopped" });
  await new Promise((r2) => setTimeout(r2, 50));
  const failures = (await client.getInbox("sender", false)).messages.filter((m) => m.metadata?.notice === "failed");
  assert.equal(failures.length, 1);
  assert.equal(failures[0].metadata.about_msg_id, r.message.msg_id);

  // It comes back: registers a live channel, and the queued messages arrive once each, in order.
  prov.listing.set("gone", "idle");
  await client.updateSession("gone", { status: "idle" });
  await until(() => prov.of("wake").length === 2);
  assert.deepEqual(prov.of("wake").map((c) => c.msg_id.length > 0), [true, true]);
  assert.equal(prov.of("wake")[0].msg_id, r.message.msg_id);
  const queued = await client.getInbox("gone", true);
  assert.equal(queued.messages.filter((m) => m.delivery_status === "queued").length, 0);
});

test("crash mid-delivery: a channel that sent and then died is retried; the copy carries the same msg_id", async (t) => {
  const { client, prov } = await startDaemon(t);
  await reg(client, "sender");
  await reg(client, "flaky");
  prov.listing.set("flaky", "idle");
  let boom = 1;
  prov.hooks.wake = async () => {
    if (boom-- > 0) throw new Error("connection reset after write"); // the side effect happened, the ack was lost
    return { ok: true };
  };

  const r = await send(client, "sender", "flaky", "important");
  assert.equal(r.delivered, false);
  assert.equal(r.rung, "inbox");
  await until(async () => (await client.getInbox("flaky", false)).messages[0].delivery_status === "delivered");

  const copies = prov.of("wake").filter((c) => c.msg_id === r.message.msg_id);
  assert.equal(copies.length, 2, "at least once: the lost ack means a second copy");
  assert.match(copies[1].envelope, new RegExp(`msg_id=${r.message.msg_id}`));
  assert.match(copies[1].envelope, /ignore this copy/);
  // One delivery notice to the sender, however many copies went out.
  const notices = (await client.getInbox("sender", false)).messages.filter((m) => m.metadata?.notice === "delivered");
  assert.equal(notices.length, 1);
  const row = (await client.getInbox("flaky", false)).messages[0];
  assert.ok(row.attempts >= 1);
});

test("crash mid-resume: an ambiguous resume is not resent; the claim holds a second resume out until the settle time, a later message re-checks the session", async (t) => {
  // Wide margins: the settle window must outlast the in-window check even on a loaded machine.
  const { client, prov, dir } = await startDaemon(t, {
    options: { resumeSettleMs: 500, confirmMs: 700, retry: { baseMs: 100, maxMs: 400, maxAttempts: 10 } },
  });
  await reg(client, "sender");
  await reg(client, "napper", { status: "stopped", provider_session_id: "prov-nap" });
  prov.listing.set("napper", "notLoaded");
  let first = true;
  prov.hooks.resume = async () => {
    if (first) {
      first = false;
      return { ok: false, ambiguous: true, detail: "timed out after spawning" };
    }
    prov.listing.set("napper", "busy");
    return { ok: true };
  };

  const r = await send(client, "sender", "napper", "wake");
  assert.equal(r.delivered, false);
  assert.match(r.detail, /outcome unknown/);
  assert.equal(r.message.delivery_status, "pending_confirmation", "not queued for a retry: the body is never sent again");
  assert.equal(new ClaimStore(path.join(dir, "claims")).read("prov-nap").status, "unknown");

  // Inside the settle window nothing resumes again, and events do not resend the pending message.
  await client.updateSession("napper", { status: "stopped", adapter_pid: DEAD_PID });
  await new Promise((r2) => setTimeout(r2, 40));
  assert.equal(prov.of("resume").length, 1);

  // A later message from the same sender is held behind it until it is settled, then the session is re-probed:
  // still stopped, so the claim is reclaimed and it is resumed once more, for that message.
  const second = await send(client, "sender", "napper", "second");
  assert.equal(second.delivered, false);
  await until(() => prov.of("resume").length === 2, 5000);
  await until(async () => (await client.getInbox("napper", false)).messages.find((m) => m.body === "second")?.delivery_status === "delivered");
  const firstRow = (await client.getInbox("napper", false)).messages.find((m) => m.body === "wake");
  assert.equal(firstRow.delivery_status, "failed", "the ambiguous one was settled as unconfirmed, never resent");
  assert.match(firstRow.delivery_detail, /delivery unconfirmed/);
  assert.equal(prov.of("resume").length, 2, "one resume per message, no duplicate of the first");
  assert.equal(new ClaimStore(path.join(dir, "claims")).read("prov-nap"), null);
  const told = (await client.getInbox("sender", false)).messages.filter((m) => m.metadata?.notice === "failed" && m.metadata.about_msg_id === r.message.msg_id);
  assert.equal(told.length, 1);
  assert.match(told[0].body, /delivery unconfirmed/);
});

test("a resume already in flight elsewhere is not duplicated; a stale claim from a dead holder is reclaimed", async (t) => {
  const { client, prov, dir } = await startDaemon(t);
  await reg(client, "sender");
  await reg(client, "target", { status: "stopped", provider_session_id: "prov-target" });
  prov.listing.set("target", "notLoaded");
  const store = new ClaimStore(path.join(dir, "claims"));
  const claim = {
    claim_id: "other-hub",
    session_id: "prov-target",
    agent_id: "target",
    status: "in_flight",
    host: os.hostname(),
    pid: process.pid, // alive, and not the daemon's own holder
    holder: "another-daemon",
    claimed_at: new Date().toISOString(),
  };
  assert.equal(store.create(claim), true);

  const blocked = await send(client, "sender", "target", "go");
  assert.equal(blocked.delivered, false);
  assert.match(blocked.detail, /already in flight|in flight in process/);
  assert.equal(prov.of("resume").length, 0);

  // That holder dies without finishing: its claim is stale and is replaced.
  store.remove("prov-target", "other-hub");
  assert.equal(store.create({ ...claim, pid: DEAD_PID, claimed_at: new Date(Date.now() - 60_000).toISOString() }), true);
  prov.hooks.resume = async () => {
    prov.listing.set("target", "busy");
    return { ok: true };
  };
  await client.updateSession("target", { status: "stopped" });
  await until(() => prov.of("resume").length === 1);
  await until(async () => (await client.getInbox("target", false)).messages[0].delivery_status === "delivered");
});

test("duplicate msg_id returns the first row and delivers once; a reused id for another message is a 409", async (t) => {
  const { client, prov, daemon } = await startDaemon(t);
  await reg(client, "sender");
  await reg(client, "twice");
  prov.listing.set("twice", "idle");

  const a = await send(client, "sender", "twice", "same", { msg_id: "client-id-1" });
  const b = await send(client, "sender", "twice", "same", { msg_id: "client-id-1" });
  assert.equal(a.message.msg_id, "client-id-1");
  assert.equal(b.message.msg_id, "client-id-1");
  assert.equal(b.duplicate, true);
  assert.equal(prov.of("wake").filter((c) => c.msg_id === "client-id-1").length, 1);
  assert.equal(daemon.db.getInbox("twice").length, 1);

  await assert.rejects(() => send(client, "sender", "twice", "different body", { msg_id: "client-id-1" }), /different message/);
});

test("ordering: three messages arrive in order even when the middle one fails twice; none overtakes it", async (t) => {
  const { client, prov } = await startDaemon(t);
  await reg(client, "sender");
  await reg(client, "slowpoke");
  prov.listing.set("slowpoke", "idle");
  let failures = 2;
  prov.hooks.wake = async (req) => {
    if (req.message.body === "two" && failures-- > 0) return { ok: false, detail: "busy" };
    return { ok: true };
  };

  const one = await send(client, "sender", "slowpoke", "one");
  const two = await send(client, "sender", "slowpoke", "two");
  const three = await send(client, "sender", "slowpoke", "three");
  assert.equal(one.delivered, true);
  assert.equal(two.delivered, false);
  assert.equal(three.delivered, false);
  assert.match(three.detail, /./);
  assert.equal(prov.of("wake").filter((c) => c.msg_id === three.message.msg_id).length, 0, "three must not overtake two");

  await until(async () => (await client.getInbox("slowpoke", false)).messages.every((m) => m.delivery_status === "delivered"));
  const order = prov.of("wake").map((c) => c.msg_id);
  assert.deepEqual(order, [
    one.message.msg_id,
    two.message.msg_id,
    two.message.msg_id,
    two.message.msg_id,
    three.message.msg_id,
  ]);
});

test("a steer message bypasses a blocked queue", async (t) => {
  const { client, prov } = await startDaemon(t);
  await reg(client, "sender");
  await reg(client, "blocked");
  prov.listing.set("blocked", "busy");
  prov.hooks.deliver = async (req) => (req.mode === "queue" ? { ok: false, detail: "queue is full" } : { ok: true });

  const head = await send(client, "sender", "blocked", "queued head");
  assert.equal(head.delivered, false);
  const steer = await send(client, "sender", "blocked", "urgent", { mode: "steer" });
  assert.equal(steer.delivered, true);
  assert.equal(steer.mode_used, "steer");
});

test("retries back off and park after maxAttempts; an event (a status patch) revives them without a timer", async (t) => {
  const { client, prov } = await startDaemon(t, { options: { retry: { baseMs: 10, maxMs: 20, maxAttempts: 3 } } });
  await reg(client, "sender");
  await reg(client, "stuck");
  prov.listing.set("stuck", "idle");
  prov.hooks.wake = async () => ({ ok: false, detail: "refused" });

  const r = await send(client, "sender", "stuck", "hello");
  await until(async () => (await client.getInbox("stuck", false)).messages[0].attempts >= 3);
  const calls = prov.of("wake").length;
  await new Promise((r2) => setTimeout(r2, 120));
  assert.equal(prov.of("wake").length, calls, "parked: no timer left running");
  const parked = (await client.getInbox("stuck", false)).messages[0];
  assert.equal(parked.next_attempt_at, null);
  // The sender was told it is not delivered yet.
  assert.ok((await client.getInbox("sender", false)).messages.some((m) => m.metadata?.notice === "failed" && m.metadata.about_msg_id === r.message.msg_id));

  prov.hooks.wake = async () => ({ ok: true });
  await client.updateSession("stuck", { status: "idle" });
  await until(async () => (await client.getInbox("stuck", false)).messages[0].delivery_status === "delivered");
});

test("daemon restart: queued messages are delivered once, in order, by the new daemon; acked ones are left alone", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-hub-delivery-restart-"));
  const p1 = fakeProvider();
  const d1 = await startDaemon(t, { dir, prov: p1, keepDir: true });
  await reg(d1.client, "sender");
  await reg(d1.client, "later", { status: "stopped" });
  p1.listing.set("later", "notLoaded");
  p1.ops.resume = { supported: false, fallback: "none", reason: "not now" };
  const m1 = await send(d1.client, "sender", "later", "first");
  const m2 = await send(d1.client, "sender", "later", "second");
  const m0 = await send(d1.client, "sender", "later", "already handled", { msg_id: "acked-one" });
  await d1.client.ackMessage("acked-one");
  assert.equal(m1.delivered, false);
  await d1.stop();

  // A new daemon on the same database, with the recipient now reachable.
  const p2 = fakeProvider();
  p2.listing.set("later", "idle");
  const d2 = await startDaemon(t, { dir, prov: p2 });
  await until(() => p2.of("wake").length === 2);
  assert.deepEqual(p2.of("wake").map((c) => c.msg_id), [m1.message.msg_id, m2.message.msg_id]);
  assert.equal(p2.of("wake").some((c) => c.msg_id === "acked-one"), false);
  const rows = (await d2.client.getInbox("later", false)).messages;
  assert.equal(rows.find((m) => m.msg_id === "acked-one").delivery_status, "acked");
  assert.equal(m0.message.msg_id, "acked-one");
});

test("a message for a session that registers later is delivered when it registers", async (t) => {
  const { client, prov } = await startDaemon(t);
  await reg(client, "sender");
  const early = await send(client, "sender", "latecomer", "you are not here yet", { hold: true });
  assert.equal(early.delivered, false);
  assert.equal(early.registered, false);
  prov.listing.set("latecomer", "idle");
  await reg(client, "latecomer");
  await until(() => prov.of("wake").length === 1);
  assert.equal(prov.of("wake")[0].msg_id, early.message.msg_id);
});

// ---------------------------------------------------------------- notifications

test("the sender is told on delivery, on a turn end, on waiting_input and on failure, without polling", async (t) => {
  const { client, prov } = await startDaemon(t);
  await reg(client, "boss");
  await reg(client, "worker");
  prov.listing.set("worker", "idle");

  const sent = await send(client, "boss", "worker", "do the thing", { notify: ["delivered", "turn_end", "waiting_input", "failed"] });
  assert.equal(sent.delivered, true);
  const notices = async () => (await client.getInbox("boss", false)).messages.filter((m) => m.metadata?.system);
  await until(async () => (await notices()).some((m) => m.metadata.notice === "delivered"));
  const delivered = (await notices()).find((m) => m.metadata.notice === "delivered");
  assert.equal(delivered.metadata.about_msg_id, sent.message.msg_id);

  // The worker's provider hook reports a turn end. The same event id twice is one notice.
  const report = { event: "turn_end", session_id: "worker", last_assistant_message: "done: PINEAPPLE", event_id: "t1" };
  const first = await client.notify(report);
  const again = await client.notify(report);
  assert.equal(first.notified, 1);
  assert.equal(again.notified, 0);
  await until(async () => (await notices()).filter((m) => m.metadata.notice === "turn_end").length === 1);
  const turnEnd = (await notices()).find((m) => m.metadata.notice === "turn_end");
  assert.match(turnEnd.body, /PINEAPPLE/);

  await client.notify({ event: "waiting_input", session_id: "worker" });
  await until(async () => (await notices()).some((m) => m.metadata.notice === "waiting_input"));
  assert.equal((await client.sessionStatus("worker")).recorded_status, "waiting_input");

  // The notices themselves produce no notices (no loop).
  const kinds = (await notices()).map((m) => m.metadata.notice);
  assert.ok(!kinds.includes("delivered") || kinds.filter((k) => k === "delivered").length === 1);
});

test("a hook's turn_end for an unknown session is a 404 the hook can register and retry, not a lost wake", async (t) => {
  const { client } = await startDaemon(t);
  await assert.rejects(() => client.notify({ event: "turn_end", provider: "fake", provider_session_id: "nope" }), /unknown session/);
  await reg(client, "late", { provider_session_id: "prov-late" });
  const ok = await client.notify({ event: "turn_end", provider: "fake", provider_session_id: "prov-late" });
  assert.equal(ok.session_id, "late");
  assert.equal(ok.status, "idle");
});

test("a turn end drains the reporter's own queue now that it is idle", async (t) => {
  const { client, prov } = await startDaemon(t);
  await reg(client, "sender");
  await reg(client, "busybee", { status: "running" });
  prov.listing.set("busybee", "busy");
  prov.ops.deliver = { supported: false, fallback: "none", reason: "no queue" };
  prov.ops.wake = { supported: true, mechanism: "fake-wake", run: async (r) => (prov.calls.push({ op: "wake", msg_id: r.message.msg_id }), { ok: true }) };
  const held = await send(client, "sender", "busybee", "when you are done");
  assert.equal(held.delivered, false);
  prov.listing.set("busybee", "idle");
  await client.notify({ event: "turn_end", session_id: "busybee" });
  await until(() => prov.of("wake").length === 1);
});

// ---------------------------------------------------------------- addressing and status

test("names are unique among live sessions, and name@provider:account resolves", async (t) => {
  const { client } = await startDaemon(t);
  const a = await client.registerSession({ session_id: "s1", cli_type: "claude-code", provider: "claude", account: "main", name: "Reviewer" });
  const b = await client.registerSession({ session_id: "s2", cli_type: "claude-code", provider: "claude", account: "example", name: "reviewer" });
  assert.equal(a.name, "Reviewer");
  assert.equal(b.name, "reviewer-2");
  assert.equal(b.name_requested, "reviewer");

  // Uniqueness is global among live sessions, so the second one is addressed by the name it was given.
  assert.equal((await client.resolveAddress("reviewer-2@claude:example")).session.session_id, "s2");
  await assert.rejects(() => client.resolveAddress("reviewer@claude:example"), /no session with that name/);
  assert.equal((await client.resolveAddress("REVIEWER@claude")).session.session_id, "s1");
  assert.equal((await client.resolveAddress("session:s2")).session.session_id, "s2");
  await assert.rejects(() => client.resolveAddress("nobody"), /no session with that name/);

  // A stopped session gives its name back.
  await client.updateSession("s1", { status: "stopped" });
  const c = await client.registerSession({ session_id: "s3", cli_type: "claude-code", provider: "claude", name: "Reviewer" });
  assert.equal(c.name, "Reviewer");
  // With one live holder the bare name resolves to it, not to the stopped one.
  assert.equal((await client.resolveAddress("reviewer")).session.session_id, "s3");
});

test("a message to a name goes to that session", async (t) => {
  const { client, prov } = await startDaemon(t);
  await reg(client, "sender");
  await reg(client, "id-1", { name: "alice" });
  prov.listing.set("id-1", "idle");
  const r = await send(client, "sender", "Alice", "hi by name");
  assert.equal(r.message.to_session_id, "id-1");
  assert.equal(r.delivered, true);
});

test("status reports state, evidence and why messages wait", async (t) => {
  const { client, prov } = await startDaemon(t);
  await reg(client, "sender");
  await reg(client, "watched");
  prov.listing.set("watched", "idle");
  prov.ops.wake = { supported: false, fallback: "none", reason: "no hook installed" };
  await send(client, "sender", "watched", "hello");
  const s = await client.sessionStatus("watched");
  assert.equal(s.state, "idle");
  assert.equal(s.provider, "fake");
  assert.deepEqual(s.evidence[0], { source: "provider_listing", detail: "idle" });
  assert.equal(s.queued, 1);
  assert.match(s.waiting[0].why, /no hook installed/);
});

// ---------------------------------------------------------------- the event bus folded into the daemon

test("the bus is served from the daemon: /v1/wait, /v1/recent and the websocket carry hook events", async (t) => {
  const { daemon, client } = await startDaemon(t);
  await reg(client, "agent-a", { agent_id: "agent-a" });

  const frames = [];
  const ws = new WebSocket(`${daemon.address.replace(/^http/, "ws")}/v1/events?token=${TOKEN}`);
  await new Promise((res, rej) => (ws.once("open", res), ws.once("error", rej)));
  ws.on("message", (d) => frames.push(JSON.parse(d.toString())));
  t.after(() => ws.close());

  const waiting = fetch(`${daemon.address}/v1/wait?agent_id=agent-a&timeout_s=5`, { headers: { authorization: `Bearer ${TOKEN}` } });
  await new Promise((r) => setTimeout(r, 50));
  await client.notify({ event: "turn_end", session_id: "agent-a", last_assistant_message: "ready" });
  const res = await waiting;
  assert.equal(res.status, 200);
  const event = await res.json();
  assert.equal(event.type, "turn_end");
  assert.equal(event.agent_id, "agent-a");
  assert.equal(event.preview, "ready");

  await until(() => frames.some((f) => f.type === "turn_end"));
  const recent = await (await fetch(`${daemon.address}/v1/recent`, { headers: { authorization: `Bearer ${TOKEN}` } })).json();
  assert.ok(recent.events.some((e) => e.type === "turn_end"));

  // The old inbound-webhook shape still republishes.
  const hook = await fetch(`${daemon.address}/v1/notify`, {
    method: "POST",
    headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" },
    body: JSON.stringify({ type: "external", message: "from a webhook" }),
  });
  assert.equal(hook.status, 202);
  await until(() => frames.some((f) => f.type === "external"));
});

// ---------------------------------------------------------------- liveness unit tests

test("probeLiveness: order of evidence is listing, then pid, then last event", async () => {
  const base = {
    session_id: "x", cli_type: "fake", provider: "fake", status: "idle", adapter_pid: null,
    channel_type: null, channel_endpoint: null, human_attended: false,
  };
  const listed = await probeLiveness(base, { listing: async () => ({ state: "busy" }), pidAlive: () => false });
  assert.equal(listed.state, "running"); // the listing beats a pid that looks dead

  const dead = await probeLiveness({ ...base, adapter_pid: 4242 }, { pidAlive: () => false });
  assert.equal(dead.state, "stopped");

  const alive = await probeLiveness({ ...base, adapter_pid: 4242 }, { pidAlive: () => true });
  assert.equal(alive.state, "uncertain");

  const hubHeld = await probeLiveness({ ...base, adapter_pid: 4242, channel_type: "acp_prompt", status: "running" }, { pidAlive: () => true });
  assert.equal(hubHeld.state, "running");

  const reused = await probeLiveness(
    { ...base, adapter_pid: 4242, channel_endpoint: { pid_identity: "old" } },
    { pidAlive: () => true, pidIdentity: async () => "new" },
  );
  assert.equal(reused.state, "stopped");

  const broken = await probeLiveness(base, { listing: async () => { throw new Error("cli missing"); } });
  assert.equal(broken.state, "uncertain");
  assert.match(broken.evidence[0].detail, /unreadable/);

  assert.equal((await probeLiveness({ ...base, status: "stopped" })).state, "stopped");
  assert.equal((await probeLiveness({ ...base, status: "active" })).state, "uncertain");
  assert.equal((await probeLiveness({ ...base, status: "cloud" })).state, "cloud");
});

// ---------------------------------------------------------------- the feature switch

test("with the switch off the daemon behaves as before: no new routes, no ladder, duplicate ids still fail", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-hub-delivery-off-"));
  const daemon = new SessionDaemon({ port: 0, dbPath: path.join(dir, "sessions.db"), token: TOKEN });
  await daemon.start();
  t.after(async () => {
    await daemon.stop();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  const client = new SessionClient(daemon.address, TOKEN);
  assert.equal((await client.health()).comms, false);
  assert.equal(daemon.engine, null);
  assert.equal(daemon.bus, null);

  await client.registerSession({ session_id: "a", cli_type: "x", name: "same" });
  const b = await client.registerSession({ session_id: "b", cli_type: "x", name: "same" });
  assert.equal(b.name, "same", "names are not made unique");
  assert.equal(b.name_requested, undefined);

  for (const route of ["/v1/sessions/a/status", "/v1/resolve?address=a", "/v1/subscriptions", "/v1/wait"]) {
    const r = await fetch(`${daemon.address}${route}`, { headers: { authorization: `Bearer ${TOKEN}` } });
    assert.equal(r.status, 404, route);
    assert.match((await r.json()).error, /AGENT_HUB_COMMS=1/);
  }
  const notify = await fetch(`${daemon.address}/v1/notify`, { method: "POST", headers: { authorization: `Bearer ${TOKEN}` }, body: "{}" });
  assert.equal(notify.status, 404);

  await client.sendMessage({ msg_id: "dup", from_session_id: "a", to_session_id: "b", kind: "progress", body: "x" });
  await assert.rejects(
    () => client.sendMessage({ msg_id: "dup", from_session_id: "a", to_session_id: "b", kind: "progress", body: "x" }),
    /session-daemon POST \/v1\/messages/,
  );
  // Without the ladder a queued message with no listener stays queued, as before.
  const m = await client.sendMessage({ from_session_id: "a", to_session_id: "b", kind: "progress", body: "y" });
  assert.equal(m.delivered, false);
  assert.equal(m.rung, undefined);
});

// ---------------------------------------------------------------- a real daemon process, sandboxed

test("daemon-entry honours AGENT_HUB_COMMS and a killed daemon's queue survives into the next one", async (t) => {
  const net = await import("node:net");
  const { spawn } = await import("node:child_process");
  const { fileURLToPath } = await import("node:url");
  const freePort = await new Promise((res) => {
    const s = net.createServer().listen(0, "127.0.0.1", () => {
      const p = s.address().port;
      s.close(() => res(p));
    });
  });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-hub-delivery-proc-"));
  const entry = fileURLToPath(new URL("../dist/daemon-entry.js", import.meta.url));
  const tokenFile = path.join(dir, "daemon.token");
  fs.writeFileSync(tokenFile, TOKEN + "\n");
  const start = async (comms) => {
    const child = spawn(process.execPath, [entry], {
      stdio: "ignore",
      env: {
        ...process.env,
        // A child of `node --test` must not think it is one too.
        NODE_TEST_CONTEXT: undefined,
        AGENT_HUB_DAEMON_PORT: String(freePort),
        AGENT_HUB_SESSIONS_DB: path.join(dir, "sessions.db"),
        AGENT_HUB_DAEMON_TOKEN_FILE: tokenFile,
        AGENT_HUB_STATE_DIR: path.join(dir, "runs"),
        ...(comms ? { AGENT_HUB_COMMS: "1" } : {}),
      },
    });
    const client = new SessionClient(`http://127.0.0.1:${freePort}`, TOKEN);
    const deadline = Date.now() + 8000;
    for (;;) {
      try {
        return { child, client, health: await client.health() };
      } catch {
        if (Date.now() > deadline) throw new Error("daemon did not start");
        await new Promise((r) => setTimeout(r, 50));
      }
    }
  };
  const kill = (c) => new Promise((res) => (c.exitCode !== null || c.signalCode !== null ? res() : (c.once("exit", res), c.kill())));
  const procs = [];
  t.after(async () => {
    for (const c of procs) await kill(c);
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  });

  const off = await start(false);
  procs.push(off.child);
  assert.equal(off.health.comms, false);
  await kill(off.child);

  const on = await start(true);
  procs.push(on.child);
  assert.equal(on.health.comms, true);
  await on.client.registerSession({ session_id: "a", cli_type: "x", name: "a" });
  await on.client.registerSession({ session_id: "b", cli_type: "x", name: "b", status: "idle" });
  const m = await on.client.sendMessage({ from_session_id: "a", to_session_id: "b", kind: "question", body: "survive me" });
  assert.equal(m.delivered, false);
  assert.equal(m.rung, "inbox");
  await kill(on.child); // no graceful goodbye

  const again = await start(true);
  procs.push(again.child);
  const drained = await again.client.drainInbox("b");
  assert.deepEqual(drained.messages.map((x) => x.msg_id), [m.message.msg_id]);
  assert.equal((await again.client.drainInbox("b")).messages.length, 0);
});

// ---------------------------------------------------------------- channel interface v2

test("v2: a fallback is honoured for every op: steer unsupported falls back to interrupt, wake to deliver", async (t) => {
  const { client, prov } = await startDaemon(t);
  await reg(client, "sender");
  await reg(client, "runner");
  prov.listing.set("runner", "busy");
  prov.ops.steer = { supported: false, fallback: "interrupt", reason: "adapter cannot splice into a turn" };
  prov.ops.interrupt = {
    supported: true,
    mechanism: "cancel-and-reprompt",
    run: async (req) => (prov.calls.push({ op: "interrupt", msg_id: req.message.msg_id, mode: req.mode }), { ok: true }),
  };
  const r = await send(client, "sender", "runner", "change course", { mode: "steer" });
  assert.equal(r.delivered, true);
  assert.equal(r.rung, "interrupt");
  assert.equal(r.mode_used, "interrupt");
  assert.equal(prov.of("interrupt").length, 1);
  assert.equal(prov.of("deliver").filter((c) => c.msg_id === r.message.msg_id).length, 0);

  // A fallback to an op that is illegal for the state is ignored: wake -> resume never happens on a live session.
  await reg(client, "idler");
  prov.listing.set("idler", "idle");
  prov.ops.wake = { supported: false, fallback: "resume", reason: "no live wake" };
  const held = await send(client, "sender", "idler", "hello");
  assert.equal(held.delivered, false);
  assert.equal(held.rung, "inbox");
  assert.equal(prov.of("resume").length, 0);
});

test("v2: resume returns a handle, the engine writes it back, and the next message does not resume again", async (t) => {
  const { client, prov, daemon } = await startDaemon(t);
  await reg(client, "sender");
  await reg(client, "sleeper", { status: "stopped", adapter_pid: DEAD_PID, provider_session_id: "prov-s" });
  prov.hooks.resume = async () => ({
    ok: true,
    session: { pid: process.pid, pid_identity: "boot-1", channel_type: "claude_socket", channel_endpoint: { socket: "pipe-x" } },
  });
  const r = await send(client, "sender", "sleeper", "get up");
  assert.equal(r.rung, "resume");
  const row = daemon.db.getSession("sleeper");
  assert.equal(row.adapter_pid, process.pid);
  assert.equal(row.channel_type, "claude_socket");
  assert.equal(row.channel_endpoint.socket, "pipe-x");
  assert.equal(row.channel_endpoint.pid_identity, "boot-1");
  assert.equal(row.status, "running");
  const next = await send(client, "sender", "sleeper", "again");
  assert.notEqual(next.rung, "resume");
  assert.equal(prov.of("resume").length, 1);
});

test("v2: the provider listing is read once per burst (batched), not once per message", async (t) => {
  const prov = fakeProvider();
  let lists = 0;
  prov.list = async () => (lists++, new Map([["runner", { state: "busy", pid: process.pid }]]));
  const { client, daemon } = await startDaemon(t, { prov });
  await reg(client, "sender");
  await reg(client, "runner");
  for (let i = 0; i < 5; i++) await send(client, "sender", "runner", `m${i}`);
  assert.ok(lists <= 2, `listing ran ${lists} times for 5 messages`);
  assert.equal(prov.of("deliver").filter((c) => c.to === "runner").length, 5);
  // The pid the listing reported is written back to the row.
  assert.equal(daemon.db.getSession("runner").adapter_pid, process.pid);
  assert.equal(prov.statusCalls, 0, "the per-session status is not used when a batch list exists");
});

test("v2: stop is an op: the engine records the session as stopped and forgets its pid", async (t) => {
  const prov = fakeProvider();
  prov.ops.stop = { supported: true, mechanism: "fake-stop", run: async () => ({ ok: true }) };
  const { daemon, client } = await startDaemon(t, { prov });
  await reg(client, "victim", { adapter_pid: process.pid });
  const r = await daemon.engine.stopSession("victim");
  assert.equal(r.ok, true);
  const row = daemon.db.getSession("victim");
  assert.equal(row.status, "stopped");
  assert.equal(row.adapter_pid, null);
});

test("v2: loadChannels loads the installed provider channels from src/channels/index.ts, quietly", async () => {
  const { loadChannels } = await import("../dist/delivery/channels.js");
  const installed = fs.existsSync(new URL("../dist/channels/index.js", import.meta.url));
  const logs = [];
  const channels = await loadChannels((m) => logs.push(m));
  // One entry per provider work package; Claude (WP3) is the first. Each must have a key and a status read.
  assert.ok(channels.some((c) => c.key === "claude"), "the Claude channel is installed");
  assert.ok(channels.every((c) => typeof c.key === "string" && c.ops));
  assert.deepEqual(logs, [], "nothing to report when the module loads");
});
