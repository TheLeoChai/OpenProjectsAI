// Release 2, U2: projectId(cwd) and memoryDir(cwd). Real git repos and worktrees under the temp folder only.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { normalizeRemote, projectId } from "../dist/project-id.js";
import { memoryDir } from "../dist/memory/dir.js";
import { removeDir } from "./fixtures/hub-client.mjs";

function tmp(t, prefix) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  t.after(() => removeDir(dir));
  return dir;
}
const git = (cwd, ...args) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", ...args], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
function repo(t, remote) {
  const dir = path.join(tmp(t, "pid-repo-"), "main");
  fs.mkdirSync(dir);
  git(dir, "init", "-q", "-b", "main");
  if (remote) git(dir, "remote", "add", "origin", remote);
  git(dir, "commit", "-q", "--allow-empty", "-m", "init");
  return dir;
}

const SAME = [
  "https://github.com/Example-Org/Some-Repo.git",
  "https://github.com/example-org/some-repo",
  "https://github.com/example-org/some-repo/",
  "https://github.com/example-org/some-repo.git/",
  "HTTPS://GitHub.com/Example-Org/Some-Repo.GIT",
  "https://user@github.com/example-org/some-repo.git",
  "https://user:pw@github.com/example-org/some-repo.git",
  "https://github.com:443/example-org/some-repo.git",
  "http://github.com/example-org/some-repo.git",
  "git@github.com:example-org/some-repo.git",
  "git@github.com:example-org/some-repo",
  "git@GitHub.com:Example-Org/Some-Repo.git",
  "ssh://git@github.com/example-org/some-repo.git",
  "ssh://git@github.com:22/example-org/some-repo.git",
  "ssh://github.com/example-org/some-repo",
  "git://github.com/example-org/some-repo.git",
  "git+ssh://git@github.com/example-org/some-repo.git",
  "  https://github.com/example-org/some-repo.git  ",
  "github.com:example-org/some-repo.git",
  "ssh://git@github.com:/example-org/some-repo.git",
];

test("normalizeRemote: twenty spellings of one remote give one key, with no credentials in it", () => {
  assert.equal(SAME.length, 20);
  const keys = new Set(SAME.map((u) => normalizeRemote(u)));
  assert.deepEqual([...keys], ["github.com/example-org/some-repo"]);
  for (const k of keys) assert.doesNotMatch(k, /pw|user/);
});

test("normalizeRemote: different repos and hosts stay different, an empty remote is none", () => {
  const a = normalizeRemote("https://github.com/example-org/one.git");
  assert.notEqual(a, normalizeRemote("https://github.com/example-org/two.git"));
  assert.notEqual(a, normalizeRemote("https://gitlab.com/example-org/one.git"));
  assert.notEqual(a, normalizeRemote("https://github.com/other-org/one.git"));
  assert.equal(normalizeRemote(""), null);
  assert.equal(normalizeRemote("   "), null);
});

test("two worktrees of one repo share one id and one memory directory; unrelated repos differ", (t) => {
  const main = repo(t, "git@github.com:example-org/some-repo.git");
  const wt = path.join(path.dirname(main), "wt");
  git(main, "worktree", "add", "-q", "-b", "side", wt);
  const a = projectId(main);
  const b = projectId(wt);
  assert.equal(a.id, b.id);
  assert.match(a.id, /^[0-9a-f]{16}$/);
  assert.equal(a.remote, "github.com/example-org/some-repo");
  assert.notEqual(a.root, b.root, "each worktree has its own root");
  const state = tmp(t, "pid-state-");
  assert.equal(memoryDir(main, state), memoryDir(wt, state));
  assert.equal(memoryDir(main, state), path.join(main, ".git", "agent-hub", "memory"));
  // A sub-folder of a worktree is the same project too.
  fs.mkdirSync(path.join(wt, "src", "deep"), { recursive: true });
  assert.equal(projectId(path.join(wt, "src", "deep")).id, a.id);
  assert.equal(memoryDir(path.join(wt, "src", "deep"), state), memoryDir(main, state));

  const other = repo(t, "git@github.com:example-org/other-repo.git");
  assert.notEqual(projectId(other).id, a.id);
  assert.notEqual(memoryDir(other, state), memoryDir(main, state));
});

test("a clone with the same remote under another path gets the same id", (t) => {
  const one = repo(t, "https://github.com/example-org/some-repo.git");
  const two = repo(t, "git@github.com:Example-Org/Some-Repo");
  assert.equal(projectId(one).id, projectId(two).id);
});

test("no remote: the id is a hash of the repo's path, worktrees still share it", (t) => {
  const main = repo(t);
  const wt = path.join(path.dirname(main), "wt2");
  git(main, "worktree", "add", "-q", "-b", "side2", wt);
  const a = projectId(main);
  assert.equal(a.remote, undefined);
  assert.equal(projectId(wt).id, a.id);
  assert.notEqual(projectId(repo(t)).id, a.id, "two remote-less repos at different paths differ");
  assert.equal(projectId(main).id, a.id, "stable across calls");
});

test("not a git repo: memoryDir is under the hub state dir by project id; the id comes from the path", (t) => {
  const state = tmp(t, "pid-state-");
  const plain = tmp(t, "pid-plain-");
  const p = projectId(plain);
  assert.match(p.id, /^[0-9a-f]{16}$/);
  assert.equal(p.root, plain);
  assert.equal(memoryDir(plain, state), path.join(state, "projects", p.id, "memory"));
  const sub = path.join(plain, "a");
  fs.mkdirSync(sub);
  assert.notEqual(projectId(sub).id, p.id, "without git, the folder is the project");
});

test("memoryDir reads and writes nothing", (t) => {
  const state = tmp(t, "pid-state-");
  const plain = tmp(t, "pid-plain-");
  memoryDir(plain, state);
  assert.deepEqual(fs.readdirSync(state), []);
});
