// No adapter may outlive the hub that started it. Every test checks by pid from out here,
// since `process.kill(pid, 0)` throws for a dead process on every OS.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { AgentRegistry } from "../dist/registry.js";
import { adapterPids, alive, fakeAgentShim, removeDir, startHub } from "./fixtures/hub-client.mjs";

const fixture = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures", "fake-acp-agent.mjs");
const BUSY = "SLEEP:30000 busy";
/**
 * How long after agent_stop / registry.shutdown() returns the tree may still be dying. On
 * Windows killTree gives taskkill 500 ms and then returns, leaving it to finish (see
 * src/process-tree.ts), so "returned" does not mean "gone". taskkill itself takes 80-200 ms
 * on an idle machine and over 2 s when many processes compete for the CPU, as the whole suite
 * running four files at once does; a fixed 2 s here failed that way. Polling ends the moment
 * the tree is gone, so the bound only matters when something is really stuck.
 */
const KILL_COMPLETES_MS = 20_000;

async function allGone(pids, withinMs) {
  const deadline = Date.now() + withinMs;
  while (Date.now() < deadline) {
    if (!pids.some(alive)) return [];
    await new Promise((r) => setTimeout(r, 50));
  }
  return pids.filter(alive);
}

/** Dispatch busy agents, close the client the way the MCP SDK does, and expect nothing left. */
async function closeLeavesNothing(t, { agents = 1, ...hubOpts } = {}) {
  const hub = await startHub(t, hubOpts);
  for (let i = 0; i < agents; i++) {
    const r = await hub.call("agent_dispatch", { name: `busy${i}`, prompt: BUSY });
    assert.equal(r.error, undefined, r.error);
  }
  const pids = adapterPids(hub.dir);
  const expected = agents * (hubOpts.providers?.fake?.FAKE_ACP_GRANDCHILD === "1" ? 2 : 1);
  assert.equal(pids.length, expected, "every adapter (and grandchild) recorded its pid");
  assert.ok(pids.every(alive), "the agents are running before the client goes");

  await hub.close(); // stdin closed, then SIGTERM after 2 s, then SIGKILL after 2 s more
  assert.deepEqual(await allGone([hub.hubPid, ...pids], 5000), [], "no hub or adapter process is left");
}

test("closing the client stops a busy adapter", (t) => closeLeavesNothing(t));

test("closing the client stops an adapter's own child processes too", (t) =>
  closeLeavesNothing(t, { providers: { fake: { FAKE_ACP_GRANDCHILD: "1" } } }));

test("an adapter that exits when its stdin closes does not strand its children", (t) =>
  closeLeavesNothing(t, { providers: { fake: { FAKE_ACP_GRANDCHILD: "1", FAKE_ACP_EXIT_ON_EOF: "1" } } }));

test("an adapter that exits on session/close does not strand its children", (t) =>
  closeLeavesNothing(t, { providers: { fake: { FAKE_ACP_GRANDCHILD: "1", FAKE_ACP_EXIT_ON_CLOSE: "1" } } }));

test("agent_stop ends the whole tree of an adapter that exits on session/close or EOF", async (t) => {
  const hub = await startHub(t, {
    providers: { fake: { FAKE_ACP_GRANDCHILD: "1", FAKE_ACP_EXIT_ON_CLOSE: "1", FAKE_ACP_EXIT_ON_EOF: "1" } },
  });
  await hub.call("agent_dispatch", { name: "busy", prompt: BUSY });
  const pids = adapterPids(hub.dir);
  assert.equal(pids.length, 2);
  await hub.call("agent_stop", { agent_id: "busy" });
  assert.deepEqual(await allGone(pids, KILL_COMPLETES_MS), [], "adapter and grandchild are gone");
  assert.ok(alive(hub.hubPid), "the hub itself keeps serving");
});

test(
  "closing the client stops an adapter started through a .cmd shim",
  { skip: process.platform !== "win32" && ".cmd shims (cmd.exe in front of node.exe) only exist on Windows" },
  (t) =>
    closeLeavesNothing(t, {
      agents: 2,
      providers: { fake: { FAKE_ACP_GRANDCHILD: "1", FAKE_ACP_EXIT_ON_EOF: "1" } },
      adapters: { fake: { command: fakeAgentShim, args: [] } },
    }),
);

test("closing the client stops several busy agents that ignore session/close and SIGTERM", (t) =>
  closeLeavesNothing(t, {
    agents: 3,
    providers: {
      fake: { FAKE_ACP_GRANDCHILD: "1", FAKE_ACP_HANG_CLOSE: "1", FAKE_ACP_IGNORE_SIGTERM: "1" },
    },
  }));

test("registry.shutdown() with three busy, unresponsive agents finishes in under 1.5 s", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-hub-shutdown-"));
  const env = {
    FAKE_ACP_STATE: path.join(dir, "fake.json"),
    FAKE_ACP_PID_DIR: path.join(dir, "pids"),
    FAKE_ACP_GRANDCHILD: "1",
    FAKE_ACP_HANG_CLOSE: "1",
    FAKE_ACP_IGNORE_SIGTERM: "1",
  };
  const registry = new AgentRegistry({
    providers: { fake: { command: process.execPath, args: [fixture], env } },
    defaultProvider: "fake",
    permissionMode: "auto",
    stateDir: path.join(dir, "runs"),
    maxEvents: 1000,
    eventsPort: 0,
    updateCheck: false,
    autoUpdate: false,
    hubDepth: 0,
    maxNestingDepth: 1,
  });
  t.after(async () => {
    await registry.shutdown();
    for (const pid of adapterPids(dir)) if (alive(pid)) process.kill(pid, "SIGKILL");
    removeDir(dir);
  });

  const runs = await Promise.all([0, 1, 2].map((i) => registry.spawn({ name: `busy${i}` })));
  for (const run of runs) run.startTurn(BUSY);
  const pids = adapterPids(dir);
  assert.equal(pids.length, 6);
  assert.ok(runs.every((r) => r.state === "running"));

  const started = Date.now();
  await registry.shutdown();
  const took = Date.now() - started;
  assert.ok(took < 1500, `shutdown took ${took} ms`);
  assert.deepEqual(await allGone(pids, KILL_COMPLETES_MS), [], "the whole tree of every agent is gone");
});
