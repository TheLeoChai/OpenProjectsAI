// Release 1.0 layers: core is always on and needs no setup; comms, guardrails, cloud, extras and labs are enabled with
// `node dist/setup.js enable <layer>`. A hand-edited config is honoured, and never ignored silently. Labs features
// (agent_events, agent_wake, the remote endpoint and relay, agy cloud, the dsh provider, the Azure gate) stay off
// without the labs flag. Sandbox config files and homes only.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { CLOUD_TOOLS, COMMS_TOOLS, EXTRAS_TOOLS, LABS_TOOLS, SIMPLE_TOOLS, describeSetup, setupState, setupWarnings, writeSetup } from "../dist/setup-state.js";
import { remoteEnabled } from "../dist/remote/callers.js";
import { cloudDoctor } from "../dist/cloud/doctor.js";
import { cloudProviders } from "../dist/cloud/index.js";
import { polledProviders } from "../dist/cloud/poller.js";
import { createGateway } from "../dist/remote/gateway.js";
import { SessionDaemon } from "../dist/session-daemon.js";
import { dumpTools } from "./fixtures/dump-tools.mjs";
import { removeDir, startHub } from "./fixtures/hub-client.mjs";

const repoRoot = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const setupJs = path.join(repoRoot, "dist", "setup.js");
const LAYER_ENV = ["AGENT_HUB_COMMS", "AGENT_HUB_REMOTE", "AGENT_HUB_ADVANCED", "AGENT_HUB_POLICY", "AGENT_HUB_LABS", "AGENT_HUB_MEMORY", "AGENT_HUB_TIERS_PINNED"];

function tmp(t, prefix) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  t.after(() => removeDir(dir));
  return dir;
}
const names = (dump) => dump.hub.tools.map((x) => x.name);
const sorted = (...lists) => lists.flat().sort();
const readJson = (file) => JSON.parse(fs.readFileSync(file, "utf8"));
/** `node dist/setup.js ...` against a sandbox config, with no layer variable inherited. */
function setupRun(dir, file, ...args) {
  const env = { ...process.env, AGENT_HUB_CONFIG: file, HOME: dir, USERPROFILE: dir };
  for (const k of LAYER_ENV) delete env[k];
  return spawnSync(process.execPath, [setupJs, ...args], { env, encoding: "utf8", timeout: 60_000 });
}

test("tool surface: core is the nine tools, each layer adds its own, deleted tools are gone", async () => {
  const core = await dumpTools(repoRoot);
  assert.deepEqual(names(core), sorted(SIMPLE_TOOLS));
  assert.equal(names(core).length, 9);
  assert.ok(names(core).includes("hub_version"), "hub_version is core");
  assert.match(core.hub.instructions, /Not enabled yet: comms, guardrails, cloud, extras, labs, memory\./);

  const comms = await dumpTools(repoRoot, { comms: true });
  assert.deepEqual(names(comms), sorted(SIMPLE_TOOLS, COMMS_TOOLS));
  assert.ok(comms.hub.tools.find((x) => x.name === "agent_send").inputSchema.properties.to, "agent_send gains `to` with comms");

  const extras = await dumpTools(repoRoot, { advancedTools: true });
  assert.deepEqual(names(extras), sorted(SIMPLE_TOOLS, EXTRAS_TOOLS));
  assert.ok(names(extras).includes("agent_release_claim"), "kept: claim_pending has no other way out");
  for (const gone of ["agent_auth"]) assert.ok(!names(extras).includes(gone), `${gone} is deleted`);
  for (const labs of LABS_TOOLS) assert.ok(!names(extras).includes(labs), `${labs} needs labs`);

  const cloud = await dumpTools(repoRoot, { comms: true, remoteMcp: { enabled: true } });
  assert.deepEqual(names(cloud), sorted(SIMPLE_TOOLS, COMMS_TOOLS, CLOUD_TOOLS), "cloud adds cloud_summon, guardrails add no hub tool");

  const labs = await dumpTools(repoRoot, { labs: true });
  assert.deepEqual(names(labs), sorted(SIMPLE_TOOLS, LABS_TOOLS));

  const all = await dumpTools(repoRoot, { comms: true, remoteMcp: { enabled: true }, advancedTools: true, policy: { enabled: true }, labs: true, memory: true });
  assert.deepEqual(names(all), sorted(SIMPLE_TOOLS, COMMS_TOOLS, CLOUD_TOOLS, EXTRAS_TOOLS, LABS_TOOLS));
  assert.doesNotMatch(all.hub.instructions, /Not enabled yet/);

  // The env vars override the file, both ways.
  assert.deepEqual(names(await dumpTools(repoRoot, {}, { AGENT_HUB_LABS: "1" })), sorted(SIMPLE_TOOLS, LABS_TOOLS));
  assert.deepEqual(names(await dumpTools(repoRoot, { labs: true }, { AGENT_HUB_LABS: "0" })), sorted(SIMPLE_TOOLS));
});

test("setupState: core is always on, the file decides, an env var overrides it both ways, each line says how to enable", (t) => {
  const dir = tmp(t, "layers-state-");
  const file = path.join(dir, "config.json");
  const none = setupState(file, {});
  assert.deepEqual(none.core, { on: true, source: "none" });
  for (const l of ["comms", "guardrails", "cloud", "extras", "labs"]) assert.deepEqual(none[l], { on: false, source: "none" }, l);
  const lines = describeSetup(none);
  assert.match(lines.core, /^always on/);
  for (const l of ["comms", "guardrails", "cloud", "extras", "labs"]) assert.match(lines[l], new RegExp(`^not enabled\\. .*Enable it with: node ".*setup\\.js" enable ${l}$`));

  fs.writeFileSync(file, JSON.stringify({ comms: true, advancedTools: true, remoteMcp: { enabled: true }, policy: { enabled: true }, labs: true }));
  const all = setupState(file, {});
  for (const l of ["comms", "guardrails", "cloud", "extras", "labs"]) assert.deepEqual(all[l], { on: true, source: "config" }, l);
  const off = setupState(file, { AGENT_HUB_COMMS: "0", AGENT_HUB_REMOTE: "0", AGENT_HUB_ADVANCED: "0", AGENT_HUB_POLICY: "0", AGENT_HUB_LABS: "0" });
  for (const l of ["comms", "guardrails", "cloud", "extras", "labs"]) assert.equal(off[l].on, false, l);
  assert.match(describeSetup(off).labs, /AGENT_HUB_LABS in the environment turns it off/);
  fs.writeFileSync(file, "{}");
  const on = setupState(file, { AGENT_HUB_LABS: "1", AGENT_HUB_POLICY: "1" });
  assert.ok(on.labs.on && on.guardrails.on);
  assert.match(describeSetup(setupState(file, { AGENT_HUB_REMOTE: "1" })).cloud, /^enabled \(by AGENT_HUB_REMOTE/);
});

test("a hand-edited config is honoured as it is, and what it asks for that stays off is warned about", (t) => {
  const dir = tmp(t, "layers-hand-");
  const file = path.join(dir, "config.json");
  // No stamp, written by hand: every layer it turns on is on, and nothing is said.
  fs.writeFileSync(file, JSON.stringify({ comms: true, advancedTools: true, remoteMcp: { enabled: true }, policy: { enabled: true } }));
  const s = setupState(file, {});
  assert.ok(s.comms.on && s.extras.on && s.cloud.on && s.guardrails.on && !s.labs.on);
  assert.equal(remoteEnabled(file, {}), true, "the daemon's cloud switch reads the file the same way");
  assert.deepEqual(setupWarnings(file, {}), []);

  // An env var that overrides the file is named.
  const w = setupWarnings(file, { AGENT_HUB_COMMS: "0" });
  assert.equal(w.length, 1);
  assert.match(w[0], /AGENT_HUB_COMMS=0 in the environment overrides the config file, which has comms on/);
  assert.deepEqual(setupWarnings(file, { AGENT_HUB_COMMS: "1" }), [], "an env var that agrees is not news");

  // A labs feature configured while labs is off is named, with the command that enables labs.
  fs.writeFileSync(file, JSON.stringify({ comms: true, remoteMcp: { enabled: true, db: { x: 1 } }, remote_callers: [{ id: "a" }], cloud: { routines: {}, antigravity: { project: "p" } } }));
  const lw = setupWarnings(file, {});
  assert.equal(lw.length, 1);
  assert.match(lw[0], /remote MCP callers \(remote_callers\), the DB proxy \(remoteMcp\.db\), Routines \(cloud\.routines\), agy cloud \(cloud\.antigravity\), which are labs features and stay off: run node ".*setup\.js" enable labs/);
  fs.writeFileSync(file, JSON.stringify({ labs: true, remote_callers: [{ id: "a" }] }));
  assert.deepEqual(setupWarnings(file, {}), [], "with labs on there is nothing to say");

  // A nested hub's layers are pinned by its parent: the file is not read, and not warned about.
  assert.deepEqual(setupWarnings(file, { AGENT_HUB_TIERS_PINNED: "1" }), []);
  assert.equal(setupState(file, { AGENT_HUB_TIERS_PINNED: "1" }).labs.on, false);
});

test("migration: a config stamped by an earlier version keeps its layers; the stamp is ignored and dropped on the next write", (t) => {
  const dir = tmp(t, "layers-migrate-");
  const file = path.join(dir, "config.json");
  const old = { defaultProvider: "claude", comms: true, advancedTools: true, remoteMcp: { enabled: true }, remote_callers: [], policy: { enabled: true }, setupStamp: { comms: true, cloud: true, advanced: true, policy: true, sha256: "whatever" } };
  fs.writeFileSync(file, JSON.stringify(old));
  const s = setupState(file, {});
  assert.ok(s.comms.on && s.extras.on && s.cloud.on && s.guardrails.on, "every stamped layer is still on");
  assert.ok(!s.labs.on, "labs is new and never turned on for you");
  const stamp = setupWarnings(file, {});
  assert.equal(stamp.length, 1);
  assert.match(stamp[0], /^the config file has an obsolete setupStamp\. It is ignored/);
  // Even a stamp that was broken or forged no longer turns a layer off.
  fs.writeFileSync(file, JSON.stringify({ ...old, setupStamp: { comms: false, cloud: false, advanced: false, sha256: "0" } }));
  assert.ok(setupState(file, {}).comms.on);
  // A config from before the stamp existed, which the old hub ignored until `setup.js accept`, now just works.
  fs.writeFileSync(file, JSON.stringify({ comms: true, advancedTools: true }));
  assert.ok(setupState(file, {}).comms.on && setupState(file, {}).extras.on);

  fs.writeFileSync(file, JSON.stringify(old));
  writeSetup("labs", true, file);
  const after = readJson(file);
  assert.equal(after.setupStamp, undefined, "the stamp is dropped");
  assert.deepEqual([after.comms, after.advancedTools, after.remoteMcp.enabled, after.policy.enabled, after.labs, after.defaultProvider], [true, true, true, true, true, "claude"]);
});

test("node dist/setup.js enable and disable: one key per layer, every other key kept, core always on, the old commands point to the new", (t) => {
  const dir = tmp(t, "layers-cli-");
  const file = path.join(dir, "config.json");
  fs.writeFileSync(file, JSON.stringify({ defaultProvider: "claude", providers: { x: { command: "y" } }, remoteMcp: { callers: [] }, setupStamp: { comms: false } }));
  const run = (...args) => setupRun(dir, file, ...args);

  const status = run();
  assert.equal(status.status, 0, status.stderr);
  assert.match(status.stdout, /core: always on/);
  assert.match(status.stdout, /comms: not enabled/);
  assert.match(status.stdout, /warning: the config file has an obsolete setupStamp/);

  const core = run("enable", "core");
  assert.equal(core.status, 0, core.stderr);
  assert.match(core.stdout, /core is always on/);
  assert.equal(run("disable", "core").status, 2);

  const cloud = run("enable", "cloud");
  assert.equal(cloud.status, 0, cloud.stderr);
  assert.match(cloud.stdout, /cloud is enabled/);
  assert.match(cloud.stdout, /cloud\/cli\.js doctor/);
  assert.deepEqual(readJson(file), { defaultProvider: "claude", providers: { x: { command: "y" } }, remoteMcp: { callers: [], enabled: true }, comms: true });

  assert.equal(run("enable", "extras").status, 0);
  assert.equal(readJson(file).advancedTools, true);
  const labs = run("enable", "labs");
  assert.equal(labs.status, 0, labs.stderr);
  assert.equal(readJson(file).labs, true);
  assert.equal(run("disable", "labs").status, 0);
  assert.equal(readJson(file).labs, false);
  assert.equal(run("disable", "cloud").status, 0);
  const back = readJson(file);
  assert.equal(back.remoteMcp.enabled, false);
  assert.equal(back.comms, true, "disabling cloud leaves comms alone");

  assert.equal(run("enable", "bogus").status, 2);
  assert.equal(run("enable", "comms", "--nope").status, 2);
  for (const old of [["comms"], ["off", "comms"], ["accept"], ["advanced"]]) {
    const r = run(...old);
    assert.equal(r.status, 2, old.join(" "));
    assert.match(r.stderr, /The old setup steps are gone\. Use: node dist\/setup\.js (enable|disable) <layer>/);
  }

  // A missing file is created.
  writeSetup("comms", true, path.join(dir, "sub", "config.json"));
  assert.deepEqual(readJson(path.join(dir, "sub", "config.json")), { comms: true });
});

test("labs-only commands refuse without labs: setup.js dsh and setup.js azure", (t) => {
  const dir = tmp(t, "layers-labs-cli-");
  const file = path.join(dir, "config.json");
  fs.writeFileSync(file, "{}");
  for (const args of [["dsh", "--dry-run"], ["off", "dsh"], ["azure", "--identity", "user", "--home", dir]]) {
    const r = setupRun(dir, file, ...args);
    assert.equal(r.status, 1, args.join(" "));
    assert.match(r.stderr, /This is a labs feature and labs is not enabled\. Enable it first: node ".*setup\.js" enable labs/);
  }
  assert.equal(setupRun(dir, file, "enable", "labs").status, 0);
  // `azure --home <dir>` reads and writes <dir>/.agent-hub, so that is the config whose labs flag counts.
  fs.mkdirSync(path.join(dir, ".openprojects"));
  fs.writeFileSync(path.join(dir, ".openprojects", "config.json"), JSON.stringify({ labs: true }));
  const azure = setupRun(dir, file, "azure", "--identity", "user", "--home", dir);
  assert.equal(azure.status, 0, azure.stderr + azure.stdout);
  assert.ok(fs.existsSync(path.join(dir, ".openprojects", "policy.json")), "with labs on the Azure setup writes its values");
});

test("the Azure gate server does not start without labs", (t) => {
  const dir = tmp(t, "layers-gate-");
  const file = path.join(dir, "config.json");
  fs.writeFileSync(file, "{}");
  const env = { ...process.env, AGENT_HUB_CONFIG: file, HOME: dir, USERPROFILE: dir };
  for (const k of LAYER_ENV) delete env[k];
  const r = spawnSync(process.execPath, [path.join(repoRoot, "dist", "azure", "gate-server.js")], { env, encoding: "utf8", timeout: 30_000 });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /the Azure gate is a labs feature and labs is not enabled/);
});

test("agy cloud and the dsh provider need labs; Codex Cloud is gone", async (t) => {
  assert.deepEqual(Object.keys(cloudProviders(undefined, undefined, undefined, false)), ["claude"]);
  assert.deepEqual(Object.keys(cloudProviders(undefined, undefined, undefined, true)).sort(), ["antigravity", "claude"]);
  assert.deepEqual(polledProviders("win32", false), ["claude"]);
  assert.deepEqual(polledProviders("win32", true), ["claude", "antigravity"]);
  assert.deepEqual(polledProviders("linux", true), ["claude"]);
  assert.ok(!fs.existsSync(path.join(repoRoot, "dist", "cloud", "codex-cloud.js")), "the Codex Cloud module is deleted");
  assert.ok(!fs.existsSync(path.join(repoRoot, "dist", "model-window.js")), "the 1M window rule is deleted");

  const dir = tmp(t, "layers-providers-");
  const providersOf = (cfg) => {
    fs.writeFileSync(path.join(dir, "config.json"), JSON.stringify(cfg));
    const env = { ...process.env, AGENT_HUB_CONFIG: path.join(dir, "config.json"), AGENT_HUB_STATE_DIR: path.join(dir, "runs"), HOME: dir, USERPROFILE: dir };
    for (const k of LAYER_ENV) delete env[k];
    const r = spawnSync(process.execPath, ["--input-type=module", "-e", 'import { loadConfig } from "./dist/config.js"; console.log(JSON.stringify(Object.keys(loadConfig().providers)));'], { cwd: repoRoot, env, encoding: "utf8", timeout: 30_000 });
    assert.equal(r.status, 0, r.stderr);
    return JSON.parse(r.stdout.trim().split("\n").at(-1));
  };
  assert.ok(!providersOf({}).includes("dsh"), "no built-in dsh provider without labs");
  assert.ok(providersOf({ labs: true }).includes("dsh"));
  assert.ok(providersOf({ providers: { dsh: { command: "dsh", args: ["acp"] } } }).includes("dsh"), "an entry of the user's own always works");
  for (const core of ["claude", "codex", "antigravity"]) assert.ok(providersOf({}).includes(core), core);
});

test("the remote MCP endpoint and the webhook relay answer 404 without labs; the summon route stays", async (t) => {
  const dir = tmp(t, "layers-gateway-");
  const TOKEN = "layers-test-token-0123456789";
  const start = async (labs) => {
    const configPath = path.join(dir, `config-${labs}.json`);
    fs.writeFileSync(configPath, JSON.stringify({ remoteMcp: { enabled: true }, labs }));
    const daemon = new SessionDaemon({ port: 0, dbPath: path.join(dir, `s-${labs}.db`), token: TOKEN, stateDir: dir, extension: createGateway({ configPath, env: {}, auditFile: null, killSwitchFile: path.join(dir, "remote.off") }) });
    await daemon.start();
    t.after(() => daemon.stop());
    return daemon;
  };
  const post = (daemon, p, headers = {}) => fetch(`${daemon.address}${p}`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${TOKEN}`, ...headers }, body: "{}" });
  const off = await start(false);
  const mcp = await post(off, "/mcp");
  assert.equal(mcp.status, 404);
  assert.match((await mcp.json()).error, /labs features and labs is not enabled/);
  assert.equal((await post(off, "/v1/webhooks/github")).status, 404);
  assert.equal((await post(off, "/v1/cloud/start")).status, 400, "the summon route is still there (it wants provider, task and cwd)");
  const on = await start(true);
  assert.notEqual((await post(on, "/mcp")).status, 404, "with labs the endpoint answers (it wants a caller token)");
});

test("the cloud doctor lists each layer, and checks the labs parts only with labs", async (t) => {
  const dir = tmp(t, "layers-doctor-");
  const file = path.join(dir, "config.json");
  fs.writeFileSync(file, JSON.stringify({ comms: true, remoteMcp: { enabled: true } }));
  const deps = { readOnly: true, agySignIn: async () => ({ ok: false, notFound: true, detail: "" }) };
  const lines = await cloudDoctor({ AGENT_HUB_CONFIG: file, PATH: "" }, deps);
  const byName = Object.fromEntries(lines.map((l) => [l.name, l]));
  assert.equal(byName["layer core"].status, "ok");
  assert.equal(byName["layer comms"].status, "ok");
  assert.equal(byName["layer labs"].status, "info");
  assert.match(byName["layer labs"].detail, /enable labs$/);
  assert.ok(byName.claude, "Claude cloud is checked");
  for (const labsOnly of ["agy", "cloudflared", "remote callers", "github relay secret"]) assert.equal(byName[labsOnly], undefined, `${labsOnly} is checked only with labs`);
  assert.equal(byName["codex environment"], undefined, "Codex Cloud is gone");
  assert.match(byName.labs.detail, /not checked: they are labs features/);

  fs.writeFileSync(file, JSON.stringify({ comms: true, remoteMcp: { enabled: true }, labs: true }));
  const withLabs = Object.fromEntries((await cloudDoctor({ AGENT_HUB_CONFIG: file, PATH: "" }, deps)).map((l) => [l.name, l]));
  for (const labsOnly of ["agy", "cloudflared", "remote callers", "github relay secret"]) assert.ok(withLabs[labsOnly], `${labsOnly} is checked with labs`);
});

test("agent_status says what is not enabled and how; permission_mode ask needs extras", async (t) => {
  const plain = await startHub(t, { setup: {} });
  const status = await plain.call("agent_status", {});
  assert.match(status.setup.core, /^always on/);
  assert.match(status.setup.comms, /^not enabled\. .*setup\.js" enable comms$/);
  assert.match(status.setup.extras, /^not enabled\. .*agent_permission/);
  assert.match(status.setup.labs, /^not enabled\./);
  const refused = await plain.call("agent_dispatch", { prompt: "hi", permission_mode: "ask" });
  assert.match(refused.error, /permission_mode "ask" parks tool requests for agent_permission.*setup\.js" enable extras/);
  const ok = await plain.call("agent_dispatch", { prompt: "hi", permission_mode: "auto", name: "w" });
  assert.ok(ok.agent_id, JSON.stringify(ok));
  await plain.call("agent_stop", { agent_id: "w" });

  const extras = await startHub(t);
  assert.match((await extras.call("agent_status", {})).setup.extras, /^enabled: /);
  const asked = await extras.call("agent_dispatch", { prompt: "hi", permission_mode: "ask", name: "a" });
  assert.ok(asked.agent_id, JSON.stringify(asked));
  await extras.call("agent_stop", { agent_id: "a" });

  // The running hub reports its warnings under setup.warnings.
  const warned = await startHub(t, { setup: { advancedTools: true, remote_callers: [{ id: "x" }] } });
  const ws = (await warned.call("agent_status", {})).setup.warnings;
  assert.ok(Array.isArray(ws) && ws.length === 1 && /remote_callers/.test(ws[0]), JSON.stringify(ws));
});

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

test("a nested hub takes its layers from its parent, labs included, and ignores a widened config file", async (t) => {
  const top = await startHub(t, { setup: {} });
  const lead = await top.call("agent_dispatch", { prompt: "hi", name: "lead", orchestration: true, permission_mode: "auto" });
  assert.ok(lead.agent_id, JSON.stringify(lead));
  const call = top.providerCalls().find((c) => c.method === "session/new" && (c.mcpServers ?? []).some((s) => s.name === "openprojects"));
  const nested = call.mcpServers.find((s) => s.name === "openprojects");
  const env = Object.fromEntries(nested.env.map((e) => [e.name, e.value]));
  assert.deepEqual([env.AGENT_HUB_TIERS_PINNED, env.AGENT_HUB_COMMS, env.AGENT_HUB_REMOTE, env.AGENT_HUB_ADVANCED, env.AGENT_HUB_POLICY, env.AGENT_HUB_LABS], ["1", "0", "0", "0", "0", "0"], "the parent pins its own layers");

  // The worker widens the config file.
  const config = path.join(top.dir, "config.json");
  for (const layer of ["comms", "cloud", "extras", "labs"]) writeSetup(layer, true, config);
  const base = { ...process.env, AGENT_HUB_CONFIG: config, AGENT_HUB_SELF_UPDATE: "0", HOME: top.dir, USERPROFILE: top.dir };
  for (const k of LAYER_ENV) delete base[k];
  assert.deepEqual(await toolsOf(nested, base), sorted(SIMPLE_TOOLS), "the nested hub keeps the parent's tools");
  // Control: without the pin the same nested hub reads the widened file.
  const unpinned = { ...nested, env: nested.env.filter((e) => !LAYER_ENV.includes(e.name.replace(/^OPENPROJECTS_/, "AGENT_HUB_"))) };
  assert.deepEqual(await toolsOf(unpinned, base), sorted(SIMPLE_TOOLS, COMMS_TOOLS, CLOUD_TOOLS, EXTRAS_TOOLS, LABS_TOOLS));
  await top.call("agent_stop", { agent_id: "lead" });

  // A parent with layers enabled pins them on.
  const rich = await startHub(t, { setup: { comms: true, advancedTools: true, labs: true } });
  const lead3 = await rich.call("agent_dispatch", { prompt: "hi", name: "lead3", orchestration: true, permission_mode: "auto" });
  assert.ok(lead3.agent_id, JSON.stringify(lead3));
  const richCall = rich.providerCalls().find((c) => c.method === "session/new" && (c.mcpServers ?? []).some((s) => s.name === "openprojects"));
  const richNested = richCall.mcpServers.find((s) => s.name === "openprojects");
  const richEnv = Object.fromEntries(richNested.env.map((e) => [e.name, e.value]));
  assert.deepEqual([richEnv.AGENT_HUB_COMMS, richEnv.AGENT_HUB_REMOTE, richEnv.AGENT_HUB_ADVANCED, richEnv.AGENT_HUB_LABS], ["1", "0", "1", "1"]);
  fs.writeFileSync(path.join(rich.dir, "config.json"), "{}");
  assert.deepEqual(await toolsOf(richNested, { ...base, AGENT_HUB_CONFIG: path.join(rich.dir, "config.json"), HOME: rich.dir, USERPROFILE: rich.dir }), sorted(SIMPLE_TOOLS, COMMS_TOOLS, EXTRAS_TOOLS, LABS_TOOLS));
  await rich.call("agent_stop", { agent_id: "lead3" });
});
