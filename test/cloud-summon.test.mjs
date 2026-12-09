// WP5: start_cloud for every provider through one operation, with declared fallbacks. The CLIs are
// replaced by a recording runner: nothing here creates a cloud session or spends anything. The real
// commands are in docs/cloudflare-setup.md section 10 and were run by hand, as the PR body reports.
import assert from "node:assert/strict";
// A real remote.off on this machine must not change what these tests see.
process.env.AGENT_HUB_REMOTE_OFF_FILE = new URL("./no-such-remote.off", import.meta.url).pathname;
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { SessionDaemon } from "../dist/session-daemon.js";
import { SessionClient } from "../dist/session-client.js";
import { createGateway } from "../dist/remote/gateway.js";
import { buildLanePrompt, cloudChannels, cloudProviders, startCloudLane, withCloudPush } from "../dist/cloud/index.js";
import { accountIdForDir, claudeAccountDirs, claudeEnvToScrub, claudeFolderTrust, claudeStateFile, claudeTrustCommand, classifyClaudeScreen, parseClaudeCloudOutput } from "../dist/cloud/claude-cloud.js";
import { CODEX_ENV_KEY, codexEnvMissing, loadCloudSettings } from "../dist/cloud/config.js";
import { parseCodexCloudOutput, codexCloudStatus } from "../dist/cloud/codex-cloud.js";
import { AGY_NO_REPLY_PATH, agySignInCheck, antigravityStartArgs, parseAntigravityLog, parseAntigravityOutput, removeLogDir } from "../dist/cloud/antigravity-remote.js";
import { cloudDoctor } from "../dist/cloud/doctor.js";
import * as exec from "../dist/cloud/exec.js";
import { stampSetup } from "../dist/setup-stamp.js";
const { renderScreen, runCli, runInPty, stripTerminal } = exec;

const DAEMON_TOKEN = "daemon-token-for-cloud-tests-123456";

/** A runner that records every call and answers from `replies[command]`. */
function recorder(replies = {}) {
  const calls = [];
  const run = async (command, args, opts = {}) => {
    calls.push({ command, args, env: opts.env, cwd: opts.cwd, unsetEnv: opts.unsetEnv, stopOnMatch: opts.stopOnMatch, idleSec: opts.idleSec, send: opts.send, input: opts.input });
    const r = replies[path.basename(command).replace(/.(exe|cmd)$/i, "")];
    const out = typeof r === "function" ? r(args) : r;
    return { code: 0, stdout: "", stderr: "", timedOut: false, notFound: false, ...out };
  };
  return { run, calls };
}

test("Claude: summon runs `claude --cloud <envelope>` under a pseudo-terminal, scrubbed of Claude Code's session markers, on the chosen account", async () => {
  // The text a terminal shows after a real run on 3 Dec 2026 (second), escapes already stripped.
  const real = "Created cloud session: Agent-hub smoke test\nView: https://claude.ai/code/session_01ABC?from=cli&m=0\nResume with: claude --teleport session_01ABC\n";
  const { run, calls } = recorder({ claude: { stdout: real } });
  const providers = cloudProviders(run);
  const main = await startCloudLane({ providers }, { provider: "claude", account: "main", task: "say hello", cwd: process.cwd(), project: "github.com/acme/p" });
  assert.equal(main.ok, true);
  assert.equal(main.cloud_session_id, "session_01ABC");
  assert.equal(main.url, "https://claude.ai/code/session_01ABC");
  assert.match(main.branch, /^agent-hub\/[0-9a-f]{8}-say-hello$/);
  assert.equal(calls[0].command, "claude");
  assert.equal(calls[0].args[0], "--cloud");
  assert.match(calls[0].args[1], /^\[agent-hub\] lane=[0-9a-f]{8} provider=claude account=main/);
  assert.equal(calls[0].args.length, 2, "no --output-format: the TUI form prints text, not JSON");
  assert.equal(path.basename(calls[0].env.CLAUDE_CONFIG_DIR), ".claude", "main is explicit even if this process runs on the other account");
  assert.ok(calls[0].stopOnMatch.includes("claude"), "the run ends as soon as the session URL appears");
  assert.equal(calls[0].idleSec, 25, "and a program that is waiting for a person is given up on after 25 quiet seconds, not the full timeout");
  assert.equal(calls[0].unsetEnv.includes("CLAUDE_CONFIG_DIR"), false, "the account directory is never scrubbed");
  assert.equal(claudeEnvToScrub({ CLAUDECODE: "1", CLAUDE_CODE_ENTRYPOINT: "x", CLAUDE_CONFIG_DIR: "d", ANTHROPIC_API_KEY: "k", PATH: "p" }).sort().join(), "ANTHROPIC_API_KEY,CLAUDECODE,CLAUDE_CODE_ENTRYPOINT");

  if (providers.claude.accounts().includes("second")) {
    await startCloudLane({ providers }, { provider: "claude", account: "second", task: "t", cwd: process.cwd(), environmentId: "ccpool_x" });
    assert.equal(path.basename(calls[1].env.CLAUDE_CONFIG_DIR), ".claude-second");
    assert.deepEqual(calls[1].args.slice(-2), ["--environment", "ccpool_x"]);
  }
  assert.equal(accountIdForDir("C:\\Users\\x\\.claude-second"), "second");
  assert.equal(accountIdForDir("/home/x/.claude"), "main");
  assert.ok("main" in claudeAccountDirs());
});

test("Claude accounts: a ~/.claude-* file is not an account, in the cloud code and the channel code alike", async () => {
  const { discoverProfiles } = await import("../dist/channels/claude-cli.js");
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "claude-accounts-"));
  const saved = { h: process.env.HOME, u: process.env.USERPROFILE };
  try {
    fs.mkdirSync(path.join(home, ".claude-work"));
    fs.writeFileSync(path.join(home, ".claude-trace.log"), "not a profile");
    process.env.HOME = home;
    process.env.USERPROFILE = home;
    const cloud = Object.keys(claudeAccountDirs(path.join(home, "no-config.json"))).sort();
    assert.deepEqual(cloud, ["main", "work"]);
    const channel = discoverProfiles(home).map((p) => p.account).sort();
    assert.deepEqual(channel, ["main", "work"], "the same accounts as the cloud code");
  } finally {
    for (const [k, v] of [["HOME", saved.h], ["USERPROFILE", saved.u]]) v === undefined ? delete process.env[k] : (process.env[k] = v);
    fs.rmSync(home, { recursive: true, force: true });
  }
});

const noPty = async () => ({ code: null, stdout: "", stderr: "no pseudo-terminal helper", timedOut: false, notFound: true });

test("Claude: a trust dialog on the screen is named with the exact command that fixes it, and the hub never answers it", async () => {
  const dialog = "Accessing workspace:\nC:\\x\nQuick safety check: Is this a project you created or one you trust?\n❯ No, exit\nYes, I trust this folder\n";
  const rec = recorder({ claude: { stdout: dialog, code: 123, idle: true } });
  const r = await startCloudLane({ providers: cloudProviders(rec.run) }, { provider: "claude", task: "t", cwd: process.cwd() });
  assert.equal(r.ok, false);
  assert.match(r.error, /does not trust/);
  assert.match(r.error, /The hub never answers that dialog for you/);
  assert.match(r.error, /Run this once, choose "Yes, I trust this folder"/);
  assert.ok(r.error.includes(claudeTrustCommand("main", claudeAccountDirs().main, process.cwd())), "it carries the exact command");
  assert.equal(rec.calls.length, 1, "no keystrokes were sent and nothing was retried");
  assert.equal(rec.calls[0].send, undefined);
});

test("Claude: a folder the account's state file does not list as trusted fails at once, before anything is started", async () => {
  const rec = recorder({ claude: { stdout: "should never run" } });
  const untrusted = cloudProviders(rec.run, undefined, () => "untrusted");
  const r = await startCloudLane({ providers: untrusted }, { provider: "claude", task: "t", cwd: process.cwd() });
  assert.equal(r.ok, false);
  assert.match(r.error, /does not trust/);
  assert.equal(rec.calls.length, 0, "no process was started");
  const acct = claudeAccountDirs();
  const other = Object.keys(acct).find((k) => k !== "main");
  if (other) {
    const cmd = claudeTrustCommand(other, acct[other], process.cwd());
    assert.match(cmd, /CLAUDE_CONFIG_DIR/, "a non default account's command selects the account");
  }
  assert.doesNotMatch(claudeTrustCommand("main", claudeAccountDirs().main, process.cwd()), /CLAUDE_CONFIG_DIR/, "the default account's command is plain");
});

/** A folder as Claude writes it as a `projects` key: forward slashes on Windows, case kept. */
const claudeKey = (p) => (process.platform === "win32" ? path.resolve(p).replace(/\\/g, "/") : path.resolve(p));

/** A git repository with one commit at `dir`, and a linked worktree of it at `wt` when given. */
function gitRepo(dir, wt) {
  const git = (cwd, ...args) => {
    const r = spawnSync("git", args, { cwd, encoding: "utf8" });
    assert.equal(r.status, 0, `git ${args.join(" ")}: ${r.stderr}`);
  };
  fs.mkdirSync(dir, { recursive: true });
  git(dir, "init", "-q");
  fs.writeFileSync(path.join(dir, "a.txt"), "x");
  git(dir, "add", ".");
  git(dir, "-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", "commit", "-qm", "init");
  if (wt) git(dir, "worktree", "add", "-q", wt);
}

test("Claude: the trust check follows Claude's own rule: exact folder, a folder above it up to the checkout root, or a worktree's main checkout", () => {
  // Each case was first run against the real CLI (Claude Code 2.1.336) with a throwaway CLAUDE_CONFIG_DIR, and the
  // expected answer here is whether that CLI showed its trust dialog.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "trust-rule-"));
  try {
    const file = path.join(dir, ".claude.json");
    const write = (...folders) => fs.writeFileSync(file, JSON.stringify({ projects: Object.fromEntries(folders.map((f) => [claudeKey(f), { hasTrustDialogAccepted: true }])) }));
    const w = path.join(dir, "w");
    const plainSub = path.join(w, "plain", "sub");
    fs.mkdirSync(plainSub, { recursive: true });
    const repo = path.join(w, "repo");
    const wt = path.join(w, "wt");
    gitRepo(repo, wt);
    fs.mkdirSync(path.join(repo, "src"));
    fs.mkdirSync(path.join(wt, "deep"));
    const sibA = path.join(w, "sibA");
    const sibB = path.join(w, "sibB");
    fs.mkdirSync(sibA);
    fs.mkdirSync(sibB);

    write(sibA);
    assert.equal(claudeFolderTrust(file, sibA), "trusted", "exact folder");
    assert.equal(claudeFolderTrust(file, sibB), "untrusted", "a sibling of a trusted folder stays untrusted");
    assert.equal(claudeFolderTrust(file, sibA.replace(/\\/g, "/") + "/"), "trusted", "the folder given with forward slashes and a trailing slash is the same folder");

    write(w);
    assert.equal(claudeFolderTrust(file, plainSub), "trusted", "a trusted ancestor covers a folder that is not in a git checkout");
    assert.equal(claudeFolderTrust(file, repo), "untrusted", "a trusted folder above a repository does not cover the repository");
    assert.equal(claudeFolderTrust(file, wt), "untrusted", "nor a worktree below it");

    write(repo);
    assert.equal(claudeFolderTrust(file, path.join(repo, "src")), "trusted", "the repository root covers its subfolders");
    assert.equal(claudeFolderTrust(file, wt), "trusted", "a worktree counts as trusted when its main checkout root is trusted");
    assert.equal(claudeFolderTrust(file, path.join(wt, "deep")), "trusted", "and so does a folder inside the worktree");

    write(wt);
    assert.equal(claudeFolderTrust(file, repo), "untrusted", "trusting a worktree does not trust its main checkout");

    // A `.git` file only borrows the main checkout's trust when it is a real linked worktree, as in Claude: its gitdir
    // must sit in `<repo>/.git/worktrees/` and point back at this folder's `.git`.
    write(repo);
    const copied = path.join(dir, "copied");
    fs.mkdirSync(copied);
    fs.copyFileSync(path.join(wt, ".git"), path.join(copied, ".git"));
    assert.equal(claudeFolderTrust(file, copied), "untrusted", "a copy of a worktree's .git file does not borrow the main checkout's trust");
    const crafted = path.join(dir, "crafted");
    fs.mkdirSync(path.join(crafted, "fake"), { recursive: true });
    fs.writeFileSync(path.join(crafted, ".git"), "gitdir: fake\n");
    fs.writeFileSync(path.join(crafted, "fake", "commondir"), path.join(repo, ".git") + "\n");
    fs.writeFileSync(path.join(crafted, "fake", "gitdir"), path.join(crafted, ".git") + "\n");
    assert.equal(claudeFolderTrust(file, crafted), "untrusted", "a crafted .git file naming a trusted repository's common dir does not count");

    // A linked `.git` (a junction here, which needs no rights on Windows) still marks the checkout root, so a trusted
    // folder above it does not cover it.
    write(w);
    const linked = path.join(w, "linked");
    fs.mkdirSync(linked);
    fs.symlinkSync(path.join(repo, ".git"), path.join(linked, ".git"), process.platform === "win32" ? "junction" : "dir");
    assert.equal(claudeFolderTrust(file, linked), "untrusted", "a folder whose .git is a link is a checkout, so the trusted folder above it does not count");

    if (process.platform === "win32") {
      // Claude keys on the working directory string with forward slashes and compares case-sensitively.
      fs.writeFileSync(file, JSON.stringify({ projects: { [claudeKey(sibA).toUpperCase()]: { hasTrustDialogAccepted: true }, [path.resolve(sibB)]: { hasTrustDialogAccepted: true } } }));
      assert.equal(claudeFolderTrust(file, sibA), "untrusted", "a key that differs only in case does not count, as in Claude");
      assert.equal(claudeFolderTrust(file, sibB), "untrusted", "a key written with backslashes does not count, as in Claude");
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});

// Audit round 9 N1: Claude resolves junctions and symbolic links in its working directory before it looks up trust,
// and the hub did not, so a trusted link path passed the hub's check (Claude then showed its dialog) and a trusted
// target path was refused by the hub forever, even after the user ran the refusal's own command. Each case below was
// run against the real CLI (Claude Code 2.1.336, throwaway CLAUDE_CONFIG_DIR, no credentials) first.
test("Claude: the trust check resolves links in the working directory as Claude does, and the refusal names the folder Claude stores", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "trust-link-"));
  const link = (target, at) => fs.symlinkSync(target, at, process.platform === "win32" ? "junction" : "dir");
  try {
    const file = path.join(dir, ".claude.json");
    const write = (...folders) => fs.writeFileSync(file, JSON.stringify({ projects: Object.fromEntries(folders.map((f) => [claudeKey(f), { hasTrustDialogAccepted: true }])) }));
    const real = path.join(dir, "real");
    fs.mkdirSync(path.join(real, "x"), { recursive: true });
    const jn = path.join(dir, "jn");
    link(real, jn);

    write(jn);
    assert.equal(claudeFolderTrust(file, path.join(jn, "x")), "untrusted", "a key for the link path does not count: Claude shows its dialog");
    write(path.join(jn, "x"));
    assert.equal(claudeFolderTrust(file, path.join(jn, "x")), "untrusted", "nor one for the folder written through the link");
    write(real);
    assert.equal(claudeFolderTrust(file, path.join(jn, "x")), "trusted", "a key for the target counts: Claude shows no dialog");

    // A repository and a worktree reached through a link are found from the resolved folder.
    const repo = path.join(dir, "repo");
    const wt = path.join(dir, "wt");
    gitRepo(repo, wt);
    fs.mkdirSync(path.join(repo, "a"));
    fs.mkdirSync(path.join(wt, "a"));
    const jrepo = path.join(dir, "jrepo");
    const jwt = path.join(dir, "jwt");
    link(repo, jrepo);
    link(wt, jwt);
    write(repo);
    assert.equal(claudeFolderTrust(file, path.join(jrepo, "a")), "trusted", "the real repository root covers a folder reached through a link to it");
    assert.equal(claudeFolderTrust(file, path.join(jwt, "a")), "trusted", "and the real main checkout covers a worktree reached through a link");
    write(jrepo);
    assert.equal(claudeFolderTrust(file, path.join(jrepo, "a")), "untrusted", "a key for the link to the repository does not count");
    write(jwt);
    assert.equal(claudeFolderTrust(file, path.join(jwt, "a")), "untrusted", "nor one for the link to the worktree");
    write(wt);
    assert.equal(claudeFolderTrust(file, path.join(jwt, "a")), "trusted", "the real worktree root counts");

    // The main checkout root read from a worktree's `.git` file is compared as written, not resolved (live: Claude
    // trusts a key for the link path written there, and not one for its target). Resolving it would make the hub looser.
    const wtGit = path.join(wt, ".git");
    const gitdir = /^gitdir:\s*(.+?)\s*$/m.exec(fs.readFileSync(wtGit, "utf8"))[1];
    fs.rmSync(wtGit); // git marks it hidden, and Windows refuses to overwrite a hidden file in place
    fs.writeFileSync(wtGit, `gitdir:${path.join(jrepo, path.relative(repo, path.resolve(gitdir))).replace(/\\/g, "/")}\n`);
    write(repo);
    assert.equal(claudeFolderTrust(file, path.join(wt, "a")), "untrusted", "a worktree whose .git names its repository through a link is not covered by the real root");
    write(jrepo);
    assert.equal(claudeFolderTrust(file, path.join(wt, "a")), "trusted", "it is covered by the root as its .git file writes it");

    // The refusal tells the user to open the folder Claude stores, so running it makes the next check pass.
    const cfg = path.join(dir, ".claude-x");
    const { message } = classifyClaudeScreen("Quick safety check", { account: "x", configDir: cfg, cwd: path.join(jn, "x") });
    assert.ok(message.includes(claudeTrustCommand("x", cfg, path.join(real, "x"))), message);
    assert.ok(!message.includes(`cd "${path.join(jn, "x")}"`), "the command does not send the user to the link");
    write(path.join(real, "x"));
    assert.equal(claudeFolderTrust(file, path.join(jn, "x")), "trusted", "the key that command makes Claude write is the one the hub accepts");

    if (process.platform === "win32") {
      // Only links are resolved: a working directory given in lower case is kept as given, as Claude keeps it.
      const lower = path.join(real, "x").toLowerCase();
      fs.writeFileSync(file, JSON.stringify({ projects: { [claudeKey(lower)]: { hasTrustDialogAccepted: true } } }));
      assert.equal(claudeFolderTrust(file, lower), "trusted", "lower-case cwd with a lower-case key: Claude shows no dialog");
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});

test("Claude: the trust check reads the account's state file and never writes it", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "trust-"));
  try {
    const file = path.join(dir, ".claude.json");
    const trustedDir = path.join(dir, "trusted");
    fs.writeFileSync(file, JSON.stringify({ projects: { [trustedDir.replace(/\\/g, "/")]: { hasTrustDialogAccepted: true }, [path.join(dir, "declined").replace(/\\/g, "/")]: { hasTrustDialogAccepted: false } } }));
    const before = fs.readFileSync(file, "utf8");
    assert.equal(claudeFolderTrust(file, trustedDir), "trusted");
    assert.equal(claudeFolderTrust(file, path.join(trustedDir, "sub")), "trusted", "a trusted parent covers a subfolder outside any git checkout");
    assert.equal(claudeFolderTrust(file, path.join(dir, "declined")), "untrusted");
    assert.equal(claudeFolderTrust(file, path.join(dir, "never-seen")), "untrusted");
    assert.equal(claudeFolderTrust(path.join(dir, "missing.json"), trustedDir), "unknown", "an unreadable file is unknown, not untrusted");
    fs.writeFileSync(path.join(dir, "bad.json"), "{ nope");
    assert.equal(claudeFolderTrust(path.join(dir, "bad.json"), trustedDir), "unknown");
    assert.equal(fs.readFileSync(file, "utf8"), before, "the state file was not modified");
    assert.equal(claudeStateFile(path.join(os.homedir(), ".claude")), path.join(os.homedir(), ".claude.json"), "the default account's state is ~/.claude.json");
    assert.equal(claudeStateFile(path.join(dir, ".claude-work")), path.join(dir, ".claude-work", ".claude.json"));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Claude: every other screen it can stop at is named too, and an unknown one is quoted rather than reduced to its banner", () => {
  const ctx = { account: "work", configDir: path.join(os.homedir(), ".claude-work"), cwd: process.cwd() };
  const mcp = classifyClaudeScreen("New MCP server found in .mcp.json\n❯ 1. Use this and all future MCP servers in this project\n  2. Use this MCP server", ctx);
  assert.equal(mcp.blocker, true);
  assert.match(mcp.message, /MCP servers in .*\.mcp\.json/);
  assert.match(mcp.message, /CLAUDE_CONFIG_DIR/);
  const login = classifyClaudeScreen("Select login method:\n❯ 1. Claude account with subscription", ctx);
  assert.equal(login.blocker, true);
  assert.match(login.message, /not signed in/);
  const banner = "Welcome to Claude Code v2.1.335\n" + Array.from({ length: 20 }, (_, i) => `line ${i}`).join("\n") + "\nWaiting for the thing that is the real reason";
  const unknown = classifyClaudeScreen(banner, ctx);
  assert.equal(unknown.blocker, false);
  assert.match(unknown.message, /real reason/, "the end of the screen is quoted, not the banner at its top");
  assert.doesNotMatch(unknown.message, /Welcome to Claude Code/);
});

test("a program that goes quiet while waiting for a person is stopped as idle within seconds, not at the timeout (Windows ConPTY)", { skip: process.platform !== "win32" && "Windows ConPTY only" }, async () => {
  const code = "console.log('Choose a thing:'); console.log('> 1. yes'); setInterval(()=>{}, 1000)";
  const t0 = Date.now();
  const r = await runInPty(process.execPath, ["-e", code], { timeoutMs: 60_000, idleSec: 3 });
  const took = Date.now() - t0;
  assert.equal(r.idle, true);
  assert.equal(r.timedOut, false);
  assert.match(r.stdout, /Choose a thing:\n> 1\. yes/, "and what it was showing comes back, readable");
  assert.ok(took < 30_000, `gave up in ${took} ms, long before the 60 s timeout`);
});

test("renderScreen turns cursor addressed painting into the words a person would read", () => {
  assert.equal(renderScreen("\u001b[2J\u001b[Habc\r\ndef"), "abc\ndef", "a bare home, with no column, keeps the text");
  assert.equal(renderScreen("\u001b[3;5HX"), "\n\n    X");
  assert.equal(renderScreen("hello\u001b[5D\u001b[2Cj"), "hejlo");
  assert.equal(renderScreen("old text\u001b[1G\u001b[2Knew"), "new");
  assert.equal(renderScreen("\u001b[1;1HQ\u001b[1;2Hu\u001b[1;3Hi\u001b[1;4Hc\u001b[1;5Hk"), "Quick", "text drawn one character at a time reads as one word");
  assert.equal(renderScreen("a\u001b]0;title\u0007b\u001b[31mc\u001b[0m"), "abc", "titles and colours are dropped");
  assert.doesNotThrow(() => renderScreen("\u001b[99999999C\u001b[999999999;999999999Hx\u001b[K\u001b[?25l\u001b[:::m"), "hostile sequences cannot size an array");
});

test("Codex: a missing environment id is a configuration error that names the config key, before any lane is registered", async () => {
  const rec = recorder({ codex: { stdout: "should never run" } });
  const r = await startCloudLane({ providers: cloudProviders(rec.run), settings: {}, killed: () => false }, { provider: "codex", task: "t", cwd: process.cwd(), project: "github.com/acme/p" });
  assert.equal(r.ok, false);
  assert.ok(r.error.includes(CODEX_ENV_KEY), "the error names the key");
  assert.equal(CODEX_ENV_KEY, "cloud.codex.environment_id");
  assert.match(r.error, /AGENT_HUB_CODEX_CLOUD_ENV/);
  assert.match(r.error, /--env/);
  assert.match(r.error, /chatgpt\.com\/codex\/settings\/environments/);
  assert.equal(rec.calls.length, 0);
  assert.equal(r.session_id, undefined, "no lane row was registered for a configuration error");
});

test("Codex: the missing environment id error names the config file in use, AGENT_HUB_CONFIG when it is set", async (t) => {
  const before = process.env.AGENT_HUB_CONFIG;
  t.after(() => (before === undefined ? delete process.env.AGENT_HUB_CONFIG : (process.env.AGENT_HUB_CONFIG = before)));
  const custom = path.join(os.tmpdir(), "elsewhere", "hub-config.json");
  process.env.AGENT_HUB_CONFIG = custom;
  const rec = recorder({ codex: { stdout: "should never run" } });
  const r = await startCloudLane({ providers: cloudProviders(rec.run), settings: {}, killed: () => false }, { provider: "codex", task: "t", cwd: process.cwd(), project: "github.com/acme/p" });
  assert.ok(r.error.includes(custom), r.error);
  assert.doesNotMatch(r.error, /~\/\.agent-hub\/config\.json/);
  delete process.env.AGENT_HUB_CONFIG;
  assert.ok(codexEnvMissing().includes(path.join(os.homedir(), ".agent-hub", "config.json")), "without the variable it names the default file");
});

test("Codex: the environment id comes from the config file or the variable, and --env wins over both", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cloudcfg-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "config.json");
  fs.writeFileSync(file, JSON.stringify({ cloud: { codex: { environment_id: "env_from_file" }, antigravity: { project: "proj_file" } } }));
  assert.equal(loadCloudSettings(file, {}).codexEnvironmentId, "env_from_file");
  assert.equal(loadCloudSettings(file, { AGENT_HUB_CODEX_CLOUD_ENV: "env_from_var" }).codexEnvironmentId, "env_from_var", "the variable beats the file");
  assert.equal(loadCloudSettings(path.join(dir, "none.json"), {}).codexEnvironmentId, undefined);
  assert.equal(loadCloudSettings(file, {}).antigravityProject, "proj_file");

  const rec = recorder({ codex: { stdout: "Submitted https://chatgpt.com/codex/tasks/task_e_1" } });
  const settings = loadCloudSettings(file, {});
  const fromFile = await startCloudLane({ providers: cloudProviders(rec.run), settings, killed: () => false }, { provider: "codex", task: "t", cwd: process.cwd(), project: "github.com/acme/p" });
  assert.equal(fromFile.ok, true);
  assert.equal(rec.calls[0].args[3], "env_from_file");
  const explicit = await startCloudLane({ providers: cloudProviders(rec.run), settings, killed: () => false }, { provider: "codex", task: "t", cwd: process.cwd(), project: "github.com/acme/p", environmentId: "env_flag" });
  assert.equal(explicit.ok, true);
  assert.equal(rec.calls[1].args[3], "env_flag");
});

test("Antigravity: the command line never combines --remote-agent with --print or --output-format", async () => {
  for (const args of [antigravityStartArgs("do it"), antigravityStartArgs("do it", "my-project")]) {
    assert.ok(args.includes("--remote-agent"));
    assert.equal(args.includes("-p") || args.includes("--print") || args.includes("--prompt"), false, "agy rejects --print with --remote-agent");
    assert.equal(args.includes("--output-format"), false, "--output-format belongs to print mode");
    assert.ok(args.includes("-i"), "the interactive prompt flag carries the prompt");
  }
  assert.deepEqual(antigravityStartArgs("do it", "my-project"), ["--remote-agent", "--project", "my-project", "-i", "do it"]);
  assert.deepEqual(antigravityStartArgs("do it", "p", "C:/t/agy.log"), ["--remote-agent", "--project", "p", "--log-file", "C:/t/agy.log", "-i", "do it"]);
});

test("Claude: the interactive-terminal refusal is reported with the way out when no pseudo-terminal helper exists, and a dry run prints the envelope without running anything", async () => {
  const refused = recorder({ claude: { code: 1, stderr: "Error: --cloud requires an interactive terminal. Non-interactive runs (piped stdout) run locally and would silently ignore --cloud." } });
  const r = await startCloudLane({ providers: cloudProviders(refused.run, noPty) }, { provider: "claude", task: "t", cwd: process.cwd() });
  assert.equal(r.ok, false);
  assert.match(r.error, /requires an interactive terminal/);
  assert.match(r.error, /dry-run/);
  assert.equal(cloudProviders(refused.run).claude.start_cloud.verified, "confirmed", "confirmed through the pseudo-terminal path");

  const idle = recorder();
  const dry = await startCloudLane({ providers: cloudProviders(idle.run) }, { provider: "claude", task: "t", cwd: process.cwd(), dryRun: true });
  assert.equal(dry.ok, true);
  assert.match(dry.prompt, /^\[agent-hub\] lane=/);
  assert.equal(idle.calls.length, 0);
});

test("an Antigravity dry run runs no agy usage and says the sign-in was not checked, and that doctor checks it", async () => {
  const idle = recorder();
  const dry = await startCloudLane({ providers: cloudProviders(idle.run) }, { provider: "antigravity", task: "t", cwd: process.cwd(), dryRun: true });
  assert.equal(dry.ok, true);
  assert.equal(idle.calls.length, 0, "not even agy usage");
  assert.match(dry.note, /sign-in\) was not checked/);
  assert.match(dry.note, /doctor/);
});

test("a failed launch whose provider output echoes the prompt never shows the lane key", async () => {
  const echo = recorder({ claude: (args) => ({ code: 1, stderr: "could not start with prompt: " + args[1] }) });
  const r = await startCloudLane({ providers: cloudProviders(echo.run), killed: () => false }, { provider: "claude", task: "t", cwd: process.cwd(), project: "github.com/acme/p" });
  assert.equal(r.ok, false);
  const key = /lane "[0-9a-f]{8}\.([0-9a-f]{32})"/.exec(echo.calls[0].args[1])[1];
  assert.equal(r.error.includes(key), false, "the key is not in the error");
  assert.match(r.error, /\[redacted\]/);
});

test("Claude: an unknown account is refused before any command runs", async () => {
  const { run, calls } = recorder();
  const r = await startCloudLane({ providers: cloudProviders(run) }, { provider: "claude", account: "nope", task: "t", cwd: process.cwd() });
  assert.equal(r.ok, false);
  assert.match(r.error, /unknown claude account/);
  assert.equal(calls.length, 0);
});

test("Codex: summon needs an environment id and runs `codex cloud exec --env <id> [--branch b] -` with the envelope on stdin", async () => {
  const { run, calls } = recorder({ codex: { stdout: "Submitted https://chatgpt.com/codex/tasks/task_e_0123abcd\n" } });
  const providers = cloudProviders(run);
  const noEnv = await startCloudLane({ providers, settings: {} }, { provider: "codex", task: "t", cwd: process.cwd() });
  assert.equal(noEnv.ok, false);
  assert.match(noEnv.error, /environment id/);
  assert.equal(calls.length, 0, "nothing is submitted without an environment");

  const r = await startCloudLane({ providers }, { provider: "codex", task: "t", cwd: process.cwd(), environmentId: "env_123", branch: "main" });
  assert.equal(r.ok, true);
  assert.equal(r.cloud_session_id, "task_e_0123abcd");
  assert.equal(r.verified, "unverified", "declared unverified until a real task has run");
  assert.deepEqual(calls[0].args.slice(0, 6), ["cloud", "exec", "--env", "env_123", "--branch", "main"]);
  assert.equal(calls[0].args[6], "-", "QUERY `-` makes codex read the task from stdin");
  assert.equal(calls[0].args.length, 7, "nothing of the task is on the command line");
  assert.match(calls[0].input, /^\[agent-hub\] lane=/);
  assert.match(calls[0].input, /agent-hub:[0-9a-f]{8}\]/, "the PR-title marker the relay maps by is in the envelope");
});

test("Codex: pushing a message into a running task is declared unsupported with start_cloud as the fallback", () => {
  const p = cloudProviders(recorder().run).codex;
  assert.equal(p.cloud_deliver.supported, false);
  assert.equal(p.cloud_deliver.fallback, "start_cloud");
  assert.match(p.cloud_deliver.reason, /do not accept follow-ups.*Summon a new Codex Cloud lane/s);
  const ch = cloudChannels(cloudProviders(recorder().run)).find((c) => c.key === "codex");
  assert.equal(ch.ops.cloud_push.supported, false);
  assert.ok(ch.ops.cloud_push.reason);
});

test("Antigravity: summon runs `agy --remote-agent -i <envelope>` under a pseudo terminal; a missing, signed-out or silent agy is reported, not thrown or guessed at", async () => {
  const { run, calls } = recorder({ agy: { stdout: "Remote agent started. Conversation 3f2b8c1e-1111-4222-8333-444455556666" } });
  const r = await startCloudLane({ providers: cloudProviders(run) }, { provider: "antigravity", task: "t", cwd: process.cwd() });
  assert.equal(r.ok, true);
  assert.equal(r.cloud_session_id, "3f2b8c1e-1111-4222-8333-444455556666");
  assert.deepEqual(calls[0].args, ["usage"], "the sign-in precondition runs first and starts no session");
  assert.equal(path.basename(calls[1].command).replace(/\.(exe|cmd)$/i, ""), "agy");
  assert.equal(calls[1].args[0], "--remote-agent");
  assert.equal(calls[1].args[1], "--log-file", "agy's log is where the conversation id is read from");
  assert.deepEqual(calls[1].args.slice(3, 4), ["-i"]);
  assert.match(calls[1].args[4], /^\[agent-hub\] lane=/);
  assert.equal(calls[1].idleSec, 30, "a waiting agy is given up on quickly");
  assert.equal(r.verified, "unverified", "a real remote start has not been run, so this stays unverified");

  const withProject = recorder({ agy: { stdout: "conversation 3f2b8c1e-1111-4222-8333-444455556666" } });
  const p2 = await startCloudLane({ providers: cloudProviders(withProject.run) }, { provider: "antigravity", task: "t", cwd: process.cwd(), environmentId: "my-remote-project" });
  assert.equal(p2.ok, true);
  assert.deepEqual(withProject.calls[1].args.slice(0, 3), ["--remote-agent", "--project", "my-remote-project"]);
  const push = cloudChannels(cloudProviders(withProject.run)).find((c) => c.key === "antigravity");
  // A message into the conversation runs no agy at all: it is the remote-agent API send (agy-send.test.mjs).
  assert.match(push.ops.cloud_push.mechanism, /remote:sendUserCascadeMessage/);

  // What agy 1.5.23 prints for `agy usage` when signed out: the precondition refuses and no remote start is attempted.
  const signedOut = recorder({ agy: (args) => (args[0] === "usage" ? { code: 1, stdout: "Error: Please sign in to view account usage. Launch the CLI without arguments to sign in." } : { stdout: "conversation 3f2b8c1e-1111-4222-8333-444455556666" }) });
  const so = await startCloudLane({ providers: cloudProviders(signedOut.run) }, { provider: "antigravity", task: "t", cwd: process.cwd() });
  assert.equal(so.ok, false);
  assert.match(so.error, /not signed in/);
  assert.deepEqual(signedOut.calls.map((c) => c.args[0]), ["usage"], "nothing is started on the provider when the precondition fails");

  const silent = recorder({ agy: (args) => (args[0] === "usage" ? { stdout: "Gemini Models\tWeekly Limit Remaining\t99%" } : { code: 123, idle: true, stdout: "agy\nsome unexpected screen\nthat names no conversation" }) });
  const sl = await startCloudLane({ providers: cloudProviders(silent.run) }, { provider: "antigravity", task: "t", cwd: process.cwd() });
  assert.equal(sl.ok, false, "no conversation id on the screen is a failure, not a guess");
  assert.match(sl.error, /unexpected screen/);

  const gone = recorder({ agy: { code: null, notFound: true, stderr: "agy was not found on PATH" } });
  const miss = await startCloudLane({ providers: cloudProviders(gone.run) }, { provider: "antigravity", task: "t", cwd: process.cwd() });
  assert.equal(miss.ok, false);
  assert.match(miss.error, /not found/);
});

// Regression (one real summon, 3 Dec 2026, agy 1.5.23): a first interactive run covered the screen with a
// "Choose your color scheme" picker while agy had already created the remote conversation and sent the prompt. The
// screen named no conversation, so the lane was marked crashed although a remote agent was running. The log names it.
const REAL_PICKER_SCREEN = "Welcome to Antigravity CLI!\nChoose your color scheme:\n  > terminal\n    light\n[Next]\n  ↑/↓ Navigate · enter Confirm\nremote · CLI Project (EXAMPLE1) · Gemini 4 Neon · high";
const REAL_LOG_LINES = [
  "W1203 15:05:55.725420      41 cache.go:269] Cache(userInfo): Singleflight refresh failed: error getting token source: You are not logged into Antigravity.",
  'I1203 15:05:58.839573     420 server_cloud.go:536] Created cloud project "CLI Project (EXAMPLE1)" (id=cccccccc-1111-4222-8333-dddddddddddd)',
  "I1203 15:05:58.841668     420 server.go:1255] Created conversation aaaaaaaa-1111-4222-8333-bbbbbbbbbbbb (backend=BACKEND_TYPE_REMOTE_AICODE)",
  "I1203 15:05:58.843723     420 server.go:1887] Sending user message to conversation aaaaaaaa-1111-4222-8333-bbbbbbbbbbbb (items=1, media=0)",
];

test("Antigravity: the remote conversation id is read from agy's own log when a first-run picker hides it from the screen", async (t) => {
  assert.deepEqual(parseAntigravityLog(REAL_LOG_LINES.join("\n")), { cloudSessionId: "aaaaaaaa-1111-4222-8333-bbbbbbbbbbbb", createdOnly: false });
  assert.deepEqual(parseAntigravityLog(REAL_LOG_LINES.slice(0, 3).join("\n")), { cloudSessionId: null, createdOnly: true }, "created but no prompt sent is not a started agent");
  assert.equal(parseAntigravityLog("Created conversation aaaaaaaa-1111-4222-8333-bbbbbbbbbbbb (backend=BACKEND_TYPE_LOCAL)\nSending user message to conversation aaaaaaaa-1111-4222-8333-bbbbbbbbbbbb").cloudSessionId, null, "a local conversation is not a remote agent");

  const usage = { stdout: "Gemini Models\tWeekly Limit Remaining\t99%" };
  const writeLog = (args, lines) => fs.writeFileSync(args[args.indexOf("--log-file") + 1], lines.join("\n"));
  const picker = recorder({ agy: (args) => (args[0] === "usage" ? usage : (writeLog(args, REAL_LOG_LINES), { code: 123, idle: true, stdout: REAL_PICKER_SCREEN })) });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-hub-cloud-agy-"));
  const daemon = new SessionDaemon({ port: 0, dbPath: path.join(dir, "s.db"), token: DAEMON_TOKEN, stateDir: dir });
  await daemon.start();
  const client = new SessionClient(daemon.address, DAEMON_TOKEN);
  t.after(async () => {
    await daemon.stop();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  const r = await startCloudLane({ client, providers: cloudProviders(picker.run), killed: () => false }, { provider: "antigravity", task: "t", cwd: dir, callback: "none" });
  assert.equal(r.ok, true, r.error);
  assert.equal(r.cloud_session_id, "aaaaaaaa-1111-4222-8333-bbbbbbbbbbbb");
  const row = await client.getSession(r.session_id);
  assert.equal(row.status, "cloud", "a lane whose remote agent started is not marked crashed");
  assert.equal(row.provider_session_id, "aaaaaaaa-1111-4222-8333-bbbbbbbbbbbb");
  const logArg = picker.calls[1].args[picker.calls[1].args.indexOf("--log-file") + 1];
  assert.equal(fs.existsSync(path.dirname(logArg)), false, "the log's temporary folder is removed");

  const half = recorder({ agy: (args) => (args[0] === "usage" ? usage : (writeLog(args, REAL_LOG_LINES.slice(0, 3)), { code: 123, idle: true, stdout: REAL_PICKER_SCREEN })) });
  const h = await startCloudLane({ providers: cloudProviders(half.run), killed: () => false }, { provider: "antigravity", task: "t", cwd: dir, callback: "none" });
  assert.equal(h.ok, false);
  assert.match(h.error, /no prompt sent/);
});

/** A pseudo-terminal stand-in: the screen echoes the prompt, then shows `after`, and is cut where the helper's stopOnMatch first matches. */
function echoingPty(promptOf, after) {
  return recorder({
    claude: (args) => ({ stdout: promptOf(args) + "\n" + after }),
    agy: (args) => (args[0] === "usage" ? { stdout: "Gemini Models\tWeekly Limit Remaining\t99%" } : { stdout: promptOf(args) + "\n" + after }),
  });
}
function stoppedAt(call, stdout) {
  const m = call.stopOnMatch ? new RegExp(call.stopOnMatch).exec(stdout) : null;
  return m ? stdout.slice(0, m.index + m[0].length) : stdout;
}

test("Claude: a session URL in the task is never taken as the session the CLI created, and the echoed prompt does not stop the run", async () => {
  const old = "session_01EXAMPLEOLD";
  const task = `continue https://claude.ai/code/${old} and see claude --teleport ${old}`;
  // The echo as a terminal wraps it: the old id cut short at the edge of the screen, as well as whole.
  const echo = (args) => args[1] + "\n" + args[1].slice(0, args[1].indexOf(old) + 12);
  const real = "Created cloud session: x\nView: https://claude.ai/code/session_01NEWNEW?from=cli\nResume with: claude --teleport session_01NEWNEW\n";
  const made = echoingPty(echo, real);
  const fake = async (command, args, opts) => {
    const r = await made.run(command, args, opts);
    return { ...r, stdout: stoppedAt(made.calls.at(-1), r.stdout) };
  };
  const ok = await startCloudLane({ providers: cloudProviders(fake) }, { provider: "claude", account: "main", task, cwd: process.cwd() });
  assert.equal(ok.ok, true);
  assert.equal(ok.cloud_session_id, "session_01NEWNEW");
  assert.equal(ok.url, "https://claude.ai/code/session_01NEWNEW");

  const none = echoingPty(echo, "Something went wrong\n");
  const bad = await startCloudLane({ providers: cloudProviders(none.run) }, { provider: "claude", account: "main", task, cwd: process.cwd() });
  assert.equal(bad.ok, false, "with no new id on the screen the summon fails rather than register the task's");
  assert.equal(bad.cloud_session_id ?? null, null);
  assert.equal(parseClaudeCloudOutput(`https://claude.ai/code/${old}`, task).cloudSessionId, null);
});

test("Antigravity: a UUID in the task is never taken as the conversation agy started, and the echoed prompt does not stop the run", async () => {
  const old = "11111111-2222-4333-8444-555555555555";
  const task = `follow up on conversation ${old}, please sign in to the dashboard first`;
  const echo = (args) => args.at(-1);
  const real = echoingPty(echo, "Remote agent started. Conversation 3f2b8c1e-1111-4222-8333-444455556666\n");
  const fake = async (command, args, opts) => {
    const r = await real.run(command, args, opts);
    return { ...r, stdout: stoppedAt(real.calls.at(-1), r.stdout) };
  };
  const ok = await startCloudLane({ providers: cloudProviders(fake) }, { provider: "antigravity", task, cwd: process.cwd() });
  assert.equal(ok.ok, true);
  assert.equal(ok.cloud_session_id, "3f2b8c1e-1111-4222-8333-444455556666");

  const none = echoingPty(echo, "some unexpected screen\n");
  const bad = await startCloudLane({ providers: cloudProviders(none.run) }, { provider: "antigravity", task, cwd: process.cwd() });
  assert.equal(bad.ok, false, "with no new id on the screen the summon fails rather than register the task's");
  assert.equal(bad.cloud_session_id ?? null, null);
  assert.equal(parseAntigravityOutput(`conversation ${old}`, task).cloudSessionId, null);
  const log = `Created conversation ${old} (backend=BACKEND_TYPE_REMOTE_AICODE)\nSending user message to conversation ${old}`;
  assert.equal(parseAntigravityLog(log, task).cloudSessionId, null, "nor is it taken from agy's log");
});

test("a provider with no cloud (gemini) declares unsupported with no fallback instead of failing obscurely", async () => {
  const r = await startCloudLane({ providers: cloudProviders(recorder().run) }, { provider: "gemini", task: "t", cwd: process.cwd() });
  assert.equal(r.ok, false);
  assert.equal(r.unsupported.fallback, "none");
  assert.match(r.unsupported.reason, /no cloud sessions/);
});

test("the lane prompt always opens with [agent-hub], names the lane id, and tells MCP lanes to stop if the hub is unreachable", () => {
  const base = { agentId: "a1b2c3d4", laneRef: "a1b2c3d4.0123456789abcdef", provider: "claude", account: "second", branch: "agent-hub/a1b2c3d4-x", task: "do it" };
  const mcp = buildLanePrompt({ ...base, callback: "mcp" });
  assert.match(mcp, /^\[agent-hub\] lane=a1b2c3d4 provider=claude account=second/);
  assert.match(mcp, /session_whoami with lane "a1b2c3d4.0123456789abcdef"\. If it fails, stop/);
  assert.match(mcp, /parent_message\(lane: "a1b2c3d4.0123456789abcdef"/);
  assert.match(mcp, /\[agent-hub:a1b2c3d4\]/);
  assert.match(mcp, /Task:\ndo it$/);
  const relay = buildLanePrompt({ ...base, callback: "relay" });
  assert.equal(relay.includes("session_whoami"), false, "a relay lane is not told to call MCP tools it may not have");
  assert.match(relay, /\[agent-hub:a1b2c3d4\]/);
  const none = buildLanePrompt({ ...base, callback: "none" });
  assert.equal(none.includes("agent-hub:a1b2c3d4]"), false);
});

test("output parsers keep working on the shapes the CLIs are documented or seen to print, and say null otherwise", () => {
  assert.deepEqual(parseClaudeCloudOutput('progress...\n{"ok":true,"session_id":"s1","url":"https://claude.ai/code/s1"}'), { cloudSessionId: "s1", url: "https://claude.ai/code/s1" });
  assert.deepEqual(parseClaudeCloudOutput("Created https://claude.ai/code/session_01XYZ"), { cloudSessionId: "session_01XYZ", url: "https://claude.ai/code/session_01XYZ" });
  assert.deepEqual(parseClaudeCloudOutput("nothing useful"), { cloudSessionId: null, url: null });
  assert.equal(parseClaudeCloudOutput("call session_whoami with lane x").cloudSessionId, null, "a bare session_ word, such as an echoed tool name, is not a session id");
  assert.equal(parseClaudeCloudOutput("Resume with: claude --teleport session_01ABC").cloudSessionId, "session_01ABC");
  assert.equal(parseCodexCloudOutput("task_abc123 queued").cloudSessionId, "task_abc123");
  assert.equal(parseCodexCloudOutput("ok").cloudSessionId, null);
  assert.equal(parseAntigravityOutput("none").cloudSessionId, null);
});

test("a launch that fails marks the lane crashed; a launch that works leaves a cloud lane the parent can be reached from", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-hub-cloud-"));
  const daemon = new SessionDaemon({ port: 0, dbPath: path.join(dir, "s.db"), token: DAEMON_TOKEN, stateDir: dir });
  await daemon.start();
  const client = new SessionClient(daemon.address, DAEMON_TOKEN);
  t.after(async () => {
    await daemon.stop();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  await client.registerSession({ session_id: "parent-1", cli_type: "claude", provider: "claude", name: "alex" });

  const good = recorder({ claude: { stdout: '{"session_id":"session_01OK","url":"https://claude.ai/code/session_01OK"}' } });
  const ok = await startCloudLane({ client, providers: cloudProviders(good.run) }, { provider: "claude", task: "t", cwd: dir, project: "github.com/acme/proja", parentSessionId: "parent-1", remoteCaller: "claude-cloud" });
  assert.equal(ok.ok, true);
  const row = await client.getSession(ok.session_id);
  assert.equal(row.status, "cloud");
  assert.equal(row.parent_session_id, "parent-1");
  assert.equal(row.provider_session_id, "session_01OK");
  assert.equal(row.agent_id, ok.agent_id);
  assert.equal(row.channel_endpoint.project, "github.com/acme/proja");
  assert.equal(row.channel_endpoint.cloud, true);
  assert.equal(row.channel_endpoint.remote_caller, "claude-cloud", "the caller id is recorded, never a token");
  assert.equal(JSON.stringify(row).includes("ahr_"), false);

  const bad = recorder({ claude: { code: 1, stderr: "not signed in" } });
  const failed = await startCloudLane({ client, providers: cloudProviders(bad.run) }, { provider: "claude", task: "t", cwd: dir, parentSessionId: "parent-1" });
  assert.equal(failed.ok, false);
  assert.match(failed.error, /not signed in/);
  assert.equal((await client.getSession(failed.session_id)).status, "crashed");
});

test("cloud_push for Claude sends `claude -p --cloud <id>` with the envelope on stdin, on the lane's account; a lane without an id is reported", async () => {
  const { run, calls } = recorder({ claude: { stdout: "{}" } });
  const claude = cloudChannels(cloudProviders(run)).find((c) => c.key === "claude");
  assert.equal(claude.ops.cloud_push.supported, true);
  const session = { session_id: "cloud-1", provider_session_id: "session_01OK", account: "main" };
  // Audit round 10 F1: over 32,767 characters a command-line argument cannot start on Windows; stdin has no such limit.
  const big = "[agent-hub] message from alex\n" + "naïve ✓ 日本語 🚀\r\n".repeat(3000);
  const out = await claude.ops.cloud_push.run({ session, envelope: big, message: {}, mode: "queue" });
  assert.equal(out.ok, true);
  assert.deepEqual(calls[0].args, ["-p", "--cloud", "session_01OK", "--output-format", "json"]);
  assert.equal(calls[0].input, big, "the envelope goes on stdin, whole");
  const none = await claude.ops.cloud_push.run({ session: { ...session, provider_session_id: null }, envelope: "x", message: {}, mode: "queue" });
  assert.equal(none.ok, false);
});

test("withCloudPush joins the cloud rung to a provider module already loaded for the same key, and keeps what that module declares", () => {
  const cloud = cloudChannels(cloudProviders(recorder().run));
  const claudeWake = { supported: true, mechanism: "socket", run: async () => ({ ok: true }) };
  const ownPush = { supported: false, fallback: "none", reason: "mine" };
  const merged = withCloudPush([{ key: "claude", ops: { wake: claudeWake } }, { key: "codex", ops: { cloud_push: ownPush } }], cloud);
  const claude = merged.find((p) => p.key === "claude");
  assert.equal(claude.ops.wake, claudeWake, "the loaded module's ops survive");
  assert.equal(claude.ops.cloud_push.supported, true, "and the cloud rung is added");
  assert.equal(merged.find((p) => p.key === "codex").ops.cloud_push, ownPush, "a cloud_push the module declares wins");
  assert.ok(merged.find((p) => p.key === "antigravity"), "providers with no loaded module are added whole");
  assert.equal(merged.filter((p) => p.key === "claude").length, 1, "one registry entry per provider");
});

test("POST /v1/cloud/start summons through the daemon, needs the daemon token, and is refused when it is not given", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-hub-cloud-http-"));
  const configPath = path.join(dir, "config.json");
  fs.writeFileSync(configPath, JSON.stringify(stampSetup({ remoteMcp: { enabled: true } })));
  const good = recorder({ claude: { stdout: '{"session_id":"session_01HTTP","url":"https://claude.ai/code/session_01HTTP"}' } });
  const daemon = new SessionDaemon({
    port: 0,
    dbPath: path.join(dir, "s.db"),
    token: DAEMON_TOKEN,
    stateDir: dir,
    extension: createGateway({ configPath, auditFile: null, killSwitchFile: path.join(dir, "off"), env: {}, providers: cloudProviders(good.run) }),
  });
  await daemon.start();
  t.after(async () => {
    await daemon.stop();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  const call = (headers, body) => fetch(`${daemon.address}/v1/cloud/start`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
  assert.equal((await call({}, { provider: "claude", task: "t", cwd: dir })).status, 401);
  assert.equal((await call({ authorization: "Bearer wrong" }, { provider: "claude", task: "t", cwd: dir })).status, 401);
  assert.equal((await call({ authorization: `Bearer ${DAEMON_TOKEN}` }, { provider: "claude" })).status, 400);
  assert.equal((await call({ authorization: `Bearer ${DAEMON_TOKEN}` }, { provider: "claude", task: "t", cwd: "relative/path" })).status, 400);
  const res = await call({ authorization: `Bearer ${DAEMON_TOKEN}` }, { provider: "claude", task: "say hi", cwd: dir, project: "github.com/acme/proja" });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.ok, true);
  assert.equal(body.cloud_session_id, "session_01HTTP");
  assert.equal(good.calls.length, 1, "only the authorised, valid request reached the CLI");
});

test("runCli passes arguments as argv, never through a shell, and reports a missing program", async () => {
  const nasty = ['a & b', '"; echo pwned; "', "$(whoami)", "%PATH%", "line1\nline2", "-rf"];
  const r = await runCli(process.execPath, ["-e", "console.log(JSON.stringify(process.argv.slice(1)))", "--", ...nasty], { timeoutMs: 20_000 });
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(JSON.parse(r.stdout), nasty);
  const gone = await runCli("definitely-not-a-real-binary-xyz", []);
  assert.equal(gone.notFound, true);
  assert.equal(gone.code, null);
});

test("codexCloudStatus is one bounded call", async () => {
  const { run, calls } = recorder({ codex: { stdout: "task_1: completed" } });
  const s = await codexCloudStatus("task_1", run);
  assert.equal(s.ok, true);
  assert.deepEqual(calls[0].args, ["cloud", "status", "task_1"]);
});

test("doctor reports the switch, callers, relay secret and what it cannot check from here", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-hub-doctor-"));
  const configPath = path.join(dir, "config.json");
  fs.writeFileSync(configPath, JSON.stringify(stampSetup({ remoteMcp: { enabled: true }, remote_callers: [] })));
  let asked = 0;
  const agySignIn = async () => (asked++, { ok: false, notFound: false, detail: "agy is not signed in (agy usage: Please sign in)" });
  const lines = await cloudDoctor({ AGENT_HUB_CONFIG: configPath, AGENT_HUB_REMOTE_OFF_FILE: path.join(dir, "off"), PATH: process.env.PATH }, { agySignIn });
  fs.rmSync(dir, { recursive: true, force: true });
  const by = (name) => lines.find((l) => l.name === name);
  if (by("agy").status === "ok") {
    assert.equal(asked, 1, "doctor runs the same sign-in check a summon runs first");
    assert.equal(by("agy sign-in").status, "WARN");
    assert.match(by("agy sign-in").detail, /not signed in/);
    assert.equal(by("agy remote agents").status, "UNVERIFIED");
    assert.equal(by("agy reply path").status, "WARN", "no tunnel configured here");
    // Audit round 9 N3: the line printed "agy reply path: reply path: none ...".
    const line = `${by("agy reply path").name}: ${by("agy reply path").detail}`;
    assert.equal(line, "agy reply path: none without a tunnel; the cloud reply poller that reads agy remote conversations is off (it needs Windows, cloud set up (node dist/setup.js cloud), and AGENT_HUB_CLOUD_POLL not 0)");
  }
  // With the poller reading agy lanes (Windows, remote access and comms on) the reply path is there.
  if (by("agy").status === "ok" && process.platform === "win32") {
    const dir2 = fs.mkdtempSync(path.join(os.tmpdir(), "agent-hub-doctor-"));
    const cfg2 = path.join(dir2, "config.json");
    fs.writeFileSync(cfg2, JSON.stringify(stampSetup({ remoteMcp: { enabled: true }, remote_callers: [] })));
    const polled = await cloudDoctor({ AGENT_HUB_CONFIG: cfg2, AGENT_HUB_REMOTE_OFF_FILE: path.join(dir2, "off"), AGENT_HUB_COMMS: "1", PATH: process.env.PATH }, { agySignIn });
    fs.rmSync(dir2, { recursive: true, force: true });
    const reply = polled.find((l) => l.name === "agy reply path");
    assert.equal(reply.status, "ok");
    assert.match(reply.detail, /cloud reply poller reads remote conversations/);
  }
  assert.equal(by("remote callers").status, "FAIL", "on, with no valid caller: the lane could never authenticate");
  assert.equal(by("github relay secret").status, "WARN");
  assert.equal(by("tunnel").status, "UNVERIFIED");
  assert.equal(by("cloud environment secrets").status, "UNVERIFIED");
  assert.equal(by("kill switch").status, "ok");
});

// Audit round 8 P2: the install's step 5 runs doctor. `agy usage` installs agy's builtin plugin tree on its first run, which
// the install's undo manifest does not cover, so during install doctor runs read-only: it starts no CLI and writes no file.
test("doctor --read-only runs no agy and writes nothing under the home", async () => {
  let asked = 0;
  const agySignIn = async () => (asked++, { ok: true, notFound: false, detail: "signed in" });
  const lines = await cloudDoctor({ PATH: process.env.PATH }, { agySignIn, readOnly: true });
  assert.equal(asked, 0, "no agy usage");
  const agy = lines.find((l) => l.name === "agy sign-in");
  if (agy) {
    assert.equal(agy.status, "UNVERIFIED");
    assert.match(agy.detail, /--read-only/);
  }

  const home = fs.mkdtempSync(path.join(os.tmpdir(), "agent-hub-doctor-home-"));
  try {
    const cli = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "dist", "cloud", "cli.js");
    const env = { ...process.env, USERPROFILE: home, HOME: home };
    for (const k of Object.keys(env)) if (/^AGENT_HUB_/.test(k)) delete env[k];
    const r = spawnSync(process.execPath, [cli, "doctor", "--read-only"], { env, encoding: "utf8", timeout: 60_000 });
    assert.ok(r.status === 0 || r.status === 1, r.stderr);
    assert.match(r.stdout, /kill switch/);
    const written = [];
    const walk = (d) => {
      for (const n of fs.readdirSync(d)) {
        const p = path.join(d, n);
        if (fs.statSync(p).isDirectory()) walk(p);
        else written.push(path.relative(home, p));
      }
    };
    walk(home);
    assert.deepEqual(written, [], "doctor --read-only wrote files under the home");
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("runInPty gives a program a real terminal even though this test's own stdout is a pipe (Windows ConPTY; skipped elsewhere)", { skip: process.platform !== "win32" && "the script(1) path is UNVERIFIED and not run here" }, async () => {
  const probe = "console.log('tty=' + process.stdout.isTTY + ' in=' + process.stdin.isTTY); console.log('DONE-MARKER')";
  const r = await runInPty(process.execPath, ["-e", probe], { timeoutMs: 40_000, stopOnMatch: "DONE-MARKER" });
  assert.equal(r.code, 0, r.stderr + r.stdout);
  assert.match(r.stdout, /tty=true in=true/);
  const plain = await runCli(process.execPath, ["-e", probe]);
  assert.match(plain.stdout, /tty=undefined/, "the same program piped sees no terminal: the pseudo-terminal is what makes the difference");
  const gone = await runInPty("definitely-not-a-real-binary-xyz", [], { timeoutMs: 20_000 });
  assert.equal(gone.notFound, true);
  assert.equal(stripTerminal("\x1b[31mred\x1b[0m\x1b[3Cgap\r"), "red gap\n");
});

// runInPty prefers pwsh, so the test above never runs the helper under Windows PowerShell 5.1, whose ConvertFrom-Json
// hands back a JSON array as one object: the helper then lost every argument on a box without PowerShell 7.
const WINPS = path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
test("the pseudo-terminal helper passes the program every argument under Windows PowerShell 5.1, not none", { skip: (process.platform !== "win32" && "Windows ConPTY only") || (!fs.existsSync(WINPS) && "powershell.exe is not installed") }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "conpty-ps51-"));
  try {
    const seen = path.join(dir, "argv.json");
    const script = `require('fs').writeFileSync(${JSON.stringify(seen)}, JSON.stringify(process.argv.slice(1)))`;
    const argvFile = path.join(dir, "cmd.json");
    fs.writeFileSync(argvFile, JSON.stringify([process.execPath, "-e", script, "two words"]));
    const helper = fileURLToPath(new URL("../src/cloud/conpty-run.ps1", import.meta.url));
    const r = await runCli(WINPS, ["-NoProfile", "-File", helper, "-OutFile", path.join(dir, "out.txt"), "-ArgvFile", argvFile, "-TimeoutSec", "40"], { timeoutMs: 60_000 });
    assert.ok(fs.existsSync(seen), `the program ran its -e script (exit ${r.code}: ${r.stderr})`);
    assert.deepEqual(JSON.parse(fs.readFileSync(seen, "utf8")), ["two words"]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});

test("the agy sign-in check says signed out only when agy usage asks for a sign-in; a refused, crashed or silent run could not check", async () => {
  const check = (r) => agySignInCheck(async () => ({ stdout: "", stderr: "", timedOut: false, notFound: false, code: 0, ...r }), "agy");
  // What the runner answers for an agy.cmd first on PATH (src/cloud/exec.ts): nothing ran.
  const refused = await check({ code: 126, stderr: "C:\\bin\\agy.cmd is a .cmd or .bat file. The hub does not run those through cmd.exe" });
  const crashed = await check({ code: 3221225477 });
  const silent = await check({ code: 1, stdout: "\n" });
  const exitedWithText = await check({ code: 2, stderr: "panic: runtime error" });
  for (const r of [refused, crashed, silent, exitedWithText]) {
    assert.equal(r.ok, false);
    assert.match(r.detail, /^could not check the agy sign-in/);
    assert.doesNotMatch(r.detail, /not signed in/);
  }
  const out = await check({ code: 1, stdout: "Please sign in to view account usage. Launch the CLI without arguments to sign in." });
  assert.equal(out.ok, false);
  assert.match(out.detail, /^agy is not signed in/);
  assert.match(out.detail, /agy acp --login/, "the same advice as the resume path");
  const ok = await check({ stdout: "Gemini 4 Argon: 100% remaining\nFlash: 100% remaining\n" });
  assert.equal(ok.ok, true);
  assert.match(ok.detail, /signed in \(agy usage lists 2 quota lines\)/);
});

// Audit 8, C1: agy stopped (idle limit) after logging "Created conversation" but before "Sending user message". The
// log alone said "created, no prompt sent", and that check ran before the screen was read, so a start the screen
// named was reported failed and the lane marked crashed. A conversation id on the screen now wins.
test("Antigravity: a conversation the screen names wins over a log that shows it created but no prompt sent yet", async () => {
  const usage = { stdout: "Gemini Models\tWeekly Limit Remaining\t99%" };
  const writeLog = (args, lines) => fs.writeFileSync(args[args.indexOf("--log-file") + 1], lines.join("\n"));
  const id = "aaaaaaaa-1111-4222-8333-bbbbbbbbbbbb";
  const named = recorder({ agy: (args) => (args[0] === "usage" ? usage : (writeLog(args, REAL_LOG_LINES.slice(0, 3)), { code: 123, idle: true, stdout: `Remote conversation ${id} started` })) });
  const r = await startCloudLane({ providers: cloudProviders(named.run), killed: () => false }, { provider: "antigravity", task: "t", cwd: process.cwd(), callback: "none" });
  assert.equal(r.ok, true, r.error);
  assert.equal(r.cloud_session_id, id);

  // With nothing on the screen, created-but-not-sent is still a failure.
  const hidden = recorder({ agy: (args) => (args[0] === "usage" ? usage : (writeLog(args, REAL_LOG_LINES.slice(0, 3)), { code: 123, idle: true, stdout: REAL_PICKER_SCREEN })) });
  const h = await startCloudLane({ providers: cloudProviders(hidden.run), killed: () => false }, { provider: "antigravity", task: "t", cwd: process.cwd(), callback: "none" });
  assert.equal(h.ok, false);
  assert.match(h.error, /no prompt sent/);
});

// Audit 8, C2: removing agy's log folder in `finally` threw on Windows (EPERM while agy or a scanner still held the
// log), which turned a started remote agent into a thrown summon. Cleanup now never throws.
test("Antigravity: a log folder that cannot be removed (EPERM) never throws or fails the summon", async () => {
  const eperm = () => {
    throw Object.assign(new Error("EPERM: operation not permitted, rmdir"), { code: "EPERM" });
  };
  assert.doesNotThrow(() => removeLogDir("C:/nowhere/agent-hub-agy-x", eperm));
  let seen;
  const spy = (dir, opts) => (seen = opts);
  removeLogDir("C:/nowhere/agent-hub-agy-x", spy);
  assert.equal(seen.force, true);
  assert.ok(seen.maxRetries > 0, "Node retries EPERM/EBUSY itself first");

  // End to end on this OS: agy still holds its log open when the run returns (a stream left open), and the summon
  // still reports the started agent.
  const usage = { stdout: "Gemini Models\tWeekly Limit Remaining\t99%" };
  let held;
  const holding = recorder({
    agy: (args) => {
      if (args[0] === "usage") return usage;
      const log = args[args.indexOf("--log-file") + 1];
      fs.writeFileSync(log, REAL_LOG_LINES.join("\n"));
      held = fs.openSync(log, "r");
      return { code: 123, idle: true, stdout: REAL_PICKER_SCREEN };
    },
  });
  try {
    const r = await startCloudLane({ providers: cloudProviders(holding.run), killed: () => false }, { provider: "antigravity", task: "t", cwd: process.cwd(), callback: "none" });
    assert.equal(r.ok, true, r.error);
    assert.equal(r.cloud_session_id, "aaaaaaaa-1111-4222-8333-bbbbbbbbbbbb");
  } finally {
    if (held !== undefined) fs.closeSync(held);
  }
});

test("Antigravity: with no tunnel the summon result and the lane say plainly there is no reply path; the lane stays cloud", async (t) => {
  const saved = process.env.AGENT_HUB_PUBLIC_URL;
  delete process.env.AGENT_HUB_PUBLIC_URL;
  t.after(() => (saved === undefined ? delete process.env.AGENT_HUB_PUBLIC_URL : (process.env.AGENT_HUB_PUBLIC_URL = saved)));
  // The note depends on whether the daemon's poller reads agy lanes (comms on): off here, whatever the shell says.
  const savedComms = process.env.AGENT_HUB_COMMS;
  delete process.env.AGENT_HUB_COMMS;
  t.after(() => (savedComms === undefined ? delete process.env.AGENT_HUB_COMMS : (process.env.AGENT_HUB_COMMS = savedComms)));
  assert.equal(AGY_NO_REPLY_PATH, "reply path: none without a tunnel; the cloud reply poller that reads agy remote conversations is off (it needs Windows, cloud set up (node dist/setup.js cloud), and AGENT_HUB_CLOUD_POLL not 0)");
  const usage = { stdout: "Gemini Models\tWeekly Limit Remaining\t99%" };
  const writeLog = (args, lines) => fs.writeFileSync(args[args.indexOf("--log-file") + 1], lines.join("\n"));
  const agy = recorder({ agy: (args) => (args[0] === "usage" ? usage : (writeLog(args, REAL_LOG_LINES), { code: 123, idle: true, stdout: REAL_PICKER_SCREEN })) });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-hub-cloud-agy-reply-"));
  const daemon = new SessionDaemon({ port: 0, dbPath: path.join(dir, "s.db"), token: DAEMON_TOKEN, stateDir: dir });
  await daemon.start();
  const client = new SessionClient(daemon.address, DAEMON_TOKEN);
  t.after(async () => {
    await daemon.stop();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  const r = await startCloudLane({ client, providers: cloudProviders(agy.run), killed: () => false }, { provider: "antigravity", task: "t", cwd: dir, callback: "none" });
  assert.equal(r.ok, true, r.error);
  assert.equal(r.note, AGY_NO_REPLY_PATH);
  const row = await client.getSession(r.session_id);
  assert.equal(row.status, "cloud");
  assert.equal(row.channel_endpoint.reply_path_note, AGY_NO_REPLY_PATH);

  // With a tunnel the relay can carry replies: no such note.
  process.env.AGENT_HUB_PUBLIC_URL = "https://hub.example";
  const tunneled = await startCloudLane({ providers: cloudProviders(agy.run), killed: () => false }, { provider: "antigravity", task: "t", cwd: dir, callback: "none" });
  assert.equal(tunneled.ok, true);
  assert.equal(tunneled.note, undefined);

  // When the daemon the lane is registered with says (on /v1/health) that its poller reads agy lanes, there is a reply
  // path: no note. The summon asks the daemon, not its own environment.
  delete process.env.AGENT_HUB_PUBLIC_URL;
  assert.deepEqual((await client.health()).cloud_poll, []);
  daemon.cloudPoll = ["claude", "antigravity"];
  const polled = await startCloudLane({ client, providers: cloudProviders(agy.run), killed: () => false }, { provider: "antigravity", task: "t", cwd: dir, callback: "none" });
  assert.equal(polled.ok, true, polled.error);
  assert.equal(polled.note, undefined);
  assert.equal((await client.getSession(polled.session_id)).channel_endpoint.reply_path_note, undefined);
  daemon.cloudPoll = [];

  // Claude has a reply path (the poller), so its summon carries no such note.
  delete process.env.AGENT_HUB_PUBLIC_URL;
  const real = "Created cloud session: x\nView: https://claude.ai/code/session_01ABC?from=cli\nResume with: claude --teleport session_01ABC\n";
  const claude = await startCloudLane({ providers: cloudProviders(recorder({ claude: { stdout: real } }).run) }, { provider: "claude", account: "main", task: "t", cwd: process.cwd() });
  assert.equal(claude.ok, true);
  assert.equal(claude.note, undefined);
});

// Audit round 10 F1/F2: the shared pieces behind sending a long message without the command line.
test("runCli writes `input` to the program's stdin whole; spawnDirect says a too-long command line is final; fitsCommandLine draws the line", async () => {
  const big = "naïve café ✓ 日本語 🚀\r\n".repeat(3000);
  const r = await runCli("node", ["-e", "let s='';process.stdin.setEncoding('utf8');process.stdin.on('data',d=>s+=d).on('end',()=>process.stdout.write(String(s.length)))"], { input: big, timeoutMs: 30_000 });
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.stdout, String(big.length));

  if (process.platform === "win32") {
    const refused = exec.spawnDirect(process.execPath, ["-e", "0", "x".repeat(40_000)], { stdio: ["ignore", "pipe", "pipe"] });
    assert.ok("refused" in refused, "Windows refuses a command line over 32,767 characters");
    assert.equal(refused.final, true, "and the same refusal repeats, so it is final");
    assert.match(refused.refused, /command line is longer than the system allows/);
  }

  assert.equal(exec.fitsCommandLine("codex", ["queue", "--message", "x".repeat(32_000)], true), true);
  assert.equal(exec.fitsCommandLine("codex", ["queue", "--message", "x".repeat(32_767)], true), false);
  assert.equal(exec.fitsCommandLine("codex", ["queue", "--message", '"'.repeat(17_000)], true), false, "escaped quotes count");
  assert.equal(exec.fitsCommandLine("codex", ["queue", "--message", "x".repeat(40_000)], false), true, "Linux allows 128 KiB per argument");
  assert.equal(exec.fitsCommandLine("codex", ["queue", "--message", "x".repeat(140_000)], false), false);
});
