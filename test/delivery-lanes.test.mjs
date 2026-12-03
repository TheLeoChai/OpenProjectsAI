// Audit round 1, matrix F3: one undeliverable message must not block everything behind it for that recipient.
// Ordering is per sender; the daemon's notices are their own lane and go first.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { SessionDaemon } from "../dist/session-daemon.js";
import { SessionClient } from "../dist/session-client.js";

const TOKEN = "lanes-token-1234567890";

async function start(t, retry) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wp2lanes-"));
  const calls = [];
  let open = false;
  const provider = {
    key: "fake",
    status: async () => ({ state: "idle" }),
    ops: {
      wake: {
        supported: true,
        mechanism: "fake-wake",
        // One message the channel can never carry; everything else goes through.
        run: async (r) => {
          calls.push(r.message.body);
          return r.message.body.includes("poison") && !open ? { ok: false, detail: "channel refuses this one" } : { ok: true };
        },
      },
    },
  };
  const d = new SessionDaemon({ port: 0, dbPath: path.join(dir, "s.db"), token: TOKEN, comms: true, stateDir: dir, channels: [provider], retry });
  await d.start();
  t.after(async () => {
    await d.stop().catch(() => undefined);
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  return { d, c: new SessionClient(d.address, TOKEN), calls, allow: () => (open = true) };
}
const reg = (c, id, o = {}) => c.registerSession({ session_id: id, cli_type: "fake", provider: "fake", name: id, status: "idle", ...o });
const send = (c, f, to, body, o = {}) => c.sendMessage({ from_session_id: f, to_session_id: to, kind: "question", body, ...o });
const row = (d, id) => d.db.getMessage(id);
async function until(pred, ms = 5000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await pred()) return;
    await new Promise((r) => setTimeout(r, 15));
  }
  assert.fail("condition not met in time");
}

test("L1 a stuck message to R does not block a failure notice or another sender's message to R", async (t) => {
  const { d, c } = await start(t, { baseMs: 400, maxMs: 800, maxAttempts: 3 });
  for (const id of ["A", "B", "R", "X"]) await reg(c, id);
  const stuck = await send(c, "A", "R", "poison pill");
  assert.equal(stuck.delivered, false);
  assert.ok(row(d, stuck.message.msg_id).next_attempt_at, "it has a backoff");

  // A failure notice for R: R watches X's failures, X fails.
  await c.subscribe({ subscriber: "R", session: "X", events: ["failed"], ttl_s: 60 });
  await c.notify({ event: "failed", session_id: "X", event_id: "x1", error: "boom" });
  const normal = await send(c, "B", "R", "an ordinary message from someone else");

  assert.equal(normal.delivered, true, "another sender's message arrives while the stuck one waits");
  const notice = d.db.db.prepare("SELECT * FROM messages WHERE to_session_id = 'R' AND from_session_id = 'agent-hub'").all().find((m) => m.metadata?.includes('"notice":"failed"'));
  assert.equal(notice.delivery_status, "delivered", "the failure notice arrives too");
  assert.equal(row(d, stuck.message.msg_id).delivery_status, "queued", "the stuck one is still waiting, not dropped");
});

test("L2 one sender's order holds behind its stuck message, including after it is parked, and resumes in order once it can go", async (t) => {
  const { d, c, calls, allow } = await start(t, { baseMs: 100, maxMs: 200, maxAttempts: 3 });
  for (const id of ["A", "R"]) await reg(c, id);
  const stuck = await send(c, "A", "R", "poison pill");
  const after = await send(c, "A", "R", "second from the same sender");
  assert.equal(after.delivered, false, "same sender: not delivered ahead of its earlier message");
  assert.match(after.detail, /waiting behind earlier message .* from the same sender/);
  assert.ok(!calls.includes("second from the same sender"), "the channel never saw it ahead of the earlier one");

  await until(() => !row(d, stuck.message.msg_id).next_attempt_at && row(d, stuck.message.msg_id).attempts >= 3); // parked
  assert.equal(row(d, after.message.msg_id).delivery_status, "queued", "still behind it once parked");

  allow(); // the channel can carry it now; an event (a status patch) moves the parked message, no timer
  await c.updateSession("R", { status: "idle" });
  await until(() => row(d, after.message.msg_id).delivery_status === "delivered");
  assert.ok(calls.lastIndexOf("poison pill") < calls.indexOf("second from the same sender"), "arrived in the sender's order");
});

test("L3 within one sender, order is unchanged when nothing fails", async (t) => {
  const { c, calls } = await start(t, { baseMs: 20, maxMs: 80, maxAttempts: 3 });
  for (const id of ["A", "R"]) await reg(c, id);
  for (let i = 0; i < 5; i++) await send(c, "A", "R", "msg " + i);
  assert.deepEqual(calls.filter((x) => x.startsWith("msg")), ["msg 0", "msg 1", "msg 2", "msg 3", "msg 4"]);
});
