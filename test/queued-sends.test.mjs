// Review round 2 of PR #11. agent_send during a turn no orchestrator asked for queues the message; queued messages
// are delivered first in, first out, one turn each, and one that cannot be delivered is reported to its sender
// (undelivered_sends, the onSendUndelivered notice), never dropped silently. agent_wait returns the reply to the last
// queued message. A caller that stops waiting takes its message back. And agy's text-only limit releases its claim
// only when `agy usage` confirms the model group is at 0% with a reset ahead.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { AgentRun } from "../dist/agent-run.js";
import { AgentRegistry } from "../dist/registry.js";
import { ClaimStore, TurnGate } from "../dist/claims.js";
import { agyQuotaExhausted, confirmAgyRateLimit } from "../dist/channels/antigravity.js";
import { startHub } from "./fixtures/hub-client.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const fixture = path.join(here, "fixtures", "fake-acp-agent.mjs");
const fakeAgy = path.join(here, "fixtures", "fake-agy.mjs");

function rm(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  } catch {
    // the adapter may hold it a moment longer
  }
}

/** An AgentRun on the fake adapter whose hub-sent turns ("[agent-hub] ...") take `hubSleepMs`. */
async function started(extra = {}, { hubSleepMs = 900, gate = false } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "turnend-"));
  const opts = {
    provider: "fake",
    providerConfig: { command: process.execPath, args: [fixture], env: { FAKE_ACP_STATE: path.join(dir, "s.json"), FAKE_ACP_HUB_SLEEP_MS: String(hubSleepMs) }, label: "fake" },
    cwd: dir,
    permissionMode: "auto",
    maxEvents: 2000,
    backgroundWake: false,
    backgroundJobsFollowUp: true,
    ...extra,
  };
  const run = new AgentRun(opts);
  if (gate) run.gate = new TurnGate(new ClaimStore(path.join(dir, "claims")), () => 0);
  const undelivered = [];
  run.onSendUndelivered = (u) => undelivered.push(u);
  await run.start(opts);
  const prompts = () => {
    try {
      return fs.readFileSync(path.join(dir, "s.json.prompts"), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l).text);
    } catch {
      return [];
    }
  };
  return { run, dir, undelivered, prompts, done: async () => { await run.stop(); rm(dir); } };
}

const until = async (cond, ms = 8000) => {
  const t0 = Date.now();
  while (!(await cond())) {
    if (Date.now() - t0 > ms) throw new Error("timed out");
    await new Promise((r) => setTimeout(r, 20));
  }
};

/** Start a turn that leaves a tool call running, so the hub's follow-up (a turn nobody asked for) is in flight. */
async function ownTurnRunning(run) {
  run.startTurn("serve TOOLRUNNING:npm run dev");
  await until(() => run.ownTurnInFlight !== undefined);
  return run.ownTurnInFlight;
}

// ------------------------------------------------------------------ FIFO delivery

test("two queued sends are both delivered, in order, one turn each; agent_wait's wait returns the reply to the last", async () => {
  const { run, undelivered, done } = await started();
  try {
    const own = await ownTurnRunning(run);
    const a = run.enqueueSend("QUEUED-ONE", { timeoutMs: 8000 });
    const b = run.enqueueSend("QUEUED-TWO", { timeoutMs: 8000 });
    assert.deepEqual([a.position, b.position], [1, 2]);
    assert.equal(a.behindTurn, own.index);
    assert.equal(run.queuedSends.length, 2);
    const end = await run.waitForReply(15_000);
    assert.equal(end.turn.prompt, "QUEUED-TWO", "the reply to the last queued message, not the agent's own turn");
    const first = await a.started;
    const second = await b.started;
    assert.equal(first.turn.index, own.index + 1);
    assert.equal(second.turn.index, own.index + 2);
    assert.deepEqual(second.waitedFor, [own.index, own.index + 1], "the second waited for the own turn and the first queued turn");
    assert.deepEqual(undelivered, []);
    assert.equal(run.queuedSends.length, 0);
  } finally {
    await done();
  }
});

test("three queued sends are delivered in the order they were queued", async () => {
  const { run, undelivered, prompts, done } = await started();
  try {
    await ownTurnRunning(run);
    const sends = ["Q1", "Q2", "Q3"].map((m) => run.enqueueSend(m, { timeoutMs: 10_000 }));
    const end = await run.waitForReply(20_000);
    assert.equal(end.turn.prompt, "Q3");
    const order = prompts().filter((p) => /^Q\d$/.test(p));
    assert.deepEqual(order, ["Q1", "Q2", "Q3"]);
    const turns = await Promise.all(sends.map((s) => s.started));
    assert.deepEqual(turns.map((t) => t.turn.index), [2, 3, 4]);
    assert.deepEqual(undelivered, []);
  } finally {
    await done();
  }
});

test("a send arriving while a queued send's turn runs joins the queue instead of being refused", async () => {
  const { run, done } = await started();
  try {
    await ownTurnRunning(run);
    const a = run.enqueueSend("FIRST SLEEP:600", { timeoutMs: 8000 });
    await a.started;
    assert.equal(run.queuedTurnInFlight, true);
    assert.equal(run.mustQueue, true, "a queued send's turn is running");
    const b = run.enqueueSend("LATER", { timeoutMs: 8000 });
    assert.equal((await b.started).turn.prompt, "LATER");
  } finally {
    await done();
  }
});

// ------------------------------------------------------------------ failure paths: reported, never silent

test("a send still queued after timeout_s is reported undelivered (code timeout) and never sent later", async () => {
  const { run, undelivered, prompts, done } = await started({}, { hubSleepMs: 1500 });
  try {
    await ownTurnRunning(run);
    const q = run.enqueueSend("TOO-LATE", { timeoutMs: 200 });
    await assert.rejects(q.started, /not delivered/);
    assert.equal(undelivered.length, 1);
    assert.equal(undelivered[0].code, "timeout");
    assert.match(undelivered[0].reason, /still busy/);
    assert.equal(run.undeliveredSends.length, 1, "agent_status and agent_wait list it");
    await run.waitForReply(8000);
    await new Promise((r) => setTimeout(r, 300));
    assert.ok(!prompts().includes("TOO-LATE"), "it was not sent after it was reported");
  } finally {
    await done();
  }
});

test("when the agent's own turn the sends waited for fails, every queued send is reported (code own_turn_failed)", async () => {
  const { run, undelivered, prompts, done } = await started({ rateLimitRetry: { graceMs: 0, fallbackMs: 50, maxAttempts: 1 } }, { hubSleepMs: 800, gate: true });
  try {
    const real = run.startTurn.bind(run);
    // The hub's retry prompt fails at the provider: an own turn that ends failed.
    run.startTurn = (text, ...rest) => real(text.startsWith("[agent-hub]") ? `${text} FAIL:` : text, ...rest);
    run.startTurn("work RATELIMIT:none");
    await until(() => run.ownTurnInFlight !== undefined, 5000);
    const a = run.enqueueSend("AFTER-RETRY-1", { timeoutMs: 8000 });
    const b = run.enqueueSend("AFTER-RETRY-2", { timeoutMs: 8000 });
    await assert.rejects(a.started, /not delivered/);
    await assert.rejects(b.started, /not delivered/);
    assert.deepEqual(undelivered.map((u) => u.code), ["own_turn_failed", "own_turn_failed"]);
    assert.match(undelivered[0].reason, /failed/);
    assert.ok(!prompts().some((p) => p.startsWith("AFTER-RETRY")));
  } finally {
    await done();
  }
});

test("a pinned send that no longer matches when its time comes is reported (code refused); the next queued send still goes", async () => {
  const { run, undelivered, done } = await started({}, { gate: true });
  try {
    await ownTurnRunning(run);
    const pinned = run.enqueueSend("PINNED", { timeoutMs: 8000, expect: { completedTurns: 1 } });
    const plain = run.enqueueSend("PLAIN", { timeoutMs: 8000 });
    await assert.rejects(pinned.started, /turn_mismatch/);
    assert.equal(undelivered[0].code, "refused");
    assert.match(undelivered[0].reason, /turn_mismatch/);
    assert.equal((await plain.started).turn.prompt, "PLAIN");
  } finally {
    await done();
  }
});

test("sends queued when the agent is stopped are reported (code agent_unavailable)", async () => {
  const { run, undelivered, done } = await started({}, { hubSleepMs: 3000 });
  try {
    await ownTurnRunning(run);
    const q = run.enqueueSend("NEVER", { timeoutMs: 8000 });
    q.started.catch(() => undefined);
    await run.stop();
    await assert.rejects(q.started, /not delivered/);
    assert.equal(undelivered[0].code, "agent_unavailable");
  } finally {
    await done();
  }
});

test("a waiting caller that gives up takes its message back: nothing is sent later, and no notice (it was told)", async () => {
  const { run, undelivered, prompts, done } = await started({}, { hubSleepMs: 1200 });
  try {
    await ownTurnRunning(run);
    const abort = new AbortController();
    const q = run.enqueueSend("ABANDONED", { timeoutMs: 8000, signal: abort.signal, reportFailure: false });
    setTimeout(() => abort.abort(), 100);
    await assert.rejects(q.started, /cancelled by its caller/);
    await run.waitForReply(8000);
    await new Promise((r) => setTimeout(r, 300));
    assert.ok(!prompts().includes("ABANDONED"));
    assert.deepEqual(undelivered, []);
    assert.ok(run.events.some((e) => e.kind === "queued_send_cancelled"));
  } finally {
    await done();
  }
});

test("the registry tells the sender's session about an undelivered send, as a blocker message from the agent", async () => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "turnend-")));
  const sent = [];
  const fakeDaemon = {
    url: "http://127.0.0.1:1",
    authToken: "t",
    registerSession: async () => ({}),
    updateSession: async () => ({}),
    notify: async () => ({}),
    sendMessage: async (m) => {
      sent.push(m);
      return {};
    },
  };
  const reg = new AgentRegistry({
    providers: { fake: { command: process.execPath, args: [fixture], env: { FAKE_ACP_STATE: path.join(dir, "s.json"), FAKE_ACP_HUB_SLEEP_MS: "1500" } } },
    defaultProvider: "fake",
    permissionMode: "auto",
    stateDir: path.join(dir, "runs"),
    maxEvents: 1000,
    eventsPort: 0,
    updateCheck: false,
    autoUpdate: false,
    hubDepth: 0,
    maxNestingDepth: 2,
    backgroundJobsFollowUp: true,
  });
  reg.setSessionContext(fakeDaemon, "orchestrator-session");
  try {
    const run = await reg.spawn({ name: "w", cwd: dir });
    await ownTurnRunning(run);
    const q = run.enqueueSend("LOST?", { timeoutMs: 150 });
    q.started.catch(() => undefined);
    await until(() => sent.length === 1, 5000);
    assert.equal(sent[0].to_session_id, "orchestrator-session");
    assert.equal(sent[0].from_session_id, run.id);
    assert.equal(sent[0].kind, "blocker");
    assert.match(sent[0].body, /was not delivered/);
    assert.match(sent[0].body, /LOST\?/);
  } finally {
    await reg.shutdown();
    rm(dir);
  }
});

// ------------------------------------------------------------------ through the hub

test("through the hub: two queued agent_sends, agent_wait returns the reply to the last; a waiting send is capped at timeout_s", async (t) => {
  const hub = await startHub(t, { providers: { fake: { FAKE_ACP_HUB_SLEEP_MS: "2500" } }, setup: { advancedTools: true, backgroundJobsFollowUp: true } });
  await hub.call("agent_dispatch", { name: "srv", prompt: "serve TOOLRUNNING:npm run dev" });
  const t0 = Date.now();
  while (Date.now() - t0 < 10_000) {
    const s = await hub.call("agent_status", { agent_id: "srv" });
    if (s.turns === 2 && s.state === "running") break;
    await new Promise((r) => setTimeout(r, 50));
  }
  const one = await hub.call("agent_send", { agent_id: "srv", mode: "turn", message: "QUEUED-ONE" });
  const two = await hub.call("agent_send", { agent_id: "srv", mode: "turn", message: "QUEUED-TWO" });
  assert.deepEqual([one.outcome, two.outcome], ["queued", "queued"], JSON.stringify([one, two]));
  assert.deepEqual([one.queue_position, two.queue_position], [1, 2]);
  const status = await hub.call("agent_status", { agent_id: "srv" });
  assert.equal(status.queued_sends.length, 2);
  const w = await hub.call("agent_wait", { agent_id: "srv", timeout_s: 30 });
  assert.match(w.reply, /QUEUED-TWO/, JSON.stringify(w));
  assert.equal(w.turn_index, 3);
  assert.equal(w.queued_sends, undefined);
  assert.equal(w.undelivered_sends, undefined);
  const tr = await hub.call("agent_transcript", { agent_id: "srv", mode: "turns" });
  assert.deepEqual(tr.turns.map((x) => String(x.prompt).slice(0, 10)).slice(2), ["QUEUED-ONE", "QUEUED-TWO"]);

  // A waiting send whose own-turn wait runs past timeout_s: refused within about timeout_s, and not sent later.
  await hub.call("agent_send", { agent_id: "srv", mode: "turn", message: "again TOOLRUNNING:npm run dev" });
  const t1 = Date.now();
  while (Date.now() - t1 < 10_000) {
    const s = await hub.call("agent_status", { agent_id: "srv" });
    if (s.state === "running" && s.turns === 6) break;
    await new Promise((r) => setTimeout(r, 50));
  }
  const tStart = Date.now();
  const late = await hub.call("agent_send", { agent_id: "srv", mode: "turn", message: "TOO-SLOW", wait: true, timeout_s: 1 });
  const took = Date.now() - tStart;
  assert.ok(late.error || late._err, JSON.stringify(late));
  assert.ok(took < 2500, `blocked ${took} ms for timeout_s 1`);
  await hub.call("agent_wait", { agent_id: "srv", timeout_s: 20 });
  const tr2 = await hub.call("agent_transcript", { agent_id: "srv", mode: "turns" });
  assert.ok(!tr2.turns.some((x) => String(x.prompt).startsWith("TOO-SLOW")), "a send its caller was told failed is not sent later");
});

// ------------------------------------------------------------------ agy: confirm a text-only limit with `agy usage`

const USAGE = [
  "Model Group\tWindow\tRemaining\tResets",
  "Gemini Models\tFive Hour Limit Remaining\t0%\t2026-12-08T01:27:56Z",
  "Gemini Models\tWeekly Limit Remaining\t40%\t2026-12-12T00:00:00Z",
  "Claude Models\tFive Hour Limit Remaining\t75%\t2026-12-08T01:27:56Z",
].join("\n");

test("agy usage output: exhausted only for the agent's model group at 0% with a reset ahead", () => {
  const now = Date.parse("2026-12-07T21:00:00Z");
  assert.deepEqual(agyQuotaExhausted(USAGE, "gemini-4-argon-high", now).resetsAt, "2026-12-08T01:27:56.000Z");
  assert.equal(agyQuotaExhausted(USAGE, "gemini-4-argon-high", now).exhausted, true);
  assert.equal(agyQuotaExhausted(USAGE, "claude-sonnet-5-5", now).exhausted, false, "75% left");
  assert.equal(agyQuotaExhausted(USAGE, "gpt-oss-120b", now).exhausted, false, "no row for the group");
  assert.equal(agyQuotaExhausted(USAGE, undefined, now).exhausted, false, "model not known");
  assert.equal(agyQuotaExhausted(USAGE, "gemini-4-argon-high", Date.parse("2026-12-08T02:00:00Z")).exhausted, false, "reset already past");
  assert.equal(agyQuotaExhausted("Please sign in to view account usage.", "gemini-4-argon", now).exhausted, false);
});

test("confirmAgyRateLimit runs `agy usage` (a stubbed agy) and confirms only a real 0%", async () => {
  const future = new Date(Date.now() + 3600_000).toISOString();
  const launch = { command: process.execPath, args: [fakeAgy] };
  const zero = await confirmAgyRateLimit("gemini-4-argon", { launch, env: { FAKE_AGY_USAGE_TEXT: `Gemini Models\\tFive Hour Limit Remaining\\t0%\\t${future}` } });
  assert.equal(zero.confirmed, true, zero.detail);
  assert.equal(zero.resetsAt, new Date(Date.parse(future)).toISOString());
  const some = await confirmAgyRateLimit("gemini-4-argon", { launch, env: { FAKE_AGY_USAGE_TEXT: `Gemini Models\\tFive Hour Limit Remaining\\t12%\\t${future}` } });
  assert.equal(some.confirmed, false);
  const signedOut = await confirmAgyRateLimit("gemini-4-argon", { launch, env: {} });
  assert.equal(signedOut.confirmed, false);
  const hung = await confirmAgyRateLimit("gemini-4-argon", { launch, env: { FAKE_AGY_USAGE_MODE: "hang" }, usageTimeoutMs: 300 });
  assert.equal(hung.confirmed, false, "a check that does not answer confirms nothing");
});

test("a text-only limit confirmed by the provider check releases its claim; an unconfirmed one keeps it", async () => {
  for (const confirmed of [true, false]) {
    const resetsAt = new Date(Date.now() + 3600_000).toISOString();
    const { run, dir, done } = await started(
      { backgroundJobsFollowUp: false, confirmRateLimit: async () => ({ confirmed, ...(confirmed ? { resetsAt } : {}), detail: confirmed ? "agy usage shows 0% left" : "agy usage shows quota left" }) },
      { gate: true },
    );
    try {
      // The fake answers ERRCODE with that message and no data: a limit only the text reports, as agy's does.
      run.startTurn("go ERRCODE:-32603:You've hit your usage limit for Gemini Models");
      await run.wait(8000);
      assert.equal(run.state, "rate_limited");
      const claims = new ClaimStore(path.join(dir, "claims"));
      if (confirmed) {
        assert.equal(run.rateLimit.source, "provider_check");
        assert.equal(run.rateLimit.resetsAt, resetsAt);
        assert.equal(claims.read(run.sessionId), null, "released: the provider itself confirmed the limit");
      } else {
        assert.equal(run.rateLimit.source, "text");
        assert.equal(claims.read(run.sessionId)?.status, "unknown", "kept: only the text says so");
      }
    } finally {
      await done();
    }
  }
});
