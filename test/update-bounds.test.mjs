// example-217: agent_update(action: "apply") used to wait for npm forever. These run a fake npm
// that hangs, fails, or completes, and check that each is reported as what it is — a timeout
// is never an update, and a partial change is never a success.
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";

import { applyUpdates, UPDATE_TIMEOUT_MS } from "../dist/updates.js";

const isWin = process.platform === "win32";

/**
 * A checkout for applyUpdates to install into, plus a fake npm. `dirName` ends in a space so
 * the default is a path with spaces: the real npm is reached through a `.cmd` shim on Windows,
 * which is exactly where a spliced path would break.
 */
function project(t, { behaviour, dirName = "agent hub update " } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), dirName));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name: "fixture", version: "0.0.0" }));

  const script = path.join(dir, "fake-npm.mjs");
  fs.writeFileSync(
    script,
    `import fs from "node:fs";
import path from "node:path";
const log = path.join(import.meta.dirname, "npm-argv.json");
fs.writeFileSync(log, JSON.stringify(process.argv.slice(2)));
const behaviour = ${JSON.stringify(behaviour)};
if (behaviour === "hang") {
  process.stdout.write("npm warn still resolving\\n");
  setInterval(() => {}, 1000);
} else if (behaviour === "fail") {
  process.stderr.write("npm error code ERR_FIXTURE\\n");
  process.exit(1);
} else {
  process.stdout.write("added 2 packages\\n");
  process.exit(0);
}
`,
  );

  // A .cmd shim on Windows and a shell script elsewhere: the same two shapes the real npm has.
  const npm = path.join(dir, isWin ? "fake-npm.cmd" : "fake-npm");
  if (isWin) {
    fs.writeFileSync(npm, `@echo off\r\n"${process.execPath}" "%~dp0fake-npm.mjs" %*\r\n`);
  } else {
    fs.writeFileSync(npm, `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`, { mode: 0o755 });
  }
  return { dir, npm, argv: () => JSON.parse(fs.readFileSync(path.join(dir, "npm-argv.json"), "utf8")) };
}

/** PIDs the fake npm left running, so a hang test can clean up after itself. */
function killLeftovers(pid) {
  if (pid === undefined) return;
  try {
    if (isWin) execFileSync("taskkill", ["/PID", String(pid), "/T", "/F"], { stdio: "ignore" });
    else process.kill(pid, "SIGKILL");
  } catch {
    // Already gone.
  }
}

describe("bounded npm installs", () => {
  test("the default deadline is a deadline, not absent", () => {
    assert.ok(Number.isFinite(UPDATE_TIMEOUT_MS) && UPDATE_TIMEOUT_MS > 0, `got ${UPDATE_TIMEOUT_MS}`);
  });

  test("a hung npm is reported as a timeout, not as an update", async (t) => {
    const p = project(t, { behaviour: "hang" });
    const started = Date.now();
    const result = await applyUpdates(["fixture-pkg"], { root: p.dir, npmCommand: p.npm, timeoutMs: 1500 });
    const elapsed = Date.now() - started;
    // Before any assertion: the fixture directory cannot be removed while the fake npm still
    // has it open, and `after` hooks run in the order they were registered.
    killLeftovers(result.stillRunning?.pid);
    await new Promise((r) => setTimeout(r, 200));

    assert.equal(result.outcome, "timeout");
    assert.equal(result.ok, false, "a timeout must never read as a successful update");
    assert.ok(elapsed < 10_000, `waited ${elapsed} ms, so the deadline did not apply`);
    assert.equal(result.stillRunning?.afterMs, 1500);
    assert.ok(result.stillRunning?.pid, "the caller is told what is still running");
    assert.match(result.output, /still running after 1500 ms; left to finish/);
    assert.deepEqual(
      result.updated.map((u) => [u.from, u.to]),
      [[null, null]],
      "nothing may be claimed as installed",
    );
  });

  test("a failing npm is reported as a failure, with its exit code and output", async (t) => {
    const p = project(t, { behaviour: "fail" });
    const result = await applyUpdates(["fixture-pkg"], { root: p.dir, npmCommand: p.npm, timeoutMs: 30_000 });
    assert.equal(result.outcome, "failed");
    assert.equal(result.ok, false);
    assert.equal(result.exitCode, 1);
    assert.equal(result.stillRunning, undefined);
    assert.match(result.output, /ERR_FIXTURE/);
  });

  test("a clean run reports what the installed versions actually say afterwards", async (t) => {
    const p = project(t, { behaviour: "ok" });
    const result = await applyUpdates(["fixture-pkg"], { root: p.dir, npmCommand: p.npm, timeoutMs: 30_000 });
    // The fake npm installs nothing, so the versions genuinely did not move — and the result
    // says "unchanged" rather than "installed". Success is read off disk, never off npm's output.
    assert.equal(result.outcome, "unchanged");
    assert.equal(result.ok, true);
    assert.equal(result.exitCode, 0);
    assert.match(result.output, /added 2 packages/);
  });

  test("a missing checkout fails before anything is spawned", async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agent hub empty "));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const result = await applyUpdates(["fixture-pkg"], { root: dir, timeoutMs: 1000 });
    assert.equal(result.outcome, "failed");
    assert.equal(result.ok, false);
    assert.match(result.output, /no package.json at/);
  });

  test("the package names reach npm intact from a path containing spaces", async (t) => {
    const p = project(t, { behaviour: "ok" });
    assert.match(p.dir, / /, "the fixture path should contain a space");
    await applyUpdates(["@scope/pkg-a", "pkg-b"], { root: p.dir, npmCommand: p.npm, timeoutMs: 30_000 });
    assert.deepEqual(p.argv(), [
      "install",
      "@scope/pkg-a@latest",
      "pkg-b@latest",
      "--no-audit",
      "--no-fund",
    ]);
  });
});
