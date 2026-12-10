// Design rule 3: no gatekeeping by switches. The simple tools are always there; comms, cloud and the advanced tools
// appear once their setup step is recorded in the hub's config file. Sandbox config files and homes only.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { removeDir } from "./fixtures/hub-client.mjs";
import { fileURLToPath } from "node:url";
import { ADVANCED_TOOLS, COMMS_TOOLS, SIMPLE_TOOLS, describeSetup, setupState, setupWarning, writeSetup } from "../dist/setup-state.js";
import { stampSetup } from "../dist/setup-stamp.js";
import { remoteEnabled } from "../dist/remote/callers.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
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
  assert.deepEqual(names(nothing).length, 9);
  assert.match(nothing.hub.instructions, /Not set up yet: comms, cloud, advanced, policy./);

  const comms = await dumpTools(repoRoot, { comms: true });
  assert.deepEqual(names(comms), sorted(SIMPLE_TOOLS, COMMS_TOOLS));
  const send = comms.hub.tools.find((x) => x.name === "agent_send");
  assert.ok(send.inputSchema.properties.to, "agent_send gains `to` with comms");
  assert.match(comms.hub.instructions, /Not set up yet: cloud, advanced, policy./);

  // Cloud as `node dist/setup.js cloud` records it: remoteMcp.enabled and comms.
  const cloud = await dumpTools(repoRoot, { comms: true, remoteMcp: { enabled: true } });
  assert.deepEqual(names(cloud), sorted(SIMPLE_TOOLS, COMMS_TOOLS), "the hub has no cloud-only tools; cloud's tools are the remote endpoint's");
  assert.match(cloud.hub.instructions, /Not set up yet: advanced, policy./);

  const all = await dumpTools(repoRoot, { comms: true, remoteMcp: { enabled: true }, advancedTools: true, policy: { enabled: true } });
  assert.deepEqual(names(all), sorted(SIMPLE_TOOLS, COMMS_TOOLS, ADVANCED_TOOLS));
  assert.equal(names(all).length, 23, "everything main had minus agent_update, plus agent_notify and hub_housekeeping; the policy step adds no tool");
  assert.doesNotMatch(all.hub.instructions, /Not set up yet/);

  // The env vars still work, as overrides of the file.
  assert.deepEqual(names(await dumpTools(repoRoot, {}, { AGENT_HUB_COMMS: "1" })), sorted(SIMPLE_TOOLS, COMMS_TOOLS));
  assert.deepEqual(names(await dumpTools(repoRoot, { comms: true }, { AGENT_HUB_COMMS: "0" })), sorted(SIMPLE_TOOLS));
});

test("setupState: the file decides, an env var overrides it both ways, and each line says how to set a step up", (t) => {
  const dir = tmp(t, "setup-state-");
  const file = path.join(dir, "config.json");
  const none = setupState(file, {});
  assert.deepEqual(none, { comms: { on: false, source: "none" }, cloud: { on: false, source: "none" }, advanced: { on: false, source: "none" }, policy: { on: false, source: "none" } });
  const lines = describeSetup(none);
  for (const step of ["comms", "cloud", "advanced"]) assert.match(lines[step], new RegExp(`^not set up\\. .*Set it up with: node ".*setup\\.js" ${step}$`));

  fs.writeFileSync(file, JSON.stringify(stampSetup({ comms: true, advancedTools: true, remoteMcp: { enabled: true } })));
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
  const { setupStamp, ...after } = JSON.parse(fs.readFileSync(file, "utf8"));
  assert.deepEqual(setupStamp && [setupStamp.comms, setupStamp.cloud, setupStamp.advanced], [true, true, false], "setup.js stamps what it recorded");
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
  const { setupStamp: _stamp, ...written } = JSON.parse(fs.readFileSync(fresh, "utf8"));
  assert.deepEqual(written, { comms: true });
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
  fs.writeFileSync(file, JSON.stringify(stampSetup({ comms: true })));
  const lines = await cloudDoctor({ AGENT_HUB_CONFIG: file, PATH: "" }, { readOnly: true, agySignIn: async () => ({ ok: false, notFound: true, detail: "" }) });
  const byName = Object.fromEntries(lines.map((l) => [l.name, l]));
  assert.equal(byName["setup comms"].status, "ok");
  assert.equal(byName["setup cloud"].status, "WARN");
  assert.match(byName["setup cloud"].detail, /setup\.js" cloud$/);
  assert.equal(byName["setup advanced"].status, "info");
});

// Audit round 15, F2: a worker runs as the user and can write the hub config. These tests are that worker's edit.

/** Write `patch` into the config by hand, as a worker would, keeping whatever stamp setup.js left. */
function handEdit(file, patch) {
  const raw = JSON.parse(fs.readFileSync(file, "utf8"));
  fs.writeFileSync(file, JSON.stringify({ ...raw, ...patch }));
}

/** Start the hub entry in `server` (an MCP stdio entry as the hub hands it to a worker) and list its tools. */
async function toolsOf(server, baseEnv) {
  const env = { ...baseEnv, ...Object.fromEntries(server.env.map((e) => [e.name, e.value])) };
  const transport = new StdioClientTransport({ command: server.command, args: server.args, env, stderr: "ignore" });
  const client = new Client({ name: "nested-probe", version: "0" });
  await client.connect(transport);
  try {
    return (await client.listTools()).tools.map((x) => x.name).sort();
  } finally {
    await client.close().catch(() => undefined);
  }
}

test("F2: the top hub ignores a step turned on in the config without setup.js, and says so", async (t) => {
  const dir = tmp(t, "setup-unmarked-");
  const file = path.join(dir, "config.json");
  writeSetup("comms", true, file);
  handEdit(file, { advancedTools: true, remoteMcp: { enabled: true } });

  const state = setupState(file, {});
  assert.equal(state.comms.on, true, "the stamped step still counts");
  assert.equal(state.advanced.on, false, "an unstamped step is ignored");
  assert.equal(state.cloud.on, false);
  assert.equal(remoteEnabled(file, {}), false, "the daemon's cloud switch ignores it too");
  assert.match(setupWarning(file, {}), /^ignored: the config file turns on cloud, advanced, but that was not recorded by setup\.js/);

  // A forged stamp with the wrong hash is no stamp.
  handEdit(file, { setupStamp: { comms: true, cloud: true, advanced: true, sha256: "0".repeat(64) } });
  assert.equal(setupState(file, {}).advanced.on, false);
  assert.equal(setupState(file, {}).comms.on, false, "a broken stamp trusts nothing");

  // A config from before the stamp: every step is ignored until setup.js records it again.
  fs.writeFileSync(file, JSON.stringify({ comms: true, advancedTools: true }));
  assert.equal(setupState(file, {}).comms.on, false);
  assert.match(setupWarning(file, {}), /setup\.js" comms and node ".*setup\.js" advanced/);

  // Turning a step off by hand is honoured, and leaves no warning.
  writeSetup("advanced", true, file);
  handEdit(file, { advancedTools: false });
  assert.equal(setupState(file, {}).advanced.on, false);
  assert.equal(setupWarning(file, {}), null);

  // setup.js for another step does not launder an unstamped one: it turns it back off.
  writeSetup("advanced", false, file);
  handEdit(file, { advancedTools: true });
  const cliEnv = { ...process.env, AGENT_HUB_CONFIG: file, HOME: dir, USERPROFILE: dir };
  for (const k of ["AGENT_HUB_COMMS", "AGENT_HUB_REMOTE", "AGENT_HUB_ADVANCED", "AGENT_HUB_TIERS_PINNED"]) delete cliEnv[k];
  const cli = spawnSync(process.execPath, [setupJs, "comms"], { env: cliEnv, encoding: "utf8" });
  assert.equal(cli.status, 0, cli.stderr);
  assert.match(cli.stdout, /Note: the file turned on advanced without setup\.js\. That is now off/);
  const after = JSON.parse(fs.readFileSync(file, "utf8"));
  assert.equal(after.advancedTools, false);
  assert.equal(setupState(file, {}).advanced.on, false);

  // setup.js cloud turns comms on itself, so an unstamped comms is not reported as turned off.
  fs.writeFileSync(file, JSON.stringify({ comms: true }));
  const cloud = spawnSync(process.execPath, [setupJs, "cloud"], { env: cliEnv, encoding: "utf8" });
  assert.equal(cloud.status, 0, cloud.stderr);
  assert.doesNotMatch(cloud.stdout, /Note: the file turned on/);
  assert.ok(setupState(file, {}).comms.on);

  // setup.js accept: a config from before the stamp keeps its steps once the user accepts it.
  fs.writeFileSync(file, JSON.stringify({ comms: true, advancedTools: true }));
  const accept = spawnSync(process.execPath, [setupJs, "accept"], { env: cliEnv, encoding: "utf8" });
  assert.equal(accept.status, 0, accept.stderr);
  assert.match(accept.stdout, /Accepted as set up: comms, advanced\./);
  assert.ok(setupState(file, {}).comms.on && setupState(file, {}).advanced.on);
  assert.equal(setupWarning(file, {}), null);
  writeSetup("advanced", false, file);

  // The doctor and the running hub both report it.
  handEdit(file, { advancedTools: true });
  assert.equal(setupWarning(file, { AGENT_HUB_ADVANCED: "1" }), null, "an env var that decides the step is not reported as left off");
  const lines = await cloudDoctor({ AGENT_HUB_CONFIG: file, PATH: "" }, { readOnly: true, agySignIn: async () => ({ ok: false, notFound: true, detail: "" }) });
  const warn = lines.find((l) => l.name === "setup");
  assert.equal(warn?.status, "WARN");
  assert.match(warn.detail, /advanced/);

  const dump = await dumpTools(repoRoot, { comms: true, advancedTools: true }, {}, { stamp: { comms: true } });
  assert.deepEqual(names(dump), sorted(SIMPLE_TOOLS, COMMS_TOOLS), "a hand-added advancedTools registers no advanced tool");
  assert.match(dump.hub.instructions, /Not set up yet: cloud, advanced, policy./);

  const hub = await startHub(t, { setup: { comms: true, advancedTools: true }, stamp: { comms: true } });
  const status = await hub.call("agent_status", {});
  assert.match(status.setup.advanced, /^not set up/);
  assert.match(status.setup.warning, /^ignored: the config file turns on advanced/);
});

test("F2: a nested hub takes its steps from its parent and ignores a widened config file", async (t) => {
  // The top hub: nothing set up beyond the simple tools.
  const top = await startHub(t, { setup: {} });
  const lead = await top.call("agent_dispatch", { prompt: "hi", name: "lead", orchestration: true, permission_mode: "auto" });
  assert.ok(lead.agent_id, JSON.stringify(lead));
  const call = top.providerCalls().find((c) => c.method === "session/new" && (c.mcpServers ?? []).some((s) => s.name === "agent-hub"));
  const nested = call.mcpServers.find((s) => s.name === "agent-hub");
  const env = Object.fromEntries(nested.env.map((e) => [e.name, e.value]));
  assert.deepEqual(
    [env.AGENT_HUB_TIERS_PINNED, env.AGENT_HUB_COMMS, env.AGENT_HUB_REMOTE, env.AGENT_HUB_ADVANCED],
    ["1", "0", "0", "0"],
    "the parent pins its own steps",
  );

  // The worker widens the config, even through setup.js itself so the stamp is valid.
  const config = path.join(top.dir, "config.json");
  for (const step of ["comms", "cloud", "advanced"]) writeSetup(step, true, config);

  // The worker's CLI starts the nested hub with the env the parent gave it, over its own inherited env.
  const base = { ...process.env, AGENT_HUB_CONFIG: config, AGENT_HUB_SELF_UPDATE: "0", HOME: top.dir, USERPROFILE: top.dir };
  for (const k of ["AGENT_HUB_COMMS", "AGENT_HUB_REMOTE", "AGENT_HUB_ADVANCED", "AGENT_HUB_TIERS_PINNED"]) delete base[k];
  assert.deepEqual(await toolsOf(nested, base), sorted(SIMPLE_TOOLS), "the nested hub keeps the parent's tools");

  // Control: without the pin, the same nested hub would have read the widened file.
  const unpinned = { ...nested, env: nested.env.filter((e) => !["AGENT_HUB_TIERS_PINNED", "AGENT_HUB_COMMS", "AGENT_HUB_REMOTE", "AGENT_HUB_ADVANCED"].includes(e.name)) };
  assert.deepEqual(await toolsOf(unpinned, base), sorted(SIMPLE_TOOLS, COMMS_TOOLS, ADVANCED_TOOLS));

  // A later orchestrator of the same running top hub still gets the steps the top hub started with.
  const lead2 = await top.call("agent_dispatch", { prompt: "hi", name: "lead2", orchestration: true, permission_mode: "auto" });
  assert.ok(lead2.agent_id, JSON.stringify(lead2));
  const calls = top.providerCalls().filter((c) => c.method === "session/new" && (c.mcpServers ?? []).some((s) => s.name === "agent-hub"));
  const env2 = Object.fromEntries(calls.at(-1).mcpServers.find((s) => s.name === "agent-hub").env.map((e) => [e.name, e.value]));
  assert.equal(env2.AGENT_HUB_ADVANCED, "0");
  assert.equal(env2.AGENT_HUB_COMMS, "0");
  await top.call("agent_stop", { agent_id: "lead" });
  await top.call("agent_stop", { agent_id: "lead2" });

  // A parent with steps set up pins them on, and the nested hub registers their tools from the pins alone.
  const rich = await startHub(t, { setup: { comms: true, advancedTools: true } });
  const lead3 = await rich.call("agent_dispatch", { prompt: "hi", name: "lead3", orchestration: true, permission_mode: "auto" });
  assert.ok(lead3.agent_id, JSON.stringify(lead3));
  const richCall = rich.providerCalls().find((c) => c.method === "session/new" && (c.mcpServers ?? []).some((s) => s.name === "agent-hub"));
  const richNested = richCall.mcpServers.find((s) => s.name === "agent-hub");
  const richEnv = Object.fromEntries(richNested.env.map((e) => [e.name, e.value]));
  assert.deepEqual([richEnv.AGENT_HUB_COMMS, richEnv.AGENT_HUB_REMOTE, richEnv.AGENT_HUB_ADVANCED], ["1", "0", "1"]);
  // Even with every step taken out of the file afterwards.
  const richConfig = path.join(rich.dir, "config.json");
  fs.writeFileSync(richConfig, "{}");
  const richBase = { ...base, AGENT_HUB_CONFIG: richConfig, HOME: rich.dir, USERPROFILE: rich.dir };
  assert.deepEqual(await toolsOf(richNested, richBase), sorted(SIMPLE_TOOLS, COMMS_TOOLS, ADVANCED_TOOLS));
  await rich.call("agent_stop", { agent_id: "lead3" });
});
