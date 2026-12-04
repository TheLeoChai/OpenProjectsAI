// Follow-up to #47: summon prompts and the agy remote push never break on a task over the command-line limit, a cloud
// push from the cloud module follows the start-error rule, and runCli returns a result instead of throwing when a process
// fails to start. Fake runners and fake CLIs only: nothing here creates a cloud session.
import assert from "node:assert/strict";
process.env.AGENT_HUB_REMOTE_OFF_FILE = new URL("./no-such-remote.off", import.meta.url).pathname;
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { cloudChannels, cloudProviders, startCloudLane } from "../dist/cloud/index.js";
import { codexCloudStatus } from "../dist/cloud/codex-cloud.js";
import { antigravityRemote } from "../dist/cloud/antigravity-remote.js";
import * as exec from "../dist/cloud/exec.js";

const WIN = process.platform === "win32";

/** A runner that records every call and answers from `replies[command]`. */
function recorder(replies = {}) {
  const calls = [];
  const run = async (command, args, opts = {}) => {
    calls.push({ command, args, input: opts.input });
    const r = replies[path.basename(command).replace(/\.(exe|cmd)$/i, "")];
    const out = typeof r === "function" ? r(args) : r;
    return { code: 0, stdout: "", stderr: "", timedOut: false, notFound: false, ...out };
  };
  return { run, calls };
}

// Over 32,767 characters with unicode, CRLF and shell metacharacters; and over Linux's 128 KiB per argument too, so the
// refusals below hold on every platform.
const BIG = "[agent-hub] big task\r\n" + Array.from({ length: 4200 }, (_, i) => `${i} naïve café ✓ 日本語 🚀 "q" & %PATH% $(x)`).join("\n") + "\nEND";

test("the big task is over both platforms' limits", () => {
  assert.ok(BIG.length > 32_767);
  assert.ok(Buffer.byteLength(BIG) > 131_072, `${Buffer.byteLength(BIG)}`);
});

test("Claude: a summon task over the command-line limit is refused before anything starts, with the reason", async () => {
  const { run, calls } = recorder({ claude: { stdout: "https://claude.ai/code/session_01NEW" } });
  // `run` doubles as the terminal runner here, so any start at all would be recorded.
  const r = await startCloudLane({ providers: cloudProviders(run) }, { provider: "claude", task: BIG, cwd: process.cwd(), account: "main" });
  assert.equal(r.ok, false);
  assert.equal(calls.length, 0, "nothing was started, not even under a terminal");
  assert.match(r.error, /the task is \d+ characters, too long for `claude --cloud`, which takes it only as a command-line argument/);
  assert.match(r.error, /nothing was started/);

  const small = recorder({ claude: { stdout: "Created cloud session https://claude.ai/code/session_01SMALL" } });
  const ok = await startCloudLane({ providers: cloudProviders(small.run) }, { provider: "claude", task: "short", cwd: process.cwd(), account: "main" });
  assert.equal(small.calls.length >= 1, true, "a task that fits still runs");
  assert.equal(ok.ok, true, JSON.stringify(ok));
});

/** A fake `codex` first on PATH, installed the way npm installs one, that records its argv and stdin and prints a task URL. */
function fakeCodexOnPath(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ff10-codex-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  // A fake `codex` that records its argv and stdin and prints a task URL, installed the way npm installs one.
  const script = path.join(dir, "node_modules", "fake-codex", "cli.js");
  fs.mkdirSync(path.dirname(script), { recursive: true });
  fs.writeFileSync(
    script,
    [
      "const fs = require('fs'); let s = '';",
      "process.stdin.setEncoding('utf8'); process.stdin.on('data', (d) => (s += d)).on('end', () => {",
      `  fs.writeFileSync(${JSON.stringify(path.join(dir, "seen.json"))}, JSON.stringify({ argv: process.argv.slice(2), stdin: s }));`,
      "  console.log('https://chatgpt.com/codex/tasks/task_e_ff10');",
      "});",
    ].join("\n"),
  );
  if (WIN) {
    fs.writeFileSync(path.join(dir, "codex.cmd"), ["@ECHO off", 'SET "_prog=node"', '"%_prog%" "%dp0%\\node_modules\\fake-codex\\cli.js" %*', ""].join("\r\n"));
  } else {
    fs.writeFileSync(path.join(dir, "codex"), `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`, { mode: 0o755 });
  }
  const oldPath = process.env.PATH;
  process.env.PATH = dir + path.delimiter + oldPath;
  t.after(() => (process.env.PATH = oldPath));
  return dir;
}

test("Codex: a summon task over the command-line limit goes whole on stdin, through a fake codex CLI", async (t) => {
  const dir = fakeCodexOnPath(t);
  const r = await startCloudLane({ providers: cloudProviders() }, { provider: "codex", task: BIG, cwd: process.cwd(), environmentId: "env_ff10" });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.cloud_session_id, "task_e_ff10");
  const seen = JSON.parse(fs.readFileSync(path.join(dir, "seen.json"), "utf8"));
  assert.deepEqual(seen.argv, ["cloud", "exec", "--env", "env_ff10", "-"]);
  assert.ok(seen.stdin.includes(BIG), "the whole task, unicode and line breaks intact, is in the envelope on stdin");
});

test("Antigravity: a summon task over the command-line limit is refused before anything runs, the sign-in check included", async () => {
  const { run, calls } = recorder({ agy: { stdout: "conversation 3f2b8c1e-1111-4222-8333-444455556666" } });
  const r = await startCloudLane({ providers: cloudProviders(run) }, { provider: "antigravity", task: BIG, cwd: process.cwd() });
  assert.equal(r.ok, false);
  assert.equal(calls.length, 0, "no agy usage, no remote start");
  assert.match(r.error, /too long for `agy --remote-agent -i`.*--input-format stream-json, is for print mode only/s);
});

test("Antigravity: a cloud push over the command-line limit fails once with the reason (permanent), and nothing runs", async () => {
  const { run, calls } = recorder({ agy: {} });
  const push = cloudChannels(cloudProviders(run)).find((c) => c.key === "antigravity");
  const out = await push.ops.cloud_push.run({ session: { session_id: "x", provider_session_id: "c-1", account: "main" }, envelope: BIG, message: {}, mode: "queue" });
  assert.equal(out.ok, false);
  assert.equal(out.permanent, true);
  assert.equal(calls.length, 0);
  assert.match(out.detail, /the message is \d+ characters.*nothing was sent to the remote conversation/s);
  // A message that fits is still sent.
  const fine = await push.ops.cloud_push.run({ session: { session_id: "x", provider_session_id: "c-1", account: "main" }, envelope: "[agent-hub] hi", message: {}, mode: "queue" });
  assert.equal(fine.ok, true, fine.detail);
  assert.equal(calls.length, 1);
});

test("Antigravity and Claude (cloud module): a push whose CLI cannot start is notStarted, a refused one permanent", async () => {
  const providers = (r) => cloudProviders(recorder({ agy: r, claude: r }).run);
  const missing = { code: null, notFound: true, stderr: "x was not found on PATH", spawnError: "x was not found on PATH" };
  const refused = { code: 126, stderr: "x.cmd is a .cmd or .bat file", spawnError: "x.cmd is a .cmd or .bat file", refused: true };
  const session = { session_id: "x", provider_session_id: "session_01X", account: "main" };
  for (const key of ["antigravity", "claude"]) {
    const a = await cloudChannels(providers(missing)).find((c) => c.key === key).ops.cloud_push.run({ session, envelope: "[agent-hub] hi", message: {}, mode: "queue" });
    assert.equal(a.ok, false, key);
    assert.equal(a.notStarted, true, key);
    assert.notEqual(a.permanent, true, key);
    const b = await cloudChannels(providers(refused)).find((c) => c.key === key).ops.cloud_push.run({ session, envelope: "[agent-hub] hi", message: {}, mode: "queue" });
    assert.equal(b.permanent, true, key);
    assert.match(b.detail, /could not be started.*nothing was sent/s, key);
  }
});

test("fitsPtyCommandLine: Windows counts the quoted command line, Linux the one script(1) argument, macOS each argument", () => {
  assert.equal(exec.fitsPtyCommandLine("claude", ["--cloud", "x".repeat(30_000)], "win32"), true);
  assert.equal(exec.fitsPtyCommandLine("claude", ["--cloud", "x".repeat(33_000)], "win32"), false);
  assert.equal(exec.fitsPtyCommandLine("claude", ["--cloud", "x".repeat(100_000)], "linux"), true);
  assert.equal(exec.fitsPtyCommandLine("claude", ["--cloud", "x".repeat(70_000), "-i", "y".repeat(70_000)], "linux"), false, "script -c gets them as one argument");
  assert.equal(exec.fitsPtyCommandLine("claude", ["--cloud", "x".repeat(70_000), "-i", "y".repeat(70_000)], "darwin"), true);
});

test("runInPty refuses a command line over the limit with the reason instead of reporting the program as not found", { skip: !WIN && "Windows ConPTY only" }, async () => {
  const r = await exec.runInPty(process.execPath, ["-e", "0", "x".repeat(40_000)], { timeoutMs: 20_000 });
  assert.equal(r.notFound, false);
  assert.equal(r.code, 126);
  assert.equal(r.refused, true);
  assert.match(r.spawnError, /command line is longer than the system allows/);
});

// Before: runCli called spawn outside a try, so a synchronous throw rejected its promise and every caller threw.
test("runCli returns an error result, never throws, when the process cannot be started", async (t) => {
  // A NUL byte in an argument makes spawn throw synchronously on every platform (ERR_INVALID_ARG_VALUE).
  const r = await runCliSettled(process.execPath, ["-e", "0", "a\0b"]);
  assert.equal(r.code, 126);
  assert.equal(r.notFound, false);
  assert.match(r.spawnError, /could not be started/);
  assert.equal(r.refused, false, "not known to repeat, so not final");
  assert.match(r.stderr, /could not be started/);

  if (WIN) {
    const long = await runCliSettled(process.execPath, ["-e", "0", "x".repeat(40_000)]);
    assert.equal(long.code, 126);
    assert.equal(long.refused, true, "a command line over the limit is refused the same way every time");
  }

  const gone = await runCliSettled("definitely-not-a-real-binary-ff10", []);
  assert.equal(gone.notFound, true);
  assert.match(gone.spawnError, /not found on PATH/);

  // An asynchronous start failure (a working folder that does not exist) is a result too, with nothing run.
  const nowhere = await runCliSettled(process.execPath, ["-e", "0"], { cwd: path.join(os.tmpdir(), "ff10-no-such-folder", "x") });
  assert.equal(nowhere.code, null);
  assert.ok(nowhere.spawnError, JSON.stringify(nowhere));

  // A caller, against a fake codex on PATH so the spawn itself throws: the status check reports it instead of throwing.
  fakeCodexOnPath(t);
  const status = await codexCloudStatus("task\0x");
  assert.equal(status.ok, false);
  assert.match(status.detail, /could not be started/);
});

/** runCli, failing the test (not crashing it) if the promise rejects. */
async function runCliSettled(command, args, opts) {
  try {
    return await exec.runCli(command, args, opts);
  } catch (e) {
    assert.fail(`runCli rejected: ${e instanceof Error ? e.message : String(e)}`);
  }
}

// Senior review: runInPty's own .cmd refusal carried no spawnError, so the agy push read it as a send that went wrong
// ("sent to the remote conversation") and retried it without end. Real runInPty, real files, no agy.
test("agy remote push through the real terminal runner: a refused .bat is final, a half-installed npm shim is retried in the bound", { skip: !WIN && "Windows only" }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ff10-agy-cmd-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const bat = path.join(dir, "agy.bat");
  fs.writeFileSync(bat, "@echo off\r\necho hi\r\n");
  const half = path.join(dir, "half.cmd");
  fs.writeFileSync(half, ["@echo off", '"%_prog%" "%dp0%\\node_modules\\gone\\cli.js" %*', ""].join("\r\n"));
  const spec = { account: "main", cloudSessionId: "c-1", message: "[agent-hub] hi" };
  const final = await antigravityRemote(exec.runCli, bat, exec.runInPty).cloud_deliver.run(spec);
  assert.equal(final.ok, false);
  assert.equal(final.permanent, true);
  assert.match(final.detail, /\.cmd or \.bat file.*nothing was sent to the remote conversation/s);
  const retried = await antigravityRemote(exec.runCli, half, exec.runInPty).cloud_deliver.run(spec);
  assert.equal(retried.ok, false);
  assert.equal(retried.notStarted, true);
  assert.notEqual(retried.permanent, true);
  assert.match(retried.detail, /does not exist/);
});

test("runInPty reports a program that is not there as not found, with the reason, on every platform", async () => {
  const r = await exec.runInPty("definitely-not-a-real-binary-ff10", ["x"], { timeoutMs: 20_000 });
  assert.equal(r.notFound, true, JSON.stringify(r));
  assert.match(r.stderr, /not found/);
});
