import assert from "node:assert/strict";
import { execFile, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { selfUpdate } from "../dist/self-update.js";
import { removeDir } from "./fixtures/hub-client.mjs";
import { fakeBuild, git, makeProject } from "./fixtures/self-update-project.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.join(here, "..");

/** selfUpdate with a fake project's build, counting installs and builds. */
function updater(p, overrides = {}) {
  const counts = { install: 0, build: 0 };
  const run = (extra = {}) =>
    selfUpdate({
      root: p.checkout,
      install: async () => void counts.install++,
      build: async (outDir, root) => {
        counts.build++;
        await fakeBuild(outDir, root);
      },
      check: async () => undefined,
      ...overrides,
      ...extra,
    });
  return { run, counts };
}

test("fast-forwards to origin/main, swaps the new build into dist/, then reports current", async (t) => {
  const p = makeProject(t);
  const { run, counts } = updater(p);

  const first = await run();
  assert.equal(first.status, "updated", JSON.stringify(first));
  assert.equal(first.from, null, "there was no build before");
  assert.equal(p.app(), "v1\n");

  const v2 = p.push({ "src/app.js": "v2\n" });
  const second = await run();
  assert.equal(second.status, "updated", JSON.stringify(second));
  assert.equal(second.to, v2);
  assert.equal(git(p.checkout, "rev-parse", "HEAD"), v2);
  assert.equal(p.app(), "v2\n");
  assert.equal(p.built().commit, v2);
  assert.deepEqual(p.leftovers(), [], "no staging or old dirs are left behind");

  const third = await run();
  assert.equal(third.status, "current");
  assert.equal(counts.build, 2, "an up-to-date dist/ is not rebuilt");
});

test("local uncommitted changes are carried along, and an update that would overwrite them is refused", async (t) => {
  const p = makeProject(t);
  const { run, counts } = updater(p);
  await run();
  const installsBefore = counts.install;

  // Like the adapter bumps on the Windows host: an uncommitted package.json edit.
  const pkg = path.join(p.checkout, "package.json");
  const bumped = JSON.stringify({ name: "fake", version: "1.0.0", dependencies: { adapter: "^9.9.9" } }, null, 2) + "\n";
  fs.writeFileSync(pkg, bumped);

  const v2 = p.push({ "src/app.js": "v2\n" });
  const updated = await run();
  assert.equal(updated.status, "updated", JSON.stringify(updated));
  assert.equal(git(p.checkout, "rev-parse", "HEAD"), v2);
  assert.equal(fs.readFileSync(pkg, "utf8"), bumped, "the local edit survives the fast-forward");
  assert.equal(p.app(), "v2\n");
  assert.equal(counts.install, installsBefore + 1, "a changed package.json triggers an install");
  assert.equal(p.built().dirty, true);

  // Upstream now touches the same file: git refuses, and nothing moves.
  p.push({ "package.json": JSON.stringify({ name: "fake", version: "1.1.0" }, null, 2) + "\n", "src/app.js": "v3\n" });
  const refused = await run();
  assert.equal(refused.status, "failed");
  assert.equal(refused.step, "merge");
  assert.match(refused.reason, /package\.json/);
  assert.equal(fs.readFileSync(pkg, "utf8"), bumped, "the local edit is untouched");
  assert.equal(git(p.checkout, "rev-parse", "HEAD"), v2, "HEAD did not move");
  assert.equal(p.app(), "v2\n", "the previous build keeps serving");
});

test("a failed fetch leaves the checkout and dist/ as they were", async (t) => {
  const p = makeProject(t);
  const { run } = updater(p);
  await run();
  const before = p.built();
  p.push({ "src/app.js": "v2\n" });
  git(p.checkout, "remote", "set-url", "origin", path.join(p.dir, "does-not-exist"));

  const outcome = await run();
  assert.equal(outcome.status, "failed");
  assert.equal(outcome.step, "fetch");
  assert.equal(outcome.to, before.commit, "still serving the old build");
  assert.equal(p.app(), "v1\n");
  assert.deepEqual(p.built(), before);
});

test("a checkout whose commits diverge from origin/main is not touched", async (t) => {
  const p = makeProject(t);
  const { run } = updater(p);
  await run();
  fs.writeFileSync(path.join(p.checkout, "local.txt"), "mine\n");
  git(p.checkout, "add", "local.txt");
  git(p.checkout, "commit", "-q", "-m", "local work");
  const local = git(p.checkout, "rev-parse", "HEAD");
  p.push({ "src/app.js": "v2\n" });

  const outcome = await run();
  assert.equal(outcome.status, "failed");
  assert.equal(outcome.step, "merge");
  assert.match(outcome.reason, /diverged/);
  assert.equal(git(p.checkout, "rev-parse", "HEAD"), local);
  assert.equal(p.app(), "v1\n");
});

test("a failed build keeps the previous build, cleans up, and is not retried until a new commit lands", async (t) => {
  const p = makeProject(t);
  let broken = false;
  const { run, counts } = updater(p, {
    build: async (outDir, root) => {
      counts.build++;
      fs.mkdirSync(outDir, { recursive: true });
      fs.writeFileSync(path.join(outDir, "half.js"), "");
      if (broken) throw new Error("tsc: error TS2304");
      await fakeBuild(outDir, root);
    },
  });
  await run();
  const before = p.built();

  broken = true;
  p.push({ "src/app.js": "v2\n" });
  const failed = await run();
  assert.equal(failed.status, "failed");
  assert.equal(failed.step, "build");
  assert.match(failed.reason, /TS2304/);
  assert.equal(p.app(), "v1\n", "the old build keeps serving");
  assert.deepEqual(p.built(), before);
  assert.deepEqual(p.leftovers(), [], "the half-built staging dir is removed");

  const builds = counts.build;
  const again = await run();
  assert.equal(again.status, "skipped");
  assert.match(again.reason, /already failed/);
  assert.equal(counts.build, builds, "the same broken commit is not rebuilt on every start");

  broken = false;
  const v3 = p.push({ "src/app.js": "v3\n" });
  const fixed = await run();
  assert.equal(fixed.status, "updated", JSON.stringify(fixed));
  assert.equal(fixed.to, v3);
  assert.equal(p.app(), "v3\n");
});

test("a build that fails its check is never swapped in", async (t) => {
  const p = makeProject(t);
  const { run } = updater(p);
  await run();
  p.push({ "src/app.js": "v2\n" });

  const outcome = await run({
    check: async () => {
      throw new Error("tools/list lacks agent_status");
    },
  });
  assert.equal(outcome.status, "failed");
  assert.equal(outcome.step, "check");
  assert.equal(p.app(), "v1\n");
  assert.deepEqual(p.leftovers(), []);
});

// Audit round 9 N2: after a successful swap, the old build was removed with a bare rmSync. With a file in it still held
// open (a scanner, a process started from it) the removal threw EPERM, so an update that had already put the new build
// in dist/ was reported as failed at the swap, and the failed record of an earlier commit was not cleared.
test("an old build still held after a successful swap is left behind, not reported as a failure, and an old failed record is cleared", async (t) => {
  const p = makeProject(t);
  const logs = [];
  const { run } = updater(p, { log: (m) => logs.push(m) });
  await run();
  const stateFile = path.join(p.checkout, ".self-update", "state.json");
  fs.mkdirSync(path.dirname(stateFile), { recursive: true });
  fs.writeFileSync(stateFile, JSON.stringify({ failed: { commit: "f".repeat(40), step: "build", reason: "an earlier commit", at: "2026-12-01T00:00:00.000Z" } }));

  const v2 = p.push({ "src/app.js": "v2\n" });
  const tried = [];
  const held = (dir) => {
    tried.push(path.basename(dir));
    throw Object.assign(new Error(`EPERM, Permission denied: ${dir}`), { code: "EPERM" });
  };
  const outcome = await run({ rm: held });
  assert.equal(outcome.status, "updated", JSON.stringify(outcome));
  assert.equal(outcome.to, v2);
  assert.equal(p.app(), "v2\n", "dist/ is the new build");
  assert.match(tried.join(), /^\.dist-old-/, "the old build's removal was tried");
  assert.equal(p.leftovers().length, 1, "the held old build is left behind");
  assert.match(p.leftovers()[0], /^\.dist-old-/);
  assert.ok(logs.some((l) => /left behind/.test(l)), logs.join("\n"));
  assert.deepEqual(JSON.parse(fs.readFileSync(stateFile, "utf8")), {}, "a successful update clears the old failed record");

  const next = await run();
  assert.equal(next.status, "current");
  assert.deepEqual(p.leftovers(), [], "the next update removes the leftover");
});

test("concurrent hubs build once: the rest wait on the lock and find dist/ current", async (t) => {
  const p = makeProject(t);
  const buildsLog = path.join(p.dir, "builds.log");
  const runner = path.join(here, "fixtures", "self-update-runner.mjs");
  const start = () =>
    new Promise((resolve, reject) =>
      execFile(process.execPath, [runner, p.checkout, buildsLog], (err, stdout, stderr) =>
        err ? reject(new Error(stderr || err.message)) : resolve(JSON.parse(stdout)),
      ),
    );

  const outcomes = await Promise.all([start(), start(), start()]);
  assert.deepEqual(outcomes.map((o) => o.status).sort(), ["current", "current", "updated"], JSON.stringify(outcomes));
  assert.equal(fs.readFileSync(buildsLog, "utf8").trim().split("\n").length, 1, "exactly one hub built");
  assert.equal(p.app(), "v1\n");
  assert.deepEqual(p.leftovers(), []);
  assert.ok(!fs.existsSync(path.join(p.checkout, ".self-update", "lock")), "the lock is released");
});

test("a lock held by a live hub makes others give up with busy; a dead hub's lock is recovered", async (t) => {
  const p = makeProject(t);
  const { run } = updater(p);
  const lock = path.join(p.checkout, ".self-update", "lock");
  fs.mkdirSync(path.dirname(lock), { recursive: true });
  const record = (pid) => JSON.stringify({ token: "other", pid, host: os.hostname(), at: new Date().toISOString() });

  // This test process stands in for the live holder.
  const live = record(process.pid);
  fs.writeFileSync(lock, live);
  const busy = await run({ lockWaitMs: 300 });
  assert.equal(busy.status, "busy");
  assert.match(busy.reason, new RegExp(`pid ${process.pid}`));
  assert.ok(!fs.existsSync(path.join(p.checkout, "dist")), "nothing was built");
  assert.equal(fs.readFileSync(lock, "utf8"), live, "someone else's live lock is left alone");

  const dead = spawnSync(process.execPath, ["-e", ""]).pid;
  fs.writeFileSync(lock, record(dead));
  const recovered = await run();
  assert.equal(recovered.status, "updated", JSON.stringify(recovered));
  assert.ok(!fs.existsSync(lock));
});

test("a checkout that is not on main is left alone", async (t) => {
  const p = makeProject(t);
  git(p.checkout, "checkout", "-q", "-b", "feature");
  p.push({ "src/app.js": "v2\n" });
  const outcome = await updater(p).run();
  assert.equal(outcome.status, "skipped");
  assert.match(outcome.reason, /feature/);
  assert.ok(!fs.existsSync(path.join(p.checkout, "dist")));
});

// ---------------------------------------------------------------------------
// The running hub's view of its own build
// ---------------------------------------------------------------------------

/** A copy of this repo's dist/, so its build-info can be rewritten without touching the real one. */
function copyOfDist(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agent-hub-version-"));
  t.after(() => removeDir(root));
  fs.cpSync(path.join(repoRoot, "dist"), path.join(root, "dist"), { recursive: true });
  fs.symlinkSync(path.join(repoRoot, "node_modules"), path.join(root, "node_modules"), "junction");
  return root;
}

async function connect(t, entry, home) {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [entry],
    cwd: home,
    env: {
      ...process.env,
      HOME: home,
      AGENT_HUB_CONFIG: path.join(home, "config.json"),
      AGENT_HUB_STATE_DIR: path.join(home, "runs"),
      AGENT_HUB_EVENTS_PORT: "0",
      AGENT_HUB_UPDATE_CHECK: "0",
      AGENT_HUB_SELF_UPDATE: "0",
      // hub_version is a tool of the advanced setup step (example's example 3).
      AGENT_HUB_ADVANCED: "1",
    },
    stderr: "ignore",
  });
  const client = new Client({ name: "test", version: "0" });
  await client.connect(transport);
  t.after(() => client.close().catch(() => undefined));
  return async (name, args = {}) => JSON.parse((await client.callTool({ name, arguments: args })).content[0].text);
}

test("hub_version and agent_status report the build, and a build replaced on disk reads as stale", async (t) => {
  const root = copyOfDist(t);
  const call = await connect(t, path.join(root, "dist", "index.js"), root);
  const info = JSON.parse(fs.readFileSync(path.join(root, "dist", "build-info.json"), "utf8"));

  const version = await call("hub_version");
  assert.equal(version.version, JSON.parse(fs.readFileSync(path.join(repoRoot, "package.json"), "utf8")).version);
  assert.equal(version.commit, info.commit);
  assert.equal(version.built_at, info.built_at);
  assert.equal(version.stale, false);
  assert.equal(version.startup_update.status, "skipped");
  assert.match(version.startup_update.reason, /AGENT_HUB_SELF_UPDATE=0/);

  const status = await call("agent_status");
  assert.equal(status.build.commit, info.commit);

  // Another hub's self-update (or a manual build) puts a new build in dist/.
  fs.writeFileSync(
    path.join(root, "dist", "build-info.json"),
    JSON.stringify({ ...info, commit: "f".repeat(40), built_at: new Date().toISOString() }),
  );
  const stale = await call("hub_version");
  assert.equal(stale.stale, true);
  assert.equal(stale.commit, info.commit, "still reports the build it is actually running");
  assert.match(stale.stale_reasons[0], /dist\/ now holds a newer build \(fffffff/);
  assert.match(stale.action, /Reconnect/);
});

// Regression (audit cloud-verify, "Side effect seen"): mcpSmokeCheck removed its scratch folder (%TEMP%\agent-hub-check-*)
// with a bare rmSync right after killing the staged hub. The folder is that process's working directory, so on Windows
// the removal failed with EPERM, the error escaped from an event handler as an uncaught exception and crashed the MCP
// server on every start, leaving one folder behind each time. Cleanup now waits for the exit and never throws.
test("a scratch folder still held when the smoke check ends never throws or crashes the hub", async (t) => {
  const { mcpSmokeCheck, removeQuietly } = await import("../dist/self-update.js");
  const eperm = () => {
    throw Object.assign(new Error("EPERM: operation not permitted, rmdir"), { code: "EPERM" });
  };
  assert.equal(removeQuietly("C:/nowhere/agent-hub-check-x", eperm), false, "a failed removal is reported, not thrown");
  let opts;
  assert.equal(removeQuietly("C:/nowhere/agent-hub-check-x", (_d, o) => (opts = o)), true);
  assert.equal(opts.force, true);
  assert.ok(opts.maxRetries > 0, "Node retries EPERM/EBUSY itself first");

  // A staged "build" that answers the check and leaves a grandchild running in the scratch folder (its cwd), so the
  // folder is still held when the check finishes and kills the build.
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-hub-selfupdate-eperm-"));
  const pidFile = path.join(outDir, "holder.pid");
  fs.writeFileSync(
    path.join(outDir, "index.js"),
    `const { spawn } = require("node:child_process");
const fs = require("node:fs");
const h = spawn(process.execPath, ["-e", "setTimeout(() => {}, 8000)"], { cwd: process.cwd(), detached: true, stdio: "ignore", windowsHide: true });
h.unref();
fs.writeFileSync(${JSON.stringify(pidFile)}, String(h.pid));
require("node:readline").createInterface({ input: process.stdin }).on("line", (l) => {
  const m = JSON.parse(l);
  const reply = (result) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, result }) + "\\n");
  if (m.id === 1) reply({ protocolVersion: "2025-06-18", capabilities: {}, serverInfo: { name: "fake", version: "0" } });
  if (m.id === 2) setTimeout(() => reply({ tools: [{ name: "agent_status" }] }), 300);
});
`,
  );
  fs.writeFileSync(path.join(outDir, "package.json"), '{"type":"commonjs"}');
  const crashes = [];
  const onCrash = (e) => crashes.push(e);
  process.on("uncaughtException", onCrash);
  t.after(() => {
    process.off("uncaughtException", onCrash);
    try {
      process.kill(Number(fs.readFileSync(pidFile, "utf8")));
    } catch {
      // Already gone.
    }
    fs.rmSync(outDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  await mcpSmokeCheck(outDir, 20_000);
  // Give the exit handler (where the removal now happens) time to run and fail on the held folder.
  await new Promise((r) => setTimeout(r, 2000));
  assert.deepEqual(crashes.map(String), [], "no uncaught exception from the cleanup");
});
