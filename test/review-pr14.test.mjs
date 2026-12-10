// Review of PR #14 (fix/audit20 at 214d322).
// B1: agy's edit_file (one edit or several) is held to the person's write_file deny rules, like write_file.
// B2: a hub-started agy runs with toolPermission strict in settings of its own beside the profile copy, so it asks the
//     hub about workspace reads too, and a read_file deny rule is applied; a workspace read no rule denies is allowed in
//     every mode, as agy's default did.
// B3: a turn the hub refused a call in, that ended with no text, says what was refused in its reply.
// L1: `..` and mixed separators are resolved before path rules are matched.
// L2: command rules follow agy's documented matching: chained parts on POSIX, regex per token, the whole line on Windows.
// L4: the guard is chosen by what the adapter calls itself, so an agy behind a wrapper under another name is guarded.
// Every agy home here is a sandbox; nothing reads the person's real profiles.
import "./fixtures/temp-hub-config.mjs";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { after } from "node:test";
import { exitGuard } from "./fixtures/codex-sandbox.mjs";
import { startHub } from "./fixtures/hub-client.mjs";
import { AgentRun } from "../dist/agent-run.js";
import { agyGeminiDir, agyLiveRefusal, agyRuleMatches, agyStrictOnlyRead, workerLaunchConfig } from "../dist/profile-mcp.js";

exitGuard(after);

function tempDir(t, prefix) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  return dir;
}

/** A sandbox agy home with the person's own deny rules, and a workspace. */
function agyHome(t, deny) {
  const dir = tempDir(t, "agent-hub-pr14-agy-");
  const home = path.join(dir, "home");
  const ws = path.join(dir, "ws");
  fs.mkdirSync(path.join(home, ".gemini", "antigravity-cli"), { recursive: true });
  fs.mkdirSync(ws, { recursive: true });
  fs.writeFileSync(path.join(home, ".gemini", "antigravity-cli", "settings.json"), JSON.stringify({ model: "m", permissions: { deny } }));
  return { dir, home, ws };
}

// Shapes captured live from agy 1.5.25 over ACP (fix-r20-scripts/out/acp-tools.jsonl).
const edit = (p) => ({ toolCallId: "e", kind: "edit", title: `File ${p}`, name: "edit_file", rawInput: { Path: p, Target: "ALPHA", Replacement: "BETA" } });
const multiEdit = (p) => ({ toolCallId: "m", kind: "edit", title: `File ${p}`, name: "edit_file", rawInput: { Path: p, Edits: [{ Target: "a", Replacement: "b" }] } });
const read = (p) => ({ toolCallId: "r", kind: "read", title: `File ${p}`, name: "read_file", rawInput: { Path: p } });
const cmd = (line) => ({ toolCallId: "c", kind: "execute", title: line, name: "run_command", rawInput: { CommandLine: line } });
const options = [{ optionId: "allow", name: "Allow", kind: "allow_once" }, { optionId: "deny", name: "Deny", kind: "reject_once" }];

test("B1, L1: edit_file and any edit tool with a Path is held to write_file rules; .. and mixed separators are resolved", (t) => {
  const { home, ws } = agyHome(t, ["write_file(secret)", "read_file(private)"]);
  const secret = path.join(ws, "secret", "notes.txt");
  assert.match(agyLiveRefusal(home, ws, edit(secret)), /write_file\(secret\)/);
  assert.match(agyLiveRefusal(home, ws, multiEdit(secret)), /write_file\(secret\)/);
  assert.match(agyLiveRefusal(home, ws, { name: "some_future_edit", kind: "edit", rawInput: { Path: secret } }), /write_file\(secret\)/);
  assert.match(agyLiveRefusal(home, ws, edit(path.join(ws, "sub", "..", "secret", "a.txt"))), /write_file\(secret\)/, "..");
  assert.match(agyLiveRefusal(home, ws, edit(`${ws}/sub\\..\\secret/a.txt`)), /write_file\(secret\)/, "mixed separators");
  assert.match(agyLiveRefusal(home, ws, edit("secret/a.txt")), /write_file\(secret\)/, "relative to the workspace");
  assert.match(agyLiveRefusal(home, ws, edit(path.join(ws, "private", "k.txt"))), /read_file\(private\)/, "deny read implies deny write");
  assert.equal(agyLiveRefusal(home, ws, edit(path.join(ws, "secretive.txt"))), null);
  assert.equal(agyLiveRefusal(home, ws, read(path.join(ws, "secret", "notes.txt"))), null, "a write rule does not refuse a read");
  assert.match(agyLiveRefusal(home, ws, read(path.join(ws, "x", "..", "private", "key.txt"))), /read_file\(private\)/);
});

test("L2: command rules: chained parts and per-token regex (POSIX), the whole line and whole-line regex (Windows)", () => {
  assert.equal(agyRuleMatches("command(rm)", "command", "echo a && rm -rf x"), true, "a later part of an && chain");
  assert.equal(agyRuleMatches("command(rm)", "command", "ls | rm x"), true, "a pipeline part");
  assert.equal(agyRuleMatches("command(rm)", "command", "echo a; rm x"), true);
  assert.equal(agyRuleMatches("command(rm)", "command", "echo 'a; rm x'"), false, "inside quotes is not a part");
  assert.equal(agyRuleMatches("command(regex:rm)", "command", "rm -rf x"), true, "each token an anchored regex, from the start");
  assert.equal(agyRuleMatches("command(regex:rm)", "command", "rmdir x"), false);
  assert.equal(agyRuleMatches("command(regex:npm run (build|lint))", "command", "npm run lint --fix"), true);
  assert.equal(agyRuleMatches("command(regex:git( .*)?)", "command", "git push origin"), true, "Windows: across the full line");
  assert.equal(agyRuleMatches("command(regex:curl .*)", "command", "curl https://x"), true);
  assert.equal(agyRuleMatches("command(Remove-Item victim.txt)", "command", "Remove-Item victim.txt"), true, "the whole line");
  assert.equal(agyRuleMatches("command(git push)", "command", "git pull"), false);
});

test("B2: a strict-only workspace read is allowed in every mode once no rule denies it; a denied read is refused", async (t) => {
  const { home, ws } = agyHome(t, ["read_file(private)"]);
  assert.equal(agyStrictOnlyRead(ws, read(path.join(ws, "a.txt"))), true);
  assert.equal(agyStrictOnlyRead(ws, read(path.join(ws, "..", "outside.txt"))), false);
  assert.equal(agyStrictOnlyRead(ws, edit(path.join(ws, "a.txt"))), false);
  for (const mode of ["deny", "ask", "auto"]) {
    const run = new AgentRun({ provider: "antigravity", providerConfig: { command: "agy", args: ["acp"], env: { USERPROFILE: home, HOME: home } }, cwd: ws, permissionMode: mode, maxEvents: 100, backgroundWake: false, tools: mode === "auto" ? ["edit"] : undefined });
    assert.deepEqual(await run.handlePermission({ sessionId: "s", toolCall: read(path.join(ws, "a.txt")), options }), { outcome: { outcome: "selected", optionId: "allow" } }, `${mode}: as agy's default`);
    assert.deepEqual(await run.handlePermission({ sessionId: "s", toolCall: read(path.join(ws, "private", "key.txt")), options }), { outcome: { outcome: "selected", optionId: "deny" } }, `${mode}: the read rule`);
    assert.equal(run.state, "starting", `${mode}: nothing parked`);
  }
  // A read outside the workspace was asked about before strict too: it keeps the mode's answer (deny cancels it).
  const deny = new AgentRun({ provider: "antigravity", providerConfig: { command: "agy", args: ["acp"], env: { USERPROFILE: home, HOME: home } }, cwd: ws, permissionMode: "deny", maxEvents: 100, backgroundWake: false });
  assert.deepEqual(await deny.handlePermission({ sessionId: "s", toolCall: read(path.join(path.dirname(ws), "outside.txt")), options }), { outcome: { outcome: "cancelled" } });
});

test("B2: every hub-started agy acp runs on a copy whose agent-hub-cli settings are the person's own plus toolPermission strict", (t) => {
  const { dir, home } = agyHome(t, ["read_file(private)"]);
  const state = path.join(dir, "state");
  const cfg = workerLaunchConfig("antigravity", { command: "agy", args: ["acp"], env: { USERPROFILE: home, HOME: home } }, undefined, [], state);
  const i = cfg.args.indexOf("--gemini-dir");
  assert.ok(i > 0, JSON.stringify(cfg.args));
  const mirror = cfg.args[i + 1];
  assert.ok(mirror.startsWith(state), "in the hub's state dir");
  assert.deepEqual(cfg.args.slice(i + 2), ["--cli_dir_name", path.join("..", "agent-hub-cli")]);
  // agy joins the folder to `<gemini dir>/antigravity-cli` lexically: the settings it reads are these.
  const settings = JSON.parse(fs.readFileSync(path.join(mirror, "antigravity-cli", "..", "agent-hub-cli", "settings.json"), "utf8"));
  assert.deepEqual(settings, { model: "m", permissions: { deny: ["read_file(private)"] }, toolPermission: "strict" });
  assert.equal(fs.existsSync(path.join(home, ".gemini", "agent-hub-cli")), false, "nothing written in the person's .gemini");
  assert.equal(agyGeminiDir(path.join(home, ".gemini"), state), mirror, "the same copy again");
  // A cli dir the provider names itself is kept.
  const own = workerLaunchConfig("antigravity", { command: "agy", args: ["acp", "--cli_dir_name", "mine"], env: { USERPROFILE: home, HOME: home } }, undefined, [], state);
  assert.equal(own.args.filter((a) => a === "--cli_dir_name").length, 1);
});

test("B3, L4: an agy behind a wrapper under another provider name is guarded, and a refusal that ends the turn with no text is the reply", async (t) => {
  const { home } = agyHome(t, ["mcp(prod-db/*)"]);
  const hub = await startHub(t, { providers: { "gemini-ide": { FAKE_ACP_AGENT_NAME: "Antigravity ACP Server", FAKE_ACP_SILENT_REJECT: "1", USERPROFILE: home, HOME: home } } });
  const d = await hub.call("agent_dispatch", { name: "w", prompt: "run the migration MCP:prod-db", wait: true, timeout_s: 60 });
  assert.equal(d.state, "idle", JSON.stringify(d));
  assert.match(d.reply, /^\[agent-hub\] The hub refused a tool call of this agent, and it ended its turn without an answer:/);
  assert.match(d.reply, /MCP Tool probe_ping: refused because it matches your agy deny rule mcp\(prod-db\/\*\)/);
  // The turn's text itself (what agent_wait, the transcript and the done notice's last message are built from).
  const s = await hub.call("agent_status", { agent_id: "w" });
  assert.ok(s.last_turn.chars > 0, "the turn is not empty");
  const tr = await hub.call("agent_transcript", { agent_id: "w", mode: "latest" });
  assert.match(JSON.stringify(tr), /The hub refused a tool call of this agent/);
  // A call no rule denies runs, and the agent's own answer is left as it is.
  const ok = await hub.call("agent_send", { agent_id: "w", message: "MCP:probe", wait: true, timeout_s: 60 });
  assert.match(JSON.stringify(ok), /mcp:probe=allow/);
  // Without the agy name, the same fake is not judged by agy's rules.
  const plain = await startHub(t, { providers: { other: { FAKE_ACP_SILENT_REJECT: "1", USERPROFILE: home, HOME: home } } });
  const p = await plain.call("agent_dispatch", { name: "p", prompt: "MCP:prod-db", wait: true, timeout_s: 60 });
  assert.match(p.reply, /mcp:prod-db=allow/);
});

// Round 2 of the review (head 4344855).
test("round 2, L4: a policy refuse rule still stops an agy workspace read, in every mode; other workspace reads are allowed", async (t) => {
  const { dir, home, ws } = agyHome(t, []);
  const policyFile = path.join(dir, "policy.json");
  fs.writeFileSync(policyFile, JSON.stringify({ version: 1, default: "allow", rules: [{ id: "no-env", decision: "refuse", path: "\.env$", reason: "secrets" }] }));
  for (const mode of ["auto", "ask", "deny"]) {
    const run = new AgentRun({ provider: "antigravity", providerConfig: { command: "agy", args: ["acp"], env: { USERPROFILE: home, HOME: home } }, cwd: ws, permissionMode: mode, maxEvents: 100, backgroundWake: false, policyFile });
    assert.deepEqual(await run.handlePermission({ sessionId: "s", toolCall: read(path.join(ws, ".env")), options }), { outcome: { outcome: "cancelled" } }, `${mode}: the policy refuses it`);
    assert.match(run.events.at(-1).text, /policy rule no-env: secrets/);
    assert.deepEqual(await run.handlePermission({ sessionId: "s", toolCall: read(path.join(ws, "a.txt")), options }), { outcome: { outcome: "selected", optionId: "allow" } }, `${mode}: an ordinary read`);
    assert.equal(run.state, "starting", `${mode}: nothing parked`);
  }
  // A policy refusal is told like the hub's other refusals: an empty turn's reply says what was refused.
  const run = new AgentRun({ provider: "antigravity", providerConfig: { command: "agy", args: ["acp"], env: { USERPROFILE: home, HOME: home } }, cwd: ws, permissionMode: "auto", maxEvents: 100, backgroundWake: false, policyFile });
  const turn = { index: 0, prompt: "p", startedAt: new Date().toISOString(), text: "", thought: "", toolCalls: [] };
  run.activeTurn = turn;
  await run.handlePermission({ sessionId: "s", toolCall: read(path.join(ws, ".env")), options });
  run.emitTurnEnd(turn);
  assert.match(turn.text, /^\[agent-hub\] The hub refused a tool call of this agent, and it ended its turn without an answer:\n- File .*\.env: refused because the hub's guardrails \(not a sandbox\) rule no-env refuses it: secrets$/);
});

test("round 2, L1: a broken agy settings.json or mcp_config.json refuses the launch with a clear message", async (t) => {
  const { LaunchRefused } = await import("../dist/profile-mcp.js");
  const { dir, home } = agyHome(t, []);
  const state = path.join(dir, "state");
  const launch = () => workerLaunchConfig("antigravity", { command: "agy", args: ["acp"], env: { USERPROFILE: home, HOME: home } }, undefined, [], state);
  const settings = path.join(home, ".gemini", "antigravity-cli", "settings.json");
  fs.writeFileSync(settings, '{ "permissions": { "deny": ["read_file(private)"] ');
  assert.throws(launch, (e) => e instanceof LaunchRefused && /agy worker not started: .*settings\.json could not be parsed.*fix the file, then dispatch again/.test(e.message));
  fs.writeFileSync(settings, "{}");
  fs.mkdirSync(path.join(home, ".gemini", "config"), { recursive: true });
  fs.writeFileSync(path.join(home, ".gemini", "config", "mcp_config.json"), '{ "mcpServers": { ');
  assert.throws(launch, (e) => e instanceof LaunchRefused && /mcp_config\.json could not be parsed/.test(e.message));
  fs.writeFileSync(path.join(home, ".gemini", "config", "mcp_config.json"), '{ "mcpServers": {} }');
  assert.ok(launch().args.includes("--gemini-dir"), "fixed: it starts on the copy");
});

test("round 2, L3: a turn that wrote text and then hit a refusal keeps its text and says a call was refused", async (t) => {
  const { home } = agyHome(t, ["mcp(prod-db/*)"]);
  const hub = await startHub(t, { providers: { "gemini-ide": { FAKE_ACP_AGENT_NAME: "Antigravity ACP Server", USERPROFILE: home, HOME: home } } });
  const d = await hub.call("agent_dispatch", { name: "w", prompt: "step one MCP:prod-db", wait: true, timeout_s: 60 });
  assert.match(d.reply, /^heard 1: step one MCP:prod-db \[mcp:prod-db=deny\]\n\n\[agent-hub\] The hub refused a tool call of this agent in this turn:\n- MCP Tool probe_ping: refused because it matches your agy deny rule mcp\(prod-db\/\*\)$/);
  // The turn's text is what the done notice's last message is built from (src/registry.ts onTurnEnd).
  const tr = await hub.call("agent_transcript", { agent_id: "w", mode: "latest" });
  assert.match(JSON.stringify(tr), /The hub refused a tool call of this agent in this turn/);
});
