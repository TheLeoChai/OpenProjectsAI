// Memory layer flag (release 2, U1): `memory` is a layer like the others. Off by default, AGENT_HUB_MEMORY overrides the
// file both ways, a nested hub is pinned off (or on, as its parent is), enable then disable restores the config file.
// Sandbox config files only.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { LAYERS, SETUP_STEPS, describeSetup, pinnedSetupEnv, setupState, setupWarnings, writeSetup } from "../dist/setup-state.js";
import { fileLayers } from "../dist/layer-flags.js";
import { removeDir } from "./fixtures/hub-client.mjs";

const repoRoot = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const setupJs = path.join(repoRoot, "dist", "setup.js");
const LAYER_ENV = ["AGENT_HUB_COMMS", "AGENT_HUB_REMOTE", "AGENT_HUB_ADVANCED", "AGENT_HUB_POLICY", "AGENT_HUB_LABS", "AGENT_HUB_MEMORY", "AGENT_HUB_TIERS_PINNED"];

function tmp(t, prefix) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  t.after(() => removeDir(dir));
  return dir;
}
function setupRun(dir, file, ...args) {
  const env = { ...process.env, AGENT_HUB_CONFIG: file, HOME: dir, USERPROFILE: dir };
  for (const k of LAYER_ENV) delete env[k];
  return spawnSync(process.execPath, [setupJs, ...args], { env, encoding: "utf8", timeout: 60_000 });
}

test("memory is a layer, off by default", (t) => {
  assert.ok(LAYERS.includes("memory"));
  assert.ok(SETUP_STEPS.includes("memory"));
  const dir = tmp(t, "mem-layer-default-");
  const file = path.join(dir, "config.json");
  assert.deepEqual(setupState(file, {}).memory, { on: false, source: "none" });
  assert.match(describeSetup(setupState(file, {})).memory, /^not enabled\. .*Enable it with: node ".*setup\.js" enable memory$/);
  fs.writeFileSync(file, JSON.stringify({ memory: true }));
  assert.deepEqual(setupState(file, {}).memory, { on: true, source: "config" });
  assert.match(describeSetup(setupState(file, {})).memory, /^enabled: /);
});

test("AGENT_HUB_MEMORY overrides the file both ways and a disagreement is warned about", (t) => {
  const dir = tmp(t, "mem-layer-env-");
  const file = path.join(dir, "config.json");
  fs.writeFileSync(file, JSON.stringify({ memory: true }));
  assert.equal(setupState(file, { AGENT_HUB_MEMORY: "0" }).memory.on, false);
  const w = setupWarnings(file, { AGENT_HUB_MEMORY: "0" });
  assert.equal(w.length, 1);
  assert.match(w[0], /AGENT_HUB_MEMORY=0 in the environment overrides the config file, which has memory on/);
  assert.match(describeSetup(setupState(file, { AGENT_HUB_MEMORY: "0" })).memory, /AGENT_HUB_MEMORY in the environment turns it off/);
  fs.writeFileSync(file, "{}");
  assert.deepEqual(setupState(file, { AGENT_HUB_MEMORY: "1" }).memory, { on: true, source: "env" });
});

test("a nested hub is pinned: the file is ignored, and the parent's memory setting is passed down", (t) => {
  const dir = tmp(t, "mem-layer-nested-");
  const file = path.join(dir, "config.json");
  fs.writeFileSync(file, JSON.stringify({ memory: true }));
  assert.equal(fileLayers({ memory: true }, { AGENT_HUB_TIERS_PINNED: "1" }).memory, false);
  assert.equal(setupState(file, { AGENT_HUB_TIERS_PINNED: "1" }).memory.on, false);
  assert.deepEqual(setupWarnings(file, { AGENT_HUB_TIERS_PINNED: "1" }), []);
  const off = pinnedSetupEnv(setupState(path.join(dir, "none.json"), {}));
  assert.equal(off.AGENT_HUB_MEMORY, "0");
  assert.equal(off.AGENT_HUB_TIERS_PINNED, "1");
  assert.equal(pinnedSetupEnv(setupState(file, {})).AGENT_HUB_MEMORY, "1");
  // The pinned env, read back by the nested hub, gives the parent's answer whatever the file says.
  assert.equal(setupState(file, off).memory.on, false);
});

test("enable memory then disable memory leaves every other key, and the file's content restored", (t) => {
  const dir = tmp(t, "mem-layer-cli-");
  const file = path.join(dir, "config.json");
  const before = { defaultProvider: "claude", comms: true, providers: { x: { command: "y" } } };
  fs.writeFileSync(file, JSON.stringify(before));
  const on = setupRun(dir, file, "enable", "memory");
  assert.equal(on.status, 0, on.stderr);
  assert.match(on.stdout, /memory is enabled/);
  assert.match(on.stdout, /memory: enabled/);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), { ...before, memory: true });
  const off = setupRun(dir, file, "disable", "memory");
  assert.equal(off.status, 0, off.stderr);
  const after = JSON.parse(fs.readFileSync(file, "utf8"));
  assert.equal(after.memory, false);
  const { memory: _m, ...rest } = after;
  assert.deepEqual(rest, before);
  assert.equal(setupState(file, {}).memory.on, false);
  assert.equal(setupRun(dir, file, "enable", "memory", "--nope").status, 2);
  writeSetup("memory", true, path.join(dir, "sub", "config.json"));
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, "sub", "config.json"), "utf8")), { memory: true });
});
