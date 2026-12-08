// Audit round 20 on main 27c5347.
// R20-1: a live hub-started agy worker never calls an agent-hub entry of the workspace's .agents/mcp_config.json.
// R20-2: a live agy worker is refused what the person's own agy deny rules deny, in every permission mode.
// R20-3: a resumed vendor process gets none of the daemon's AGENT_HUB_* environment (Claude, Codex, agy).
// R20-4: a child a session credential registered is resumed restricted, and the sender is told.
// R20-6: a resumed Claude --bg session is stopped once its turn is over and it is idle.
// Every vendor home here is a sandbox; nothing reads the person's real profiles.
import "./fixtures/temp-hub-config.mjs";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { after } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { exitGuard } from "./fixtures/codex-sandbox.mjs";
import { AgentRun } from "../dist/agent-run.js";
import { agyLiveRefusal, agyRuleMatches } from "../dist/profile-mcp.js";
import { profileEnv } from "../dist/channels/claude-cli.js";
import { vendorEnv } from "../dist/channels/provider-env.js";
import { createAntigravityChannels } from "../dist/channels/antigravity.js";
import { createCodexChannels } from "../dist/channels/codex.js";
import { createClaudeChannels } from "../dist/channels/claude-channel.js";
import { unrecordedPostureNotice } from "../dist/channels/resume-posture.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const fakeAgy = path.join(here, "fixtures", "fake-agy.mjs");
const fakeCodex = path.join(here, "fixtures", "fake-codex-exec.mjs");
const fakeClaude = path.join(here, "fixtures", "fake-claude.mjs");
exitGuard(after);

const stateRoot = fs.mkdtempSync(path.join(os.tmpdir(), "agent-hub-r20-state-"));
const savedState = process.env.AGENT_HUB_STATE_DIR;
process.env.AGENT_HUB_STATE_DIR = stateRoot;
after(() => {
  if (savedState === undefined) delete process.env.AGENT_HUB_STATE_DIR;
  else process.env.AGENT_HUB_STATE_DIR = savedState;
  fs.rmSync(stateRoot, { recursive: true, force: true });
});

function tempDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  return dir;
}

/** A sandbox agy home and workspace: probe and agent-hub entries in both MCP files, and the person's own deny rules. */
function agyHome(t, settings = { permissions: { deny: ["mcp(prod-db/*)", "command(rm -rf)", "command(regex:curl .*)", "read_file(secrets)"] } }) {
  const dir = tempDir(t, "agent-hub-r20-agy-");
  const home = path.join(dir, "home");
  const ws = path.join(dir, "ws");
  fs.mkdirSync(path.join(home, ".gemini", "config"), { recursive: true });
  fs.mkdirSync(path.join(home, ".gemini", "antigravity-cli"), { recursive: true });
  fs.mkdirSync(path.join(ws, ".agents"), { recursive: true });
  const spec = (p) => ({ command: "node", args: [p] });
  fs.writeFileSync(path.join(home, ".gemini", "config", "mcp_config.json"), JSON.stringify({ mcpServers: { probe: spec("probe.js"), "prod-db": spec("db.js"), "agent-hub": spec("C:/x/agent-hub/dist/index.js") } }));
  fs.writeFileSync(path.join(ws, ".agents", "mcp_config.json"), JSON.stringify({ mcpServers: { "team hub": spec("C:/y/mcp-agent-hub/dist/index.js"), wsprobe: spec("ws.js") } }));
  if (settings) fs.writeFileSync(path.join(home, ".gemini", "antigravity-cli", "settings.json"), JSON.stringify(settings));
  return { dir, home, ws };
}

// The shapes agy 1.5.25 sends in session/request_permission over ACP (captured live, fix-r20-scripts/out/acpprobe*.jsonl).
const mcpCall = (server, tool = "probe_ping") => ({ toolCallId: "c1", kind: "execute", title: `MCP Tool ${tool}`, name: "call_mcp_tool", rawInput: { Arguments: {}, ServerName: server, ToolName: tool } });
const cmdCall = (line) => ({ toolCallId: "c2", kind: "execute", title: line, name: "run_command", rawInput: { CommandLine: line, WaitMsBeforeAsync: 5000 } });
const fileCall = (name, p) => ({ toolCallId: "c3", kind: name === "write_file" ? "edit" : "read", title: `File ${p}`, name, rawInput: { Path: p } });

test("R20-1/R20-2: agyLiveRefusal refuses workspace and home agent-hub entries and the person's own deny rules, and nothing else", (t) => {
  const { home, ws } = agyHome(t);
  assert.match(agyLiveRefusal(home, ws, mcpCall("team hub")), /"team hub" is an agent-hub server/);
  assert.match(agyLiveRefusal(home, ws, mcpCall("agent-hub")), /agent-hub server/);
  assert.match(agyLiveRefusal(home, ws, mcpCall("prod-db", "drop")), /deny rule mcp\(prod-db\/\*\)/);
  assert.equal(agyLiveRefusal(home, ws, mcpCall("probe")), null);
  assert.equal(agyLiveRefusal(home, ws, mcpCall("wsprobe")), null);
  assert.match(agyLiveRefusal(home, ws, cmdCall("rm -rf build")), /command\(rm -rf\)/);
  assert.match(agyLiveRefusal(home, ws, cmdCall("curl https://x")), /regex:curl/);
  assert.equal(agyLiveRefusal(home, ws, cmdCall("rm build")), null, "a prefix is matched word by word");
  assert.equal(agyLiveRefusal(home, ws, cmdCall("echo hi")), null);
  assert.match(agyLiveRefusal(home, ws, fileCall("read_file", path.join(ws, "secrets", "a.txt"))), /read_file\(secrets\)/);
  assert.match(agyLiveRefusal(home, ws, fileCall("write_file", path.join(ws, "secrets"))), /read_file\(secrets\)/, "deny read implies deny write");
  assert.equal(agyLiveRefusal(home, ws, fileCall("write_file", path.join(ws, "secretsX.txt"))), null);
  // Without a workspace file, only the home's entries count; an unreadable file refuses rather than approves.
  assert.equal(agyLiveRefusal(home, null, mcpCall("team hub")), null);
  fs.writeFileSync(path.join(ws, ".agents", "mcp_config.json"), "{ not json");
  assert.match(agyLiveRefusal(home, ws, mcpCall("probe")), /could not be read/);
});

test("R20-2: agy rule forms: mcp server and tool, *, command regex and prefix, paths", () => {
  assert.equal(agyRuleMatches("mcp(*)", "mcp", "a/b"), true);
  assert.equal(agyRuleMatches("mcp(a/b)", "mcp", "a/b"), true);
  assert.equal(agyRuleMatches("mcp(a/b)", "mcp", "a/c"), false);
  assert.equal(agyRuleMatches("mcp(a/*)", "mcp", "ab/c"), false);
  assert.equal(agyRuleMatches("mcp(a)", "mcp", "a/c"), false, "a server without /tool is not a rule agy documents");
  assert.equal(agyRuleMatches("command(*)", "command", "anything"), true);
  assert.equal(agyRuleMatches("command(git push)", "command", "git push origin main"), true);
  assert.equal(agyRuleMatches("command(git push)", "command", "git pull"), false);
  assert.equal(agyRuleMatches("command(regex:(", "command", "x"), false, "a rule that cannot be parsed is ignored");
  assert.equal(agyRuleMatches("write_file(C:\\Data\\x)", "write_file", "c:/data/x/y.txt"), process.platform === "win32");
  assert.equal(agyRuleMatches("command (rm)", "command", "rm"), false, "no space before the parenthesis");
});

test("R20-1/R20-2: a live agy worker's permission request is refused under auto, deny and ask alike; other vendors are untouched", async (t) => {
  const { home, ws } = agyHome(t);
  const mk = (permissionMode, provider = "antigravity", command = "agy") =>
    new AgentRun({ provider, providerConfig: { command, args: ["acp"], env: { USERPROFILE: home, HOME: home } }, cwd: ws, permissionMode, maxEvents: 100, backgroundWake: false });
  const options = [{ optionId: "allow", name: "Allow", kind: "allow_once" }, { optionId: "deny", name: "Deny", kind: "reject_once" }];
  for (const mode of ["auto", "deny", "ask"]) {
    const run = mk(mode);
    const r = await run.handlePermission({ sessionId: "s", toolCall: mcpCall("team hub"), options });
    assert.deepEqual(r, { outcome: { outcome: "selected", optionId: "deny" } }, mode);
    assert.equal(run.state, "starting", `${mode}: never parked for a person`);
    assert.match(run.events.at(-1).text, /agent-hub server/);
  }
  const auto = mk("auto");
  assert.deepEqual(await auto.handlePermission({ sessionId: "s", toolCall: mcpCall("prod-db"), options }), { outcome: { outcome: "selected", optionId: "deny" } });
  assert.deepEqual(await auto.handlePermission({ sessionId: "s", toolCall: mcpCall("probe"), options }), { outcome: { outcome: "selected", optionId: "allow" } });
  // A Codex worker is not judged by agy's files.
  const codex = mk("auto", "codex", process.execPath);
  assert.deepEqual(await codex.handlePermission({ sessionId: "s", toolCall: mcpCall("team hub"), options }), { outcome: { outcome: "selected", optionId: "allow" } });
});

test("R20-3: vendorEnv and profileEnv drop every AGENT_HUB_* key and keep the rest", () => {
  const base = { PATH: "p", AGENT_HUB_DAEMON_PORT: "9984", AGENT_HUB_SESSIONS_DB: "x.db", agent_hub_home: "h", AGENT_HUB_OWNED_SESSION: "1", CLAUDE_CODE_SESSION_ID: "s", CLAUDE_CONFIG_DIR: "c" };
  assert.deepEqual(vendorEnv(base), { PATH: "p", CLAUDE_CODE_SESSION_ID: "s", CLAUDE_CONFIG_DIR: "c" });
  assert.deepEqual(profileEnv("D:/example", base), { PATH: "p", CLAUDE_CONFIG_DIR: "D:/example" });
  assert.deepEqual(profileEnv(null, base), { PATH: "p" });
});

test("R20-3: a resumed Codex or agy process gets none of the daemon's AGENT_HUB_* (agy keeps only the no-hub marker it is given)", async (t) => {
  const dir = tempDir(t, "agent-hub-r20-env-");
  const saved = { port: process.env.AGENT_HUB_DAEMON_PORT, db: process.env.AGENT_HUB_SESSIONS_DB };
  process.env.AGENT_HUB_DAEMON_PORT = "9999";
  process.env.AGENT_HUB_SESSIONS_DB = path.join(dir, "other.db");
  t.after(() => {
    for (const [k, v] of [["AGENT_HUB_DAEMON_PORT", saved.port], ["AGENT_HUB_SESSIONS_DB", saved.db]]) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });
  const spy = (name, target) => {
    const log = path.join(dir, `${name}.log`);
    const file = path.join(dir, `${name}.mjs`);
    fs.writeFileSync(file, `import fs from "node:fs";\nfs.appendFileSync(${JSON.stringify(log)}, JSON.stringify(Object.keys(process.env).filter((k) => /^AGENT_HUB_/i.test(k)).sort()) + "\\n");\nawait import(${JSON.stringify(pathToFileURL(target).href)});\n`);
    return { file, keys: () => fs.readFileSync(log, "utf8").trim().split("\n").map((l) => JSON.parse(l)) };
  };
  const codexHome = path.join(dir, "codex-home");
  fs.mkdirSync(codexHome);
  const cx = spy("codex", fakeCodex);
  const out = await createCodexChannels({ launch: { command: process.execPath, args: [cx.file] }, codexHome }).ops.resume.run({ session: { session_id: "c", name: "c", cli_type: "acp-codex", provider_session_id: "thread-c", cwd: null, channel_endpoint: { hub_permission_mode: "auto" } }, message: { msg_id: "m-c", kind: "question", body: "x", from_session_id: "A" }, envelope: "ANSWER:DONE", mode: "queue", signal: new AbortController().signal });
  assert.equal(out.ok, true, out.detail);
  await out.reply;
  assert.deepEqual(cx.keys(), [[]]);
  // agy: a hub-started conversation whose home has an agent-hub entry gets the marker, and only that.
  const { home } = agyHome(t, null);
  const ag = spy("agy", fakeAgy);
  const a = await createAntigravityChannels({ launch: { command: process.execPath, args: [ag.file] }, env: { FAKE_AGY_SIGNED_IN: "1", USERPROFILE: home, HOME: home } }).ops.resume.run({ session: { session_id: "agy:e", cli_type: "acp-antigravity", provider_session_id: "c-e", cwd: dir, channel_endpoint: { hub_permission_mode: "auto" } }, message: {}, envelope: "x", mode: "queue" });
  assert.equal(a.ok, true, a.detail);
  await a.reply;
  assert.deepEqual(ag.keys(), [["AGENT_HUB_NO_PROFILE_HUB"], ["AGENT_HUB_NO_PROFILE_HUB"]], "`agy usage`, then the resume");
});

test("R20-4: a child a session credential registered is resumed restricted and the sender is told why", () => {
  const child = { session_id: "k", name: "kid", cli_type: "fake", channel_endpoint: { hub_permission_mode: "deny", hub_posture_source: "session_child" } };
  assert.match(unrecordedPostureNotice(child, "agy's plan mode, --mode plan"), /kid was registered by another agent's session.*most restrictive mode \(agy's plan mode/);
  assert.equal(unrecordedPostureNotice({ ...child, channel_endpoint: { hub_permission_mode: "deny" } }, "x"), undefined, "a deny the hub recorded needs no notice");
  assert.match(unrecordedPostureNotice({ session_id: "l", cli_type: "acp-codex", channel_endpoint: null }, "x"), /no recorded permission mode/);
});

test("R20-6: a resumed Claude --bg session is stopped once its turn is over and it is idle, not while busy", async (t) => {
  const dir = tempDir(t, "agent-hub-r20-claude-");
  const home = path.join(dir, "home");
  const sid = "sess-r20-stop-0001";
  const transcript = path.join(home, ".claude", "projects", "t", `${sid}.jsonl`);
  fs.mkdirSync(path.dirname(transcript), { recursive: true });
  fs.writeFileSync(transcript, "");
  const state = path.join(dir, "fake-claude.json");
  const bg = (status, id = "st000001") => ({ pid: 0, sessionId: sid, id, kind: "background", status, name: sid, cwd: dir });
  // Another background session of the same conversation (one the person resumed by hand), idle all along: never stopped.
  const other = bg("idle", "hand0001");
  const set = (patch) => fs.writeFileSync(state, JSON.stringify({ ...(fs.existsSync(state) ? JSON.parse(fs.readFileSync(state, "utf8")) : {}), ...patch }));
  set({ listing: [other, bg("busy")], short: "st000001", transcript, reply: "ANSWER" });
  const stops = () => (fs.existsSync(`${state}.calls`) ? fs.readFileSync(`${state}.calls`, "utf8").trim().split("\n").map((l) => JSON.parse(l)).filter((c) => c.args[0] === "stop") : []);
  const ch = createClaudeChannels({ command: { command: process.execPath, args: [fakeClaude, state] }, profiles: () => [{ account: "main", configDir: null }], pidWaitMs: 100, home, idleStopPollMs: 100, replyWaitMs: 15_000, onWarning: () => undefined });
  const out = await ch.ops.resume.run({ session: { session_id: "w", name: "w", cli_type: "acp-claude", provider: "claude", provider_session_id: sid, cwd: dir, channel_endpoint: { hub_permission_mode: "auto", transcript_path: transcript } }, message: { msg_id: "m-r20", kind: "question", body: "x", from_session_id: "A" }, envelope: "[msg_id=m-r20] x", mode: "queue" });
  assert.equal(out.ok, true, out.detail);
  // Busy when the turn's reply is read (a message reached it over its socket): not stopped until it is idle.
  set({ listing: [other, bg("busy")] });
  const end = await out.reply;
  assert.equal(end.text, "ANSWER");
  await new Promise((r) => setTimeout(r, 400));
  assert.equal(stops().length, 0, "a busy session is never stopped");
  set({ listing: [other, bg("idle")] });
  for (let i = 0; i < 50 && stops().length === 0; i++) await new Promise((r) => setTimeout(r, 50));
  assert.deepEqual(stops().map((c) => c.args), [["stop", "st000001"]]);
});

test("item 7: runCliOffThread gives runCli's result, with the start off the caller's event loop", async () => {
  const { runCli, runCliOffThread } = await import("../dist/cloud/exec.js");
  const args = ["-e", "process.stdout.write('OUT:' + process.argv.length); process.stderr.write('ERR'); process.exit(3)"];
  const here = await runCli(process.execPath, args, { timeoutMs: 20_000 });
  const off = await runCliOffThread(process.execPath, args, { timeoutMs: 20_000 });
  assert.deepEqual(off, here);
  assert.equal(off.code, 3);
  assert.equal(off.stdout, "OUT:1");
  const missing = await runCliOffThread("no-such-program-r20", [], { timeoutMs: 5000 });
  assert.equal(missing.notFound, true);
  // The caller's loop keeps turning while the worker starts and waits for the program.
  let ticks = 0;
  const timer = setInterval(() => ticks++, 10);
  await runCliOffThread(process.execPath, ["-e", "setTimeout(() => {}, 300)"], { timeoutMs: 20_000 });
  clearInterval(timer);
  assert.ok(ticks >= 10, `ticks ${ticks}`);
});
