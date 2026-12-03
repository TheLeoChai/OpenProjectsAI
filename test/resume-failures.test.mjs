// Re-audit round 2 (b), F1-F3: a resume that runs and fails is bounded like one that cannot be attempted, a final refusal
// fails the message at once with what to do, and the sender's later messages are not held behind it.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { SessionDaemon } from "../dist/session-daemon.js";
import { SessionClient } from "../dist/session-client.js";

const TOKEN = "resume-failures-token-1234567890";

async function start(t, { channels, ...options } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "resume-fail-"));
  const d = new SessionDaemon({ port: 0, dbPath: path.join(dir, "s.db"), token: TOKEN, comms: true, stateDir: dir, channels, statusTtlMs: 0, resumeSettleMs: 0, retry: { baseMs: 20, maxMs: 80, maxAttempts: 3 }, ...options });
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

/** A provider whose sessions are never loaded, so every message to a stopped one goes to `resume`. */
function stoppedProvider(resume) {
  const calls = [];
  return {
    calls,
    channel: {
      key: "fake",
      status: async () => ({ state: "notLoaded" }),
      ops: { resume: { supported: true, mechanism: "fake resume", run: async (r) => (r.session.session_id === "w1" && calls.push(r.message.body), resume(r)) } },
    },
  };
}

test("F1 a resume the provider refuses for good fails the message at once, tells the sender why and what to do, and the sender's next message flows", async (t) => {
  const p = stoppedProvider(async (r) =>
    /first/.test(r.message.body)
      ? { ok: false, permanent: true, detail: "example does not trust C:/x; open it once in example or dispatch with a trusted cwd" }
      : { ok: true, session: { channel_type: "claude_socket" } },
  );
  const { d, c } = await start(t, { channels: [p.channel], unresumableMs: 60_000 });
  await reg(c, "A");
  await reg(c, "w1", { status: "stopped", provider_session_id: "s-1" });

  const m1 = await c.sendMessage({ from_session_id: "A", to_session_id: "w1", kind: "question", body: "first", notify: ["failed"] });
  assert.equal(m1.delivered, false);
  assert.equal(d.db.getMessage(m1.message.msg_id).delivery_status, "failed", "failed now, not after the 60 s bound");
  const finals = toSession(d, "A").filter((m) => m.msg_id === `notice:${m1.message.msg_id}:undeliverable`);
  assert.equal(finals.length, 1);
  assert.match(finals[0].body, /FAILED: .*does not trust C:\/x; open it once in example or dispatch with a trusted cwd/);

  const m2 = await c.sendMessage({ from_session_id: "A", to_session_id: "w1", kind: "question", body: "second" });
  assert.equal(m2.delivered, true, "not held behind the failed one");
  assert.deepEqual(p.calls, ["first", "second"], "the refused message was tried once");
});

test("F1 a resume that runs and fails without a final answer is retried only inside the unresumable bound, then failed; later messages flow", async (t) => {
  let broken = true;
  const p = stoppedProvider(async () => (broken ? { ok: false, detail: "claude --bg --resume refused: something odd" } : { ok: true, session: { channel_type: "claude_socket" } }));
  const { d, c } = await start(t, { channels: [p.channel], unresumableMs: 500, retry: { baseMs: 20, maxMs: 80, maxAttempts: 3 } });
  await reg(c, "A");
  await reg(c, "w1", { status: "stopped", provider_session_id: "s-2" });

  const m1 = await c.sendMessage({ from_session_id: "A", to_session_id: "w1", kind: "question", body: "first", notify: ["failed"] });
  assert.equal(m1.delivered, false);
  const m2 = await c.sendMessage({ from_session_id: "A", to_session_id: "w1", kind: "question", body: "second", notify: ["failed"] });
  assert.equal(d.db.getMessage(m2.message.msg_id).delivery_status, "queued", "inside the bound the second waits behind the first");
  const interim = toSession(d, "A").find((m) => m.msg_id === `notice:${m1.message.msg_id}:failed`);
  assert.match(interim.body, /tried again for up to 1 s/);

  // Past the retry policy's own attempt count (3) it is still retried until the bound, not parked for good.
  await until(() => d.db.getMessage(m1.message.msg_id).delivery_status === "failed");
  assert.ok(p.calls.filter((b) => b === "first").length >= 2, "retried inside the bound");
  assert.match(d.db.getMessage(m1.message.msg_id).delivery_detail, /something odd\); it was not delivered and will not be retried/);
  assert.equal(toSession(d, "A").filter((m) => m.msg_id === `notice:${m1.message.msg_id}:undeliverable`).length, 1);

  await until(() => d.db.getMessage(m2.message.msg_id).delivery_status === "failed");
  broken = false;
  const m3 = await c.sendMessage({ from_session_id: "A", to_session_id: "w1", kind: "question", body: "third" });
  assert.equal(m3.delivered, true);
});
