// Two turn-end outcomes an orchestrator used to misread: a turn that ends while the agent's background work is still
// running (background_jobs_running, with an opt-in follow-up turn), and a turn a usage or rate limit stopped (the agent
// is kept rate_limited on the same session, its claim released, optionally retried after the reset).
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { AgentRun } from "../dist/agent-run.js";
import { ClaimStore, TurnGate } from "../dist/claims.js";
import { classifyProviderError, rateLimitResetAt, structuredRateLimit } from "../dist/provider-errors.js";
import { noticeTexts } from "../dist/session-daemon.js";
import { startHub } from "./fixtures/hub-client.mjs";

const fixture = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures", "fake-acp-agent.mjs");

async function started(extra = {}, { gate = false } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "turnend-"));
  const opts = {
    provider: "fake",
    providerConfig: { command: process.execPath, args: [fixture], env: { FAKE_ACP_STATE: path.join(dir, "state.json") }, label: "fake" },
    cwd: dir,
    permissionMode: "auto",
    maxEvents: 500,
    backgroundWake: false,
    ...extra,
  };
  const run = new AgentRun(opts);
  const claims = new ClaimStore(path.join(dir, "claims"));
  if (gate) run.gate = new TurnGate(claims, () => 0);
  const ends = [];
  run.onTurnEnd = (p) => ends.push(p);
  await run.start(opts);
  return {
    run,
    dir,
    ends,
    claims,
    done: async () => {
      await run.stop();
      try {
        fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
      } catch {
        // the adapter may still hold the directory for a moment
      }
    },
  };
}

const until = async (cond, ms = 8000) => {
  const t0 = Date.now();
  while (!(await cond())) {
    if (Date.now() - t0 > ms) throw new Error("timed out");
    await new Promise((r) => setTimeout(r, 25));
  }
};

const inSeconds = (s) => Math.floor(Date.now() / 1000) + s;

// ------------------------------------------------------------------ provider-errors

test("structured adapter data is read as a rate limit before the text", () => {
  assert.equal(structuredRateLimit({ errorKind: "rate_limit", rateLimit: { resetsAt: 1 } }), true, "claude-agent-acp");
  assert.equal(structuredRateLimit({ codexErrorInfo: "usageLimitExceeded" }), true, "codex-acp, capped account");
  assert.equal(structuredRateLimit({ codexErrorInfo: "rateLimitExceeded" }), true);
  assert.equal(structuredRateLimit({ codexErrorInfo: { responseStreamDisconnected: { httpStatusCode: 429 } } }), true);
  assert.equal(structuredRateLimit({ codexErrorInfo: { responseStreamDisconnected: { httpStatusCode: 500 } } }), false);
  assert.equal(structuredRateLimit({ errorKind: "authentication_failed" }), false);
  assert.equal(structuredRateLimit(undefined), false);
  // The Claude adapter's message for a limited turn can be a bare "Internal error": only the data says what it was.
  assert.equal(classifyProviderError("Internal error", { errorKind: "rate_limit" }), "rate_limited");
  assert.equal(classifyProviderError("Internal error", { errorKind: "server_error" }), "turn_failed");
  assert.equal(
    rateLimitResetAt("Internal error", { message: "You've hit your usage limit. Try again in 10 minutes.", codexErrorInfo: "usageLimitExceeded" }, 0 + Date.parse("2026-12-07T10:00:00Z")),
    "2026-12-07T10:10:00.000Z",
    "codex-acp's readable text is in data.message",
  );
});

test("the reset time is read from structured data, then from the text, and never guessed from a bare clock time", () => {
  const now = Date.parse("2026-12-07T10:00:00Z");
  const epoch = now / 1000 + 3600;
  assert.equal(rateLimitResetAt("Internal error", { errorKind: "rate_limit", rateLimit: { resetsAt: epoch } }, now), "2026-12-07T11:00:00.000Z");
  assert.equal(rateLimitResetAt("x", { resets_in_seconds: 90 }, now), "2026-12-07T10:01:30.000Z");
  assert.equal(rateLimitResetAt("x", { nested: { resets_at: "2026-12-07T12:00:00Z" } }, now), "2026-12-07T12:00:00.000Z");
  assert.equal(rateLimitResetAt(`Claude AI usage limit reached|${epoch}`, undefined, now), "2026-12-07T11:00:00.000Z");
  assert.equal(rateLimitResetAt("You've hit your usage limit. Try again in 2 hours 5 minutes.", undefined, now), "2026-12-07T12:05:00.000Z");
  assert.equal(rateLimitResetAt("limit hit, resets in 3h 20m", undefined, now), "2026-12-07T13:20:00.000Z");
  // Codex writes a clock time with no zone, in the machine's own zone: the next 5:05 PM there.
  const local505 = new Date(now);
  local505.setHours(17, 5, 0, 0);
  if (local505.getTime() < now - 60_000) local505.setDate(local505.getDate() + 1);
  assert.equal(rateLimitResetAt("You've hit your usage limit. Try again at 5:05 PM.", undefined, now), local505.toISOString(), "this machine's zone");
  assert.equal(rateLimitResetAt("x", { errorKind: "rate_limit" }, now), undefined, "Claude with no rate_limit_event");
  assert.equal(rateLimitResetAt("x", { resetsAt: now / 1000 - 86_400 }, now), undefined, "a reset in the past is a misread");
});

// ------------------------------------------------------------------ background jobs

test("a turn that ends with a background task still running carries background_jobs_running, with the wake off", async () => {
  const { run, ends, done } = await started();
  try {
    run.startTurn("build it BGTASK:60000:the long build");
    await until(() => ends.length === 1);
    const turn = ends[0].turn;
    assert.equal(turn.error, undefined);
    assert.equal(turn.backgroundJobs?.length, 1);
    assert.deepEqual(
      { label: turn.backgroundJobs[0].label, type: turn.backgroundJobs[0].type, source: turn.backgroundJobs[0].source },
      { label: "the long build", type: "shell", source: "async_task" },
    );
    assert.ok(run.events.some((e) => e.kind === "background_jobs_running"));
    assert.equal(run.state, "idle", "only a warning: the agent is idle as before");
  } finally {
    await done();
  }
});

test("a task that finished before the turn ended, and a turn with none, carry no warning", async () => {
  const { run, ends, done } = await started();
  try {
    run.startTurn("plain");
    await until(() => ends.length === 1);
    assert.equal(ends[0].turn.backgroundJobs, undefined);
    run.startTurn("quick BGTASK:10:a quick task");
    await until(() => ends.length === 2);
    assert.equal(ends[1].turn.backgroundJobs?.length, 1, "still running when the reply came");
    await new Promise((r) => setTimeout(r, 200));
    run.startTurn("next");
    await until(() => ends.length === 3);
    assert.equal(ends[2].turn.backgroundJobs, undefined, "it finished since, so the next turn is clean");
  } finally {
    await done();
  }
});

test("a tool call the adapter never reported finished is reported as left running (any vendor)", async () => {
  const { run, ends, done } = await started();
  try {
    run.startTurn("start a server TOOLRUNNING:npm run dev");
    await until(() => ends.length === 1);
    assert.deepEqual(ends[0].turn.backgroundJobs, [{ id: "call_bg1", label: "npm run dev", type: "execute", source: "tool_call" }]);
  } finally {
    await done();
  }
});

test("backgroundJobsFollowUp sends one follow-up turn, and the orchestrator hears only its end", async () => {
  const { run, ends, done } = await started({ backgroundJobsFollowUp: true });
  try {
    run.startTurn("start a server TOOLRUNNING:npm run dev");
    const waited = await run.wait(8000);
    assert.equal(ends.length, 1, "the first turn's end was absorbed by the follow-up");
    assert.equal(waited.turn.index, 1);
    assert.equal(waited.turn.followUpOf, 0);
    assert.match(waited.turn.prompt, /still running:\n- execute "npm run dev"/);
    assert.match(waited.turn.prompt, /wait for this work in the foreground/);
    assert.equal(waited.turn.backgroundJobs, undefined, "the follow-up itself left nothing running");
    assert.ok(run.events.some((e) => e.kind === "background_follow_up"));
  } finally {
    await done();
  }
});

test("the follow-up is sent once: a follow-up that again leaves work running is reported with the warning", async () => {
  const { run, ends, done } = await started({ backgroundJobsFollowUp: true });
  try {
    // REPLIES is irrelevant here; BGTASK on the first turn leaves a task running for both turns.
    run.startTurn("build BGTASK:60000:the long build");
    await until(() => ends.length === 1);
    assert.equal(run.turns.length, 2, "one follow-up");
    assert.equal(ends[0].turn.followUpOf, 0);
    assert.equal(ends[0].turn.backgroundJobs?.length, 1, "still running after the follow-up: warned, not followed up again");
  } finally {
    await done();
  }
});

// ------------------------------------------------------------------ rate limits

test("a limited turn leaves the agent rate_limited with its reset time, releases its claim, and the next send continues", async () => {
  const { run, ends, claims, done } = await started({}, { gate: true });
  try {
    const resets = inSeconds(3600);
    run.startTurn(`work RATELIMIT:${resets}`);
    await until(() => ends.length === 1);
    assert.equal(run.state, "rate_limited");
    assert.equal(ends[0].state, "rate_limited");
    assert.equal(run.rateLimit.resetsAt, new Date(resets * 1000).toISOString());
    assert.equal(run.rateLimit.source, "structured");
    assert.match(ends[0].turn.error, /usage or rate limit/);
    assert.match(ends[0].turn.error, /resets at/);
    assert.equal(claims.read(run.sessionId), null, "no pending claim is left to block the next turn");
    assert.equal(run.health().rateLimit.resetsAt, run.rateLimit.resetsAt);

    const session = run.sessionId;
    run.startTurn("carry on");
    await until(() => ends.length === 2);
    assert.equal(run.sessionId, session, "the same session");
    assert.equal(run.state, "idle");
    assert.equal(run.rateLimit, undefined, "a turn that succeeds clears the hold");
    assert.equal(run.health().rateLimit, undefined);
  } finally {
    await done();
  }
});

test("a Codex-shaped limit is read the same way, with the reset taken from its text", async () => {
  const { run, ends, done } = await started({}, { gate: true });
  try {
    run.startTurn("work CODEXLIMIT:");
    await until(() => ends.length === 1);
    assert.equal(run.state, "rate_limited");
    assert.equal(run.rateLimit.source, "structured");
    const ms = Date.parse(run.rateLimit.resetsAt) - Date.now();
    assert.ok(ms > 2 * 3600_000 && ms < 2 * 3600_000 + 6 * 60_000, `about 2 h 5 min out, got ${ms} ms`);
    assert.match(run.rateLimit.message, /^Internal error: You've hit your usage limit/, "Codex's own words, not only its generic message");
  } finally {
    await done();
  }
});

test("rateLimitRetry sends one continuation turn on the same session after the reset", async () => {
  const { run, ends, done } = await started({ rateLimitRetry: { graceMs: 50, maxAttempts: 2, fallbackMs: 300 } }, { gate: true });
  try {
    run.startTurn(`work RATELIMIT:${inSeconds(3)}`);
    await until(() => ends.length === 1);
    assert.equal(run.state, "rate_limited");
    assert.ok(run.rateLimit.retryAt, "the retry is scheduled and shown");
    await until(() => ends.length === 2, 6000);
    assert.match(run.turns[1].prompt, /stopped by a usage or rate limit of provider "fake"/);
    assert.equal(run.state, "idle", "the continuation ran on the same session");
    assert.ok(run.events.some((e) => e.kind === "rate_limit_retry"));
  } finally {
    await done();
  }
});

test("rateLimitRetry gives up after maxAttempts retries in a row are limited too", async () => {
  // Every prompt of this session is limited: REPLIES cannot help, so the fake is told by the prompt history instead.
  const { run, ends, done } = await started({ rateLimitRetry: { graceMs: 10, maxAttempts: 2, fallbackMs: 100 } }, { gate: true });
  try {
    const realStart = run.startTurn.bind(run);
    // The hub's retry prompt carries no RATELIMIT marker; append one so each retry is limited again.
    run.startTurn = (text, ...rest) => realStart(text.includes("[agent-hub]") ? `${text} RATELIMIT:none` : text, ...rest);
    run.startTurn("work RATELIMIT:none");
    await until(() => ends.length === 3, 6000);
    await new Promise((r) => setTimeout(r, 400));
    assert.equal(ends.length, 3, "the first turn and two retries, then no more");
    assert.equal(run.state, "rate_limited");
    assert.ok(run.events.some((e) => e.kind === "rate_limit_retry_capped"));
  } finally {
    await done();
  }
});

test("Claude's clock-time resets are read, in the zone it names when the runtime knows it", () => {
  const now = Date.parse("2026-12-07T10:00:00Z"); // 05:00 in New York, 10:00 in London, 19:00 in Tokyo
  assert.equal(rateLimitResetAt("You've hit your limit · resets 5pm (America/New_York)", undefined, now), "2026-12-07T22:00:00.000Z");
  assert.equal(rateLimitResetAt("You've hit your limit · resets 5:30pm (Europe/London)", undefined, now), "2026-12-07T17:30:00.000Z");
  assert.equal(rateLimitResetAt("You've hit your limit · resets 7am (Asia/Tokyo)", undefined, now), "2026-12-07T22:00:00.000Z", "7am has passed in Tokyo: tomorrow's");
  assert.equal(rateLimitResetAt("You've hit your weekly limit · resets Dec 9, 5pm (America/Los_Angeles)", undefined, now), "2026-12-10T01:00:00.000Z");
  assert.equal(rateLimitResetAt("Claude usage limit reached. Your limit will reset at 5pm (America/New_York).", undefined, now), "2026-12-07T22:00:00.000Z");
  assert.equal(rateLimitResetAt("spend limit reached · resets Dec 9 · request an increase", undefined, now), new Date(2026, 11, 9).toISOString(), "a date alone is that day's start, here");
  const local = new Date(now);
  local.setHours(17, 0, 0, 0);
  if (local.getTime() < now - 60_000) local.setDate(local.getDate() + 1);
  assert.equal(rateLimitResetAt("You've hit your limit · resets 5pm (Pacific Time)", undefined, now), local.toISOString(), "a zone label the runtime does not know: this machine's zone");
  assert.equal(rateLimitResetAt("You've hit your limit · resets soon", undefined, now), undefined);
  assert.equal(rateLimitResetAt("You've hit your limit · resets 25pm (UTC)", undefined, now), undefined, "not a time");
});

test("a late progress update for a finished task does not bring it back as running", async () => {
  const { BackgroundTasks } = await import("../dist/background-wake.js");
  const tasks = new BackgroundTasks();
  tasks.apply({ kind: "spawned", id: "t1", description: "build", taskType: "shell" }, false);
  tasks.apply({ kind: "state", id: "t1", state: "completed" }, false);
  tasks.apply({ kind: "state", id: "t1", state: "running" }, false);
  assert.deepEqual(tasks.runningTasks(), [], "t1 stopped and stays stopped");
  tasks.apply({ kind: "state", id: "t2", state: "running" }, false);
  assert.deepEqual(tasks.runningTasks().map((t) => t.id), ["t2"], "a task first seen through progress is still tracked");
});

test("the follow-up counts toward the wake cap: follow-up plus wake on a CHAIN agent stops (review of PR #11, finding 1)", async () => {
  // The reviewer's reproduction: every hub wake starts another background task. It ran 60 turns in 12 s before the fix.
  const { run, done } = await started({ backgroundWake: { graceMs: 50, maxChain: 3, retryMs: 200 }, backgroundJobsFollowUp: true });
  try {
    run.startTurn("go BGTASK:300:job CHAIN");
    await new Promise((r) => setTimeout(r, 5000));
    const settled = run.turns.length;
    await new Promise((r) => setTimeout(r, 1500));
    assert.equal(run.turns.length, settled, "no more turns: the chain stopped");
    assert.ok(settled <= 5, `at most the orchestrator's turn and the cap's worth after it, got ${settled}`);
    const kinds = run.events.map((e) => e.kind);
    assert.ok(kinds.includes("background_follow_up"));
    assert.ok(kinds.includes("background_wake_capped") || kinds.includes("background_follow_up_capped"), kinds.join(","));
  } finally {
    await done();
  }
});

test("a follow-up is refused at the cap with its own event, and an orchestrator's turn resets the chain", async () => {
  const { run, ends, done } = await started({ backgroundWake: { graceMs: 50, maxChain: 2, retryMs: 200 }, backgroundJobsFollowUp: true });
  try {
    run.startTurn("go BGTASK:300:job CHAIN");
    await until(() => run.events.some((e) => e.kind === "background_follow_up_capped"), 8000);
    await new Promise((r) => setTimeout(r, 800));
    const before = run.turns.length;
    run.startTurn("plain, from the orchestrator");
    await until(() => run.turns.length === before + 1 && run.settled);
    assert.ok(ends.at(-1).turn.prompt.startsWith("plain"), "the orchestrator still reaches it");
  } finally {
    await done();
  }
});

test("an orchestrator's turn goes in after the agent's own turn instead of being refused as busy (finding 2)", async () => {
  const dir0 = fs.mkdtempSync(path.join(os.tmpdir(), "turnend-"));
  const { run, done } = await started({
    backgroundJobsFollowUp: true,
    providerConfig: { command: process.execPath, args: [fixture], env: { FAKE_ACP_STATE: path.join(dir0, "s.json"), FAKE_ACP_HUB_SLEEP_MS: "900" }, label: "fake" },
  });
  try {
    run.startTurn("serve TOOLRUNNING:npm run dev");
    await until(() => run.ownTurnInFlight !== undefined);
    const own = run.ownTurnInFlight;
    assert.equal(own.followUpOf, 0, "the hub's follow-up is running");
    assert.throws(() => run.startTurn("mine"), /busy/, "a plain start is still refused");
    const { turn, waitedFor } = await run.startTurnAfterOwnTurns("mine", 8000);
    assert.deepEqual(waitedFor, [own.index]);
    assert.equal(turn.prompt, "mine");
    assert.equal(turn.index, own.index + 1);
    await run.wait(8000);

    // Queued without waiting: recorded in the transcript once it starts.
    run.startTurn("again TOOLRUNNING:npm run dev");
    await until(() => run.ownTurnInFlight !== undefined);
    run.queueTurnAfterOwnTurns("queued one", 8000);
    await until(() => run.events.some((e) => e.kind === "queued_send_started"));
    assert.equal(run.turns.at(-1).prompt, "queued one");
    await run.wait(8000);

    // An orchestrator's own turn in flight is not waited for: still busy.
    run.startTurn("slow SLEEP:800");
    assert.equal(run.ownTurnInFlight, undefined);
    await assert.rejects(run.startTurnAfterOwnTurns("too soon", 8000), /busy/);
  } finally {
    await done();
    fs.rmSync(dir0, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test("a message to a rate_limited agent before the reset keeps the retry count; after the reset it starts over (finding 3)", async () => {
  const { run, ends, done } = await started({ rateLimitRetry: { graceMs: 60_000, maxAttempts: 2, fallbackMs: 60_000 } }, { gate: true });
  try {
    run.startTurn(`work RATELIMIT:${inSeconds(3600)}`);
    await until(() => ends.length === 1);
    run.rateLimit.retries = 2; // as if two automatic retries had already been limited
    run.startTurn(`a peer's message RATELIMIT:${inSeconds(3600)}`);
    await until(() => ends.length === 2);
    assert.equal(run.state, "rate_limited");
    assert.equal(run.rateLimit.retries, 2, "not reset by a message before the reset");
    assert.ok(run.events.some((e) => e.kind === "rate_limit_retry_capped"), "so the cap still holds");

    // Once the reset time has passed, an orchestrator's message is a fresh start.
    run.rateLimit.resetsAt = new Date(Date.now() - 1000).toISOString();
    run.startTurn("after the reset RATELIMIT:none");
    await until(() => ends.length === 3);
    assert.equal(run.rateLimit.retries, 0);
  } finally {
    await done();
  }
});

test("through the hub: agent_send during the hub's own turn is queued or sent after it, never refused as busy", async (t) => {
  const hub = await startHub(t, { providers: { fake: { FAKE_ACP_HUB_SLEEP_MS: "1500" } }, setup: { advancedTools: true, backgroundJobsFollowUp: true } });
  await hub.call("agent_dispatch", { name: "srv", prompt: "serve TOOLRUNNING:npm run dev" });
  const t0 = Date.now();
  while (Date.now() - t0 < 10_000) {
    const s = await hub.call("agent_status", { agent_id: "srv" });
    if (s.turns === 2 && s.state === "running") break;
    await new Promise((r) => setTimeout(r, 50));
  }
  const queued = await hub.call("agent_send", { agent_id: "srv", mode: "turn", message: "queued message" });
  assert.equal(queued.outcome, "queued", JSON.stringify(queued));
  assert.equal(queued.queued_behind_turn, 1);
  const w = await hub.call("agent_wait", { agent_id: "srv", timeout_s: 20 });
  const tr = await hub.call("agent_transcript", { agent_id: "srv", mode: "turns" });
  assert.ok(tr.turns.some((x) => String(x.prompt).startsWith("queued message")), JSON.stringify(tr.turns.map((x) => x.prompt)));
  assert.ok(!w.error, JSON.stringify(w));

  // The queued message is an orchestrator's turn: let it end before the next round.
  const t2 = Date.now();
  while (Date.now() - t2 < 10_000 && (await hub.call("agent_status", { agent_id: "srv" })).state !== "idle") await new Promise((r) => setTimeout(r, 50));
  const again = await hub.call("agent_send", { agent_id: "srv", mode: "turn", message: "again TOOLRUNNING:npm run dev" });
  assert.ok(!again.error && !again._err, JSON.stringify(again));
  const t1 = Date.now();
  let seen;
  while (Date.now() - t1 < 10_000) {
    seen = await hub.call("agent_status", { agent_id: "srv" });
    if (seen.state === "running" && seen.turns >= 5) break;
    await new Promise((r) => setTimeout(r, 50));
  }
  const after = await hub.call("agent_send", { agent_id: "srv", mode: "turn", message: "sent after", wait: true, timeout_s: 20 });
  const turns = (await hub.call("agent_transcript", { agent_id: "srv", mode: "turns" })).turns.map((x) => String(x.prompt).slice(0, 40));
  assert.equal(after.outcome, "startedAfterAgentTurn", JSON.stringify({ seen: seen?.turns, state: seen?.state, turns }));
  assert.ok(after.waited_for_turns.length >= 1);
  assert.match(after.reply, /sent after/);
});

test("a turn an orchestrator sends cancels the scheduled retry", async () => {
  const { run, ends, done } = await started({ rateLimitRetry: { graceMs: 0, fallbackMs: 400 } }, { gate: true });
  try {
    run.startTurn("work RATELIMIT:none");
    await until(() => ends.length === 1);
    assert.ok(run.rateLimit.retryAt);
    run.startTurn("my own follow-up");
    await until(() => ends.length === 2);
    await new Promise((r) => setTimeout(r, 700));
    assert.equal(ends.length, 2, "no retry turn after the orchestrator's");
  } finally {
    await done();
  }
});

// ------------------------------------------------------------------ notices

test("the daemon's notices say background_jobs_running and the rate limit with its reset", () => {
  const bg = noticeTexts("w (fake/main)", { warning: "background_jobs_running", background_jobs: ['shell "the build" (async_task)'] });
  assert.match(bg.turn_end, /finished a turn\. Warning \(background_jobs_running\).*"the build"/);
  assert.match(bg.completed, /background_jobs_running/);
  const rl = noticeTexts("w (fake/main)", { error: "limited", rate_limited: { resets_at: "2026-12-07T11:00:00.000Z", retry_at: "2026-12-07T11:01:00.000Z" } });
  assert.match(rl.failed, /stopped by a usage or rate limit that resets at 2026-12-07T11:00:00.000Z/);
  assert.match(rl.failed, /no pending claim/);
  assert.match(rl.failed, /retry it by itself at 2026-12-07T11:01:00.000Z/);
  assert.equal(noticeTexts("w", { error: "boom" }).failed, "Agent w failed: boom.");
});

// ------------------------------------------------------------------ through the hub

test("through the hub: agent_wait shows background_jobs_running, and agent_status the rate limit without a pending claim", async (t) => {
  const hub = await startHub(t);
  const a = await hub.call("agent_dispatch", { name: "bg", prompt: "start TOOLRUNNING:npm run dev", wait: true });
  assert.equal(a.warning, "background_jobs_running", JSON.stringify(a));
  assert.equal(a.background_jobs[0].label, "npm run dev");
  const status = await hub.call("agent_status", { agent_id: "bg" });
  assert.equal(status.last_turn.warning, "background_jobs_running");

  const resets = inSeconds(7200);
  const b = await hub.call("agent_dispatch", { name: "capped", prompt: `go RATELIMIT:${resets}`, wait: true });
  assert.equal(b.state, "rate_limited", JSON.stringify(b));
  assert.equal(b.rate_limited.resets_at, new Date(resets * 1000).toISOString());
  const s = await hub.call("agent_status", { agent_id: "capped" });
  assert.equal(s.state, "rate_limited");
  assert.equal(s.pending_claim, undefined, "no claim left to release by hand");
  const resumed = await hub.call("agent_resume", { agent: "capped" });
  assert.match(resumed.note, /held by a usage limit/);
  const record = JSON.parse(fs.readFileSync(path.join(hub.dir, "runs", "agents.json"), "utf8")).agents.find((r) => r.name === "capped");
  assert.equal(record.rate_limited.resets_at, new Date(resets * 1000).toISOString(), "the agent row keeps the reset time");

  const sent = await hub.call("agent_send", { agent_id: "capped", message: "continue", wait: true });
  assert.ok(!sent.error, JSON.stringify(sent));
  assert.equal(sent.state, "idle");
  assert.equal(sent.session_id, s.session_id, "the same provider session");
  const after = JSON.parse(fs.readFileSync(path.join(hub.dir, "runs", "agents.json"), "utf8")).agents.find((r) => r.name === "capped");
  assert.equal(after.rate_limited, undefined, "cleared from the agent row once it ran again");
});

test("through the hub: a rate_limited agent left by a hub that exited resumes on the same session by name", async (t) => {
  const first = await startHub(t);
  const d = await first.call("agent_dispatch", { name: "later", prompt: "go RATELIMIT:none", wait: true });
  assert.equal(d.state, "rate_limited");
  await first.close();

  const second = await startHub(t, { dir: first.dir });
  const listed = await second.call("agent_status", {});
  const row = listed.resumable.find((r) => r.name === "later");
  assert.ok(row?.rate_limited, JSON.stringify(listed.resumable));
  const sent = await second.call("agent_send", { agent_id: "later", message: "continue", wait: true });
  assert.ok(!sent.error, JSON.stringify(sent));
  assert.equal(sent.agent_id, d.agent_id, "the same agent");
  const st = await second.call("agent_status", { agent_id: "later" });
  assert.equal(st.session_id, d.session_id, "the same provider session");
  assert.equal(st.state, "idle");
});
