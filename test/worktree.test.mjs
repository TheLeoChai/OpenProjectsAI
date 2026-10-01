import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { AgentRegistry } from "../dist/registry.js";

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

/** A scratch repo with one commit, plus a temp dir for hub state. */
function setup(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-hub-worktree-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const repo = path.join(dir, "repo");
  fs.mkdirSync(path.join(repo, "pkg"), { recursive: true });
  git(repo, "init", "-q");
  git(repo, "config", "user.email", "test@example.com");
  git(repo, "config", "user.name", "test");
  fs.writeFileSync(path.join(repo, "pkg", "a.txt"), "original\n");
  git(repo, "add", ".");
  git(repo, "commit", "-qm", "init");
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

  // A worktree directory that vanished is checked out again from its branch.
  git(repo, "worktree", "remove", "--force", worktree.path);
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
