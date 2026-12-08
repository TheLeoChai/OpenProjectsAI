// An agent that ends its turn awaiting its own background task is woken when the task finishes
// (docs/design/comms-contract.md, WP3; the case in the audit notes of 3 Dec 2026). The adapter
// reports the task as async_task_* updates and does not start a turn itself; the hub re-prompts.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { AgentRun } from "../dist/agent-run.js";
import { tapAsyncTaskUpdates, BackgroundTasks, asyncTaskSignal, signalOfUpdate } from "../dist/background-wake.js";

const fixture = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures", "fake-acp-agent.mjs");

function options(dir, extra = {}) {
  return {
    provider: "fake",
    providerConfig: { command: process.execPath, args: [fixture], env: { FAKE_ACP_STATE: path.join(dir, "state.json") }, label: "fake" },
    cwd: dir,
    permissionMode: "auto",
    maxEvents: 500,
    ...extra,
  };
}

async function started(extra) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bgwake-"));
  const opts = options(dir, extra);
  const run = new AgentRun(opts);
  const ends = [];
  run.onTurnEnd = (p) => ends.push(p);
  await run.start(opts);
  return { run, dir, ends, done: async () => { await run.stop(); try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); } catch { /* the adapter may still hold the directory for a moment */ } } };
}

const until = async (cond, ms = 8000) => {
  const t0 = Date.now();
  while (!cond()) {
    if (Date.now() - t0 > ms) throw new Error("timed out");
    await new Promise((r) => setTimeout(r, 25));
  }
};

test("a background task that finishes while the agent is idle starts a new turn with its result", async () => {
  const { run, ends, done } = await started({ backgroundWake: { graceMs: 50 } });
  try {
    run.startTurn("start the build BGTASK:300:the build");
    await until(() => ends.length === 1);
    assert.equal(run.state, "idle", "the first turn ended and the agent is waiting on its task");

    await until(() => ends.length === 2);
    const wake = run.turns[1];
    assert.match(wake.prompt, /background task of yours finished while you were idle/);
    assert.match(wake.prompt, /"the build" completed/);
    assert.match(wake.prompt, /output: \/tmp\/task_\w+\.output/);
    assert.ok(run.events.some((e) => e.kind === "background_task_started"));
    assert.ok(run.events.some((e) => e.kind === "background_task_finished"));
    assert.ok(run.events.some((e) => e.kind === "background_wake"));
    assert.equal(ends[1].turn.index, 1, "the wake is a turn of its own, so the orchestrator's turn-end wake fires for it");
  } finally {
    await done();
  }
});

test("a turn the adapter starts itself is recorded as a turn, and the hub does not prompt on top of it", async () => {
  const { run, dir, ends, done } = await started({ backgroundWake: { graceMs: 200 } });
  try {
    run.startTurn("start the build BGTASK:200:the build AUTONOMOUS:the build passed");
    await until(() => ends.length === 2);
    const own = run.turns[1];
    assert.equal(own.selfStarted, true);
    assert.equal(own.text, "the build passed", "what the agent said in its own turn is that turn's text");
    assert.equal(own.stopReason, "end_turn");
    assert.match(own.prompt, /started by the agent itself.*the build/);
    assert.equal(run.state, "idle");
    await new Promise((r) => setTimeout(r, 500)); // past the grace period
    assert.equal(run.turns.length, 2, "no second wake on top of the turn the agent started");
    const prompts = fs.readFileSync(path.join(dir, "state.json.prompts"), "utf8").trim().split(/\r?\n/);
    assert.equal(prompts.length, 1, "the adapter received only the original prompt");
  } finally {
    await done();
  }
});

test("no wake when the switch is off, though the tasks are still tracked for background_jobs_running", async () => {
  const { run, ends, done } = await started({ backgroundWake: false });
  try {
    run.startTurn("start the build BGTASK:100:the build");
    await until(() => ends.length === 1);
    await new Promise((r) => setTimeout(r, 600));
    assert.equal(ends.length, 1, "no wake turn");
    assert.equal(run.turns.length, 1);
    // The capability is advertised to every adapter now, so the task is seen and the turn is marked.
    assert.ok(run.events.some((e) => e.kind === "background_task_started"));
    assert.equal(ends[0].turn.backgroundJobs?.[0]?.label, "the build");
    assert.ok(!run.events.some((e) => e.kind === "background_wake"));
  } finally {
    await done();
  }
});

test("a task that stops while a turn is running is the model's to handle, not a wake", async () => {
  const { run, ends, done } = await started({ backgroundWake: { graceMs: 50 } });
  try {
    run.startTurn("one BGTASK:500:slow task");
    await until(() => ends.length === 1);
    run.startTurn("two SLEEP:1500"); // the task finishes at ~500 ms, while this turn is running
    await until(() => ends.length === 2);
    await new Promise((r) => setTimeout(r, 400));
    assert.equal(run.turns.length, 2, "no wake turn: the adapter tells the model inside the running turn");
    assert.ok(run.events.some((e) => e.kind === "background_task_finished"));
    assert.ok(!run.events.some((e) => e.kind === "background_wake"));
  } finally {
    await done();
  }
});

test("BackgroundTasks queues only results that arrive while idle and says what is still running", () => {
  const t = new BackgroundTasks();
  t.apply({ kind: "spawned", id: "a", description: "unit tests" }, true);
  t.apply({ kind: "spawned", id: "b", description: "lint" }, true);
  const mid = t.apply({ kind: "state", id: "b", state: "completed" }, false);
  assert.equal(mid.label, "lint");
  assert.equal(t.hasPending(), false, "finished mid-turn: the model was told inside the turn");
  t.apply({ kind: "state", id: "a", state: "failed", summary: "2 failed" }, true);
  const wake = t.takePrompt();
  assert.match(wake.text, /"unit tests" failed: 2 failed/);
  assert.equal(t.takePrompt(), null, "taking the prompt clears the queue");
  t.restore(wake.done);
  assert.ok(t.hasPending());
});

test("the tap rewrites async_task_* lines in place, even split across chunks, and forwards the rest unchanged", async () => {
  const lines = [
    JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "s", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "hi async_task_ in prose" } } } }),
    JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "s", update: { sessionUpdate: "async_task_spawned", asyncTaskId: "t1", description: "d" } } }),
    JSON.stringify({ jsonrpc: "2.0", id: 4, result: { stopReason: "end_turn" } }),
    JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "s", update: { sessionUpdate: "async_task_state_update", asyncTaskId: "t1", state: "completed" } } }),
  ];
  const bytes = new TextEncoder().encode(lines.join("\n") + "\n");
  const source = new ReadableStream({
    start(c) {
      for (let i = 0; i < bytes.length; i += 17) c.enqueue(bytes.slice(i, i + 17)); // cuts lines and characters anywhere
      c.close();
    },
  });
  const out = (await new Response(tapAsyncTaskUpdates(source)).text()).trim().split(/\r?\n/);
  assert.equal(out.length, 4, "one line out for every line in, in the same order");
  assert.equal(out[0], lines[0], "an ordinary update that merely mentions async_task_ is untouched");
  assert.equal(out[2], lines[2]);
  const rewritten = [out[1], out[3]].map((l) => JSON.parse(l).params.update);
  assert.deepEqual(rewritten.map((u) => u.sessionUpdate), ["session_info_update", "session_info_update"], "a kind the SDK accepts");
  assert.deepEqual(rewritten.map((u) => [signalOfUpdate(u).kind, signalOfUpdate(u).id]), [["spawned", "t1"], ["state", "t1"]]);
  assert.equal(asyncTaskSignal({ sessionUpdate: "agent_message_chunk" }), null);
});

test("a terminal state published again, or a stop after a completion, is the same task: one wake", async () => {
  const { run, ends, done } = await started({ backgroundWake: { graceMs: 50 } });
  try {
    run.startTurn("start the build REPEAT BGTASK:200:the build");
    await until(() => ends.length === 2);
    await new Promise((r) => setTimeout(r, 700)); // past the grace period and every republished state
    assert.equal(run.turns.length, 2, "one wake, not three");
    assert.match(run.turns[1].prompt, /"the build" completed/, "named by what it is, not by its bare id");
    assert.equal(run.events.filter((e) => e.kind === "background_wake").length, 1);
  } finally {
    await done();
  }
});

test("BackgroundTasks: a repeated or corrected terminal state is ignored once the task has been reported", () => {
  const t = new BackgroundTasks();
  t.apply({ kind: "spawned", id: "a", description: "build" }, true);
  assert.ok(t.apply({ kind: "state", id: "a", state: "completed" }, true));
  assert.equal(t.apply({ kind: "state", id: "a", state: "completed" }, true), null);
  assert.equal(t.apply({ kind: "state", id: "a", state: "stopped" }, true), null);
  assert.equal(t.takePrompt().done.length, 1);
  // Reported inside a turn, repeated while idle: still not a wake.
  t.apply({ kind: "spawned", id: "b", description: "lint" }, true);
  t.apply({ kind: "state", id: "b", state: "completed" }, false);
  assert.equal(t.apply({ kind: "state", id: "b", state: "completed" }, true), null);
  assert.equal(t.hasPending(), false);
});

test("wake turns in a row are capped, and a turn from an orchestrator starts the count again", async () => {
  const { run, dir, ends, done } = await started({ backgroundWake: { graceMs: 30, maxChain: 2 } });
  try {
    // Every wake prompt makes this agent start another background task, as an agent that always has more work does.
    run.startTurn("go CHAIN BGTASK:100:more work");
    await until(() => run.events.some((e) => e.kind === "background_wake_capped"));
    await new Promise((r) => setTimeout(r, 400));
    assert.equal(run.turns.length, 3, "the original turn and two wakes, then it stops prompting");
    assert.equal(run.events.filter((e) => e.kind === "background_wake").length, 2);

    run.startTurn("an orchestrator turn BGTASK:100:poke");
    await until(() => run.events.filter((e) => e.kind === "background_wake_capped").length === 2, 15000);
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(run.turns.length, 6, "the orchestrator's turn plus two wakes more");
    const prompts = fs.readFileSync(path.join(dir, "state.json.prompts"), "utf8").trim().split(/\r?\n/);
    assert.equal(prompts.length, 6);
    void ends;
  } finally {
    await done();
  }
});

test("a wake the hub could not send is tried again later, then given up on, not left to wait for a turn end that may never come", async () => {
  const { run, ends, done } = await started({ backgroundWake: { graceMs: 30, retryMs: 80 } });
  try {
    run.startTurn("first BGTASK:300:slow job");
    await until(() => ends.length === 1);
    let failures = 1;
    run.gate = {
      acquire: () => {
        if (failures-- > 0) throw new Error("claim held by another hub");
        return run.totalTurns;
      },
      settle: () => undefined,
    };
    await until(() => ends.length === 2, 8000);
    assert.ok(run.events.some((e) => e.kind === "background_wake_failed" && /claim held by another hub; trying again/.test(e.text)));
    assert.match(run.turns[1].prompt, /"slow job" completed/, "the result survived the failed attempt");

  } finally {
    await done();
  }
});

test("a monitor that stops is woken for like any task, and named as a monitor", async () => {
  const { run, ends, done } = await started({ backgroundWake: { graceMs: 50 } });
  try {
    run.startTurn("watch MONITOR BGTASK:150:the build log");
    await until(() => ends.length === 2);
    assert.match(run.turns[1].prompt, /monitor "the build log" completed/);
  } finally {
    await done();
  }
});

test("a wake that can never be sent is given up on after three tries, and the event says so", async () => {
  const { run, ends, done } = await started({ backgroundWake: { graceMs: 20, retryMs: 20 } });
  try {
    run.startTurn("first BGTASK:300:doomed job");
    await until(() => ends.length === 1);
    run.gate = { acquire: () => { throw new Error("always held"); }, settle: () => undefined };
    await until(() => run.events.some((e) => e.kind === "background_wake_failed" && /gave up after 3 tries/.test(e.text)), 8000);
    assert.equal(run.events.filter((e) => e.kind === "background_wake_failed").length, 4, "three retries announced, then the give-up");
    assert.equal(run.turns.length, 1);
  } finally {
    await done();
  }
});
