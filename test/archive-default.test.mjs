// Archiving stopped runs is opt in. The installer used to give every user one machine's archive
// drive (exampleexample) with archive-on-stop on, which on Linux and macOS is a relative path
// and would have created a folder with that literal name.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { syncCliConfigs } from "../scripts/sync-cli-configs.mjs";
import { defaultArchiveDir, migrateRuns } from "../scripts/migrate-runs.mjs";

function sandbox(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "example-default-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  return home;
}

const hubConfig = (home) => JSON.parse(fs.readFileSync(path.join(home, ".openprojects", "config.json"), "utf8"));

test("the installer writes no archive folder and leaves archive-on-stop off by default", (t) => {
  const home = sandbox(t);
  const dry = syncCliConfigs({ home, apply: false, claudeProfiles: [] });
  const entry = dry.find((r) => r.target === "agent-hub-config");
  assert.ok(entry, "the dry run reports the hub's own config");
  assert.doesNotMatch(JSON.stringify(entry.diff ?? []), /archive/i);

  syncCliConfigs({ home, apply: true, claudeProfiles: [] });
  const written = hubConfig(home);
  assert.equal(written.archiveDir, undefined);
  assert.equal(written.archiveOnStop, undefined);
  assert.equal(written.daemonPort, 8786);
});

test("the installer still writes an archive folder the caller names, and keeps an existing one", (t) => {
  const home = sandbox(t);
  const archiveDir = path.join(home, "my-archive");
  syncCliConfigs({ home, apply: true, archiveDir, claudeProfiles: [] });
  assert.equal(hubConfig(home).archiveDir, archiveDir);
  assert.equal(hubConfig(home).archiveOnStop, true);

  const other = sandbox(t);
  fs.mkdirSync(path.join(other, ".openprojects"), { recursive: true });
  fs.writeFileSync(path.join(other, ".openprojects", "config.json"), JSON.stringify({ archiveDir: "/data/archive", archiveOnStop: false }));
  syncCliConfigs({ home: other, apply: true, claudeProfiles: [] });
  assert.equal(hubConfig(other).archiveDir, "/data/archive");
  assert.equal(hubConfig(other).archiveOnStop, false);
});

test("migrate-runs defaults to an archive folder beside the state dir", () => {
  const stateDir = path.join(os.tmpdir(), "hub-home", ".openprojects", "runs");
  const dir = defaultArchiveDir(stateDir);
  assert.ok(path.isAbsolute(dir));
  assert.equal(dir, path.join(os.tmpdir(), "hub-home", ".openprojects", "archive"));
  assert.doesNotMatch(dir, /example/);
});

test("migrate-runs refuses an archive path that is not absolute on this system", (t) => {
  const home = sandbox(t);
  const stateDir = path.join(home, "runs");
  fs.mkdirSync(stateDir, { recursive: true });
  assert.throws(() => migrateRuns({ stateDir, archiveDir: "example", apply: true }), /absolute path/);
  if (process.platform !== "win32") {
    // A Windows drive path is relative on Linux and macOS: refused, and no folder named after it appears.
    assert.throws(() => migrateRuns({ stateDir, archiveDir: "example\example", apply: true }), /absolute path/);
    assert.ok(!fs.existsSync(path.join(process.cwd(), "example\example")));
  }
});
