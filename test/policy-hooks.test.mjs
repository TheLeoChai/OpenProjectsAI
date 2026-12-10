// Step 0 of the next-phase design: POST /v1/hooks/decide, the PreToolUse policy hook of Claude, Codex and agy (each
// vendor's input and output format, the hub-down fallback), the installer, `setup.js policy`, and the asking mode of
// hub-started agents with the policy set up. Every CLI home here is a temp folder.
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { SessionDaemon } from "../dist/session-daemon.js";
import { AgentRegistry } from "../dist/registry.js";
import { DEFAULT_POLICY, evaluate } from "../dist/policy/evaluate.js";
const evaluateDefault = (tool, input) => evaluate(DEFAULT_POLICY, { cli: "claude", tool, input });
import { OwnedRegistry, codexConfigExcludingToken, newOwnedToken, ownedByChain, verifyOwned } from "../dist/policy/owned.js";
import { SessionClient } from "../dist/session-client.js";
import { parseInput, render } from "../hooks/policy/pre-tool-use.mjs";
import { installClaudeHooks, installClaudePolicyHook, mergeHooks, policyHooksTemplate, removeClaudeHooks, removeClaudePolicyHook, removePolicyHooks } from "../scripts/sync-cli-configs.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const fixture = path.join(root, "test", "fixtures", "fake-acp-agent.mjs");
const TOKEN = "policy-test-token-1234567890";

function tempDir(t, name = "policy") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `agent-hub-${name}-`));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  return dir;
}

async function daemonWith(t, policy, extra = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-hub-decide-"));
  let policyFile = null;
  if (policy !== null) {
    policyFile = path.join(dir, "policy.json");
    fs.writeFileSync(policyFile, typeof policy === "string" ? policy : JSON.stringify(policy));
  }
  const daemon = new SessionDaemon({ port: 0, dbPath: path.join(dir, "sessions.db"), token: TOKEN, policyFile, ...extra });
  await daemon.start();
  // The daemon closes its database before the folder goes.
  t.after(async () => {
    await daemon.stop();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  return { daemon, dir, policyFile };
}

const decide = (daemon, body, token = TOKEN) =>
  fetch(`${daemon.address}/v1/hooks/decide`, {
    method: "POST",
    headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: typeof body === "string" ? body : JSON.stringify(body),
  }).then(async (r) => ({ status: r.status, json: await r.json() }));

const closedPort = () =>
  new Promise((resolve) => {
    const s = net.createServer().listen(0, "127.0.0.1", () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });

/** Run one CLI's installed hook script with `stdin`, against `url`; its stdout and exit code. */
function runHook(cli, stdin, { url, policyFile, env = {} } = {}) {
  const dir = { claude: "claude", codex: "codex", agy: "antigravity" }[cli];
  const args = [path.join(root, "hooks", dir, "pre-tool-use.mjs"), "--url", url, ...(policyFile ? ["--policy", policyFile] : [])];
  const childEnv = { ...process.env, AGENT_HUB_DAEMON_TOKEN: TOKEN, ...env };
  for (const k of ["AGENT_HUB_DAEMON_URL", "AGENT_HUB_POLICY_FILE", "AGENT_HUB_HOOK_LOG", "AGENT_HUB_OWNED_SESSION", "AGENT_HUB_DECIDE_TIMEOUT_MS", "AGENT_HUB_OWNED_TOKEN"]) if (!(k in env)) delete childEnv[k];
  return new Promise((resolve) => {
    const p = spawn(process.execPath, args, { env: childEnv, stdio: ["pipe", "pipe", "pipe"] });
    let out = "";
    p.stdout.on("data", (d) => (out += d));
    p.on("exit", (code) => resolve({ out: out.trim(), code }));
    p.stdin.end(JSON.stringify(stdin));
  });
}

const claudeIn = (command) => ({ session_id: "s1", hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command }, cwd: "C:/w" });
const codexIn = (command) => ({ session_id: "t1", hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command }, cwd: "C:/w", turn_id: "u1" });
const agyIn = (command) => ({ conversationId: "c1", hookEventName: "PreToolUse", cwd: "C:/w", toolCall: { id: "x", name: "run_command", args: { CommandLine: command } } });

// ------------------------------------------------------------------ endpoint

test("decide endpoint: 404 until the policy is set up, 401 without the token, 400 on a bad body", async (t) => {
  const off = await daemonWith(t, null);
  const r404 = await decide(off.daemon, { cli: "claude", tool_name: "Bash", tool_input: { command: "ls" } });
  assert.equal(r404.status, 404);
  assert.match(r404.json.error, /not enabled/);
  // dsh's plugin is installed by `setup dsh` alone, so with no policy the daemon answers it allow (the other CLIs have no hook then).
  const dshAsk = await decide(off.daemon, { cli: "dsh", mode: "ask", tool_name: "pwsh", tool_input: { command: "ls" } });
  assert.equal(dshAsk.status, 404); // not "auto": still refused, as before
  assert.equal((await decide(off.daemon, { cli: "dsh", tool_name: "pwsh", tool_input: { command: "ls" } })).status, 404);
  const dshOff = await decide(off.daemon, { cli: "dsh", mode: "auto", tool_name: "pwsh", tool_input: { command: "ls" } });
  assert.equal(dshOff.status, 200);
  assert.equal(dshOff.json.decision, "allow");
  assert.equal(dshOff.json.reason, "policy not set up");

  const { daemon } = await daemonWith(t, DEFAULT_POLICY);
  assert.equal((await decide(daemon, { cli: "claude", tool_name: "Bash" }, null)).status, 401);
  assert.equal((await decide(daemon, { cli: "claude", tool_name: "Bash" }, "wrong-token-000000000000")).status, 401);
  assert.equal((await decide(daemon, { cli: "cursor", tool_name: "Bash" })).status, 400);
  assert.equal((await decide(daemon, { cli: "claude" })).status, 400);
  assert.equal((await decide(daemon, "{not json")).status, 400);
  const get = await fetch(`${daemon.address}/v1/hooks/decide`, { headers: { authorization: `Bearer ${TOKEN}` } });
  assert.equal(get.status, 405);
});

test("decide endpoint: allow, deny and ask with the rule, class and reason", async (t) => {
  const { daemon } = await daemonWith(t, DEFAULT_POLICY);
  const allow = await decide(daemon, { cli: "claude", session_id: "s", tool_name: "Bash", tool_input: { command: "git status" } });
  assert.deepEqual(allow, { status: 200, json: { decision: "allow", class: "allow", rule: null, reason: "no policy rule matched", fail_closed: false } });
  const deny = await decide(daemon, { cli: "codex", tool_name: "Bash", tool_input: { command: "az account get-access-token" } });
  assert.deepEqual([deny.json.decision, deny.json.class, deny.json.rule], ["deny", "refuse", "secrets-token"]);
  const ask = await decide(daemon, { cli: "agy", tool_name: "run_command", tool_input: { CommandLine: "gh pr merge 4" } });
  assert.deepEqual([ask.json.decision, ask.json.class, ask.json.rule], ["ask", "needs_supervisor", "pr-merge"]);
  const human = await decide(daemon, { cli: "claude", tool_name: "Bash", tool_input: { command: "git push --force origin main" } });
  assert.deepEqual([human.json.decision, human.json.class], ["ask", "needs_human"]);
});

test("decide endpoint: a broken policy file is a 500 naming the file; an edit applies without a restart", async (t) => {
  const { daemon, policyFile } = await daemonWith(t, "{ nope");
  const r = await decide(daemon, { cli: "claude", tool_name: "Bash", tool_input: { command: "ls" } });
  assert.equal(r.status, 500);
  assert.ok(r.json.error.includes(policyFile));
  fs.writeFileSync(policyFile, JSON.stringify({ version: 1, rules: [{ id: "no-ls", decision: "refuse", command: "^ls\\b" }] }));
  assert.equal((await decide(daemon, { cli: "claude", tool_name: "Bash", tool_input: { command: "ls -la" } })).json.rule, "no-ls");
});

test("decide endpoint: a session credential may call it (comms on)", async (t) => {
  const { daemon } = await daemonWith(t, DEFAULT_POLICY, { comms: true });
  const secret = "session-secret-abcdefghijkl";
  const reg = await fetch(`${daemon.address}/v1/sessions/register`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${TOKEN}` },
    body: JSON.stringify({ session_id: "w1", cli_type: "acp-claude", secret }),
  });
  assert.equal(reg.status, 200);
  const r = await decide(daemon, { cli: "claude", tool_name: "Bash", tool_input: { command: "gh repo delete a/b" } }, secret);
  assert.deepEqual([r.status, r.json.rule], [200, "repo-delete"]);
});

// ------------------------------------------------------------------ vendor formats

test("hook formats: each CLI's input is read into one shape", () => {
  assert.deepEqual(parseInput("claude", claudeIn("ls")), { session_id: "s1", tool_name: "Bash", tool_input: { command: "ls" }, cwd: "C:/w" });
  assert.deepEqual(parseInput("codex", codexIn("ls")), { session_id: "t1", tool_name: "Bash", tool_input: { command: "ls" }, cwd: "C:/w" });
  assert.deepEqual(parseInput("agy", agyIn("ls")), { session_id: "c1", tool_name: "run_command", tool_input: { CommandLine: "ls" }, cwd: "C:/w" });
  assert.equal(parseInput("agy", {}).tool_name, null);
});

test("hook formats: each CLI's output for allow, deny and ask", () => {
  const claudeDeny = JSON.parse(render("claude", "deny", "no"));
  assert.deepEqual(claudeDeny, { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: "agent-hub guardrails (not a sandbox): no" } });
  assert.equal(JSON.parse(render("claude", "ask", "why")).hookSpecificOutput.permissionDecision, "ask");
  assert.equal(render("claude", "allow"), null, "Claude: allow leaves Claude's own permission rules in charge");
  assert.equal(JSON.parse(render("codex", "deny", "no")).hookSpecificOutput.permissionDecision, "deny");
  assert.equal(JSON.parse(render("codex", "ask", "why")).hookSpecificOutput.permissionDecision, "deny", "F3: Codex cannot ask, so an ask is a deny");
  assert.equal(render("codex", "allow"), null);
  assert.deepEqual(JSON.parse(render("agy", "deny", "no")), { decision: "deny", reason: "agent-hub guardrails (not a sandbox): no" });
  assert.deepEqual(JSON.parse(render("agy", "ask", "why")), { decision: "force_ask", reason: "agent-hub guardrails (not a sandbox): why" }, "F5: agy's Always Allow cannot skip it");
  assert.deepEqual(JSON.parse(render("agy", "allow")), { decision: "allow" });
});

test("decide endpoint: a call that needs approval is deny for Codex, naming what to do, and ask for Claude and agy", async (t) => {
  const { daemon } = await daemonWith(t, DEFAULT_POLICY);
  const codex = await decide(daemon, { cli: "codex", tool_name: "Bash", tool_input: { command: "git -C /r push origin feat" } });
  assert.deepEqual([codex.json.decision, codex.json.class, codex.json.rule], ["deny", "needs_supervisor", "git-push"]);
  assert.match(codex.json.reason, /a Codex hook cannot ask.*run the command yourself/);
  const human = await decide(daemon, { cli: "codex", tool_name: "Bash", tool_input: { command: "gh repo delete a/b --yes" } });
  assert.deepEqual([human.json.decision, human.json.class], ["deny", "needs_human"]);
  assert.equal((await decide(daemon, { cli: "claude", tool_name: "Bash", tool_input: { command: "git -C /r push origin feat" } })).json.decision, "ask");
  assert.equal((await decide(daemon, { cli: "agy", tool_name: "run_command", tool_input: { CommandLine: "git -C /r push origin feat" } })).json.decision, "ask");
  // The session's folder resolves a relative path: cat .azure/x in the home folder is a credential read.
  const home = await decide(daemon, { cli: "claude", tool_name: "Bash", tool_input: { command: "cat .azure/x" }, cwd: "C:/Users/x" });
  assert.equal(home.json.rule, "secrets");
});

test("hook scripts against a daemon: each CLI allows one call, denies another, and treats approval its own way", async (t) => {
  const { daemon } = await daemonWith(t, DEFAULT_POLICY);
  const url = daemon.address;
  const verdictOf = (cli, out) => (cli === "agy" ? JSON.parse(out).decision : JSON.parse(out).hookSpecificOutput.permissionDecision);
  for (const [cli, make] of [["claude", claudeIn], ["codex", codexIn], ["agy", agyIn]]) {
    const allowed = await runHook(cli, make("git -C /r status"), { url });
    assert.equal(allowed.code, 0);
    assert.equal(allowed.out, cli === "agy" ? '{"decision":"allow"}' : "", `${cli} allow`);
    for (const c of ["az account get-access-token", "cd ~/.codex && cat auth.json", "bash -lc 'cat ~/.codex/auth.json'"]) {
      const denied = await runHook(cli, make(c), { url });
      assert.equal(verdictOf(cli, denied.out), "deny", `${cli} ${c}`);
      assert.match(denied.out, /credential/);
    }
    const approval = await runHook(cli, make("GIT_TRACE=0 git -C /r push origin feat"), { url });
    assert.equal(verdictOf(cli, approval.out), { claude: "ask", codex: "deny", agy: "force_ask" }[cli], cli);
  }
});

test("hook scripts run in hub-owned sessions too", async (t) => {
  const { daemon } = await daemonWith(t, DEFAULT_POLICY);
  const r = await runHook("claude", claudeIn("gh repo delete a/b --yes"), { url: daemon.address, env: { AGENT_HUB_OWNED_SESSION: "1" } });
  assert.equal(JSON.parse(r.out).hookSpecificOutput.permissionDecision, "ask");
});

/** A server that accepts connections and never answers: a wedged daemon. */
async function hungDaemon(t) {
  const sockets = new Set();
  const s = net.createServer((sock) => sockets.add(sock));
  await new Promise((r) => s.listen(0, "127.0.0.1", r));
  t.after(() => new Promise((r) => {
    for (const sock of sockets) sock.destroy();
    s.close(() => r());
  }));
  return `http://127.0.0.1:${s.address().port}`;
}

test("hook scripts when the daemon cannot decide (down, 404): nothing, except a fail_closed rule denies", async (t) => {
  const dir = tempDir(t, "offline");
  const plain = path.join(dir, "plain.json");
  fs.writeFileSync(plain, JSON.stringify(DEFAULT_POLICY));
  const closed = path.join(dir, "closed.json");
  fs.writeFileSync(closed, JSON.stringify({ version: 1, rules: [{ id: "az-shell", decision: "needs_human", tools: ["shell"], command: "^az\\b", fail_closed: true }] }));
  const off = await daemonWith(t, null); // reachable, policy not served: 404
  const cases = [
    ["down", `http://127.0.0.1:${await closedPort()}`, /the hub cannot be reached and rule az-shell fails closed/],
    ["404", off.daemon.address, /the hub does not serve the policy \(restart its session daemon\) and rule az-shell fails closed/],
  ];
  for (const [label, url, why] of cases) {
    for (const [cli, make] of [["claude", claudeIn], ["codex", codexIn], ["agy", agyIn]]) {
      const plainRun = await runHook(cli, make("git push origin feat"), { url, policyFile: plain });
      assert.deepEqual(plainRun, { out: "", code: 0 }, `${label} ${cli}: only fail_closed rules apply when the hub is down`);
      // Follow-up S5: the default credential rules fail closed, so they hold with the hub down too.
      for (const c of ["az account get-access-token", "cat ~/.codex/auth.json", "echo x > ~/.codex/auth.json"]) {
        const secret = await runHook(cli, make(c), { url, policyFile: plain });
        assert.match(secret.out, /fails closed/, `${label} ${cli} ${c}`);
        assert.match(secret.out, /"deny"/, `${label} ${cli} ${c}`);
      }
      const denied = await runHook(cli, make("az.cmd group list"), { url, policyFile: closed });
      assert.match(denied.out, why, `${label} ${cli}`);
      const other = await runHook(cli, make("git status"), { url, policyFile: closed });
      assert.equal(other.out, "", `${label} ${cli}: a call no fail_closed rule matches passes`);
    }
  }
});

test("hook scripts with a slow daemon: the hook reads policy.json itself, so approval calls ask (Claude, agy) or are denied (Codex)", async (t) => {
  const dir = tempDir(t, "slow");
  const plain = path.join(dir, "plain.json");
  fs.writeFileSync(plain, JSON.stringify(DEFAULT_POLICY));
  const url = await hungDaemon(t);
  const env = { AGENT_HUB_DECIDE_TIMEOUT_MS: "800" };
  const verdict = (cli, out) => (out ? (cli === "agy" ? JSON.parse(out).decision : JSON.parse(out).hookSpecificOutput.permissionDecision) : "nothing");
  for (const [cli, make] of [["claude", claudeIn], ["codex", codexIn], ["agy", agyIn]]) {
    const started = Date.now();
    const push = await runHook(cli, make("for b in feat; do git push origin $b; done"), { url, policyFile: plain, env });
    assert.ok(Date.now() - started < 6000, `${cli}: gave up on the daemon after the cap (${Date.now() - started} ms)`);
    assert.equal(verdict(cli, push.out), { claude: "ask", codex: "deny", agy: "force_ask" }[cli], `${cli} approval`);
    assert.match(push.out, /did not answer within 0\.8 s, so this hook read policy\.json itself/);
    if (cli === "codex") assert.match(push.out, /a Codex hook cannot ask, so it is refused; run it yourself, or try again when the hub answers/);
    const secret = await runHook(cli, make("cat ~/.codex/auth.json"), { url, policyFile: plain, env });
    assert.equal(verdict(cli, secret.out), "deny", `${cli} refuse`);
    const fine = await runHook(cli, make("git status"), { url, policyFile: plain, env });
    assert.equal(fine.out, cli === "agy" ? "" : "", `${cli} allowed call prints nothing`);
  }
  // Follow-up S4: without the daemon a hub-owned claim cannot be proved, so a Codex that claims it is refused too.
  const owned = await runHook("codex", codexIn("git push origin feat"), { url, policyFile: plain, env: { ...env, AGENT_HUB_OWNED_SESSION: "1" } });
  assert.equal(JSON.parse(owned.out).hookSpecificOutput.permissionDecision, "deny");
});

/** An ancestor chain from rows of [pid, ppid, name, startedMs?], hook first. */
const chain = (rows) => rows.map(([pid, ppid, name, startedMs = null]) => ({ pid, ppid, name, startedMs }));
const HUB_T = 1_800_000_000_000;
const rec = (over = {}) => ({ adapter_pid: 20, adapter_started_ms: HUB_T + 5_000, hub_pid: 10, hub_started_ms: HUB_T, vendor: "codex", ...over });
// The live shape (review G5): hook node <- pwsh (hook command) <- codex.exe app-server <- cmd (shell: true) <- adapter node <- hub node
const genuine = [
  [26, 25, "node"],
  [25, 24, "pwsh"],
  [24, 21, "codex"],
  [21, 20, "cmd"],
  [20, 10, "node", HUB_T + 5_100],
  [10, 1, "node", HUB_T + 40],
  [1, 0, "explorer"],
];

test("T1, T2: the ownership chain accepts the adapter's own Codex and refuses every other shape", () => {
  assert.equal(ownedByChain(chain(genuine), 26, rec()), true);
  // codex-acp through the npm launcher: codex.exe <- node codex.js <- cmd <- cmd <- adapter
  assert.equal(ownedByChain(chain([[26, 25, "node"], [25, 24, "cmd"], [24, 23, "codex-x86_64-pc-windows-msvc"], [23, 22, "node"], [22, 21, "cmd"], [21, 20, "cmd"], [20, 10, "node"], [10, 1, "node"]]), 26, rec()), true);
  // a Codex the agent runs by hand from its PowerShell: a second CLI and a shell between the hook's CLI and the adapter
  assert.equal(ownedByChain(chain([[33, 32, "node"], [32, 31, "pwsh"], [31, 30, "codex"], [30, 24, "pwsh"], [24, 21, "codex"], [21, 20, "cmd"], [20, 10, "node"], [10, 1, "node"]]), 33, rec()), false);
  // the same with the nested copy renamed: names do not matter, the shell in between does
  assert.equal(ownedByChain(chain([[33, 32, "node"], [32, 31, "cmd"], [31, 30, "notcodex"], [30, 24, "cmd"], [24, 21, "codex"], [21, 20, "cmd"], [20, 10, "node"], [10, 1, "node"]]), 33, rec()), false);
  // ... and run from the agent's cmd shell straight under the outer codex: the outer codex is not a launcher
  assert.equal(ownedByChain(chain([[33, 32, "node"], [32, 31, "notcodex"], [31, 24, "cmd"], [24, 21, "codex"], [21, 20, "cmd"], [20, 10, "node"], [10, 1, "node"]]), 33, rec()), false);
  // the review's forgery: the forger names itself as the adapter and runs the hook as its child
  assert.equal(ownedByChain(chain([[50, 49, "node"], [49, 10, "pwsh"], [10, 1, "node"]]), 50, rec({ adapter_pid: 49 })), false);
  assert.equal(ownedByChain(chain([[50, 49, "node"], [49, 10, "node"], [10, 1, "node"]]), 50, rec({ adapter_pid: 49 })), false);
  // the adapter's parent is not the recorded hub; the hub or the adapter is a later process on a reused pid
  assert.equal(ownedByChain(chain(genuine.map((r) => (r[0] === 20 ? [20, 11, "node"] : r))), 26, rec()), false);
  assert.equal(ownedByChain(chain(genuine.map((r) => (r[0] === 10 ? [10, 1, "node", HUB_T + 60_000] : r))), 26, rec()), false);
  assert.equal(ownedByChain(chain(genuine.map((r) => (r[0] === 20 ? [20, 10, "node", HUB_T + 90_000] : r))), 26, rec()), false);
  assert.equal(ownedByChain(chain(genuine.slice(0, 5)), 26, rec()), false, "the hub is not running");
  assert.equal(ownedByChain(chain(genuine), 99, rec()), false, "a chain that is not the hook's");
});

/** A registry holding one adapter (pid 20, hub pid 10) for `token`, through the same register() the daemon calls. */
async function registryWith(token, vendor = "codex") {
  const reg = new OwnedRegistry(() => true);
  const lookup = async () => chain([[20, 10, "node", HUB_T + 5_100], [10, 1, "node", HUB_T + 40]]);
  assert.equal(await reg.register(token, 20, vendor, 10, { lookup }), true);
  return reg;
}

test("V1, T1: registration reads the adapter's parent itself, and verifyOwned passes a slow lookup inside its budget and fails past it", async () => {
  const token = newOwnedToken();
  const reg = await registryWith(token);
  const slow = (ms, rows) => () => new Promise((r) => setTimeout(() => r(rows), ms));
  // 3 s, as a busy machine takes: inside the default 4 s budget
  const started = Date.now();
  assert.equal(await verifyOwned(reg, token, 26, "codex", { lookup: slow(3000, chain(genuine)) }), true);
  assert.ok(Date.now() - started >= 2900);
  assert.equal(await verifyOwned(reg, token, 26, "codex", { lookup: slow(300, chain(genuine)), timeoutMs: 100 }), false, "past the budget");
  assert.equal(await verifyOwned(reg, token, 26, "claude", { lookup: slow(0, chain(genuine)) }), false, "a token registered for another vendor");
  assert.equal(await verifyOwned(reg, newOwnedToken(), 26, "codex", { lookup: slow(0, chain(genuine)) }), false, "no record");
  assert.equal(await verifyOwned(reg, token, 26, "codex", { lookup: async () => null }), false, "no chain");
  assert.equal(await verifyOwned(reg, token, null, "codex", { lookup: slow(0, chain(genuine)) }), false, "the connection's owner was not found");
  // Not registered: a bad token, a pid that is not a number, an adapter that is not the hub's child, no hub pid.
  const lookup = async () => chain([[20, 10, "node"], [10, 1, "node"]]);
  const fresh = new OwnedRegistry();
  assert.equal(await fresh.register("short", 20, "codex", 10, { lookup }), false);
  assert.equal(await fresh.register(newOwnedToken(), "20", "codex", 10, { lookup }), false);
  assert.equal(await fresh.register(newOwnedToken(), 20, "codex", 11, { lookup }), false, "the adapter's parent is not the registering process");
  assert.equal(await fresh.register(newOwnedToken(), 20, "codex", null, { lookup }), false);
  assert.equal(await fresh.register(newOwnedToken(), 20, "codex", 10, { lookup: async () => null }), false);
  assert.equal(fresh.size, 0);
});

test("T3: registrations whose adapter or hub is gone are swept, and forget removes one", async () => {
  const reg = new OwnedRegistry(() => true);
  const add = async (adapter, hub) => {
    const t = newOwnedToken();
    assert.equal(await reg.register(t, adapter, "codex", hub, { lookup: async () => chain([[adapter, hub, "node"], [hub, 1, "node"]]) }), true);
    return t;
  };
  const [a, b, c, d] = [await add(20, 10), await add(21, 10), await add(20, 11), await add(22, 10)];
  assert.equal(reg.sweep((pid) => pid === 20 || pid === 10), 3);
  assert.ok(reg.get(a));
  assert.deepEqual([b, c, d].map((x) => reg.get(x)), [null, null, null]);
  reg.forget(a);
  assert.equal(reg.get(a), null);
});

/** Run the hook through a real chain: this test process is the hub, owned-chain.mjs the adapter, CLI and forger. */
function chainRun(role, env) {
  const fixtureScript = path.join(root, "test", "fixtures", "owned-chain.mjs");
  const childEnv = { ...process.env, AGENT_HUB_DAEMON_TOKEN: TOKEN, HOOK_SCRIPT: path.join(root, "hooks", "codex", "pre-tool-use.mjs"), HOOK_INPUT: JSON.stringify(codexIn("git push origin feat")), ...env };
  for (const k of ["AGENT_HUB_DAEMON_URL", "AGENT_HUB_POLICY_FILE", "AGENT_HUB_HOOK_LOG", "AGENT_HUB_DECIDE_TIMEOUT_MS", "AGENT_HUB_CLAIM_TIMEOUT_MS"]) if (!(k in env)) delete childEnv[k];
  const p = spawn(process.execPath, [fixtureScript, role], { env: childEnv, stdio: ["pipe", "pipe", "pipe"] });
  let out = "";
  p.stdout.on("data", (d) => (out += d));
  const done = new Promise((resolve) => p.on("exit", () => resolve(out.trim())));
  return { pid: p.pid, go: () => p.stdin.end("go\n"), done };
}
const verdictOf = (out) => (out ? JSON.parse(out).hookSpecificOutput.permissionDecision : "nothing");
/** What the hub does when it starts an adapter: register its token, over the API, from this process (the hub). */
const registerAdapter = (daemon, token, pid) =>
  fetch(`${daemon.address}/v1/hooks/owned`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${TOKEN}` }, body: JSON.stringify({ token, adapter_pid: pid, vendor: "codex" }) });

test("V1, T1, T2, S4: a real hub-started chain is believed; the env var alone, the review's forgeries and a forged record file are not", async (t) => {
  const dir = tempDir(t, "owned-live");
  const { daemon } = await daemonWith(t, DEFAULT_POLICY);
  const env = (token) => ({ HOOK_URL: daemon.address, AGENT_HUB_OWNED_SESSION: "1", ...(token ? { AGENT_HUB_OWNED_TOKEN: token } : {}), OWNED_DIR: dir });
  // The claim without a token: the hand-started deny.
  const claimed = await decide(daemon, { cli: "codex", tool_name: "Bash", tool_input: { command: "git push origin feat" }, hub_owned: true });
  assert.equal(claimed.json.decision, "deny");
  assert.match(claimed.json.reason, /hand-started session/);
  // Genuine: the adapter this test started, registered by this test (the hub); the hook runs two levels below it.
  const token = newOwnedToken();
  const adapter = chainRun("adapter", env(token));
  assert.equal((await registerAdapter(daemon, token, adapter.pid)).status, 200);
  adapter.go();
  assert.equal(verdictOf(await adapter.done), "nothing", "a proved hub-started Codex is left to the hub, which parks the call");
  // The env var alone (no token) through the same chain: denied.
  const bare = chainRun("adapter", env(null));
  bare.go();
  assert.equal(verdictOf(await bare.done), "deny");
  // The review's forgeries (PR #15 round 1, and the live one of the re-review): the forger writes a record file that names
  // itself or its parent shell as the adapter. The daemon reads no file, so there is no record for the forger's token.
  for (const shape of ["review", "full", "shifted"]) {
    const forged = chainRun("forger", { ...env(newOwnedToken()), FORGE_SHAPE: shape, HUB_STARTED_MS: String(Math.round(performance.timeOrigin)) });
    assert.equal(verdictOf(await forged.done), "deny", `forgery, ${shape} record`);
  }
  // Registering needs the daemon token, and an adapter that is the caller's child.
  assert.equal((await fetch(`${daemon.address}/v1/hooks/owned`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" })).status, 401);
  assert.equal((await registerAdapter(daemon, newOwnedToken(), process.pid)).status, 422, "this process is not its own child");
});

test("V1: a hook_pid in the body is not believed: the connection's owner is the hook, so a pid inside a genuine chain does not help", async (t) => {
  const token = newOwnedToken();
  const lookup = async (pid) => (pid === 26 ? chain(genuine) : pid === 999 ? chain([[999, 998, "node"], [998, 1, "explorer"]]) : chain([[20, 10, "node", HUB_T + 5_100], [10, 1, "node", HUB_T + 40]]));
  let peer = 999;
  const { daemon } = await daemonWith(t, DEFAULT_POLICY, { owned: { lookup, peer: async () => (peer === "hub" ? 10 : peer) } });
  peer = "hub";
  assert.equal((await fetch(`${daemon.address}/v1/hooks/owned`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${TOKEN}` }, body: JSON.stringify({ token, adapter_pid: 20, vendor: "codex" }) })).status, 200);
  const body = { cli: "codex", tool_name: "Bash", tool_input: { command: "git push origin feat" }, hub_owned: true, hub_owned_token: token, hook_pid: 26 };
  peer = 999; // a script outside the genuine chain, with the genuine token, naming a hook pid that is inside it
  assert.equal((await decide(daemon, body)).json.decision, "deny");
  peer = 26; // the genuine hook's own connection
  assert.equal((await decide(daemon, { ...body, hook_pid: 999 })).json.decision, "allow");
  peer = null; // an owner that cannot be found is not proved
  assert.equal((await decide(daemon, body)).json.decision, "deny");
});

test("V1: the real connection owner is found (this process, on a loopback connection to the daemon)", async (t) => {
  const { peerPid } = await import("../dist/policy/ancestry.js");
  const seen = await new Promise((resolve) => {
    const server = net.createServer((sock) => {
      peerPid(sock.remotePort, sock.localPort).then((pid) => {
        sock.end();
        server.close();
        resolve(pid);
      });
    });
    server.listen(0, "127.0.0.1", () => {
      const c = net.connect(server.address().port, "127.0.0.1");
      c.on("close", () => c.destroy());
      c.on("error", () => {});
    });
  });
  assert.equal(seen, process.pid);
  assert.equal(await peerPid(1, 2), null, "no such connection");
});

test("T1, V4: a genuine chain is believed when the chain lookup takes 3 s (a busy machine), inside the hook's claim wait", async (t) => {
  const { lookupAncestors } = await import("../dist/policy/ancestry.js");
  const lookup = (pid, max) => new Promise((r) => setTimeout(() => r(lookupAncestors(pid, max, 8000)), 3000));
  const { daemon } = await daemonWith(t, DEFAULT_POLICY, { owned: { lookup } });
  const token = newOwnedToken();
  const adapter = chainRun("adapter", { HOOK_URL: daemon.address, AGENT_HUB_OWNED_SESSION: "1", AGENT_HUB_OWNED_TOKEN: token });
  assert.equal((await registerAdapter(daemon, token, adapter.pid)).status, 200);
  const started = Date.now();
  adapter.go();
  assert.equal(verdictOf(await adapter.done), "nothing");
  assert.ok(Date.now() - started >= 3000, "the 3 s lookup was waited for");
});

test("V4: the claim wait, the hook's startup and the margin fit inside the hook entry's timeout", async () => {
  const { claimWaitMs, CLAIM_TIMEOUT_MS, HOOK_ENTRY_TIMEOUT_MS, DECIDE_TIMEOUT_MS } = await import("../hooks/policy/pre-tool-use.mjs");
  const { OWNED_BUDGET_MS } = await import("../dist/policy/owned.js");
  const entry = policyHooksTemplate("codex").hooks.PreToolUse[0].hooks[0].timeout * 1000;
  assert.equal(HOOK_ENTRY_TIMEOUT_MS, entry, "the hook knows the installed timeout");
  assert.ok(OWNED_BUDGET_MS < CLAIM_TIMEOUT_MS, "the daemon's proof fits in the claim wait");
  for (const startup of [300, 1000, 3000]) assert.ok(startup + claimWaitMs(startup) + 1000 <= entry, `startup ${startup} ms`);
  assert.equal(claimWaitMs(0), CLAIM_TIMEOUT_MS);
  assert.ok(claimWaitMs(9000) >= DECIDE_TIMEOUT_MS, "never below the plain wait");
});

test("V2: the daemon warns at start when policy.json lacks the hub-secrets rule, and not when it has it", async (t) => {
  const start = async (policy) => {
    const lines = [];
    const orig = console.error;
    console.error = (...a) => lines.push(a.join(" "));
    try {
      await daemonWith(t, policy);
    } finally {
      console.error = orig;
    }
    return lines.join("\n");
  };
  const old = await start({ version: 1, default: "allow", rules: DEFAULT_POLICY.rules.filter((r) => r.id !== "hub-secrets") });
  assert.match(old, /\[session-daemon\] warning: .*has no rule hub-secrets of the current defaults/);
  assert.doesNotMatch(await start(DEFAULT_POLICY), /warning/);
});

test("V3: a warm ancestry worker is restarted when it dies, and a lookup whose worker died mid-call is retried", { skip: process.platform !== "win32" }, async (t) => {
  const { warmAncestry, stopAncestry, lookupAncestors, ancestryWorkerPid } = await import("../dist/policy/ancestry.js");
  warmAncestry();
  t.after(stopAncestry);
  const first = ancestryWorkerPid();
  assert.ok(first, "started with the daemon");
  assert.equal((await lookupAncestors(process.pid, 4, 15000))?.[0].pid, process.pid);
  process.kill(first);
  // A lookup in the moment the worker dies: its call is lost, the retry answers.
  assert.equal((await lookupAncestors(process.pid, 4, 15000))?.[0].pid, process.pid);
  // Killed again with nobody asking: it comes back by itself.
  const second = ancestryWorkerPid();
  process.kill(second);
  const until = Date.now() + 15000;
  while ((!ancestryWorkerPid() || ancestryWorkerPid() === second) && Date.now() < until) await new Promise((r) => setTimeout(r, 100));
  assert.ok(ancestryWorkerPid() && ancestryWorkerPid() !== second, "restarted without a lookup");
  assert.equal((await lookupAncestors(process.pid, 4, 15000))?.[0].pid, process.pid);
});

test("T2: the default policy refuses the forger's steps, fail closed", () => {
  for (const [tool, input] of [
    ["Bash", { command: "echo '{}' > ~/.agent-hub/owned/0123456789abcdef0123456789abcdef.json" }],
    ["Write", { file_path: "C:/Users/x/.agent-hub/owned/0123456789abcdef0123456789abcdef.json", content: "{}" }],
    ["PowerShell", { command: "Set-Content -Path $env:USERPROFILE\\.agent-hub\\owned\\x.json -Value '{}'" }],
    ["Bash", { command: "cat ~/.agent-hub/daemon.token" }],
    ["Read", { file_path: "C:\\Users\\x\\.agent-hub\\daemon.token" }],
    ["Bash", { command: "rg token ~/.agent-hub" }],
  ]) {
    const d = evaluateDefault(tool, input);
    assert.deepEqual([d.rule, d.decision, d.fail_closed], ["hub-secrets", "refuse", true], `${tool} ${JSON.stringify(input)}`);
  }
  assert.equal(evaluateDefault("Bash", { command: "cat ~/.agent-hub/config.json" }).decision, "allow", "the hub config is not a credential");
});

test("S4: Claude and agy hub-started sessions still ask; refuse is still deny for a claiming Codex", async (t) => {
  const { daemon } = await daemonWith(t, DEFAULT_POLICY);
  const env = { AGENT_HUB_OWNED_SESSION: "1" };
  const v = (out) => (out ? JSON.parse(out).hookSpecificOutput.permissionDecision : "nothing");
  assert.equal(v((await runHook("claude", claudeIn("git push origin feat"), { url: daemon.address, env })).out), "ask");
  assert.equal(v((await runHook("codex", codexIn("cat ~/.codex/auth.json"), { url: daemon.address, env: { ...env, AGENT_HUB_OWNED_TOKEN: newOwnedToken() } })).out), "deny");
});

// ------------------------------------------------------------------ installer

test("installer: the Claude policy hook goes in once, beside other hooks, and comes out alone", () => {
  const mine = { hooks: { PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "my-check" }] }] } };
  const once = installClaudePolicyHook(mine, { daemonUrl: "http://127.0.0.1:9701", policyFile: "C:\\h\\policy.json" });
  const twice = installClaudePolicyHook(once, { daemonUrl: "http://127.0.0.1:9701", policyFile: "C:\\h\\policy.json" });
  assert.deepEqual(twice, once);
  assert.equal(once.hooks.PreToolUse.length, 2);
  const entry = once.hooks.PreToolUse[1];
  assert.equal(entry.matcher, "*");
  assert.equal(entry.hooks[0].timeout, 10);
  assert.ok(entry.hooks[0].args[0].endsWith("hooks/claude/pre-tool-use.mjs"));
  assert.deepEqual(entry.hooks[0].args.slice(1), ["--url", "http://127.0.0.1:9701", "--policy", "C:/h/policy.json", "--agent-hub-hook"]);
  // The comms hooks and the policy hook are installed and removed separately.
  const both = installClaudeHooks(once, {});
  assert.deepEqual(removeClaudeHooks(both).hooks.PreToolUse, once.hooks.PreToolUse);
  assert.deepEqual(removeClaudePolicyHook(once), mine);
  assert.deepEqual(removeClaudePolicyHook(installClaudePolicyHook({}, {})), {});
});

test("installer: the Codex and agy policy hooks merge beside the comms hooks and come out alone", () => {
  for (const provider of ["codex", "antigravity"]) {
    const t = policyHooksTemplate(provider, { daemonUrl: "http://127.0.0.1:9702", tokenFile: "C:\\s\\daemon.token" });
    const h = t.hooks.PreToolUse[0];
    assert.match(h.hooks[0].command, new RegExp(`hooks/${provider}/pre-tool-use\\.mjs" --url "http://127.0.0.1:9702" --token-file "C:/s/daemon.token"$`));
    assert.equal(h.hooks[0].timeout, 10);
    assert.equal(h.matcher, provider === "antigravity" ? "*" : undefined);
    const own = { hooks: { PreToolUse: [{ hooks: [{ type: "command", command: "mine.sh" }] }], Stop: [{ hooks: [{ type: "command", command: `node "${root}/hooks/${provider}/${provider === "codex" ? "hook" : "stop"}.mjs" Stop` }] }] } };
    const merged = mergeHooks(own, t);
    assert.equal(merged.hooks.PreToolUse.length, 2);
    assert.deepEqual(mergeHooks(merged, t), merged, "installing again changes nothing");
    assert.deepEqual(removePolicyHooks(merged), own);
    assert.deepEqual(removePolicyHooks(mergeHooks({}, t)), {});
  }
});

/** Every file under `dir` with its bytes as hex, for a byte-for-byte comparison. */
function snapshot(dir) {
  const out = {};
  const walk = (d) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) {
        out[path.relative(dir, p) + "/"] = "dir";
        walk(p);
      } else out[path.relative(dir, p)] = fs.readFileSync(p).toString("hex");
    }
  };
  walk(dir);
  return out;
}

function profileHome(t) {
  const home = tempDir(t, "pristine");
  fs.mkdirSync(path.join(home, ".claude"));
  fs.mkdirSync(path.join(home, ".claude-2")); // a profile with no settings.json yet
  fs.mkdirSync(path.join(home, ".codex"));
  fs.mkdirSync(path.join(home, ".gemini")); // agy installed, no config folder yet
  // 4-space indent, CRLF, a BOM, the user's own PreToolUse hook: none of it may change.
  fs.writeFileSync(path.join(home, ".claude", "settings.json"), "\uFEFF" + JSON.stringify({ model: "x", hooks: { PreToolUse: [{ matcher: "Write", hooks: [{ type: "command", command: "mine" }] }] } }, null, 4).replace(/\n/g, "\r\n") + "\r\n");
  fs.writeFileSync(path.join(home, ".codex", "hooks.json"), '{"hooks":{"Stop":[{"hooks":[{"type":"command","command":"x"}]}]}}');
  return home;
}

test("F4: off restores every profile file byte for byte, removes files and folders the install created, and leaves no backups", async (t) => {
  const { syncCliConfigs, pristineDir } = await import("../scripts/sync-cli-configs.mjs");
  const home = profileHome(t);
  const before = snapshot(home);
  const run = (uninstall) => syncCliConfigs({ home, apply: true, policyHooks: true, mcpEntries: false, uninstall, daemonUrl: "http://127.0.0.1:9704" });
  const first = run(false);
  assert.deepEqual(first.filter((r) => /policy-hook/.test(r.target)).map((r) => r.status), ["updated", "updated", "updated", "updated"]);
  assert.match(fs.readFileSync(path.join(home, ".gemini", "config", "hooks.json"), "utf8"), /pre-tool-use/);
  assert.match(fs.readFileSync(path.join(home, ".claude", "settings.json"), "utf8"), /\r\n/, "the install keeps CRLF");
  const second = run(false);
  assert.ok(second.filter((r) => /policy-hook/.test(r.target)).every((r) => r.status === "unchanged"), "a second install changes nothing");
  const offRun = run(true);
  assert.deepEqual(
    offRun.filter((r) => /policy-hook/.test(r.target)).map((r) => r.status).sort(),
    ["removed", "removed", "restored", "restored"],
  );
  assert.deepEqual(snapshot(home), before, "every file and folder is as it was, byte for byte; no .bak, no journal, no pristine store");
  assert.equal(fs.existsSync(pristineDir(home)), false);
});

test("R3: second-account homes (codex-b, agy-b, claude-2, ~/.codex-*) get the hook too, and off restores them", async (t) => {
  const { syncCliConfigs, discoverCodexHomes, discoverGeminiDirs, discoverClaudeProfiles } = await import("../scripts/sync-cli-configs.mjs");
  const home = profileHome(t);
  const acc = path.join(home, "accounts");
  for (const d of ["codex-b", path.join("agy-b", ".gemini", "config"), "claude-2"]) fs.mkdirSync(path.join(acc, d), { recursive: true });
  fs.mkdirSync(path.join(home, ".codex-work"));
  fs.writeFileSync(path.join(acc, "codex-b", "hooks.json"), '{\r\n    "hooks": {}\r\n}\r\n');
  fs.writeFileSync(path.join(acc, "claude-2", "settings.json"), '{"model":"y"}');
  const hubConfig = path.join(home, "hub-config.json");
  fs.writeFileSync(
    hubConfig,
    JSON.stringify({
      providers: {
        "codex-b": { command: "codex-acp", env: { CODEX_HOME: path.join(acc, "codex-b") } },
        "agy-b": { command: "agy", args: ["acp"], env: { USERPROFILE: path.join(acc, "agy-b") } },
        "claude-2": { command: "claude-agent-acp", env: { CLAUDE_CONFIG_DIR: path.join(acc, "claude-2") } },
      },
    }),
  );
  const low = (xs) => xs.map((x) => path.resolve(x).toLowerCase());
  assert.ok(low(discoverCodexHomes(home, hubConfig)).includes(path.resolve(acc, "codex-b").toLowerCase()));
  assert.ok(low(discoverCodexHomes(home, hubConfig)).includes(path.resolve(home, ".codex-work").toLowerCase()));
  assert.ok(low(discoverGeminiDirs(home, hubConfig)).includes(path.resolve(acc, "agy-b", ".gemini").toLowerCase()));
  assert.ok(low(discoverClaudeProfiles(home, hubConfig)).includes(path.resolve(acc, "claude-2").toLowerCase()));
  const before = snapshot(home);
  const on = syncCliConfigs({ home, hubConfig, apply: true, policyHooks: true, mcpEntries: false });
  const targets = on.filter((r) => /policy-hook/.test(r.target) && r.status === "updated").map((r) => r.target).sort();
  for (const want of ["codex-policy-hook:codex-b", "codex-policy-hook:.codex-work", "antigravity-policy-hook:agy-b", "claude-code:claude-2-policy-hook"]) assert.ok(targets.includes(want), `${want} in ${targets}`);
  assert.match(fs.readFileSync(path.join(acc, "codex-b", "hooks.json"), "utf8"), /codex\/pre-tool-use\.mjs/);
  assert.match(fs.readFileSync(path.join(acc, "agy-b", ".gemini", "config", "hooks.json"), "utf8"), /antigravity\/pre-tool-use\.mjs/);
  assert.match(fs.readFileSync(path.join(acc, "claude-2", "settings.json"), "utf8"), /claude\/pre-tool-use\.mjs/);
  syncCliConfigs({ home, hubConfig, apply: true, policyHooks: true, mcpEntries: false, uninstall: true });
  assert.deepEqual(snapshot(home), before, "every account's files are back byte for byte");
});

test("F4: a hooks file with an empty hooks object comes back as it was", async (t) => {
  const { syncCliConfigs } = await import("../scripts/sync-cli-configs.mjs");
  const home = profileHome(t);
  fs.writeFileSync(path.join(home, ".codex", "hooks.json"), '{"hooks":{}}');
  fs.mkdirSync(path.join(home, ".gemini", "config"));
  fs.writeFileSync(path.join(home, ".gemini", "config", "hooks.json"), "{\n  \"hooks\": {}\n}\n");
  const before = snapshot(home);
  syncCliConfigs({ home, apply: true, policyHooks: true, mcpEntries: false });
  const off = syncCliConfigs({ home, apply: true, policyHooks: true, mcpEntries: false, uninstall: true });
  assert.ok(off.filter((r) => /policy-hook/.test(r.target)).every((r) => r.status === "restored" || r.status === "removed"), JSON.stringify(off));
  assert.deepEqual(snapshot(home), before);
});

test("F4: a file changed between install and off keeps the change and loses only the hook", async (t) => {
  const { syncCliConfigs } = await import("../scripts/sync-cli-configs.mjs");
  const home = profileHome(t);
  const run = (uninstall) => syncCliConfigs({ home, apply: true, policyHooks: true, mcpEntries: false, uninstall });
  run(false);
  const file = path.join(home, ".claude", "settings.json");
  const edited = JSON.parse(fs.readFileSync(file, "utf8").replace(/^\uFEFF/, ""));
  edited.theme = "dark";
  fs.writeFileSync(file, JSON.stringify(edited, null, 2));
  const r = run(true).find((x) => x.file === file);
  assert.equal(r.status, "updated_changed_since_install");
  const after = JSON.parse(fs.readFileSync(file, "utf8").replace(/^\uFEFF/, ""));
  assert.equal(after.theme, "dark");
  assert.deepEqual(after.hooks, { PreToolUse: [{ matcher: "Write", hooks: [{ type: "command", command: "mine" }] }] });
});

// ------------------------------------------------------------------ setup.js policy

function setupRun(args, env) {
  const childEnv = { ...process.env, ...env };
  for (const k of ["AGENT_HUB_POLICY", "AGENT_HUB_MEMORY", "AGENT_HUB_POLICY_FILE", "AGENT_HUB_TIERS_PINNED", "CODEX_HOME"]) delete childEnv[k];
  return spawnSync(process.execPath, [path.join(root, "dist", "setup.js"), ...args], { env: childEnv, encoding: "utf8", timeout: 60_000 });
}

test("setup.js policy: writes the policy and stamp, installs the hook in every CLI, and off restores the profiles", (t) => {
  const home = profileHome(t);
  fs.writeFileSync(path.join(home, ".claude-2", "settings.json"), JSON.stringify({ model: "x" }));
  // F8: --home moves the hub config and policy too; the hub config the environment names is never touched.
  const hub = path.join(home, ".openprojects");
  const elsewhere = path.join(home, "real-hub", "config.json");
  const env = { AGENT_HUB_CONFIG: elsewhere };
  fs.mkdirSync(path.join(home, ".cursor"));
  const cursorBefore = JSON.stringify({ mcpServers: { other: { command: "x" } } });
  fs.writeFileSync(path.join(home, ".cursor", "mcp.json"), cursorBefore);

  // Parked calls are answered with agent_permission, so enabling guardrails enables extras with it.
  assert.equal(setupRun(["enable", "extras"], { AGENT_HUB_CONFIG: path.join(hub, "config.json") }).status, 0);
  const before = snapshot(home);

  const dry = setupRun(["enable", "guardrails", "--home", home, "--dry-run"], env);
  assert.equal(dry.status, 0, dry.stderr);
  assert.match(dry.stdout, /would write the default policy/);
  assert.deepEqual(snapshot(home), before, "a dry run writes nothing");

  const on = setupRun(["enable", "guardrails", "--home", home, "--daemon-url", "http://127.0.0.1:9703"], env);
  assert.equal(on.status, 0, on.stderr);
  assert.match(on.stdout, /guardrails is enabled/);
  assert.match(on.stdout, /guardrails: enabled/);
  const cfg = JSON.parse(fs.readFileSync(path.join(hub, "config.json"), "utf8"));
  assert.equal(cfg.policy.enabled, true);
  assert.equal(cfg.setupStamp, undefined);
  assert.equal(fs.existsSync(path.dirname(elsewhere)), false, "the hub config named by the environment is not touched");
  assert.equal(JSON.parse(fs.readFileSync(path.join(hub, "policy.json"), "utf8")).rules.length, DEFAULT_POLICY.rules.length);
  const claudeHook = JSON.parse(fs.readFileSync(path.join(home, ".claude-2", "settings.json"), "utf8")).hooks.PreToolUse[0].hooks[0];
  assert.ok(claudeHook.args.includes("http://127.0.0.1:9703"));
  assert.ok(claudeHook.args.includes(path.join(hub, "daemon.token").replace(/\\/g, "/")), "the token file is the home's");
  assert.ok(claudeHook.args.includes(path.join(hub, "policy.json").replace(/\\/g, "/")), "the policy file is the home's");
  assert.match(fs.readFileSync(path.join(home, ".codex", "hooks.json"), "utf8"), /codex\/pre-tool-use\.mjs/);
  assert.match(fs.readFileSync(path.join(home, ".gemini", "config", "hooks.json"), "utf8"), /antigravity\/pre-tool-use\.mjs/);
  assert.equal(fs.existsSync(path.join(home, ".codex", "config.toml")), false, "no MCP entry or notify line is written");
  assert.equal(fs.readFileSync(path.join(home, ".cursor", "mcp.json"), "utf8"), cursorBefore, "other CLIs' MCP configs are left alone");

  const off = setupRun(["disable", "guardrails", "--home", home], env);
  assert.equal(off.status, 0, off.stderr);
  assert.match(off.stdout, /guardrails is disabled/);
  assert.equal(JSON.parse(fs.readFileSync(path.join(hub, "config.json"), "utf8")).policy.enabled, false);
  // Every profile file is back byte for byte; only the hub's own files changed (config, the kept policy.json).
  const after = snapshot(home);
  for (const k of Object.keys({ ...before, ...after })) {
    if (k.startsWith(".openprojects")) continue;
    assert.equal(after[k], before[k], k);
  }
  assert.ok(fs.existsSync(path.join(hub, "policy.json")), "the policy file is kept");
});

test("setup.js policy: an invalid existing policy stops the step before anything is written", (t) => {
  const home = tempDir(t, "setup-bad");
  fs.mkdirSync(path.join(home, ".claude"));
  const hub = path.join(home, ".openprojects");
  fs.mkdirSync(hub);
  fs.writeFileSync(path.join(hub, "policy.json"), JSON.stringify({ version: 1, rules: [{ id: "x", decision: "nope" }] }));
  assert.equal(setupRun(["enable", "extras"], { AGENT_HUB_CONFIG: path.join(hub, "config.json") }).status, 0);
  const r = setupRun(["enable", "guardrails", "--home", home], { AGENT_HUB_CONFIG: path.join(home, "real-hub", "config.json") });
  assert.equal(r.status, 1);
  assert.match(r.stdout, /not a valid policy/);
  assert.equal(JSON.parse(fs.readFileSync(path.join(hub, "config.json"), "utf8")).policy, undefined);
  assert.equal(fs.existsSync(path.join(home, ".claude", "settings.json")), false);
});

test("T6: setup warns when an existing policy.json lacks the fail-closed credential rules, and does not change it", (t) => {
  const home = profileHome(t);
  const hub = path.join(home, ".openprojects");
  fs.mkdirSync(hub, { recursive: true });
  const old = { ...DEFAULT_POLICY, rules: DEFAULT_POLICY.rules.filter((r) => r.id !== "hub-secrets").map(({ fail_closed, ...r }) => r) };
  const text = JSON.stringify(old, null, 2);
  fs.writeFileSync(path.join(hub, "policy.json"), text);
  assert.equal(setupRun(["enable", "extras"], { AGENT_HUB_CONFIG: path.join(hub, "config.json") }).status, 0);
  const r = setupRun(["enable", "guardrails", "--home", home], { AGENT_HUB_CONFIG: path.join(home, "real-hub", "config.json") });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /warning: in .*policy\.json the credential rules secrets, secrets-token, secrets-home-search, secrets-home-search-tool do not fail closed/);
  assert.match(r.stdout, /Add "fail_closed": true to each of them, or delete the file and run this step again/);
  assert.match(r.stdout, /has no rule hub-secrets of the current defaults/);
  assert.equal(fs.readFileSync(path.join(hub, "policy.json"), "utf8"), text, "the user's rules are never rewritten");
  // A current file: no warning.
  fs.writeFileSync(path.join(hub, "policy.json"), JSON.stringify(DEFAULT_POLICY));
  const again = setupRun(["enable", "guardrails", "--home", home], { AGENT_HUB_CONFIG: path.join(home, "real-hub", "config.json") });
  assert.doesNotMatch(again.stdout, /warning:/);
});

test("follow-up S5: one profile that is not valid JSON stops setup.js policy before any file is written", (t) => {
  const home = profileHome(t);
  fs.mkdirSync(path.join(home, ".claude-2"), { recursive: true });
  fs.writeFileSync(path.join(home, ".claude-2", "settings.json"), "{ not json");
  const hub = path.join(home, ".openprojects");
  assert.equal(setupRun(["enable", "extras"], { AGENT_HUB_CONFIG: path.join(hub, "config.json") }).status, 0);
  const before = snapshot(home);
  const r = setupRun(["enable", "guardrails", "--home", home], { AGENT_HUB_CONFIG: path.join(home, "real-hub", "config.json") });
  assert.equal(r.status, 1);
  assert.match(r.stdout, /skipped_invalid_json .*claude-2/);
  assert.match(r.stdout, /Nothing was changed: fix the file\(s\) above/);
  assert.deepEqual(snapshot(home), before, "no profile hooked, no policy.json, no pristine store, the config unchanged");
});

// ------------------------------------------------------------------ hub-started agents

function hubConfig(dir, policyFile, env = {}) {
  return {
    providers: { fake: { command: process.execPath, args: [fixture], env: { FAKE_ACP_STATE: path.join(dir, "fake-provider.json"), ...env } } },
    defaultProvider: "fake",
    permissionMode: "auto",
    policyFile,
    stateDir: path.join(dir, "runs"),
    maxEvents: 1000,
    eventsPort: 0,
    updateCheck: false,
    autoUpdate: false,
    hubDepth: 0,
    maxNestingDepth: 1,
  };
}

const fakeState = (dir) => JSON.parse(fs.readFileSync(path.join(dir, "fake-provider.json"), "utf8"));

test("hub-started auto agent without a policy: no asking mode, every call approved as before", async (t) => {
  const dir = tempDir(t, "acp-off");
  const registry = new AgentRegistry(hubConfig(dir, null, { FAKE_ACP_MODES: "auto,default" }));
  t.after(() => registry.stopAll?.());
  const run = await registry.spawn({ name: "w-off" });
  t.after(() => run.stop());
  assert.equal(Object.values(fakeState(dir).sessions)[0].mode ?? "auto", "auto");
  run.startTurn("RUN:az account get-access-token\nRUN:gh pr merge 3");
  const r = await run.wait(15_000);
  assert.match(r.turn.reply ?? r.turn.text ?? JSON.stringify(r), /run=allow run=allow/);
  assert.equal(run.events.some((e) => e.kind === "policy_decision"), false);
});

test("hub-started Codex (codex-acp's request shape): a push is parked, an allowed call is approved once, never always", async (t) => {
  const dir = tempDir(t, "acp-codex");
  const policyFile = path.join(dir, "policy.json");
  fs.writeFileSync(policyFile, JSON.stringify(DEFAULT_POLICY));
  const registry = new AgentRegistry(hubConfig(dir, policyFile, { FAKE_ACP_MODES: "auto,default" }));
  const run = await registry.spawn({ name: "w-codex" });
  t.after(() => run.stop());
  run.startTurn("CODEXRUN:git status\nCODEXRUN:git push origin feat");
  const deadline = Date.now() + 15_000;
  while (run.pendingPermissions.size === 0 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50));
  assert.equal(run.state, "awaiting_permission", "the push is parked, not approved by the hub's own check");
  const [requestId] = run.pendingPermissions.keys();
  assert.equal(run.resolvePermission(requestId, "cancel"), true);
  const r = await run.wait(15_000);
  // git status: approved once (a stored "allow always" rule would let later calls skip the hub); the push: refused
  assert.match(JSON.stringify(r), /codexrun=allow_once codexrun=cancel/);
  assert.match(run.events.find((e) => e.kind === "policy_decision").text, /git push origin feat: needs_supervisor \(rule git-push\)/);
});

test("hub-started auto agent with the policy: asking mode, allow approved, refuse cancelled, supervisor parked", async (t) => {
  const dir = tempDir(t, "acp-on");
  const policyFile = path.join(dir, "policy.json");
  fs.writeFileSync(policyFile, JSON.stringify(DEFAULT_POLICY));
  const registry = new AgentRegistry(hubConfig(dir, policyFile, { FAKE_ACP_MODES: "auto,default" }));
  const run = await registry.spawn({ name: "w-on" });
  t.after(() => run.stop());
  assert.equal(Object.values(fakeState(dir).sessions)[0].mode, "default", "the adapter was put in its asking mode");
  run.startTurn("RUN:git status\nRUN:az account get-access-token\nRUN:gh pr merge 3");
  const deadline = Date.now() + 15_000;
  while (run.pendingPermissions.size === 0 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50));
  assert.equal(run.state, "awaiting_permission");
  const [requestId] = run.pendingPermissions.keys();
  assert.equal(run.resolvePermission(requestId, "allow"), true);
  const r = await run.wait(15_000);
  assert.match(JSON.stringify(r), /run=allow run=cancelled run=allow/);
  const policyLine = run.events.find((e) => e.kind === "policy_decision");
  assert.match(policyLine.text ?? policyLine.detail ?? JSON.stringify(policyLine), /needs_supervisor \(rule pr-merge\)/);
  assert.ok(run.events.some((e) => e.kind === "permission_denied" && /rule secrets/.test(JSON.stringify(e))));
});

// Review of PR #17, W2: the registered hub and adapter must still be the same executables, and a Codex agent's tool shells do not get the token.
test("W2: the chain proof also checks the hub's and the adapter's executable, and registration records them", async () => {
  const withImage = (rows, images) => chain(rows).map((r) => ({ ...r, image: images[r.pid] ?? null }));
  const node = "C:\\Program Files\\nodejs\\node.exe";
  const r = rec({ adapter_image: node, hub_image: node });
  assert.equal(ownedByChain(withImage(genuine, { 20: node, 10: node.toLowerCase() }), 26, r), true, "same executables (case aside)");
  assert.equal(ownedByChain(withImage(genuine, { 20: "C:\\tmp\\other.exe", 10: node }), 26, r), false, "the adapter pid now runs another program");
  assert.equal(ownedByChain(withImage(genuine, { 20: node, 10: "C:\\tmp\\other.exe" }), 26, r), false, "the hub pid now runs another program");
  assert.equal(ownedByChain(withImage(genuine, {}), 26, r), true, "an image the system does not give is not a mismatch");
  const reg = new OwnedRegistry(() => true);
  const lookup = async () => [{ ...chain([[20, 10, "node", HUB_T + 5_100]])[0], image: node }, { ...chain([[10, 1, "node", HUB_T + 40]])[0], image: "C:\\hub.exe" }];
  assert.equal(await reg.register("a".repeat(32), 20, "codex", 10, { lookup }), true);
  assert.equal(reg.get("a".repeat(32)).adapter_image, node);
  assert.equal(reg.get("a".repeat(32)).hub_image, "C:\\hub.exe");
  const cfg = JSON.parse(codexConfigExcludingToken(JSON.stringify({ mcp_servers: { a: { enabled: false } }, shell_environment_policy: { exclude: ["X*"], inherit: "core" } })));
  assert.deepEqual(cfg.shell_environment_policy, { exclude: ["X*", "AGENT_HUB_OWNED_TOKEN"], inherit: "core" });
  assert.deepEqual(cfg.mcp_servers, { a: { enabled: false } });
  assert.deepEqual(JSON.parse(codexConfigExcludingToken(undefined)).shell_environment_policy.exclude, ["AGENT_HUB_OWNED_TOKEN"]);
  assert.equal(codexConfigExcludingToken("{not json"), undefined);
});

// Review of PR #17, W3: a daemon restart forgets the registrations; the hub registers its adapters again and the next push parks.
test("W3: after a daemon restart the hub registers its live adapter again, and a push then lands as hub-owned", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-hub-restart-"));
  const policyFile = path.join(dir, "policy.json");
  fs.writeFileSync(policyFile, JSON.stringify(DEFAULT_POLICY));
  const port = await closedPort();
  let adapterPid = 0;
  let peer = process.pid;
  const owned = {
    peer: async () => peer,
    lookup: async (pid) =>
      pid === 26
        ? chain(genuine.map((r) => (r[0] === 20 ? [adapterPid, process.pid, "node"] : r[0] === 10 ? [process.pid, 1, "node"] : r)))
        : chain([[pid, process.pid, "node"], [process.pid, 1, "node"]]),
  };
  const startDaemon = async () => {
    const d = new SessionDaemon({ port, dbPath: path.join(dir, "sessions.db"), token: TOKEN, policyFile, owned });
    await d.start();
    return d;
  };
  let daemon = await startDaemon();
  const client = new SessionClient(daemon.address, TOKEN);
  const config = hubConfig(dir, policyFile, { FAKE_ACP_MODES: "auto,default" });
  config.providers = { "codex-fake": config.providers.fake }; // its vendor is codex, as the claim says
  config.defaultProvider = "codex-fake";
  const registry = new AgentRegistry(config);
  registry.setSessionContext(client, null);
  registry.startHousekeeping();
  t.after(async () => {
    await registry.shutdown();
    await daemon.stop();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  const run = await registry.spawn({ name: "w-restart" });
  adapterPid = run.owned.pid;
  const body = { cli: "codex", tool_name: "Bash", tool_input: { command: "git push origin feat" }, hub_owned: true, hub_owned_token: run.owned.token, cwd: "C:/w" };
  const until = async (cond, ms = 20_000) => {
    for (const end = Date.now() + ms; Date.now() < end; await new Promise((r) => setTimeout(r, 100))) if (await cond()) return true;
    return false;
  };
  const verdict = async (d) => {
    peer = 26;
    try {
      return await decide(d, body);
    } finally {
      peer = process.pid;
    }
  };
  assert.equal(await until(async () => (await verdict(daemon)).json.decision === "allow"), true, "registered at spawn: the push is left to the hub, which parks it");
  await daemon.stop();
  daemon = await startDaemon();
  // Until the hub notices (new daemon pid in health, or the unknown claim below), the claim has no record.
  const first = await verdict(daemon);
  assert.equal(first.json.owned === "unregistered" || first.json.decision === "allow", true);
  assert.equal(await until(async () => (await verdict(daemon)).json.decision === "allow"), true, "registered again by the hub: the push lands");
  assert.equal(run.owned.token.length > 0, true);
});

test("W3: a claim for a token the daemon does not know is denied with a reason that is not 'hand-started', and health counts it", async (t) => {
  const { daemon } = await daemonWith(t, DEFAULT_POLICY);
  const res = await decide(daemon, { cli: "codex", tool_name: "Bash", tool_input: { command: "git push origin feat" }, hub_owned: true, hub_owned_token: newOwnedToken() });
  assert.equal(res.json.decision, "deny");
  assert.equal(res.json.owned, "unregistered");
  assert.doesNotMatch(res.json.reason, /hand-started/);
  assert.match(res.json.reason, /no registration/);
  assert.equal((await (await fetch(`${daemon.address}/v1/health`)).json()).owned_unknown, 1);
  // No token at all: a hand-started session, as before.
  const bare = await decide(daemon, { cli: "codex", tool_name: "Bash", tool_input: { command: "git push origin feat" }, hub_owned: true });
  assert.match(bare.json.reason, /hand-started session/);
  assert.equal(bare.json.owned, undefined);
});

// WP3: unsure goes to the CLI's own prompt (Claude, agy) or is refused where there is none (Codex).
test("decide endpoint: a call the evaluator cannot read is ask (Claude, agy) or deny (Codex), flagged unsure, and says it is not a sandbox", async (t) => {
  const { daemon } = await daemonWith(t, DEFAULT_POLICY);
  for (const [cli, tool, input, want] of [
    ["claude", "Bash", { command: 'echo "never closed' }, "ask"],
    ["agy", "run_command", { CommandLine: "echo 'never closed" }, "ask"],
    ["codex", "Bash", { command: 'echo "never closed' }, "deny"],
    ["claude", "Bash", {}, "ask"],
  ]) {
    const r = await decide(daemon, { cli, tool_name: tool, tool_input: input });
    assert.deepEqual([r.json.decision, r.json.class, r.json.unsure], [want, "needs_human", true], `${cli} ${JSON.stringify(input)}`);
  }
  assert.equal((await decide(daemon, { cli: "claude", tool_name: "Bash", tool_input: { command: "ls" } })).json.decision, "allow");
  assert.match(render("claude", "ask", "x"), /agent-hub guardrails \(not a sandbox\): x/);
});

test("hook script: a verdict from the daemon that it does not know is ask for Claude and a refusal for Codex, never allow", async (t) => {
  const server = http.createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ decision: "maybe", reason: "?" }));
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  t.after(() => server.close());
  const url = `http://127.0.0.1:${server.address().port}`;
  const claude = await runHook("claude", claudeIn("ls"), { url });
  assert.equal(JSON.parse(claude.out).hookSpecificOutput.permissionDecision, "ask");
  const codex = await runHook("codex", codexIn("ls"), { url });
  assert.equal(JSON.parse(codex.out).hookSpecificOutput.permissionDecision, "deny");
  assert.match(claude.out, /does not know/);
});
