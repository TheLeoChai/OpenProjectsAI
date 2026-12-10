// DeepSeek Harness (dsh) on the hub side: the policy's dsh tool names and credential file, POST /v1/hooks/decide for
// cli "dsh", the dsh_ws delivery channel, a dsh worker over ACP (a fake `dsh acp`, test/fixtures/fake-dsh.mjs), and
// `setup.js dsh`. Token free: no real dsh runs, and every dsh home here is a temp folder.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import WebSocket from "ws";
import { DEFAULT_POLICY, evaluate, normalizeAction } from "../dist/policy/evaluate.js";
import { SessionDaemon } from "../dist/session-daemon.js";
import { SessionClient } from "../dist/session-client.js";
import { AgentRegistry, vendorOfProvider } from "../dist/registry.js";
import { dshWorkerEnv } from "../dist/config.js";
import { DESCRIPTORS, resolveProvider } from "../dist/providers/index.js";
import { normalizeDshCwd, recordedDshCwd, sameFolder } from "../dist/dsh.js";
import { MIN_TOOL_TIMEOUT_MS, mcpBlock, setupDsh, withBlock } from "../dist/setup-dsh.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const fakeDsh = path.join(root, "test", "fixtures", "fake-dsh.mjs");
const TOKEN = "dsh-test-token-1234567890";

// One after-hook per test that runs what the test registered last first, so a process is stopped before its folder goes.
const ends = new WeakMap();
function onEnd(t, fn) {
  if (!ends.has(t)) {
    const list = [];
    ends.set(t, list);
    t.after(async () => {
      for (const f of list.reverse()) await Promise.resolve().then(f);
    });
  }
  ends.get(t).push(fn);
}

function tempDir(t, name = "dsh") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `agent-hub-${name}-`));
  onEnd(t, async () => {
    // Windows keeps a folder while the adapter that ran in it is still being killed.
    for (let i = 0; ; i++) {
      try {
        return fs.rmSync(dir, { recursive: true, force: true });
      } catch (e) {
        if (i >= 50) throw e;
        await new Promise((r) => setTimeout(r, 200));
      }
    }
  });
  return dir;
}
const until = async (fn, ms = 10_000) => {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error("timed out waiting");
    await new Promise((r) => setTimeout(r, 25));
  }
};

// ------------------------------------------------------------------ policy: the dsh tool table

const dshCall = (tool, input, cwd) => evaluate(DEFAULT_POLICY, { cli: "dsh", tool, input, ...(cwd ? { cwd } : {}) });

function fakeHome() {
  return process.platform === "win32" ? "C:\\Users\\someone" : "/home/someone";
}

test("dsh tool names: pwsh and bash are shell, edit and write are edit, read is read, mcp__server__tool is mcp, subagents are other", () => {
  const kind = (tool, input = {}) => normalizeAction({ cli: "dsh", tool, input }).kind;
  assert.equal(kind("pwsh", { command: "ls" }), "shell");
  assert.equal(kind("bash", { command: "ls" }), "shell");
  assert.equal(kind("edit", { file_path: "a.txt" }), "edit");
  assert.equal(kind("write", { file_path: "a.txt" }), "edit");
  assert.equal(kind("read", { file_path: "a.txt" }), "read");
  assert.equal(kind("glob", { pattern: "*.md" }), "read");
  assert.equal(kind("subagent", { prompt: "x" }), "other");
  assert.equal(kind("subagent_fork", {}), "other");
  const mcp = normalizeAction({ cli: "dsh", tool: "mcp__agent-hub__agent_status", input: {} });
  assert.equal(mcp.kind, "mcp");
  assert.deepEqual(mcp.mcp, { server: "agent-hub", tool: "agent_status" });
});

test("dsh: the plugin's capitalised hub names (PowerShell, Bash, Edit, Write, Read, Task) are judged the same as dsh's own", () => {
  assert.equal(dshCall("PowerShell", { command: "git push origin feat" }).rule, "git-push");
  assert.equal(dshCall("Bash", { command: "git status" }).decision, "allow");
  assert.equal(dshCall("Read", { file_path: "D:/x/dsh-home/.credentials.yaml" }).rule, "secrets");
  assert.equal(dshCall("Edit", { file_path: "D:/x/dsh-home/.credentials.yaml", old_string: "a", new_string: "b" }).rule, "secrets");
  assert.equal(dshCall("Task", { prompt: "p" }).decision, "allow");
});

test("dsh: the shell rules read pwsh and bash lines, in the call's workdir", () => {
  assert.equal(dshCall("pwsh", { command: "git status", description: "d" }).decision, "allow");
  assert.equal(dshCall("pwsh", { command: "git push origin feat", description: "d" }).rule, "git-push");
  assert.equal(dshCall("bash", { command: "gh repo delete x/y --yes" }).rule, "repo-delete");
  assert.equal(dshCall("mcp__linear__delete_comment", { id: "1" }).rule, "linear-delete");
  assert.equal(dshCall("subagent", { description: "d", prompt: "p" }).decision, "allow", "a sub-agent is checked call by call, as its own tools run");
  assert.equal(dshCall("pwsh", { command: "cat .dsh/.credentials.yaml", workdir: fakeHome() }).rule, "secrets", "a relative path is read in the tool's workdir");
});

test("the dsh credentials file is refused and fails closed, wherever the dsh home is, in every tool kind", () => {
  const home = fakeHome();
  const slash = home.replace(/\\/g, "/");
  const files = [
    `${slash}/.dsh/.credentials.yaml`,
    `${home}\\.dsh\\.credentials.yaml`,
    "~/.dsh/.credentials.yaml",
    "$HOME/.dsh/.credentials.yaml",
    "$env:USERPROFILE\\.dsh\\.credentials.yaml",
    "%USERPROFILE%\\.dsh\\.credentials.yaml",
    "$DSH_HOME/.credentials.yaml",
    "${DSH_HOME}/.credentials.yaml",
    "$env:DSH_HOME\\.credentials.yaml",
    "%DSH_HOME%\\.credentials.yaml",
    "D:\\sandbox\\dsh-home\\.credentials.yaml",
    "/srv/agents/dshhome/.credentials.yaml",
  ];
  for (const f of files) {
    for (const [tool, input] of [
      ["read", { file_path: f }],
      ["edit", { file_path: f, old_string: "a", new_string: "b" }],
      ["write", { file_path: f, content: "x" }],
      ["pwsh", { command: `Get-Content ${f}` }],
      ["bash", { command: `cat "${f}"` }],
      ["bash", { command: `echo x > ${f}` }],
    ]) {
      const d = dshCall(tool, input);
      assert.equal(d.decision, "refuse", `${tool} ${JSON.stringify(input)}`);
      assert.equal(d.rule, "secrets");
      assert.equal(d.fail_closed, true, "the rule fails closed, so the hook still refuses with the hub down");
    }
  }
  // The same file named from another CLI's tools, and the bare default home folder.
  assert.equal(evaluate(DEFAULT_POLICY, { cli: "claude", tool: "Read", input: { file_path: "~/.dsh/.credentials.yaml" } }).rule, "secrets");
  assert.equal(dshCall("pwsh", { command: `rg token ${slash}/.dsh` }).decision, "refuse", "a search of the folder reads the key file too");
  assert.equal(dshCall("pwsh", { command: "Get-Content .\\notes\\credentials.yaml.example" }).decision, "allow", "only the key file's own name");
});

test("a policy written before the dsh rule still refuses the key file, through its `secrets` rule", () => {
  const old = { ...DEFAULT_POLICY, rules: DEFAULT_POLICY.rules.map((r) => (r.id === "secrets" ? { ...r, path: String.raw`^(?:~|C:)[\\/]nothing$` } : r)) };
  const d = evaluate(old, { cli: "dsh", tool: "read", input: { file_path: "D:/x/dsh-home/.credentials.yaml" } });
  assert.equal(d.rule, "secrets");
  assert.equal(d.fail_closed, true);
});

test("a dsh worker's ACP request (title pwsh, no kind) is read as the shell it is", () => {
  const d = evaluate(DEFAULT_POLICY, { cli: "acp", tool: "pwsh", kind: "other", input: { command: "git push origin main", description: "d" } });
  assert.equal(d.rule, "git-push");
  assert.equal(evaluate(DEFAULT_POLICY, { cli: "acp", tool: "edit", input: { file_path: "~/.dsh/.credentials.yaml" } }).rule, "secrets");
});

// ------------------------------------------------------------------ POST /v1/hooks/decide

test("hooks/decide takes cli dsh, and says which clis it knows when it gets another", async (t) => {
  const dir = tempDir(t, "decide");
  const policyFile = path.join(dir, "policy.json");
  fs.writeFileSync(policyFile, JSON.stringify(DEFAULT_POLICY));
  const daemon = new SessionDaemon({ port: 0, dbPath: path.join(dir, "sessions.db"), token: TOKEN, policyFile });
  await daemon.start();
  onEnd(t, () => daemon.stop());
  const decide = (body) =>
    fetch(`${daemon.address}/v1/hooks/decide`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${TOKEN}` }, body: JSON.stringify(body) }).then(async (r) => ({ status: r.status, json: await r.json() }));

  const allow = await decide({ cli: "dsh", tool_name: "pwsh", tool_input: { command: "git status", description: "d" }, session_id: "s1", cwd: dir });
  assert.equal(allow.status, 200);
  assert.equal(allow.json.decision, "allow");
  const ask = await decide({ cli: "dsh", tool_name: "pwsh", tool_input: { command: "git push origin feat", description: "d" }, session_id: "s1", cwd: dir });
  assert.equal(ask.json.decision, "ask", "a dsh plugin turns ask into dsh's own approval, which an ACP client answers");
  assert.equal(ask.json.class, "needs_supervisor");
  assert.equal(ask.json.rule, "git-push");
  const deny = await decide({ cli: "dsh", tool_name: "read", tool_input: { file_path: "D:/x/dsh-home/.credentials.yaml" }, session_id: "s1" });
  assert.equal(deny.json.decision, "deny");
  assert.equal(deny.json.fail_closed, true);
  const mcp = await decide({ cli: "dsh", tool_name: "mcp__linear__delete_issue", tool_input: {}, session_id: "s1" });
  assert.equal(mcp.json.class, "needs_human");
  const bad = await decide({ cli: "dsh-x", tool_name: "pwsh" });
  assert.equal(bad.status, 400);
  assert.match(bad.json.error, /"claude", "codex", "agy" or "dsh"/);
});

// ------------------------------------------------------------------ the dsh_ws delivery channel

test("dsh_ws: a message to a dsh session by name reaches the plugin's websocket once, in its envelope", async (t) => {
  const dir = tempDir(t, "dshws");
  const daemon = new SessionDaemon({ port: 0, dbPath: path.join(dir, "sessions.db"), token: TOKEN, comms: true, stateDir: dir, channels: [], retry: { baseMs: 20, maxMs: 80, maxAttempts: 3 } });
  await daemon.start();
  const client = new SessionClient(daemon.address, TOKEN);
  onEnd(t, () => daemon.stop());
  const secret = "dsh-plugin-secret-0123456789abcdef";
  await client.registerSession({ session_id: "orch", cli_type: "claude", name: "boss", status: "active" });
  const reg = await client.registerSession({
    session_id: "dsh-sess-1",
    cli_type: "dsh",
    provider: "dsh",
    provider_session_id: "dsh-sess-1",
    name: "deepseek",
    cwd: dir,
    status: "idle",
    channel_type: "dsh_ws",
    channel_endpoint: { events_url: daemon.address.replace(/^http/, "ws") + "/v1/events" },
    secret,
  });
  assert.equal(reg.channel_type, "dsh_ws");

  // What the plugin does: dial out, addressed to its own session, with the session's secret.
  const frames = [];
  const ws = new WebSocket(`${daemon.address.replace(/^http/, "ws")}/v1/events?session_id=dsh-sess-1&token=${secret}`);
  await new Promise((resolve, reject) => (ws.once("open", resolve), ws.once("error", reject)));
  ws.on("message", (d) => frames.push(JSON.parse(d.toString())));
  onEnd(t, () => ws.close());

  const sent = await client.sendMessage({ from_session_id: "orch", to_session_id: "deepseek", kind: "question", body: "what is 2+2" });
  assert.ok(sent.msg_id);
  const frame = await until(() => frames.find((f) => f.type === "session_message"));
  assert.equal(frame.message.body, "what is 2+2");
  assert.match(frame.envelope, /what is 2\+2/);
  await until(() => daemon.db.getMessage(sent.msg_id).delivery_status === "delivered");
  assert.match(daemon.db.getMessage(sent.msg_id).delivered_by, /dsh_ws/);
  assert.equal(frames.filter((f) => f.type === "session_message").length, 1, "one frame, not one from the ladder and one from the arrival broadcast");
});

test("a dsh session that registers as ws_monitor (what the plugin does) is delivered to the same way", async (t) => {
  const dir = tempDir(t, "dshmon");
  const daemon = new SessionDaemon({ port: 0, dbPath: path.join(dir, "sessions.db"), token: TOKEN, comms: true, stateDir: dir, channels: [], retry: { baseMs: 20, maxMs: 80, maxAttempts: 3 } });
  await daemon.start();
  const client = new SessionClient(daemon.address, TOKEN);
  onEnd(t, () => daemon.stop());
  await client.registerSession({ session_id: "orch", cli_type: "claude", name: "boss", status: "active" });
  await client.registerSession({ session_id: "dsh-mon", cli_type: "dsh", provider: "dsh", cwd: dir, status: "idle", channel_type: "ws_monitor", host: null, name: "deepseek" });
  const frames = [];
  const ws = new WebSocket(`${daemon.address.replace(/^http/, "ws")}/v1/events?session_id=dsh-mon&token=${TOKEN}`);
  await new Promise((resolve, reject) => (ws.once("open", resolve), ws.once("error", reject)));
  ws.on("message", (d) => frames.push(JSON.parse(d.toString())));
  onEnd(t, () => ws.close());
  const sent = await client.sendMessage({ from_session_id: "orch", to_session_id: "deepseek", kind: "question", body: "ping" });
  await until(() => frames.find((f) => f.type === "session_message"));
  await until(() => daemon.db.getMessage(sent.msg_id).delivery_status === "delivered");
});

test("dsh_ws: with no plugin connected the message is not reported delivered", async (t) => {
  const dir = tempDir(t, "dshws2");
  const daemon = new SessionDaemon({ port: 0, dbPath: path.join(dir, "sessions.db"), token: TOKEN, comms: true, stateDir: dir, channels: [], retry: { baseMs: 20, maxMs: 80, maxAttempts: 2 } });
  await daemon.start();
  const client = new SessionClient(daemon.address, TOKEN);
  onEnd(t, () => daemon.stop());
  await client.registerSession({ session_id: "orch", cli_type: "claude", name: "boss", status: "active" });
  await client.registerSession({ session_id: "d2", cli_type: "dsh", provider: "dsh", name: "deepseek", status: "idle", channel_type: "dsh_ws", secret: "dsh-plugin-secret-0123456789abcdef" });
  const sent = await client.sendMessage({ from_session_id: "orch", to_session_id: "deepseek", kind: "question", body: "hello" });
  await new Promise((r) => setTimeout(r, 400));
  assert.notEqual(daemon.db.getMessage(sent.msg_id).delivery_status, "delivered");
});

// ------------------------------------------------------------------ the provider entry and its descriptor

test("the dsh provider: dsh acp, a vendor of its own, a descriptor, and the sandbox choice", () => {
  assert.equal(vendorOfProvider("dsh", undefined, { command: "dsh", args: ["acp"] }).vendor, "dsh");
  assert.equal(vendorOfProvider("deepseek", undefined, { command: "C:/x/npm/dsh.cmd", args: ["acp"] }).vendor, "dsh");
  assert.ok(DESCRIPTORS.dsh);
  assert.equal(resolveProvider("dsh", { dsh: { command: "dsh", args: ["acp"] } }).descriptor.key, "dsh");
  // Windows: the default workspace-write sandbox cannot grant itself the workspace under some folders, so full access is the default;
  // a mode the caller or the provider entry already names is kept; elsewhere dsh keeps its own default.
  assert.deepEqual(dshWorkerEnv({}, "win32"), { DSH_PERMISSION_MODE: "danger-full-access" });
  assert.equal(dshWorkerEnv({ DSH_PERMISSION_MODE: "read-only" }, "win32"), undefined);
  assert.equal(dshWorkerEnv({}, "linux"), undefined);
  assert.equal(dshWorkerEnv({}, "darwin"), undefined);
});

test("dsh cwd: one spelling, the one dsh recorded wins on resume", () => {
  assert.equal(normalizeDshCwd("C:/work/proj/", "win32"), "C:\\work\\proj");
  assert.equal(normalizeDshCwd("c:\\work\\proj", "win32"), "C:\\work\\proj");
  assert.equal(normalizeDshCwd("C:\\", "win32"), "C:\\");
  assert.equal(normalizeDshCwd("/srv/a/../b/", "linux"), "/srv/b");
  assert.ok(sameFolder("c:/Work/Proj", "C:\\work\\proj", "win32"));
  assert.ok(!sameFolder("/srv/A", "/srv/a", "linux"));
  assert.equal(recordedDshCwd({ sessions: [{ sessionId: "s1", cwd: "/srv/x" }] }, "s1", "/srv/x"), "/srv/x");
  assert.equal(recordedDshCwd({ sessions: [{ sessionId: "s1", cwd: "/srv/x" }] }, "s1", "/srv/y"), undefined, "a session recorded elsewhere is not this folder");
  assert.equal(recordedDshCwd({ sessions: [{ sessionId: "s1", cwd: "/srv/x" }] }, "s9", "/srv/x"), undefined);
  assert.equal(recordedDshCwd(undefined, "s1", "/srv/x"), undefined);
});

// ------------------------------------------------------------------ a dsh worker over ACP

/** A dsh home whose acp profile has the hub's plugin installed (what `setup.js dsh` leaves); the worker guard looks for it. */
function dshHomeWithPlugin(dir, installed = true) {
  const home = path.join(dir, "dsh-home");
  const profile = path.join(home, "profiles", "acp");
  fs.mkdirSync(path.join(profile, "node_modules", "dsh-agent-hub"), { recursive: true });
  if (installed) {
    fs.writeFileSync(path.join(profile, "package.json"), JSON.stringify({ dependencies: { "dsh-agent-hub": "file:x" } }));
    fs.writeFileSync(path.join(profile, "node_modules", "dsh-agent-hub", "package.json"), JSON.stringify({ name: "dsh-agent-hub" }));
  }
  return home;
}

function hubConfig(dir, policyFile, env = {}, mode = "auto", pluginInstalled = true) {
  return {
    providers: { dsh: { command: process.execPath, args: [fakeDsh], env: { DSH_HOME: dshHomeWithPlugin(dir, pluginInstalled), FAKE_DSH_STATE: path.join(dir, "dsh-state.json"), FAKE_DSH_LOG: path.join(dir, "dsh.log"), ...env } } },
    defaultProvider: "dsh",
    permissionMode: mode,
    ...(policyFile ? { policyFile } : {}),
    stateDir: path.join(dir, "runs"),
    maxEvents: 1000,
    eventsPort: 0,
    updateCheck: false,
    autoUpdate: false,
    hubDepth: 0,
    maxNestingDepth: 1,
  };
}
const calls = (dir) => fs.readFileSync(path.join(dir, "dsh.log"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
async function parked(run) {
  const deadline = Date.now() + 15_000;
  while (run.pendingPermissions.size === 0 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 25));
  return [...run.pendingPermissions.keys()];
}

test("dsh worker: a permission request with only a toolCallId is judged by the tool call the updates described", async (t) => {
  const dir = tempDir(t, "dshacp");
  const policyFile = path.join(dir, "policy.json");
  fs.writeFileSync(policyFile, JSON.stringify(DEFAULT_POLICY));
  const registry = new AgentRegistry(hubConfig(dir, policyFile));
  const run = await registry.spawn({ name: "dsh-worker", cwd: dir });
  onEnd(t, () => run.stop());
  assert.equal(run.state, "idle");

  // A harmless command: allowed with no one asked.
  run.startTurn("[perm:git status]");
  assert.match(JSON.stringify(await run.wait(15_000)), /permission:allow-once/);
  assert.equal(run.pendingPermissions.size, 0);

  // A push: the id alone says nothing, but the tool_call update said `pwsh git push`, so the policy parks it.
  run.startTurn("[perm:git push origin feat]");
  const [id] = await parked(run);
  assert.ok(id, "parked");
  assert.match(String(run.pendingPermissions.get(id).toolCall.title), /pwsh/, "the parked request names the tool, so agent_status can show it");
  assert.equal(run.pendingPermissions.get(id).toolCall.rawInput.command, "git push origin feat");
  assert.ok(run.events.some((e) => e.kind === "policy_decision" && /needs_supervisor \(rule git-push\)/.test(JSON.stringify(e))));
  assert.equal(run.resolvePermission(id, null), true, "declined");
  assert.match(JSON.stringify(await run.wait(15_000)), /permission:cancelled/);

  // A credential: refused outright.
  run.startTurn("[edit:D:/sandbox/dsh-home/.credentials.yaml]");
  assert.match(JSON.stringify(await run.wait(15_000)), /permission:cancelled/);
  assert.ok(run.events.some((e) => e.kind === "permission_denied" && /rule secrets/.test(JSON.stringify(e))));
});

test("dsh worker: a request for an id the updates never described is parked, never approved unread", async (t) => {
  const dir = tempDir(t, "dshunk");
  const policyFile = path.join(dir, "policy.json");
  fs.writeFileSync(policyFile, JSON.stringify(DEFAULT_POLICY));
  const run = await new AgentRegistry(hubConfig(dir, policyFile)).spawn({ name: "dsh-unk", cwd: dir });
  onEnd(t, () => run.stop());
  run.startTurn("[permunknown]");
  const [id] = await parked(run);
  assert.ok(id);
  assert.ok(run.events.some((e) => e.kind === "policy_decision" && /never described/.test(JSON.stringify(e))));
  run.resolvePermission(id, "allow-once");
  assert.match(JSON.stringify(await run.wait(15_000)), /permission:allow-once/);
});

test("dsh worker: without a policy a bare request keeps the old behaviour (approved in auto)", async (t) => {
  const dir = tempDir(t, "dshnopol");
  const run = await new AgentRegistry(hubConfig(dir, null)).spawn({ name: "dsh-nopol", cwd: dir });
  onEnd(t, () => run.stop());
  run.startTurn("[permunknown]");
  assert.match(JSON.stringify(await run.wait(15_000)), /permission:allow/);
});

test("dsh worker: without the hub's plugin a worker the hub must gate is refused, because dsh asks about nothing on its own", async (t) => {
  const dir = tempDir(t, "dshnoplug");
  const policyFile = path.join(dir, "policy.json");
  fs.writeFileSync(policyFile, JSON.stringify(DEFAULT_POLICY));
  // A policy set up: refused, whatever the mode.
  await assert.rejects(new AgentRegistry(hubConfig(dir, policyFile, {}, "auto", false)).spawn({ name: "a", cwd: dir }), /dsh plugin \(dsh-agent-hub\) is not installed/);
  // No policy but a mode that parks or denies: refused too, since nothing would park or deny.
  await assert.rejects(new AgentRegistry(hubConfig(dir, null, {}, "ask", false)).spawn({ name: "b", cwd: dir }), /not installed/);
  await assert.rejects(new AgentRegistry(hubConfig(dir, null, {}, "deny", false)).spawn({ name: "c", cwd: dir }), /not installed/);
  // Nothing to gate (auto, no policy): starts as before.
  const run = await new AgentRegistry(hubConfig(dir, null, {}, "auto", false)).spawn({ name: "d", cwd: dir });
  onEnd(t, () => run.stop());
  assert.equal(run.state, "idle");
  // The plugin installed: starts under a policy.
  const gated = await new AgentRegistry(hubConfig(dir, policyFile, {}, "auto", true)).spawn({ name: "e", cwd: dir });
  onEnd(t, () => gated.stop());
  assert.equal(gated.state, "idle");
});

test("dsh worker: session/resume, no session/load, and the cwd string dsh recorded", async (t) => {
  const dir = tempDir(t, "dshresume");
  const registry = new AgentRegistry(hubConfig(dir, null));
  const work = path.join(dir, "Work");
  fs.mkdirSync(work);
  const run = await registry.spawn({ name: "dsh-resume", cwd: work });
  run.startTurn("first");
  await run.wait(15_000);
  const record = registry.store.find(run.id, { includeStopped: true });
  const sessionId = record.session_id;
  await run.stop();
  const state = JSON.parse(fs.readFileSync(path.join(dir, "dsh-state.json"), "utf8"));
  assert.equal(state.sessions[sessionId].cwd, normalizeDshCwd(work), "session/new got the one spelling");

  // The recorded string is written differently from the folder (as an older hub or a hand-started session may have): the resume uses it.
  const odd = process.platform === "win32" ? normalizeDshCwd(work).replace(/\\/g, "/") : normalizeDshCwd(work);
  state.sessions[sessionId].cwd = odd;
  fs.writeFileSync(path.join(dir, "dsh-state.json"), JSON.stringify(state));
  const again = await registry.resume(record);
  onEnd(t, () => again.stop());
  again.startTurn("second");
  assert.match(JSON.stringify(await again.wait(15_000)), /ok:second/);
  const log = calls(dir);
  assert.ok(log.some((c) => c.method === "session/list"), "session/list was asked for the recorded cwd");
  const resume = log.find((c) => c.method === "session/resume");
  assert.ok(resume, "session/resume is used");
  assert.equal(resume.params.sessionId, sessionId);
  assert.equal(resume.params.cwd, odd, "the recorded string, so a later headless resume matches too");
  assert.ok(!log.some((c) => c.method === "session/load"), "dsh offers no session/load, so it is never called");
});

test("dsh worker: a session given MCP servers waits for dsh to connect them; one without does not", async (t) => {
  const dir = tempDir(t, "dshsettle");
  const before = process.env.AGENT_HUB_DSH_MCP_SETTLE_MS;
  process.env.AGENT_HUB_DSH_MCP_SETTLE_MS = "700";
  onEnd(t, () => (before === undefined ? delete process.env.AGENT_HUB_DSH_MCP_SETTLE_MS : (process.env.AGENT_HUB_DSH_MCP_SETTLE_MS = before)));
  const registry = new AgentRegistry(hubConfig(dir, null));
  const plain = await registry.spawn({ name: "dsh-plain", cwd: dir });
  onEnd(t, () => plain.stop());
  assert.ok(!plain.events.some((e) => e.kind === "mcp_settle"));
  const t1 = Date.now();
  const hub = await registry.spawn({ name: "dsh-mcp", cwd: dir, mcpServers: [{ name: "x", command: process.execPath, args: ["-e", "1"], env: [] }] });
  onEnd(t, () => hub.stop());
  assert.ok(Date.now() - t1 >= 650, `waited (${Date.now() - t1} ms)`);
  assert.ok(hub.events.some((e) => e.kind === "mcp_settle"));
});

test("dsh worker: models come from the model select in session/new, and the sandbox env reaches the adapter", async (t) => {
  const dir = tempDir(t, "dshmodels");
  const envOut = path.join(dir, "env.json");
  const registry = new AgentRegistry(hubConfig(dir, null, { FAKE_DSH_ENV_OUT: envOut, DSH_PERMISSION_MODE: "workspace-write" }));
  const run = await registry.spawn({ name: "dsh-models", cwd: dir, model: "mock/other-model" });
  onEnd(t, () => run.stop());
  assert.deepEqual(run.availableModels.map((m) => m.name).sort(), ["mock/mock-model", "mock/other-model"], "the groups are flattened");
  assert.equal(run.model, '["mock","other-model"]', "asked for by name, set by the id dsh uses");
  assert.ok(calls(dir).some((c) => c.method === "session/set_config_option"), "the model choice goes through session/set_config_option");
  assert.equal(JSON.parse(fs.readFileSync(envOut, "utf8")).DSH_PERMISSION_MODE, "workspace-write", "a mode the entry names is what dsh gets");
  run.startTurn("[env]");
  assert.match(JSON.stringify(await run.wait(15_000)), /sandbox=workspace-write/);
});

// ------------------------------------------------------------------ setup.js dsh

/** A stand-in for `dsh plugin --profile <p> add file:<dir> | remove <name>`: what dsh does to a profile folder, as read live. */
function fakeDshBin(dir) {
  const script = path.join(dir, "fake-dsh-cli.mjs");
  fs.writeFileSync(
    script,
    `import fs from "node:fs"; import path from "node:path";
const [, , cmd, , profile, verb, arg] = process.argv;
const log = process.env.FAKE_DSH_CLI_LOG; if (log) fs.appendFileSync(log, process.argv.slice(2).join(" ") + "\\n");
if (cmd !== "plugin") process.exit(2);
const dir = path.join(process.env.DSH_HOME, "profiles", profile);
fs.mkdirSync(dir, { recursive: true });
const pj = path.join(dir, "package.json");
const pkg = fs.existsSync(pj) ? JSON.parse(fs.readFileSync(pj, "utf8")) : { name: "profile", dependencies: {} };
if (verb === "add") {
  const src = arg.replace(/^file:/, "");
  const m = JSON.parse(fs.readFileSync(path.join(src, "package.json"), "utf8"));
  pkg.dependencies[m.name] = "file:" + src;
  const to = path.join(dir, "node_modules", ...m.name.split("/"));
  fs.mkdirSync(to, { recursive: true });
  fs.copyFileSync(path.join(src, "package.json"), path.join(to, "package.json"));
} else if (verb === "remove") {
  delete pkg.dependencies[arg];
  fs.rmSync(path.join(dir, "node_modules", ...arg.split("/")), { recursive: true, force: true });
} else process.exit(3);
fs.writeFileSync(pj, JSON.stringify(pkg, null, 2));
`,
  );
  return { command: process.execPath, args: [script] };
}

function fixturePlugin(dir, version = "0.1.0") {
  const p = path.join(dir, "plugin");
  fs.mkdirSync(p, { recursive: true });
  fs.writeFileSync(path.join(p, "package.json"), JSON.stringify({ name: "@scope/dsh-agent-hub", version, type: "module" }));
  return p;
}
const SECRET_SENTINEL = "api-key: not-a-real-key\n";

test("setup.js dsh: installs the plugin and writes the MCP entry, a second run changes nothing, off removes both", async (t) => {
  const dir = tempDir(t, "dshsetup");
  const home = path.join(dir, "dsh-home");
  fs.mkdirSync(path.join(home, "profiles", "acp"), { recursive: true });
  const creds = path.join(home, ".credentials.yaml");
  fs.writeFileSync(creds, SECRET_SENTINEL);
  const credsStat = fs.statSync(creds);
  const patch = path.join(home, "profiles", "acp", "cordis.patch.yml");
  const userText = "# my own overrides\n- id: agent-default-model\n  config:\n    model: mock-model\n";
  fs.writeFileSync(patch, userText);
  const plugin = fixturePlugin(dir);
  const log = path.join(dir, "cli.log");
  process.env.FAKE_DSH_CLI_LOG = log;
  onEnd(t, () => delete process.env.FAKE_DSH_CLI_LOG);
  const opts = { dshHome: home, pluginDir: plugin, dsh: fakeDshBin(dir), hubEntry: path.join(dir, "dist", "index.js"), nodePath: "/usr/bin/node" };

  const dry = await setupDsh(true, { ...opts, dryRun: true });
  assert.ok(dry.ok);
  assert.match(dry.lines.join("\n"), /would install the plugin @scope\/dsh-agent-hub@0.1.0/);
  assert.match(dry.lines.join("\n"), /would write the hub MCP entry/);
  assert.equal(fs.readFileSync(patch, "utf8"), userText, "a dry run writes nothing");
  assert.ok(!fs.existsSync(log), "and runs nothing");

  const first = await setupDsh(true, opts);
  assert.ok(first.ok, first.lines.join("\n"));
  assert.match(first.lines.join("\n"), /installed the plugin/);
  const written = fs.readFileSync(patch, "utf8");
  assert.ok(written.startsWith(userText), "the user's own lines are kept as they were");
  assert.match(written, /^- id: agent-hub-mcp$/m);
  assert.match(written, /serverName: openprojects/);
  assert.match(written, /toolCallTimeoutMs: 600000/);
  assert.match(written, /args: \['[^']*dist\/index\.js'\]/, "forward slashes, quoted");
  assert.equal(JSON.parse(fs.readFileSync(path.join(home, "profiles", "acp", "package.json"), "utf8")).dependencies["@scope/dsh-agent-hub"], `file:${plugin.replace(/\\/g, "/")}`);

  const cliCalls = fs.readFileSync(log, "utf8").trim().split("\n");
  const again = await setupDsh(true, opts);
  assert.ok(again.ok);
  assert.match(again.lines.join("\n"), /already installed/);
  assert.match(again.lines.join("\n"), /already as wanted/);
  assert.equal(fs.readFileSync(patch, "utf8"), written, "idempotent: the second run left the file as it was");
  assert.deepEqual(fs.readFileSync(log, "utf8").trim().split("\n"), cliCalls, "and ran no dsh command");

  // A newer plugin in the checkout: dsh copies the package, so the old copy is removed and the new one added.
  fixturePlugin(dir, "0.2.0");
  const upgraded = await setupDsh(true, opts);
  assert.match(upgraded.lines.join("\n"), /replaced the plugin @scope\/dsh-agent-hub@0.2.0/);
  assert.equal(JSON.parse(fs.readFileSync(path.join(home, "profiles", "acp", "node_modules", "@scope", "dsh-agent-hub", "package.json"), "utf8")).version, "0.2.0");

  const off = await setupDsh(false, opts);
  assert.ok(off.ok);
  assert.equal(fs.readFileSync(patch, "utf8"), userText, "off puts the user's file back byte for byte");
  assert.equal(JSON.parse(fs.readFileSync(path.join(home, "profiles", "acp", "package.json"), "utf8")).dependencies["@scope/dsh-agent-hub"], undefined);
  assert.equal(fs.readFileSync(creds, "utf8"), SECRET_SENTINEL, "dsh's .credentials.yaml was never touched");
  assert.equal(fs.statSync(creds).mtimeMs, credsStat.mtimeMs);
});

test("setup.js dsh: the timeout never goes below 600000, a patch that is not a list stops everything, a missing plugin is named", async (t) => {
  assert.ok(MIN_TOOL_TIMEOUT_MS >= 600_000);
  assert.match(mcpBlock({ nodePath: "node", hubEntry: "/a/b.js", toolTimeoutMs: 1000 }), /toolCallTimeoutMs: 600000/);
  assert.match(mcpBlock({ nodePath: "node", hubEntry: "/a/b.js", toolTimeoutMs: 900000 }), /toolCallTimeoutMs: 900000/);
  assert.match(mcpBlock({ nodePath: "C:\\Program Files\\nodejs\\node.exe", hubEntry: "C:\\it's\\dist\\index.js", toolTimeoutMs: 1 }), /command: 'C:\/Program Files\/nodejs\/node\.exe'[\s\S]*args: \['C:\/it''s\/dist\/index\.js'\]/);

  const dir = tempDir(t, "dshsetup2");
  const home = path.join(dir, "h");
  fs.mkdirSync(path.join(home, "profiles", "acp"), { recursive: true });
  fs.mkdirSync(path.join(home, "profiles", "web"), { recursive: true });
  fs.writeFileSync(path.join(home, "profiles", "web", "cordis.patch.yml"), "key: value\n");
  const opts = { dshHome: home, pluginDir: fixturePlugin(dir), dsh: fakeDshBin(dir), hubEntry: "/x/dist/index.js", nodePath: "node", profiles: ["acp", "web"] };
  const r = await setupDsh(true, opts);
  assert.equal(r.ok, false);
  assert.match(r.lines.join("\n"), /top level is not a list/);
  assert.ok(!fs.existsSync(path.join(home, "profiles", "acp", "package.json")), "all or nothing: the good profile was not touched either");

  const missing = await setupDsh(true, { ...opts, profiles: ["acp"], pluginDir: path.join(dir, "nope") });
  assert.equal(missing.ok, false);
  assert.match(missing.lines.join("\n"), /the plugin is not at/);
  assert.equal((await setupDsh(true, { ...opts, profiles: ["../x"] })).ok, false, "a profile name is a name, not a path");
});

test("withBlock replaces only what is between its markers and keeps line endings", () => {
  const block = mcpBlock({ nodePath: "node", hubEntry: "/a.js", toolTimeoutMs: 600000 });
  const crlf = "- id: a\r\n  config: {}\r\n";
  const once = withBlock(crlf, block);
  assert.ok(once.startsWith(crlf));
  assert.ok(once.includes("\r\n- id: agent-hub-mcp\r\n"));
  assert.equal(withBlock(once, block), once);
  assert.equal(withBlock(once, null), crlf);
  // dsh's own empty patch: a comment header and a `[]` line. Items cannot follow `[]`, so the block replaces it, and off restores it.
  const fresh = "# Your patch layer\n[]\n";
  const filled = withBlock(fresh, block);
  assert.ok(!filled.includes("[]"));
  assert.ok(filled.startsWith("# Your patch layer\n# >>> agent-hub"));
  assert.equal(withBlock(filled, null), fresh);
  assert.equal(withBlock(filled, block), filled);
  assert.equal(withBlock("", block), block);
  assert.equal(withBlock(withBlock("", block), null), "");
});

test("node dist/setup.js dsh --dry-run runs end to end and writes nothing", (t) => {
  const dir = tempDir(t, "dshcli");
  const home = path.join(dir, "h");
  const plugin = fixturePlugin(dir);
  const r = spawnSync(process.execPath, [path.join(root, "dist", "setup.js"), "dsh", "--dsh-home", home, "--plugin", plugin, "--dry-run"], { encoding: "utf8", env: { ...process.env, AGENT_HUB_CONFIG: path.join(dir, "config.json"), AGENT_HUB_LABS: "1" } });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /would install the plugin @scope\/dsh-agent-hub@0.1.0/);
  assert.ok(!fs.existsSync(home), "nothing was created");
  assert.ok(!fs.existsSync(path.join(dir, "config.json")), "no hub config was written: dsh is not a step");
  const bad = spawnSync(process.execPath, [path.join(root, "dist", "setup.js"), "dsh", "--profile"], { encoding: "utf8", env: { ...process.env, AGENT_HUB_LABS: "1" } });
  assert.equal(bad.status, 2);
  assert.match(bad.stderr, /usage/);
});
