// The Stage 1 failure: removing a run folder while the hub's detached session daemon still ran failed with EPERM.
import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { removeTree, stopDaemon, pidAlive } from "../bench/harness/fs-safe.mjs";
import { allocatePorts } from "../bench/harness/hub-driver.mjs";
import { baseDeps } from "./helpers/bench-fakes.mjs";
import { executeCoding, runId } from "../bench/harness/runner.mjs";
import { runTable } from "../bench/harness/batch.mjs";

const win = process.platform === "win32";
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "bench-fs-safe-"));
const STUB = new URL("./fixtures/bench-stub-daemon.mjs", import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1");

/** A daemon stand-in running inside `ws`, so the run folder cannot be removed while it lives. */
async function startStub({ port, db, ws }) {
  fs.mkdirSync(ws, { recursive: true });
  const child = spawn(process.execPath, [STUB, String(port), db], { cwd: ws, stdio: ["ignore", "pipe", "inherit"], windowsHide: true });
  await new Promise((resolve, reject) => { child.once("error", reject); child.stdout.once("data", resolve); });
  return child;
}
const gone = (child) => new Promise((r) => (child.exitCode !== null || child.signalCode ? r() : child.once("exit", r)));

test("fault: removeTree retries a transient lock, then succeeds", { skip: !win && "only Windows treats EPERM/EBUSY as transient" }, () => {
  let calls = 0;
  const rm = () => { if (++calls < 4) throw Object.assign(new Error("EPERM, Permission denied"), { code: "EPERM" }); };
  removeTree("x", { rm });
  assert.equal(calls, 4);
});

test("fault: a lock that never clears is reported, not swallowed", { skip: !win && "only Windows retries" }, () => {
  const rm = () => { throw Object.assign(new Error("EBUSY"), { code: "EBUSY" }); };
  assert.throws(() => removeTree("x", { rm, attempts: 3 }), /EBUSY/);
});

test("fault: a real error is thrown at once", () => {
  let calls = 0;
  assert.throws(() => removeTree("x", { rm: () => { calls++; throw Object.assign(new Error("EINVAL"), { code: "EINVAL" }); } }), /EINVAL/);
  assert.equal(calls, 1);
});

test("a daemon left running locks the run folder (the Stage 1 failure); stopping it first lets the folder go", async () => {
  const runDir = tmp(), hubDir = path.join(runDir, "hub"), ws = path.join(runDir, "ws");
  fs.mkdirSync(hubDir, { recursive: true });
  const ports = await allocatePorts();
  const child = await startStub({ port: ports.daemon, db: path.join(hubDir, "sessions.db"), ws });
  try {
    if (win) assert.throws(() => removeTree(runDir, { attempts: 2 }), (e) => ["EPERM", "EBUSY", "EACCES"].includes(e.code), "reproduces the EPERM on Windows");
    assert.equal(await stopDaemon({ port: ports.daemon, hubDir }), "stopped");
    assert.equal(pidAlive(child.pid), false, "stopDaemon waits until the process is gone");
    removeTree(runDir);
    assert.equal(fs.existsSync(runDir), false);
    assert.equal(await stopDaemon({ port: ports.daemon, hubDir }), "none", "nothing listening any more is not an error");
  } finally { child.kill(); await gone(child); ports.release(); fs.rmSync(runDir, { recursive: true, force: true }); }
});

test("a daemon that serves another folder is not ours and is left running", async () => {
  const mine = tmp(), other = tmp();
  const ports = await allocatePorts();
  const child = await startStub({ port: ports.daemon, db: path.join(other, "sessions.db"), ws: other });
  try {
    assert.equal(await stopDaemon({ port: ports.daemon, hubDir: path.join(mine, "hub") }), "foreign");
    assert.equal(pidAlive(child.pid), true);
  } finally { child.kill(); await gone(child); ports.release(); fs.rmSync(mine, { recursive: true, force: true }); fs.rmSync(other, { recursive: true, force: true }); }
});

test("a daemon that will not exit is an error", async () => {
  const hubDir = tmp();
  await assert.rejects(stopDaemon({ port: 1, hubDir, waitMs: 120, health: async () => ({ pid: process.pid, db: path.join(hubDir, "sessions.db") }), kill: () => {} }), /did not exit/);
  fs.rmSync(hubDir, { recursive: true, force: true });
});

test("a finished run keeps its row when its folder cannot be removed afterwards", async () => {
  const { fakeAgent } = await import("./helpers/bench-fakes.mjs");
  const plan = { suite: "A", repeat: 0, harness: "claude", seed: 1, task: "stock", event: "restart", arm: "N" };
  plan.id = runId(plan);
  const runsDir = tmp();
  const real = fs.rmSync;
  let armed = false;
  fs.rmSync = (p, o) => { if (armed && String(p).endsWith(plan.id)) throw Object.assign(new Error("EPERM, Permission denied"), { code: "EPERM" }); return real(p, o); };
  const stderr = process.stderr.write;
  process.stderr.write = () => true;
  try {
    const inv = fakeAgent();
    const row = await executeCoding(plan, baseDeps({ runsDir, invoke: async (a) => { armed = true; return inv(a); } }));
    assert.equal(row.status, "ok");
  } finally { fs.rmSync = real; process.stderr.write = stderr; }
});

test("the summary table shows the latest row of a run that errored and was run again", () => {
  const rows = [{ run_id: "a", arm: "T-rule", task: "x", seed: 1, status: "error" }, { run_id: "b", arm: "N", task: "x", seed: 1, status: "ok", success: true }, { run_id: "a", arm: "T-rule", task: "x", seed: 1, status: "ok", success: true }];
  const lines = runTable(rows).split("\n");
  assert.equal(lines.length, 3);
  assert.ok(lines[1].includes("ok") && !lines.some((l) => l.includes("error")));
});
