import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { AgentRegistry } from "../dist/registry.js";
import { shortAgentId, worktreeBranch } from "../dist/worktree.js";
import { removeDir } from "./fixtures/hub-client.mjs";

const fixture = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures", "fake-acp-agent.mjs");

function hubConfig(dir) {
  return {
    providers: {
      fake: { command: process.execPath, args: [fixture], env: { FAKE_ACP_STATE: path.join(dir, "fake-provider.json") } },
    },
    defaultProvider: "fake",
    permissionMode: "auto",
    stateDir: path.join(dir, "runs"),
    maxEvents: 1000,
    eventsPort: 0,
    updateCheck: false,
    autoUpdate: false,
    hubDepth: 0,
    maxNestingDepth: 1,
  };
}

const git = (cwd, ...args) => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" }).trim();

/**
 * A scratch repo with one commit, plus a temp dir for hub state. Line endings are pinned in
 * the repo itself, so the developer's global core.autocrlf (true by default in Git for
 * Windows) cannot change what a checkout contains.
 */
function setup(t, { autocrlf = "false", files = { "pkg/a.txt": "original\n" } } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-hub-worktree-"));
  t.after(() => removeDir(dir));
  const repo = path.join(dir, "repo");
  fs.mkdirSync(path.join(repo, "pkg"), { recursive: true });
  git(repo, "init", "-q");
  git(repo, "config", "user.email", "test@example.com");
  git(repo, "config", "user.name", "test");
  git(repo, "config", "core.autocrlf", "false");
  git(repo, "config", "core.eol", "lf");
  for (const [file, text] of Object.entries(files)) fs.writeFileSync(path.join(repo, file), text);
  git(repo, "add", ".");
  git(repo, "commit", "-qm", "init");
  git(repo, "config", "core.autocrlf", autocrlf);
  return { dir, repo };
}

const branches = (repo) => git(repo, "branch", "--format=%(refname:short)").split("\n").filter(Boolean);

test("isolated agents get separate worktrees and branches, and never see each other's edits", async (t) => {
  const { dir, repo } = setup(t);
  const registry = new AgentRegistry(hubConfig(dir));
  const a = await registry.spawn({ name: "builder a", cwd: path.join(repo, "pkg"), isolation: "worktree" });
  const b = await registry.spawn({ name: "builder-b", cwd: repo, isolation: "worktree" });

  assert.ok(a.worktree && b.worktree);
  assert.notEqual(a.worktree.path, b.worktree.path);
  assert.notEqual(a.worktree.branch, b.worktree.branch);
  assert.match(a.worktree.branch, /^agent-hub\/builder-a-[0-9a-f]{8}$/, "names are sanitised into refs");
  assert.ok(a.worktree.path.startsWith(path.join(dir, "runs", "worktrees")));
  assert.equal(a.cwd, path.join(a.worktree.path, "pkg"), "a subdirectory cwd maps into the worktree");
  assert.equal(b.cwd, b.worktree.path);

  fs.writeFileSync(path.join(a.cwd, "a.txt"), "edited by a\n");
  assert.equal(fs.readFileSync(path.join(b.cwd, "pkg", "a.txt"), "utf8"), "original\n");
  assert.equal(fs.readFileSync(path.join(repo, "pkg", "a.txt"), "utf8"), "original\n");

  const calls = JSON.parse(fs.readFileSync(path.join(dir, "fake-provider.json"), "utf8")).calls;
  assert.deepEqual(
    calls.filter((c) => c.method === "session/new").map((c) => c.cwd),
    [a.cwd, b.cwd],
    "the adapter is started in the worktree",
  );
  await registry.shutdown();
});

test("agent_stop removes an untouched worktree and branch, and keeps one with work in it", async (t) => {
  const { dir, repo } = setup(t);
  const registry = new AgentRegistry(hubConfig(dir));
  const idle = await registry.spawn({ name: "idle", cwd: repo, isolation: "worktree" });
  const dirty = await registry.spawn({ name: "dirty", cwd: repo, isolation: "worktree" });
  const committed = await registry.spawn({ name: "committed", cwd: repo, isolation: "worktree" });

  fs.writeFileSync(path.join(dirty.cwd, "new.txt"), "untracked\n");
  fs.writeFileSync(path.join(committed.cwd, "pkg", "a.txt"), "changed\n");
  git(committed.cwd, "commit", "-qam", "work");

  const gone = await registry.remove(idle.id);
  assert.deepEqual(gone.worktree, { path: idle.worktree.path, branch: idle.worktree.branch, removed: true });
  assert.ok(!fs.existsSync(idle.worktree.path));
  assert.ok(!branches(repo).includes(idle.worktree.branch), "an empty branch is deleted too");

  const keptDirty = await registry.remove(dirty.id);
  assert.equal(keptDirty.worktree.removed, false);
  assert.equal(keptDirty.worktree.uncommitted_changes, true);
  assert.ok(fs.existsSync(dirty.worktree.path));

  const keptCommitted = await registry.remove(committed.id);
  assert.equal(keptCommitted.worktree.removed, false);
  assert.equal(keptCommitted.worktree.commits, 1);
  assert.ok(branches(repo).includes(committed.worktree.branch));
});

// Audit round 9 T3: on Windows a worktree folder is often still held for a moment after its agent is stopped (the
// killed adapter's cwd, a scanner on a new file). `git worktree remove` failed with "Permission denied" once and the hub
// gave up, keeping an untouched worktree with "cleanup failed". A process whose cwd is in the worktree holds it here for
// 1.5 s, which is how Windows refuses the delete; elsewhere a cwd does not hold a folder and the test passes trivially.
test("agent_stop removes an untouched worktree that Windows still holds for a moment", async (t) => {
  const { dir, repo } = setup(t);
  const registry = new AgentRegistry(hubConfig(dir));
  t.after(() => registry.shutdown());
  const run = await registry.spawn({ name: "held", cwd: repo, isolation: "worktree" });
  const ready = path.join(dir, "holder-ready");
  const { spawn } = await import("node:child_process");
  const holder = spawn(process.execPath, ["-e", `require("fs").writeFileSync(${JSON.stringify(ready)}, "1"); setTimeout(() => {}, 1500)`], {
    cwd: path.join(run.cwd, "pkg"),
    stdio: "ignore",
    windowsHide: true,
  });
  const exited = new Promise((r) => holder.once("exit", r));
  t.after(() => holder.kill());
  for (const end = Date.now() + 15_000; !fs.existsSync(ready); ) {
    assert.ok(Date.now() < end, "the holder never started");
    await new Promise((r) => setTimeout(r, 20));
  }

  const gone = await registry.remove(run.id);
  assert.deepEqual(gone.worktree, { path: run.worktree.path, branch: run.worktree.branch, removed: true });
  assert.ok(!fs.existsSync(run.worktree.path));
  assert.ok(!branches(repo).includes(run.worktree.branch), "its branch is deleted too");
  assert.equal(git(repo, "worktree", "list", "--porcelain").includes(path.basename(run.worktree.path)), false, "and git no longer lists it");
  await exited;
});

test("a cwd reached through a symlink or junction still maps into the worktree", async (t) => {
  const { dir, repo } = setup(t);
  const link = path.join(dir, "link");
  fs.symlinkSync(repo, link, "junction"); // a junction needs no privilege on Windows
  const registry = new AgentRegistry(hubConfig(dir));
  try {
    const run = await registry.spawn({ name: "linked", cwd: path.join(link, "pkg"), isolation: "worktree" });
    assert.equal(run.cwd, path.join(run.worktree.path, "pkg"));
    assert.ok(fs.existsSync(path.join(run.cwd, "a.txt")));
  } finally {
    await registry.shutdown();
  }
});

for (const autocrlf of ["true", "input"]) {
  test(`an untouched worktree is clean, and removed on agent_stop, under core.autocrlf=${autocrlf}`, async (t) => {
    // LF and CRLF blobs both: a checkout converts the first (autocrlf=true) and must not
    // flag the second (committed before the setting) as modified either.
    const { dir, repo } = setup(t, {
      autocrlf,
      files: { "pkg/a.txt": "original\n", "pkg/crlf.txt": "one\r\ntwo\r\n", "pkg/mixed.txt": "a\nb\r\n" },
    });
    const registry = new AgentRegistry(hubConfig(dir));
    t.after(() => registry.shutdown());
    const run = await registry.spawn({ name: "idle", cwd: repo, isolation: "worktree" });
    if (autocrlf === "true") {
      assert.equal(fs.readFileSync(path.join(run.cwd, "pkg", "a.txt"), "utf8"), "original\r\n", "the checkout was converted");
    }
    assert.equal(git(run.cwd, "status", "--porcelain"), "");

    const gone = await registry.remove(run.id);
    assert.deepEqual(gone.worktree, { path: run.worktree.path, branch: run.worktree.branch, removed: true });
    assert.ok(!fs.existsSync(run.worktree.path));
  });
}

test("a resumed isolated agent is reattached in the same worktree", async (t) => {
  const { dir, repo } = setup(t);
  const first = new AgentRegistry(hubConfig(dir));
  const run = await first.spawn({ name: "iso", cwd: repo, isolation: "worktree" });
  const { worktree, cwd } = run;
  await first.shutdown(); // a hub restart leaves the worktree alone
  assert.ok(fs.existsSync(worktree.path));

  const second = new AgentRegistry(hubConfig(dir));
  assert.deepEqual(second.resumable()[0].worktree, worktree);
  const resumed = await second.resolve("iso");
  assert.equal(resumed.cwd, cwd);
  assert.deepEqual(resumed.worktree, worktree);
  const calls = JSON.parse(fs.readFileSync(path.join(dir, "fake-provider.json"), "utf8")).calls;
  assert.equal(calls.at(-1).method, "session/resume");
  assert.equal(calls.at(-1).cwd, cwd);
  await second.shutdown();

  // A worktree directory that vanished is checked out again from its branch. The adapter was just killed, so on Windows
  // the folder can still be held for a moment and git stops with "Permission denied" after unregistering it (audit round
  // 9 T3); the rest of the folder then goes with retries, which is all "vanished" needs. shutdown() waits only 500 ms for
  // taskkill, and under CPU load the adapter held the folder for more than 5 s, so the retries run up to about 21 s.
  try {
    git(repo, "worktree", "remove", "--force", worktree.path);
  } catch {
    await fs.promises.rm(worktree.path, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  }
  assert.ok(!fs.existsSync(worktree.path));
  const third = new AgentRegistry(hubConfig(dir));
  const again = await third.resolve("iso");
  assert.equal(again.cwd, cwd);
  assert.ok(fs.existsSync(path.join(cwd, "pkg", "a.txt")));
  assert.equal(git(cwd, "rev-parse", "--abbrev-ref", "HEAD"), worktree.branch);
  await third.shutdown();
});

test("isolation outside a git repo fails with a clear error; no isolation means no worktree", async (t) => {
  const { dir } = setup(t);
  const plain = path.join(dir, "not-a-repo");
  fs.mkdirSync(plain);
  const registry = new AgentRegistry(hubConfig(dir));
  await assert.rejects(
    registry.spawn({ cwd: plain, isolation: "worktree" }),
    /needs a cwd inside a git repository, and .*not-a-repo is not in one/,
  );
  const normal = await registry.spawn({ cwd: plain });
  assert.equal(normal.worktree, undefined);
  assert.equal(normal.cwd, plain);
  assert.deepEqual(await registry.remove(normal.id), {});
  assert.ok(!fs.existsSync(path.join(dir, "runs", "worktrees")));
});

/**
 * example-215: agent names are free text, branch names are git refs. `git check-ref-format` is
 * the authority on the difference, so every generated ref is put to it rather than to a
 * regular expression of our own.
 */
const refOk = (ref) => {
  try {
    execFileSync("git", ["check-ref-format", `refs/heads/${ref}`], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
};

test("branch names stay valid git refs for any agent name", () => {
  const names = [
    "review..builder",
    "a...b",
    "..leading",
    "trailing..",
    "...",
    "..",
    ".",
    "-",
    "!@#$%^&*()",
    "",
    undefined,
    "normal name",
    "UPPER.lower_mix-99",
    "a.lock",
    "name/with/slashes",
    "dots.everywhere...and..more",
    "x".repeat(200),
    `${"y".repeat(39)}..z`,
    `${"z".repeat(39)}.`,
    "日本語の名前",
    "emoji 🙂 name",
    "@{weird}",
    "back\slash",
    "tab\there",
  ];
  for (const name of names) {
    const ref = worktreeBranch(name, "abcd1234");
    assert.ok(refOk(ref), `git rejects refs/heads/${ref} (from name ${JSON.stringify(name)})`);
    assert.ok(ref.endsWith("-abcd1234"), `${ref} lost its agent-id suffix`);
    assert.ok(ref.startsWith("agent-hub/"), `${ref} is not under the agent-hub/ namespace`);
  }
});

test("a readable slug survives sanitising, and two agents of the same name stay apart", () => {
  assert.equal(worktreeBranch("review..builder", "abcd1234"), "agent-hub/review.builder-abcd1234");
  assert.equal(worktreeBranch("builder a", "abcd1234"), "agent-hub/builder-a-abcd1234");
  assert.equal(worktreeBranch("!!!", "abcd1234"), "agent-hub/agent-abcd1234");
  assert.notEqual(worktreeBranch("same", "aaaaaaaa"), worktreeBranch("same", "bbbbbbbb"));
});

test("an agent name with consecutive dots gets a worktree instead of a git error", async (t) => {
  const { dir, repo } = setup(t);
  const registry = new AgentRegistry(hubConfig(dir));
  const agent = await registry.spawn({ name: "review..builder", cwd: repo, isolation: "worktree" });
  assert.equal(agent.worktree.branch, `agent-hub/review.builder-${shortAgentId(agent.id)}`);
  assert.ok(branches(repo).includes(agent.worktree.branch));
  assert.equal(git(agent.worktree.path, "rev-parse", "--abbrev-ref", "HEAD"), agent.worktree.branch);
  await registry.shutdown();
});

// Audit round 10 F3: a tracked file held open without delete sharing (how a scanner or the indexer holds a new file)
// makes git 2.52.0.windows.1 stop with "error: failed to delete '…': Invalid argument" after it has unregistered the
// worktree. That was not counted as held, so the folder and branch were left for good. A Windows PowerShell process
// holds pkg/a.txt (FileShare.ReadWrite, no Delete) for 2 s here; elsewhere nothing holds a file and the test passes trivially.
test("agent_stop removes an untouched worktree whose tracked file another process holds open for a moment", { skip: process.platform !== "win32" && "Windows sharing modes only" }, async (t) => {
  const { dir, repo } = setup(t);
  const registry = new AgentRegistry(hubConfig(dir));
  t.after(() => registry.shutdown());
  const run = await registry.spawn({ name: "heldfile", cwd: repo, isolation: "worktree" });
  const ready = path.join(dir, "file-holder-ready");
  const file = path.join(run.worktree.path, "pkg", "a.txt");
  const { spawn } = await import("node:child_process");
  const ps = `$f = [IO.File]::Open('${file.replaceAll("'", "''")}', 'Open', 'Read', 'ReadWrite'); Set-Content -LiteralPath '${ready.replaceAll("'", "''")}' 1; Start-Sleep -Milliseconds 2000; $f.Close()`;
  const holder = spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", ps], { stdio: "ignore", windowsHide: true });
  const exited = new Promise((r) => holder.once("exit", r));
  t.after(() => holder.kill());
  for (const end = Date.now() + 20_000; !fs.existsSync(ready); ) {
    assert.ok(Date.now() < end, "the holder never started");
    await new Promise((r) => setTimeout(r, 20));
  }

  const gone = await registry.remove(run.id);
  assert.deepEqual(gone.worktree, { path: run.worktree.path, branch: run.worktree.branch, removed: true });
  assert.ok(!fs.existsSync(run.worktree.path));
  assert.ok(!branches(repo).includes(run.worktree.branch), "its branch is deleted too");
  await exited;
});
