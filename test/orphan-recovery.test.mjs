// example-210 and example-211: what happens to adapters nobody got the chance to stop.
//
// example-210 is the hub being killed outright, so no shutdown code runs at all. Each test here
// really does hard-kill a real hub process and then starts another one on the same state
// directory, because the whole difficulty is telling a dead hub's adapter apart from a live
// sibling hub's and from a stranger that has since reused the pid.
//
// example-211 is an adapter exiting of its own accord while the hub is still alive, which on
// Windows unlinks its children from the tree `taskkill /T` can walk.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { describe } from "node:test";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

import { AdapterOwners } from "../dist/adapter-owners.js";
import { descendantsOf, listProcesses, pidAlive } from "../dist/process-table.js";
import { adapterPids, alive, startHub } from "./fixtures/hub-client.mjs";

const isWin = process.platform === "win32";
const here = path.dirname(fileURLToPath(import.meta.url));
const BUSY = "SLEEP:30000 busy";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// A process-table query is a spawned tool, so every wait here has to allow for several of
// them queueing behind a loaded machine's other test files.
async function until(what, predicate, timeoutMs = 90_000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await predicate();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await sleep(100);
  }
}

async function allGone(pids, withinMs = 10_000) {
  const deadline = Date.now() + withinMs;
  while (Date.now() < deadline) {
    if (!pids.some(alive)) return [];
    await sleep(100);
  }
  return pids.filter(alive);
}

/** The ownership records a hub has written under its state dir. */
function ownerships(dir) {
  const adapters = path.join(dir, "runs", "adapters");
  if (!fs.existsSync(adapters)) return [];
  return fs
    .readdirSync(adapters)
    .filter((f) => f.endsWith(".json"))
    .map((f) => JSON.parse(fs.readFileSync(path.join(adapters, f), "utf8")));
}

/** Kill one process without touching its children — what SIGKILL or End task does to a hub. */
function hardKill(pid) {
  process.kill(pid, "SIGKILL");
}

const emptyReport = {
  stopped: [],
  gone: [],
  owned_by_live_hub: [],
  unproven: [],
  possible_orphan_children: [],
};

/**
 * A process of our own that outlives the test's needs, to stand in for a stranger's pid or
 * for an orphan. `detached` matters on Windows: a plain child is killed along with a
 * hard-killed parent here, by a job object belonging to whatever launched the test.
 */
function sleeper(t, { detached = false } = {}) {
  const child = spawn(process.execPath, ["-e", "setInterval(()=>{}, 1<<30)"], {
    stdio: "ignore",
    windowsHide: true,
    detached,
  });
  if (detached) child.unref();
  t.after(() => {
    try {
      child.kill("SIGKILL");
    } catch {
      // Already gone.
    }
  });
  return child;
}

describe("the process table", () => {
  test("finds this process and its parent, with a start identity that does not drift", async () => {
    const first = await until("the process table to be readable", () => listProcesses());
    assert.ok(first, "the process table could not be read at all");
    const me = first.get(process.pid);
    assert.ok(me, "this process is missing from its own process table");
    assert.equal(me.pid, process.pid);
    assert.ok(me.identity, "a process with no start identity proves nothing");
    assert.ok(first.get(me.ppid), "the parent process is missing");
    if (isWin) {
      assert.ok(me.startedAt instanceof Date, "Windows must report an orderable start time");
      assert.ok(me.startedAt.getTime() <= Date.now());
    }

    // The identity must be the same reading twice: it is the whole proof against pid reuse.
    const second = await until("a second reading of the process table", () => listProcesses());
    assert.equal(second.get(process.pid).identity, me.identity);
  });

  test("a process that has exited leaves the table, and its identity cannot be matched", async (t) => {
    const child = sleeper(t);
    const before = await until("the child to appear", async () => (await listProcesses())?.get(child.pid));
    child.kill("SIGKILL");
    await until("the child to exit", () => !alive(child.pid));
    const after = await until("the process table after the exit", () => listProcesses());
    const stillThere = after.get(child.pid);
    // Either gone, or the pid is already somebody else's — never the same process.
    if (stillThere) assert.notEqual(stillThere.identity, before.identity);
  });

  test("descendants are found through the whole chain, and a parent loop terminates", () => {
    const table = new Map(
      [
        { pid: 1, ppid: 0 },
        { pid: 2, ppid: 1 },
        { pid: 3, ppid: 2 },
        { pid: 4, ppid: 1 },
        { pid: 5, ppid: 99 },
        // A pid that claims itself as its parent, and a two-pid loop.
        { pid: 6, ppid: 6 },
        { pid: 7, ppid: 8 },
        { pid: 8, ppid: 7 },
      ].map((p) => [p.pid, { ...p, identity: "x", startedAt: null, command: null }]),
    );
    assert.deepEqual(descendantsOf(table, 1).map((p) => p.pid).sort(), [2, 3, 4]);
    assert.deepEqual(descendantsOf(table, 2).map((p) => p.pid), [3]);
    assert.deepEqual(descendantsOf(table, 3), []);
    assert.deepEqual(descendantsOf(table, 6), []);
    assert.deepEqual(descendantsOf(table, 7).map((p) => p.pid), [8]);
  });

  test("pidAlive answers for a live process and a dead one", async (t) => {
    const child = sleeper(t);
    assert.equal(pidAlive(child.pid), true);
    child.kill("SIGKILL");
    await until("the child to exit", () => !alive(child.pid));
    assert.equal(pidAlive(child.pid), false);
  });
});

describe("recovering a hard-killed hub's adapters (example-210)", () => {
  test("a proven orphan is ended, and an innocent neighbour beside it is not", async (t) => {
    // A real orphan, made the way one is left behind: a process that outlives the hub that
    // knew about it. Spawned detached deliberately — see the hard-kill test below for why
    // relying on the host to leave a plain child behind does not travel.
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-hub-orphan-"));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
    const orphan = sleeper(t, { detached: true });
    const bystander = sleeper(t, { detached: true });
    const table = await until("both processes to appear", async () => {
      const t2 = await listProcesses();
      return t2?.get(orphan.pid) && t2?.get(bystander.pid) ? t2 : null;
    });

    fs.mkdirSync(path.join(dir, "adapters"), { recursive: true });
    fs.writeFileSync(
      path.join(dir, "adapters", `agent-orphan.${orphan.pid}.json`),
      JSON.stringify({
        agent_id: "agent-orphan",
        adapter_pid: orphan.pid,
        adapter_identity: table.get(orphan.pid).identity,
        adapter_command: "node --- fake adapter",
        // A hub pid that cannot be running: pid 1 is init/System, never this hub.
        hub_pid: 999_999,
        hub_identity: "a hub that is long gone",
        host: os.hostname(),
        recorded_at: new Date().toISOString(),
      }),
    );

    const outcome = await new AdapterOwners(dir).recoverOrphans();
    assert.deepEqual(
      outcome.stopped.map((a) => [a.agent_id, a.pid]),
      [["agent-orphan", orphan.pid]],
    );
    assert.deepEqual(await allGone([orphan.pid]), [], "the proven orphan must be ended");
    assert.ok(alive(bystander.pid), "a process with no record of its own is not touched");
    assert.deepEqual(fs.readdirSync(path.join(dir, "adapters")), [], "the record is cleaned up once acted on");
  });

  test("after a hard-killed hub and a restart, no adapter is left running", async (t) => {
    const provider = { FAKE_ACP_GRANDCHILD: "1", FAKE_ACP_KEEPALIVE: "1" };
    const first = await startHub(t, { providers: { fake: provider } });
    assert.equal((await first.call("agent_dispatch", { name: "busy", prompt: BUSY })).error, undefined);

    // The record is written before the start identities are known, and until they are known
    // nothing may be killed on it. Waiting for it is this test's precondition, not the hub's.
    const record = await until(
      "the ownership record to carry both start identities",
      () => ownerships(first.dir).find((r) => r.adapter_identity && r.hub_identity),
      90_000,
    );
    assert.equal(record.hub_pid, first.hubPid);
    const pids = adapterPids(first.dir);
    assert.equal(pids.length, 2, "adapter and grandchild recorded their pids");

    hardKill(first.hubPid);
    await until("the hub to die", () => !alive(first.hubPid));
    await sleep(2000);

    // Whether a hard-killed parent leaves a plain child behind is the host's business, not
    // the hub's: measured on Windows 11, a child of a process killed with TerminateProcess
    // dies with it (a job object the launching host owns), while a detached child survives;
    // on Linux and macOS it survives either way. So this asserts the outcome that matters —
    // nothing of the dead hub's is still running once the next hub has started — and reports
    // which path got there.
    const orphaned = pids.filter(alive);
    const second = await startHub(t, { dir: first.dir, providers: { fake: provider } });
    const recovery = await until("startup recovery to report", async () => {
      const status = await second.call("agent_status");
      if (status.orphan_recovery) return status.orphan_recovery;
      // No report at all means every array was empty, which is itself an answer once the
      // records are gone.
      return ownerships(first.dir).length === 0 ? emptyReport : null;
    });

    assert.deepEqual(recovery.unproven, [], "a record this hub wrote must be provable");
    assert.deepEqual(await allGone(pids), [], "no adapter or grandchild may be left running");
    assert.deepEqual(ownerships(first.dir), [], "the record is cleaned up either way");
    assert.ok(alive(second.hubPid), "the recovering hub keeps serving");

    if (orphaned.length) {
      assert.ok(
        recovery.stopped.some((a) => a.pid === record.adapter_pid),
        `pid ${record.adapter_pid} outlived its hub, so recovery had to be what ended it: ${JSON.stringify(recovery)}`,
      );
    } else {
      // Recovery still has to clean up after itself, and must not claim a kill it did not make.
      assert.deepEqual(recovery.stopped, []);
      assert.ok(
        recovery.gone.some((a) => a.pid === record.adapter_pid),
        `the adapter died with its hub on this host, so the record should read as gone: ${JSON.stringify(recovery)}`,
      );
      t.diagnostic(
        "this host ended the adapter along with its hard-killed hub, so recovery had nothing " +
          "left to kill; the proven-orphan test above covers the kill path itself",
      );
    }
  });

  test("an adapter a live sibling hub owns is left strictly alone", async (t) => {
    const owner = await startHub(t, { providers: { fake: {} } });
    assert.equal((await owner.call("agent_dispatch", { name: "busy", prompt: BUSY })).error, undefined);
    const record = await until(
      "the ownership record to carry both start identities",
      () => ownerships(owner.dir).find((r) => r.adapter_identity && r.hub_identity),
      90_000,
    );
    const pids = adapterPids(owner.dir);

    // A second hub on the same state directory, started while the first is still serving.
    const other = new AdapterOwners(path.join(owner.dir, "runs"));
    const outcome = await other.recoverOrphans();

    assert.deepEqual(outcome.stopped, [], "a sibling hub's adapter must never be killed");
    assert.deepEqual(outcome.gone, []);
    assert.equal(outcome.owned_by_live_hub.length, 1);
    assert.equal(outcome.owned_by_live_hub[0].hub_pid, owner.hubPid);
    assert.ok(pids.every(alive), "the sibling's adapter is still running");
    assert.ok(
      ownerships(owner.dir).some((r) => r.adapter_pid === record.adapter_pid),
      "the sibling's record must survive",
    );
    assert.equal((await owner.call("agent_status", { agent_id: "busy" })).state, "running");
  });

  test("a pid that has been reused is cleaned up, never killed", async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-hub-reuse-"));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const stranger = sleeper(t);
    await until("the stranger to appear", async () => (await listProcesses())?.get(stranger.pid));

    // A record naming a live pid, but with the start identity of some earlier process: that
    // is exactly what a recycled pid looks like.
    fs.mkdirSync(path.join(dir, "adapters"), { recursive: true });
    fs.writeFileSync(
      path.join(dir, "adapters", `agent-x.${stranger.pid}.json`),
      JSON.stringify({
        agent_id: "agent-x",
        adapter_pid: stranger.pid,
        adapter_identity: "an identity from a process that is long gone",
        adapter_command: "node fake-acp-agent.mjs",
        hub_pid: 999_999,
        hub_identity: "a hub that is long gone",
        host: os.hostname(),
        recorded_at: new Date(Date.now() - 60_000).toISOString(),
      }),
    );

    const outcome = await new AdapterOwners(dir).recoverOrphans();
    assert.deepEqual(outcome.stopped, [], "nothing may be killed on a mismatched identity");
    assert.deepEqual(outcome.gone, [{ agent_id: "agent-x", pid: stranger.pid, reason: "pid_reused" }]);
    assert.ok(alive(stranger.pid), "the innocent process that inherited the pid is untouched");
    assert.deepEqual(fs.readdirSync(path.join(dir, "adapters")), [], "the stale record is cleaned up");
  });

  test("a record with no start identity is reported, not acted on", async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-hub-unproven-"));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const stranger = sleeper(t);
    await until("the stranger to appear", async () => (await listProcesses())?.get(stranger.pid));

    fs.mkdirSync(path.join(dir, "adapters"), { recursive: true });
    fs.writeFileSync(
      path.join(dir, "adapters", `agent-y.${stranger.pid}.json`),
      JSON.stringify({
        agent_id: "agent-y",
        adapter_pid: stranger.pid,
        adapter_identity: null,
        adapter_command: null,
        hub_pid: 999_999,
        hub_identity: "a hub that is long gone",
        host: os.hostname(),
        recorded_at: new Date().toISOString(),
      }),
    );

    const outcome = await new AdapterOwners(dir).recoverOrphans();
    assert.deepEqual(outcome.stopped, []);
    assert.equal(outcome.unproven.length, 1);
    assert.match(outcome.unproven[0].reason, /no adapter identity/);
    assert.ok(alive(stranger.pid));
  });

  test("records from another machine sharing the state directory are ignored", async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-hub-otherhost-"));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const stranger = sleeper(t);
    fs.mkdirSync(path.join(dir, "adapters"), { recursive: true });
    fs.writeFileSync(
      path.join(dir, "adapters", `agent-z.${stranger.pid}.json`),
      JSON.stringify({
        agent_id: "agent-z",
        adapter_pid: stranger.pid,
        adapter_identity: "whatever",
        adapter_command: null,
        hub_pid: 1,
        hub_identity: "whatever",
        host: `${os.hostname()}-some-other-box`,
        recorded_at: new Date().toISOString(),
      }),
    );

    const outcome = await new AdapterOwners(dir).recoverOrphans();
    assert.deepEqual(outcome, {
      stopped: [],
      gone: [],
      owned_by_live_hub: [],
      unproven: [],
      possible_orphan_children: [],
    });
    assert.ok(alive(stranger.pid));
    assert.equal(fs.readdirSync(path.join(dir, "adapters")).length, 1, "another host's record is left as it is");
  });

  test("an empty state directory costs nothing and reports nothing", async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-hub-empty-"));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const outcome = await new AdapterOwners(dir).recoverOrphans();
    assert.deepEqual(outcome.stopped, []);
    assert.deepEqual(outcome.unproven, []);
  });

  test("a stopped adapter leaves no record for a later hub to act on", async (t) => {
    const hub = await startHub(t, { providers: { fake: {} } });
    await hub.call("agent_dispatch", { name: "busy", prompt: BUSY });
    await until("the ownership record", () => ownerships(hub.dir).length > 0);
    await hub.call("agent_stop", { agent_id: "busy" });
    await until("the record to be released", () => ownerships(hub.dir).length === 0);
    assert.deepEqual(ownerships(hub.dir), []);
  });
});

describe("children of an adapter that exits by itself (example-211)", () => {
  test("the hub ends them while it is still running", async (t) => {
    const hub = await startHub(t, {
      providers: { fake: { FAKE_ACP_GRANDCHILD: "1", FAKE_ACP_CRASH_AFTER_MS: "1500" } },
    });
    assert.equal((await hub.call("agent_dispatch", { name: "doomed", prompt: BUSY })).error, undefined);
    const pids = adapterPids(hub.dir);
    assert.equal(pids.length, 2, "adapter and grandchild recorded their pids");
    const [adapterPid, grandchildPid] = pids;

    await until("the adapter to exit on its own", () => !alive(adapterPid), 30_000);
    assert.ok(alive(hub.hubPid), "the hub must still be running: that is the case under test");

    if (isWin) {
      // The sweep has to read the process table first, which costs a couple of seconds.
      assert.deepEqual(
        await allGone([grandchildPid], 40_000),
        [],
        "a crashed adapter's child must not be left behind on Windows",
      );
    } else {
      // On POSIX the adapter leads a process group that outlives it, so the group kill at
      // stop reaches the child. Nothing new is needed; this asserts it still holds.
      assert.ok(alive(grandchildPid), "the child is still running until something stops the group");
      await hub.call("agent_stop", { agent_id: "doomed" }).catch(() => undefined);
      assert.deepEqual(await allGone([grandchildPid], 10_000), [], "the group kill reaches it");
    }
    assert.ok(alive(hub.hubPid), "the hub keeps serving after the sweep");
  });

  test(
    "a process that started before the adapter is never swept, whatever its parent pid says",
    { skip: isWin ? false : "the sweep is Windows-only; POSIX kills the process group" },
    async () => {
      const { sweepCrashedAdapterChildren } = await import("../dist/adapter-owners.js");
      const table = await until("the process table to be readable", () => listProcesses());
      const me = table.get(process.pid);
      // This process is the parent of nothing yet, and claiming it exited a moment ago must
      // not make its own descendants (there are none) or anything else fair game. The real
      // guard is the time window, checked here against a start time in the future.
      const future = new Date(Date.now() + 60_000);
      const result = await sweepCrashedAdapterChildren(process.pid, future, me.startedAt);
      assert.deepEqual(result.killed, [], "nothing may be killed outside the adapter's lifetime");
    },
  );
});
