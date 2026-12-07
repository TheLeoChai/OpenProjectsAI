// example's example 3: no gatekeeping by switches. The simple tools are always there; comms, cloud and the advanced tools
// appear once their setup step is recorded in the hub's config file. Sandbox config files and homes only.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { removeDir } from "./fixtures/hub-client.mjs";
import { fileURLToPath } from "node:url";
import { ADVANCED_TOOLS, COMMS_TOOLS, SIMPLE_TOOLS, describeSetup, setupState, writeSetup } from "../dist/setup-state.js";
import { cloudDoctor } from "../dist/cloud/doctor.js";
import { dumpTools } from "./fixtures/dump-tools.mjs";
import { startHub } from "./fixtures/hub-client.mjs";

const repoRoot = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const setupJs = path.join(repoRoot, "dist", "setup.js");

function tmp(t, prefix) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  // An adapter still exiting on Windows can hold the folder for a moment: report, do not fail the test.
  t.after(() => removeDir(dir));
  return dir;
}

const names = (dump) => dump.hub.tools.map((x) => x.name);
const sorted = (...lists) => lists.flat().sort();

test("tool surface: nothing set up is the simple tools only; comms adds the messaging tools; cloud brings comms with it", async () => {
  const nothing = await dumpTools(repoRoot);
  assert.deepEqual(names(nothing), sorted(SIMPLE_TOOLS));
  assert.deepEqual(names(nothing).length, 8);
  assert.match(nothing.hub.instructions, /Not set up yet: comms, cloud, advanced\./);

  const comms = await dumpTools(repoRoot, { comms: true });
  assert.deepEqual(names(comms), sorted(SIMPLE_TOOLS, COMMS_TOOLS));
  const send = comms.hub.tools.find((x) => x.name === "agent_send");
  assert.ok(send.inputSchema.properties.to, "agent_send gains `to` with comms");
  assert.match(comms.hub.instructions, /Not set up yet: cloud, advanced\./);

  // Cloud as `node dist/setup.js cloud` records it: remoteMcp.enabled and comms.
  const cloud = await dumpTools(repoRoot, { comms: true, remoteMcp: { enabled: true } });
  assert.deepEqual(names(cloud), sorted(SIMPLE_TOOLS, COMMS_TOOLS), "the hub has no cloud-only tools; cloud's tools are the remote endpoint's");
  assert.match(cloud.hub.instructions, /Not set up yet: advanced\./);

  const all = await dumpTools(repoRoot, { comms: true, remoteMcp: { enabled: true }, advancedTools: true });
  assert.deepEqual(names(all), sorted(SIMPLE_TOOLS, COMMS_TOOLS, ADVANCED_TOOLS));
  assert.equal(names(all).length, 23, "everything main had, plus agent_notify");
  assert.doesNotMatch(all.hub.instructions, /Not set up yet/);

  // The env vars still work, as overrides of the file.
  assert.deepEqual(names(await dumpTools(repoRoot, {}, { AGENT_HUB_COMMS: "1" })), sorted(SIMPLE_TOOLS, COMMS_TOOLS));
  assert.deepEqual(names(await dumpTools(repoRoot, { comms: true }, { AGENT_HUB_COMMS: "0" })), sorted(SIMPLE_TOOLS));
});

test("setupState: the file decides, an env var overrides it both ways, and each line says how to set a step up", (t) => {
  const dir = tmp(t, "setup-state-");
  const file = path.join(dir, "config.json");
  const none = setupState(file, {});
  assert.deepEqual(none, { comms: { on: false, source: "none" }, cloud: { on: false, source: "none" }, advanced: { on: false, source: "none" } });
  const lines = describeSetup(none);
  for (const step of ["comms", "cloud", "advanced"]) assert.match(lines[step], new RegExp(`^not set up\\. .*Set it up with: node ".*setup\\.js" ${step}$`));

  fs.writeFileSync(file, JSON.stringify({ comms: true, advancedTools: true, remoteMcp: { enabled: true } }));
  const all = setupState(file, {});
  assert.ok(all.comms.on && all.cloud.on && all.advanced.on);
  assert.equal(all.comms.source, "config");
  const off = setupState(file, { AGENT_HUB_COMMS: "0", AGENT_HUB_REMOTE: "0", AGENT_HUB_ADVANCED: "0" });
  assert.ok(!off.comms.on && !off.cloud.on && !off.advanced.on);
  assert.match(describeSetup(off).comms, /AGENT_HUB_COMMS in the environment turns it off/);
  fs.writeFileSync(file, "{}");
  assert.ok(setupState(file, { AGENT_HUB_COMMS: "1", AGENT_HUB_REMOTE: "1", AGENT_HUB_ADVANCED: "1" }).advanced.on);
  assert.match(describeSetup(setupState(file, { AGENT_HUB_REMOTE: "1" })).cloud, /^set up \(by AGENT_HUB_REMOTE/);
});

test("node dist/setup.js records a step in the config file, keeps every other key, and `off` takes it back out", (t) => {
  const dir = tmp(t, "setup-cli-");
  const file = path.join(dir, "config.json");
  fs.writeFileSync(file, JSON.stringify({ defaultProvider: "claude", providers: { x: { command: "y" } }, remoteMcp: { callers: [] } }));
  const env = { ...process.env, AGENT_HUB_CONFIG: file, HOME: dir, USERPROFILE: dir };
  delete env.AGENT_HUB_COMMS;
  delete env.AGENT_HUB_REMOTE;
  delete env.AGENT_HUB_ADVANCED;
  const run = (...args) => spawnSync(process.execPath, [setupJs, ...args], { env, encoding: "utf8" });

  const status = run();
  assert.equal(status.status, 0, status.stderr);
  assert.match(status.stdout, /comms: not set up/);

  const cloud = run("cloud");
  assert.equal(cloud.status, 0, cloud.stderr);
  assert.match(cloud.stdout, /cloud is set up/);
  assert.match(cloud.stdout, /cloud\/cli\.js doctor/);
  const after = JSON.parse(fs.readFileSync(file, "utf8"));
  assert.deepEqual(after, { defaultProvider: "claude", providers: { x: { command: "y" } }, remoteMcp: { callers: [], enabled: true }, comms: true });

  assert.equal(run("advanced").status, 0);
  assert.equal(JSON.parse(fs.readFileSync(file, "utf8")).advancedTools, true);
  assert.equal(run("off", "cloud").status, 0);
  const back = JSON.parse(fs.readFileSync(file, "utf8"));
  assert.equal(back.remoteMcp.enabled, false);
  assert.equal(back.comms, true, "taking cloud out leaves comms alone");
  assert.equal(run("bogus").status, 2);

  // A missing file is created.
  const fresh = path.join(dir, "sub", "config.json");
  writeSetup("comms", true, fresh);
  assert.deepEqual(JSON.parse(fs.readFileSync(fresh, "utf8")), { comms: true });
});

test("agent_status says what is not set up and how; permission_mode ask needs the advanced step", async (t) => {
  const plain = await startHub(t, { setup: {} });
  const status = await plain.call("agent_status", {});
  assert.match(status.setup.comms, /^not set up\. .*setup\.js" comms$/);
  assert.match(status.setup.cloud, /^not set up\./);
  assert.match(status.setup.advanced, /^not set up\. .*agent_permission/);
  const refused = await plain.call("agent_dispatch", { prompt: "hi", permission_mode: "ask" });
  assert.match(refused.error, /permission_mode "ask" parks tool requests for agent_permission.*setup\.js" advanced/);
  const ok = await plain.call("agent_dispatch", { prompt: "hi", permission_mode: "auto", name: "w" });
  assert.ok(ok.agent_id, JSON.stringify(ok));
  await plain.call("agent_stop", { agent_id: "w" });

  const advanced = await startHub(t);
  assert.match((await advanced.call("agent_status", {})).setup.advanced, /^set up: /);
  const asked = await advanced.call("agent_dispatch", { prompt: "hi", permission_mode: "ask", name: "a" });
  assert.ok(asked.agent_id, JSON.stringify(asked));
  await advanced.call("agent_stop", { agent_id: "a" });
});

test("the cloud doctor lists each setup step and how to set it up", async (t) => {
  const dir = tmp(t, "setup-doctor-");
  const file = path.join(dir, "config.json");
  fs.writeFileSync(file, JSON.stringify({ comms: true }));
  const lines = await cloudDoctor({ AGENT_HUB_CONFIG: file, PATH: "" }, { readOnly: true, agySignIn: async () => ({ ok: false, notFound: true, detail: "" }) });
  const byName = Object.fromEntries(lines.map((l) => [l.name, l]));
  assert.equal(byName["setup comms"].status, "ok");
  assert.equal(byName["setup cloud"].status, "WARN");
  assert.match(byName["setup cloud"].detail, /setup\.js" cloud$/);
  assert.equal(byName["setup advanced"].status, "info");
});
