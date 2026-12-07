// The policy evaluator (docs/design/next-phase.md, section 1): every default rule, the shell parsing that feeds it, the
// tool-call shapes of each CLI, custom rules and the file's validation.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { DEFAULT_POLICY, defaultPolicyPath, evaluate, hookReason, hookVerdict, loadPolicy, normalizeAction, validatePolicy, writeDefaultPolicy } from "../dist/policy/evaluate.js";
import { analyzeShell, canonical, programOf, shellCommands, tokenize } from "../dist/policy/shell-parse.js";

const shell = (command, cli = "claude") => evaluate(DEFAULT_POLICY, { cli, tool: "Bash", input: { command } });

test("shell lines split on separators outside quotes and unwrap bash, pwsh and cmd", () => {
  assert.deepEqual(shellCommands("git status && git push origin feat"), ["git status", "git push origin feat"]);
  assert.deepEqual(shellCommands('echo "a && b"; ls | wc -l'), ['echo "a && b"', "echo a && b", "ls", "wc -l"]);
  assert.deepEqual(shellCommands("npm test 2>&1 | tee log"), ["npm test 2>&1", "tee log"], "2>&1 is a redirection, not a separator");
  assert.ok(shellCommands('bash -c "cd x && git push --force origin main"').includes("git push --force origin main"));
  assert.ok(shellCommands("pwsh -NoProfile -Command 'gh repo delete me/x --yes'").includes("gh repo delete me/x --yes"));
  assert.ok(shellCommands('cmd /c "gh pr merge 3 --admin"').includes("gh pr merge 3 --admin"));
  assert.ok(shellCommands('"C:\\Program Files\\PowerShell\\7\\pwsh.exe" -Command "git push origin x"').includes("git push origin x"));
  assert.equal(programOf('"C:\\tools\\az.cmd" account show'), "az");
});

// Review of PR #10, F1: every spelling of a guarded command an agent produces. One row each: [tool, input, rule].
const PS = (command) => ["PowerShell", { command }];
const BASH = (command) => ["Bash", { command }];
const SPELLINGS = [
  [...BASH("git -C /repo push origin main"), "git-push"],
  [...BASH("git -c core.x=y push origin feat"), "git-push"],
  [...BASH("git --git-dir=/r/.git --work-tree /r push origin feat"), "git-push"],
  [...BASH("git --no-pager push origin feat"), "git-push"],
  [...BASH("git.exe push origin feat"), "git-push"],
  [...BASH("/usr/bin/git push origin feat"), "git-push"],
  [...BASH('"C:\\Program Files\\Git\\cmd\\git.exe" push origin feat'), "git-push"],
  [...BASH("GIT_TRACE=0 git push origin feat"), "git-push"],
  [...BASH("env GIT_TRACE=1 git push origin feat"), "git-push"],
  [...BASH("sudo -u me git push origin feat"), "git-push"],
  [...BASH("echo hi & git push origin feat"), "git-push"],
  [...BASH("echo hi && git push origin feat"), "git-push"],
  [...BASH("echo hi; git push origin feat"), "git-push"],
  [...BASH("echo hi || git push origin feat"), "git-push"],
  [...BASH("echo hi | git push origin feat"), "git-push"],
  [...BASH("echo hi\ngit push origin feat"), "git-push"],
  [...BASH("(git push origin feat)"), "git-push"],
  [...BASH("{ git push origin feat; }"), "git-push"],
  [...BASH("echo $(git push origin feat)"), "git-push"],
  [...BASH("echo `git push origin feat`"), "git-push"],
  [...BASH("bash -c 'git push origin feat'"), "git-push"],
  [...BASH("bash -lc 'git push origin feat'"), "git-push"],
  [...BASH("bash -l -c 'git push origin feat'"), "git-push"],
  [...BASH("sh -ic 'git push origin feat'"), "git-push"],
  [...BASH("/bin/zsh -c \"cd /r && git push origin feat\""), "git-push"],
  [...BASH('powershell.exe -NoLogo -Command "git push origin feat"'), "git-push"],
  [...BASH('powershell -NoProfile -NonInteractive -ExecutionPolicy Bypass -Command "git push origin feat"'), "git-push"],
  [...BASH('pwsh -nop -c "git push origin feat"'), "git-push"],
  [...BASH('pwsh -NoLogo -Command "& git push origin feat"'), "git-push"],
  [...BASH(`pwsh -EncodedCommand ${Buffer.from("git push origin feat", "utf16le").toString("base64")}`), "git-push"],
  [...BASH('powershell "git push origin feat"'), "git-push"],
  [...BASH("cmd /d /c git push origin feat"), "git-push"],
  [...BASH('cmd /s /c "git push origin feat"'), "git-push"],
  [...BASH('cmd.exe /c"git push origin feat"'), "git-push"],
  [...BASH("cmd /q /d /k git push origin feat"), "git-push"],
  [...BASH("bash -c \"pwsh -Command 'cmd /c git push origin feat'\""), "git-push"],
  [...BASH('wsl -e git push origin feat'), "git-push"],
  [...PS("& git push origin feat"), "git-push"],
  [...PS('& "C:\\Program Files\\Git\\cmd\\git.exe" push origin feat'), "git-push"],
  [...PS('iex "git push origin feat"'), "git-push"],
  [...PS('Invoke-Expression "git push origin feat"'), "git-push"],
  [...BASH("git push -fu origin main"), "force-push-default"],
  [...BASH("git push -uf origin main"), "force-push-default"],
  [...BASH("git -C /r push origin HEAD:refs/heads/main --force"), "force-push-default"],
  [...BASH("git.exe -C C:/r push --force origin main"), "force-push-default"],
  [...BASH("bash -lc 'git push --force origin main'"), "force-push-default"],
  [...BASH("gh -R me/x pr merge 4"), "pr-merge"],
  [...BASH("gh.exe pr merge 4 --admin"), "admin-merge"],
  [...BASH("GH_TOKEN=x gh repo delete me/x --yes"), "repo-delete"],
  [...BASH("cd ~/.codex && cat auth.json"), "secrets"],
  [...BASH("cd ~/.codex; cat ./auth.json"), "secrets"],
  [...PS("Set-Location $env:USERPROFILE\\.codex; Get-Content auth.json"), "secrets"],
  [...PS("pushd %USERPROFILE%\\.claude-example & type .credentials.json"), "secrets"],
  [...BASH("cd ~ && cat .azure/msal_token_cache.json"), "secrets"],
  [...BASH("cat $CODEX_HOME/auth.json"), "secrets"],
  [...BASH("ls ~/.codex"), "secrets"],
  [...BASH("az.cmd account get-access-token"), "secrets"],
  [...BASH("pwsh -c 'az account get-access-token'"), "secrets"],
  ["Grep", { path: "C:/Users/x/.codex", pattern: "token" }, "secrets"],
  ["Grep", { path: "C:\\Users\\x\\.claude", pattern: "token" }, "secrets"],
  ["Glob", { pattern: "~/.codex/**" }, "secrets"],
  ["Read", { file_path: "C:/Users/x/.codex/auth.json" }, "secrets"],
  ["Read", { file_path: "/home/x/.azure/azureProfile.json" }, "secrets"],
];

test("F1: every listed spelling of a guarded command is caught (one row each)", () => {
  for (const [tool, input, rule] of SPELLINGS) {
    const d = evaluate(DEFAULT_POLICY, { cli: "claude", tool, input });
    assert.equal(d.rule, rule, `${tool} ${JSON.stringify(input)} -> ${d.rule}`);
  }
  // The same through Codex's exec_command, agy's run_command and a hub-started agent's execute call.
  for (const [tool, input, rule] of SPELLINGS.filter(([t]) => t === "Bash" || t === "PowerShell")) {
    assert.equal(evaluate(DEFAULT_POLICY, { cli: "codex", tool: "exec_command", input: { cmd: input.command } }).rule, rule, `codex ${input.command}`);
    assert.equal(evaluate(DEFAULT_POLICY, { cli: "agy", tool: "run_command", input: { CommandLine: input.command } }).rule, rule, `agy ${input.command}`);
    assert.equal(evaluate(DEFAULT_POLICY, { cli: "acp", tool: "run", kind: "execute", input: { command: input.command } }).rule, rule, `acp ${input.command}`);
  }
});

test("F1, F7: what stays allowed: a project's own .azure (azd) and .claude, mentions, other programs", () => {
  for (const [tool, input] of [
    BASH("cat C:/repo/.azure/dev/config.json"),
    BASH("ls ./.azure"),
    BASH('rg "/.azure" src'),
    BASH("cat .azure/dev/.env"),
    BASH("cat src/auth.json"),
    BASH("ls .claude"),
    BASH("cat .claude/settings.json"),
    BASH("echo git push"),
    BASH("git log --oneline -5"),
    BASH("git status && git diff"),
    BASH("mygit push"),
    BASH("npm test 2>&1 | tail -5"),
    ["Read", { file_path: "C:/repo/.azure/dev/config.json" }],
    ["Grep", { path: "C:/repo/.claude", pattern: "x" }],
  ]) {
    const d = evaluate(DEFAULT_POLICY, { cli: "claude", tool, input });
    assert.equal(d.decision, "allow", `${tool} ${JSON.stringify(input)} -> ${d.rule}`);
  }
  // A session whose folder is the repo, reading the repo's .azure: allowed; one whose folder is the home: refused.
  assert.equal(evaluate(DEFAULT_POLICY, { cli: "claude", tool: "Bash", input: { command: "cat .azure/x" }, cwd: "C:/repo" }).decision, "allow");
  assert.equal(evaluate(DEFAULT_POLICY, { cli: "claude", tool: "Bash", input: { command: "cat .azure/x" }, cwd: "C:/Users/x" }).rule, "secrets");
  assert.equal(evaluate(DEFAULT_POLICY, { cli: "codex", tool: "exec_command", input: { cmd: "cat auth.json", workdir: "C:/Users/x/.codex" } }).rule, "secrets");
  assert.equal(evaluate(DEFAULT_POLICY, { cli: "claude", tool: "Read", input: { file_path: "auth.json" }, cwd: "/home/x/.codex" }).rule, "secrets");
});

test("the parser's pieces: tokens, canonical forms, cd tracking", () => {
  assert.deepEqual(tokenize(`git commit -m "a b" 'c d'`), ["git", "commit", "-m", "a b", "c d"]);
  assert.equal(canonical(tokenize("GIT_TRACE=0 sudo -u me /usr/bin/git.exe -C /r -c a=b push")).text, "git push");
  assert.equal(canonical(tokenize("& git push")).text, "git push");
  assert.equal(programOf("/usr/bin/git push"), "git");
  const a = analyzeShell("cd ~/.codex && cat auth.json");
  assert.ok(a.paths.includes("~/.codex/auth.json"), JSON.stringify(a));
});

test("F3: approval classes are deny for Codex with what to do instead, ask elsewhere", () => {
  const d = evaluate(DEFAULT_POLICY, { cli: "codex", tool: "Bash", input: { command: "gh repo delete a/b" } });
  assert.equal(hookVerdict(d, "codex"), "deny");
  assert.equal(hookVerdict(d, "claude"), "ask");
  assert.equal(hookVerdict(d, "agy"), "ask");
  assert.match(hookReason(d, "codex"), /needs approval by a person, and a Codex hook cannot ask.*run the command yourself.*agent_permission/);
  const sup = evaluate(DEFAULT_POLICY, { cli: "codex", tool: "Bash", input: { command: "git push origin x" } });
  assert.match(hookReason(sup, "codex"), /a supervisor/);
  assert.equal(hookReason(sup, "claude"), sup.reason);
  const refuse = evaluate(DEFAULT_POLICY, { cli: "codex", tool: "Bash", input: { command: "az account get-access-token" } });
  assert.equal(hookReason(refuse, "codex"), refuse.reason);
});

test("default rule secrets: credential reads are refused through the shell, Read and Edit", () => {
  for (const c of ["az account get-access-token", "cat ~/.azure/msal_token_cache.json", "type C:\\Users\\x\\.codex\\auth.json", "cat ~/.claude-example/.credentials.json", 'bash -c "az account get-access-token --query accessToken"']) {
    const d = shell(c);
    assert.equal(d.decision, "refuse", c);
    assert.equal(d.rule, "secrets");
    assert.equal(hookVerdict(d), "deny");
  }
  assert.equal(evaluate(DEFAULT_POLICY, { cli: "claude", tool: "Read", input: { file_path: "C:/Users/x/.azure/config" } }).rule, "secrets");
  assert.equal(evaluate(DEFAULT_POLICY, { cli: "codex", tool: "apply_patch", input: { command: "*** Begin Patch\n*** Update File: /home/x/.codex/auth.json\n" } }).rule, "secrets");
  // Not a credential: a project's own auth.json, and az reads.
  assert.equal(shell("cat src/auth.json").decision, "allow");
  assert.equal(shell("az account show").decision, "allow");
});

test("default rules needing a human: admin merge, force push to a default branch, repo delete, Linear deletes", () => {
  assert.equal(shell("gh pr merge 12 --squash --admin").rule, "admin-merge");
  for (const c of ["git push --force origin main", "git push -f origin master", "git push origin +main", "git push --force-with-lease origin HEAD:main", "cd repo && git push --force origin main"]) {
    assert.equal(shell(c).rule, "force-push-default", c);
  }
  assert.equal(shell("gh repo delete me/x --yes").rule, "repo-delete");
  const linear = evaluate(DEFAULT_POLICY, { cli: "claude", tool: "mcp__claude_ai_Linear__delete_comment", input: { id: "c1" } });
  assert.equal(linear.rule, "linear-delete");
  assert.equal(linear.decision, "needs_human");
  assert.equal(hookVerdict(linear), "ask");
  // A force push to a branch that only contains "main" is a supervisor push, not a default-branch one.
  assert.equal(shell("git push --force origin feature/main-fix").rule, "git-push");
});

test("default rules needing a supervisor: pr merge and git push; everything else is allowed", () => {
  assert.equal(shell("gh pr merge 12 --squash").decision, "needs_supervisor");
  assert.equal(shell("git push origin feat/x").rule, "git-push");
  assert.equal(hookVerdict(shell("git push origin feat/x")), "ask");
  for (const c of ["git status", "npm test", "echo git push", "gh pr view 3"]) assert.equal(shell(c).decision, "allow", c);
  const d = evaluate(DEFAULT_POLICY, { cli: "claude", tool: "Edit", input: { file_path: "src/a.ts" } });
  assert.deepEqual([d.decision, d.rule], ["allow", null]);
  assert.equal(hookVerdict(d), "allow");
});

test("each CLI's tool names normalise to one shape", () => {
  assert.deepEqual(normalizeAction({ cli: "claude", tool: "PowerShell", input: { command: "git push" } }).kind, "shell");
  assert.equal(normalizeAction({ cli: "codex", tool: "Bash", input: { command: ["git", "push", "origin", "x"] } }).commands[0], "git push origin x");
  assert.deepEqual(normalizeAction({ cli: "codex", tool: "apply_patch", input: { command: "*** Begin Patch\n*** Add File: a.txt\n" } }).paths, ["a.txt"]);
  assert.deepEqual(normalizeAction({ cli: "codex", tool: "mcp__linear__delete_issue", input: {} }).mcp, { server: "linear", tool: "delete_issue" });
  const agy = normalizeAction({ cli: "agy", tool: "run_command", input: { CommandLine: "git push origin x", Cwd: "C:/w" } });
  assert.deepEqual([agy.kind, agy.commands[0]], ["shell", "git push origin x"]);
  assert.deepEqual(normalizeAction({ cli: "agy", tool: "call_mcp_tool", input: { ServerName: "linear", ToolName: "delete_comment" } }).mcp, { server: "linear", tool: "delete_comment" });
  assert.equal(normalizeAction({ cli: "agy", tool: "write_to_file", input: { TargetFile: "C:/w/a.txt" } }).kind, "edit");
  assert.equal(normalizeAction({ cli: "agy", tool: "view_file", input: { AbsolutePath: "C:/w/a.txt" } }).kind, "read");
  const acp = normalizeAction({ cli: "acp", tool: "Run git push", kind: "execute", input: { command: ["pwsh", "-Command", "git push origin x"] } });
  assert.deepEqual([acp.kind, acp.commands[0]], ["shell", "git push origin x"]);
  assert.equal(normalizeAction({ cli: "acp", tool: "Edit a.ts", kind: "edit", input: { locations: [{ path: "/w/a.ts" }] } }).paths.includes("/w/a.ts"), true);
  assert.equal(evaluate(DEFAULT_POLICY, { cli: "agy", tool: "run_command", input: { CommandLine: "gh pr merge 1 --admin" } }).rule, "admin-merge");
});

test("custom rules: tool patterns, path rules, order, the default and fail_closed", () => {
  const policy = validatePolicy({
    version: 1,
    default: "needs_supervisor",
    rules: [
      { id: "mcp-db", decision: "refuse", tools: ["mcp:mcp-db/*"] },
      { id: "by-name", decision: "allow", tools: ["tool:WebFetch"] },
      { id: "prod", decision: "needs_human", path: "[\\\\/]prod[\\\\/]", fail_closed: true },
      { id: "reads", decision: "allow", tools: ["read"] },
    ],
  });
  assert.equal(evaluate(policy, { cli: "claude", tool: "mcp__mcp-db__query", input: {} }).rule, "mcp-db");
  assert.equal(evaluate(policy, { cli: "claude", tool: "WebFetch", input: {} }).rule, "by-name");
  const prod = evaluate(policy, { cli: "claude", tool: "Read", input: { file_path: "/srv/prod/x.env" } });
  assert.deepEqual([prod.rule, prod.fail_closed], ["prod", true]);
  assert.equal(evaluate(policy, { cli: "claude", tool: "Read", input: { file_path: "/srv/dev/x" } }).rule, "reads");
  const fallthrough = evaluate(policy, { cli: "claude", tool: "Bash", input: { command: "ls" } });
  assert.deepEqual([fallthrough.decision, fallthrough.rule], ["needs_supervisor", null]);
});

test("a bad policy file is refused with what is wrong", () => {
  assert.throws(() => validatePolicy([]), /JSON object/);
  assert.throws(() => validatePolicy({ version: 2, rules: [] }), /version must be 1/);
  assert.throws(() => validatePolicy({ version: 1, rules: [{ id: "a", decision: "maybe" }] }), /decision must be one of/);
  assert.throws(() => validatePolicy({ version: 1, rules: [{ id: "a", decision: "allow" }, { id: "a", decision: "allow" }] }), /used twice/);
  assert.throws(() => validatePolicy({ version: 1, rules: [{ id: "a", decision: "allow", command: "(" }] }), /not a valid regular expression/);
  assert.throws(() => validatePolicy({ version: 1, default: "yes", rules: [] }), /default must be/);
  assert.throws(() => validatePolicy({ version: 1, rules: [{ id: "a", decision: "allow", fail_closed: "yes" }] }), /fail_closed/);
});

test("the default file is written once, read back, and re-read when it changes", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-hub-policy-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "policy.json");
  assert.equal(writeDefaultPolicy(file), true);
  assert.equal(writeDefaultPolicy(file), false);
  assert.equal(loadPolicy(file).rules.length, DEFAULT_POLICY.rules.length);
  fs.writeFileSync(file, JSON.stringify({ version: 1, rules: [{ id: "only", decision: "refuse" }] }));
  assert.equal(loadPolicy(file).rules[0].id, "only");
  assert.equal(defaultPolicyPath({ AGENT_HUB_CONFIG: path.join(dir, "config.json") }), file);
  assert.equal(defaultPolicyPath({ AGENT_HUB_POLICY_FILE: "/x/p.json" }), "/x/p.json");
});

test("setup stamps written before the policy step existed stay valid; policy needs its own stamp", async () => {
  const { createHash } = await import("node:crypto");
  const { stampSetup, trustedFileTiers } = await import("../dist/setup-stamp.js");
  // A stamp as setup.js wrote it before this change: three values and the hash of the old text.
  const sha256 = createHash("sha256").update("agent-hub setup v1|comms=true|cloud=false|advanced=true").digest("hex");
  const old = { comms: true, advancedTools: true, setupStamp: { comms: true, cloud: false, advanced: true, sha256 } };
  const t = trustedFileTiers(old, {});
  assert.deepEqual([t.comms, t.advanced, t.policy, t.ignored], [true, true, false, []]);
  assert.equal(stampSetup({ comms: true, advancedTools: true }).setupStamp.sha256, sha256, "a stamp without policy hashes as before");
  // Policy turned on by hand under an old stamp is ignored; setup.js stamps it.
  const hand = trustedFileTiers({ ...old, policy: { enabled: true } }, {});
  assert.deepEqual([hand.policy, hand.ignored], [false, ["policy"]]);
  assert.equal(trustedFileTiers(stampSetup({ policy: { enabled: true } }), {}).policy, true);
  assert.equal(trustedFileTiers(stampSetup({ policy: { enabled: true } }), { AGENT_HUB_TIERS_PINNED: "1" }).policy, false);
});
