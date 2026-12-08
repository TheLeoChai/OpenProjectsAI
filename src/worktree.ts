import fs from "node:fs";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { removeTreeNoFollow, unlinkLinksIn } from "./safe-remove.js";
import { pidAlive as processAlive, processIdentity } from "./process-table.js";

const execFileP = promisify(execFile);

/** A git worktree an isolated agent works in, recorded so a resumed agent finds it again. */
export interface WorktreeInfo {
  /** The worktree root. */
  path: string;
  branch: string;
  /** Commit the branch was cut from — "no commits beyond the base" is measured against it. */
  base: string;
  /** The checkout the worktree belongs to. Branch deletion has to run there. */
  repo: string;
}

export interface WorktreeRelease {
  path: string;
  branch: string;
  /** Removed along with its branch because the agent left nothing behind. */
  removed: boolean;
  commits?: number;
  uncommitted_changes?: boolean;
  /** Commits not on any remote, when there are some. */
  unpushed_commits?: number;
  note?: string;
}

async function git(cwd: string, ...args: string[]): Promise<string> {
  const { stdout } = await execFileP("git", ["-C", cwd, ...args], { windowsHide: true });
  return stdout.trim();
}

/**
 * Agent names are free text; branch names are git refs.
 *
 * Dropping everything outside `[A-Za-z0-9._-]` is not enough on its own: a ref may not
 * contain `..`, so an agent called `review..builder` produced a branch `git worktree add`
 * refused (example-215). Consecutive dots collapse to one, which keeps the name readable, and
 * the leading/trailing trim runs again after truncation, which can expose a new trailing
 * dot or dash. The unique `-<shortId>` suffix the caller appends is what keeps two agents
 * with the same name apart, so collapsing is safe.
 */
export function branchSlug(name: string | undefined): string {
  const slug = (name ?? "agent")
    .replace(/[^A-Za-z0-9._-]+/g, "-")
    .replace(/\.{2,}/g, ".")
    .replace(/^[-.]+|[-.]+$/g, "")
    .slice(0, 40)
    .replace(/[-.]+$/g, "");
  return slug || "agent";
}

/** The short, path-safe form of an agent id used for both the worktree and the branch. */
export function shortAgentId(agentId: string): string {
  return agentId.replace(/-/g, "").slice(0, 8);
}

/** The branch an isolated agent works on. Exported so tests can check the ref git will see. */
export function worktreeBranch(name: string | undefined, shortId: string): string {
  return `agent-hub/${branchSlug(name)}-${shortId}`;
}

/**
 * Cut a worktree for one agent from the current HEAD of the repo containing `cwd`.
 * The path uses a short id, not the full agent_id, to stay clear of Windows path limits.
 * Returns the cwd the agent should run in — the same subdirectory, inside the worktree.
 */
export async function createWorktree(
  cwd: string,
  stateDir: string,
  agentId: string,
  name: string | undefined,
): Promise<{ info: WorktreeInfo; cwd: string }> {
  let repo: string;
  try {
    repo = await git(cwd, "rev-parse", "--show-toplevel");
  } catch {
    throw new Error(`isolation "worktree" needs a cwd inside a git repository, and ${cwd} is not in one`);
  }
  let base: string;
  try {
    base = await git(repo, "rev-parse", "HEAD");
  } catch {
    throw new Error(`isolation "worktree": ${repo} has no commits yet, so there is nothing to branch from`);
  }

  const shortId = shortAgentId(agentId);
  const wtPath = path.join(stateDir, "worktrees", shortId);
  const branch = worktreeBranch(name, shortId);
  fs.mkdirSync(path.dirname(wtPath), { recursive: true });
  try {
    await git(repo, "worktree", "add", "-b", branch, wtPath, base);
  } catch (e) {
    throw new Error(`isolation "worktree": git worktree add failed: ${stderrOf(e)}`);
  }
  return {
    info: { path: wtPath, branch, base, repo },
    cwd: path.join(wtPath, path.relative(realPath(repo), realPath(cwd))),
  };
}

/**
 * git reports the top level fully resolved, so `cwd` must be too before the two are
 * compared: through a symlink (macOS's /var -> /private/var temp dir) or an 8.3 short name
 * (C:\Users\RUNNER~1) the relative path would climb out of the worktree.
 */
function realPath(p: string): string {
  try {
    return fs.realpathSync.native(p);
  } catch {
    return path.resolve(p);
  }
}

/**
 * A resumed agent must land in the tree it was editing. If the directory went missing (removed by the cleanup or by
 * agent_stop, or deleted by hand), it is checked out again from its branch; a branch the cleanup deleted because it held
 * no commit of its own is made again from the recorded base (review round 2, R2-2), so a stopped agent stays resumable.
 *
 * `--force` only lets `add` reuse this one path while git still lists it as registered but missing. Nothing here runs
 * `git worktree prune`, which would drop the registration of every other missing worktree of the repo, an unmounted
 * archive drive included, with its index, HEAD and reflog (R2-1).
 */
export async function ensureWorktree(info: WorktreeInfo): Promise<void> {
  if (fs.existsSync(info.path)) return;
  // Who has what checked out now. `--force` is used only to reuse this path while git still lists it as missing, never
  // to check the branch out a second time: a tree elsewhere that has it (moved, archived, restored) is the agent's work.
  const entries = (await git(info.repo, "worktree", "list", "--porcelain")).split(/\r?\n\s*\r?\n/).map((b) => ({
    path: /^worktree (.+)$/m.exec(b)?.[1]?.trim() ?? "",
    branch: /^branch refs\/heads\/(.+)$/m.exec(b)?.[1]?.trim(),
  }));
  const same = (a: string, b: string) => path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase();
  const elsewhere = entries.find((e) => e.branch === info.branch && !same(e.path, info.path));
  if (elsewhere) {
    throw new Error(`worktree ${info.path} is gone and its branch ${info.branch} is checked out at ${elsewhere.path}; the agent's record points at the wrong place, so nothing was checked out`);
  }
  const registered = entries.some((e) => same(e.path, info.path));
  try {
    if (await refExists(info.repo, `refs/heads/${info.branch}`)) {
      await git(info.repo, "worktree", "add", ...(registered ? ["--force"] : []), info.path, info.branch);
    } else {
      await git(info.repo, "worktree", "add", ...(registered ? ["--force"] : []), "-b", info.branch, info.path, info.base);
    }
  } catch (e) {
    throw new Error(`worktree ${info.path} is gone and branch ${info.branch} could not be checked out again: ${stderrOf(e)}`);
  }
}

/** What removing a worktree would lose, read from git. */
export interface WorktreeState {
  /** Changes in tracked files, or untracked files, whatever `status.showUntrackedFiles` says (F5). */
  dirty: boolean;
  /** Commits not in the base, on any ref the agent had: its branch, HEAD, HEAD's reflog, branches it checked out (F2). */
  commits: number;
  /** Of those, commits on no remote. */
  unpushed: number;
  /** Commits on the recorded branch that the base does not have: the branch is deleted only when this is 0. */
  branchCommits: number;
  /** `git worktree lock` was used on it. */
  locked: boolean;
  /** Git repositories inside ignored folders (a clone under `vendor/`): their own commits would go with the tree (R2-3). */
  nestedRepos: string[];
}

/** git with input on stdin, for a revision list that could outgrow a command line. */
function gitStdin(cwd: string, input: string, ...args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = execFile("git", ["-C", cwd, ...args], { windowsHide: true, timeout: 60_000, maxBuffer: 16 * 1024 * 1024 }, (e, stdout, stderr) =>
      e ? reject(Object.assign(e, { stderr })) : resolve(String(stdout).trim()),
    );
    child.stdin?.end(input);
  });
}

async function refExists(cwd: string, ref: string): Promise<boolean> {
  try {
    await git(cwd, "rev-parse", "--verify", "--quiet", `${ref}^{commit}`);
    return true;
  } catch {
    return false;
  }
}

/** The worktree's admin folder in the main repo, from the `.git` file at its root. */
function adminDirOf(wt: string): string | null {
  try {
    const text = fs.readFileSync(path.join(wt, ".git"), "utf8");
    const m = /^gitdir:\s*(.+)$/m.exec(text);
    return m ? path.resolve(wt, m[1].trim()) : null;
  } catch {
    return null;
  }
}

/**
 * Everything a removal would lose. Throws when git cannot answer, and the caller keeps the tree.
 *
 * The refs: the recorded branch, HEAD, every commit HEAD's reflog in this worktree has pointed at (a commit made on a
 * detached HEAD, or on the branch before a checkout away from it), and every local branch that reflog names as checked
 * out. Removing the folder takes HEAD's reflog with it, so a commit reachable only from there would be lost.
 */
export async function inspectWorktree(info: WorktreeInfo): Promise<WorktreeState> {
  const status = await git(info.path, "status", "--porcelain", "--untracked-files=all", "--ignore-submodules=none");
  const refs = new Set<string>(["HEAD"]);
  if (await refExists(info.repo, `refs/heads/${info.branch}`)) refs.add(`refs/heads/${info.branch}`);
  let reflog = "";
  try {
    reflog = await git(info.path, "reflog", "show", "--format=%H %gs", "HEAD", "--");
  } catch {
    // A worktree with no reflog (core.logAllRefUpdates off): HEAD and the branch are all there is.
  }
  for (const line of reflog.split("\n")) {
    const [sha, ...rest] = line.trim().split(" ");
    if (/^[0-9a-f]{40,64}$/.test(sha ?? "")) refs.add(sha);
    const moved = /moving from (\S+) to (\S+)/.exec(rest.join(" "));
    for (const name of moved ? [moved[1], moved[2]] : []) {
      if (!/^[0-9a-f]{40,64}$/.test(name) && (await refExists(info.repo, `refs/heads/${name}`))) refs.add(`refs/heads/${name}`);
    }
  }
  // Only refs that still name a commit: a reflog can hold commits git has since pruned.
  const live: string[] = [];
  for (const r of refs) if (r === "HEAD" || r.startsWith("refs/") || (await refExists(info.repo, r))) live.push(r);
  // Plain `sha` and `^sha` lines only, which every git's --stdin reads the same way.
  const list = live.map((r) => `${r}\n`).join("");
  const commits = Number(await gitStdin(info.path, `${list}^${info.base}\n`, "rev-list", "--count", "--stdin"));
  let unpushed = 0;
  if (commits > 0) {
    const remotes = (await git(info.repo, "for-each-ref", "--format=%(objectname)", "refs/remotes")).split("\n").filter(Boolean);
    unpushed = Number(await gitStdin(info.path, `${list}^${info.base}\n${remotes.map((r) => `^${r}\n`).join("")}`, "rev-list", "--count", "--stdin"));
  }
  const branchCommits = refs.has(`refs/heads/${info.branch}`)
    ? Number(await git(info.repo, "rev-list", "--count", `refs/heads/${info.branch}`, "--not", info.base))
    : 0;
  const admin = adminDirOf(info.path);
  const locked = admin ? fs.existsSync(path.join(admin, "locked")) : false;
  const nestedRepos = await nestedReposIn(info.path);
  return { dirty: status.length > 0, commits, unpushed, branchCommits, locked, nestedRepos };
}

/**
 * Nested git repositories inside the tree's ignored folders. An untracked one already shows in `git status`; one in an
 * ignored folder does not, and its own commits would be deleted with the tree. Found by walking the ignored folders git
 * lists, with lstat, never through a link.
 */
async function nestedReposIn(wt: string): Promise<string[]> {
  const listed = await git(wt, "ls-files", "-z", "--others", "--ignored", "--exclude-standard", "--directory");
  const found: string[] = [];
  const walk = (dir: string) => {
    if (found.length >= 5) return;
    let names: string[];
    try {
      names = fs.readdirSync(dir);
    } catch {
      return;
    }
    if (names.includes(".git")) {
      found.push(path.relative(wt, dir) || ".");
      return;
    }
    for (const n of names) {
      const p = path.join(dir, n);
      const st = fs.lstatSync(p, { throwIfNoEntry: false });
      if (st?.isDirectory() && !st.isSymbolicLink()) walk(p);
    }
  };
  for (const entry of listed.split("\0").filter(Boolean)) {
    const p = path.join(wt, entry);
    const st = fs.lstatSync(p, { throwIfNoEntry: false });
    if (st?.isDirectory() && !st.isSymbolicLink()) walk(p);
    if (found.length >= 5) break;
  }
  return found;
}

/**
 * Remove an agent's worktree and branch if it left nothing behind; otherwise keep both and
 * say where they are, so the orchestrator can review or merge the work. With `allowPushed`
 * (the daemon's cleanup) a clean tree whose commits are all on a remote goes too, its branch kept.
 */
export async function releaseWorktree(info: WorktreeInfo, opts: { allowPushed?: boolean } = {}): Promise<WorktreeRelease> {
  const kept = { path: info.path, branch: info.branch, removed: false };
  if (!fs.existsSync(info.path)) {
    return { ...kept, note: "worktree directory no longer exists; branch left as it was" };
  }
  let state: WorktreeState;
  try {
    state = await inspectWorktree(info);
  } catch (e) {
    return { ...kept, note: `could not inspect the worktree, so it was kept: ${stderrOf(e)}` };
  }
  const { commits, dirty, unpushed } = state;
  if (state.locked) return { ...kept, commits, uncommitted_changes: dirty, note: "the worktree is locked (git worktree lock), so it was kept" };
  if (state.nestedRepos.length) {
    return { ...kept, commits, uncommitted_changes: true, note: `it holds a git repository in an ignored folder (${state.nestedRepos.join(", ")}), so it was kept` };
  }
  if (dirty || unpushed > 0 || (commits > 0 && !opts.allowPushed)) {
    return { ...kept, commits, uncommitted_changes: dirty, ...(unpushed ? { unpushed_commits: unpushed } : {}) };
  }

  try {
    await removeWorktreeDir(info);
  } catch (e) {
    return { ...kept, commits, uncommitted_changes: dirty, note: `cleanup failed: ${stderrOf(e)}` };
  }
  // Never a branch that holds a commit the base lacks; pushed or not, it stays as a pointer to the work.
  if (state.branchCommits === 0) {
    try {
      if (await refExists(info.repo, `refs/heads/${info.branch}`)) await git(info.repo, "branch", "-D", info.branch);
    } catch (e) {
      return { path: info.path, branch: info.branch, removed: true, note: `folder removed; branch kept: ${stderrOf(e)}` };
    }
    return { path: info.path, branch: info.branch, removed: true };
  }
  return { path: info.path, branch: info.branch, removed: true, commits, note: "folder removed; the branch keeps its commits" };
}

/**
 * Delete a worktree's folder and unregister it, never following a link (review F1): every symlink and junction in the
 * tree, ignored folders included, is unlinked as a link first, then the tree is removed entry by entry with lstat, and
 * git only prunes the registration of a folder that is already gone. git itself never deletes the tree, because
 * `git worktree remove --force` follows a junction and empties its target. Files Windows still holds for a moment (the
 * agent's adapter was killed just before) are retried for about 12 s without blocking the event loop.
 */
export async function removeWorktreeDir(info: WorktreeInfo): Promise<void> {
  // Read before the folder goes: its `.git` file names its own admin folder.
  const admin = adminDirOf(info.path);
  // About 35 s of retries in all: the stopped adapter ran with its cwd in the tree, and Windows holds the folder until
  // that process is fully gone, which under load was seen to take well over ten seconds.
  await unlinkLinksIn(info.path, 30);
  await removeTreeNoFollow(info.path, path.dirname(info.path), 30);
  await dropRegistration(info, admin);
}

/**
 * Remove this worktree's own registration (`$GIT_DIR/worktrees/<id>`) and nothing else (review round 2, R2-1).
 * `git worktree prune` is never run: it drops every missing worktree of the repo, including one on an unmounted drive
 * and the person's own, with their index, HEAD and reflog. The admin folder is removed only when it sits directly in the
 * repo's `worktrees` folder, its `gitdir` file names this tree, and it is not locked. Otherwise it stays, and git lists
 * the tree as prunable, which loses nothing.
 */
async function dropRegistration(info: WorktreeInfo, admin: string | null): Promise<void> {
  if (!admin || !fs.existsSync(admin)) return;
  let common: string;
  try {
    common = path.resolve(info.repo, await git(info.repo, "rev-parse", "--git-common-dir"));
  } catch {
    return;
  }
  const root = path.join(common, "worktrees");
  if (path.resolve(path.dirname(admin)).toLowerCase() !== path.resolve(root).toLowerCase()) return;
  if (fs.existsSync(path.join(admin, "locked"))) return;
  let named: string;
  try {
    named = fs.readFileSync(path.join(admin, "gitdir"), "utf8").trim();
  } catch {
    return;
  }
  if (path.resolve(admin, named).toLowerCase() !== path.resolve(info.path, ".git").toLowerCase()) return;
  await removeTreeNoFollow(admin, root);
}

/**
 * Who may work in a worktree right now (review F6): a hub running an agent in it, or a cleanup pass about to remove it.
 * A file beside the tree (`<path>.lock`, never inside it, where it would be an untracked change), created exclusively.
 * A lock whose process is gone is stale and taken over.
 */
export interface WorktreeLockHolder {
  pid: number;
  /** The holder's start time (src/process-table.ts): a pid reused after a crash does not match it (R2-4). */
  identity?: string | null;
  kind: "hub" | "cleanup";
  at: string;
  nonce: string;
}

function lockFile(info: Pick<WorktreeInfo, "path">): string {
  return `${path.resolve(info.path)}.lock`;
}

let myIdentity: Promise<string | null> | null = null;
function ownIdentity(): Promise<string | null> {
  return (myIdentity ??= processIdentity(process.pid).catch(() => null));
}

/**
 * Whether the holder is gone: its pid is not running, or a process with that pid runs but started at another time (the
 * pid was reused after the holder died). A start time that cannot be read counts as the same process.
 */
async function holderGone(h: WorktreeLockHolder): Promise<boolean> {
  if (!processAlive(h.pid)) return true;
  if (h.pid === process.pid || !h.identity) return false;
  const now = await processIdentity(h.pid).catch(() => null);
  return now !== null && now !== h.identity;
}

export function readWorktreeLock(info: Pick<WorktreeInfo, "path">): WorktreeLockHolder | null {
  try {
    const h = JSON.parse(fs.readFileSync(lockFile(info), "utf8")) as WorktreeLockHolder;
    return typeof h?.pid === "number" ? h : null;
  } catch {
    return null;
  }
}

let lockSeq = 0;

/**
 * Take the lock, or answer who holds it. A holder whose pid is gone, or a file nobody can read that is older than a
 * minute, is stale: it is renamed aside to a name of this process's own and removed, and the take is tried again.
 */
export async function tryWorktreeLock(info: Pick<WorktreeInfo, "path">, kind: "hub" | "cleanup"): Promise<{ release: () => void } | { heldBy: WorktreeLockHolder | null }> {
  const file = lockFile(info);
  const me: WorktreeLockHolder = { pid: process.pid, identity: await ownIdentity(), kind, at: new Date().toISOString(), nonce: `${process.pid}-${Date.now()}-${++lockSeq}` };
  for (let tries = 0; tries < 3; tries++) {
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, JSON.stringify(me), { flag: "wx" });
      return {
        release: () => {
          try {
            if (readWorktreeLock(info)?.nonce === me.nonce) fs.rmSync(file, { force: true });
          } catch {
            // Gone already.
          }
        },
      };
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") return { heldBy: null };
    }
    const holder = readWorktreeLock(info);
    let age = 0;
    try {
      age = Date.now() - fs.statSync(file).mtimeMs;
    } catch {
      continue; // Released in between.
    }
    const stale = holder ? await holderGone(holder) : age > 60_000;
    if (!stale) return { heldBy: holder };
    const aside = `${file}.stale-${me.nonce}`;
    try {
      fs.renameSync(file, aside);
      fs.rmSync(aside, { force: true });
    } catch {
      // Another process took it over first.
    }
  }
  return { heldBy: readWorktreeLock(info) };
}

/**
 * The hub's side: hold the lock while an agent runs in the tree. A cleanup pass holding it is waited for (it is about
 * to remove the tree, or has decided not to); after that the caller checks the tree again. Another live hub's lock is
 * taken over, since the agent is being started here now.
 */
export async function holdWorktree(info: Pick<WorktreeInfo, "path">, waitMs = 120_000): Promise<() => void> {
  const deadline = Date.now() + waitMs;
  for (;;) {
    const got = await tryWorktreeLock(info, "hub");
    if ("release" in got) return got.release;
    const holder = got.heldBy;
    if (holder?.kind === "hub" || holder === null) {
      const me: WorktreeLockHolder = { pid: process.pid, identity: await ownIdentity(), kind: "hub", at: new Date().toISOString(), nonce: `${process.pid}-${Date.now()}-${++lockSeq}` };
      fs.writeFileSync(lockFile(info), JSON.stringify(me));
      return () => {
        try {
          if (readWorktreeLock(info)?.nonce === me.nonce) fs.rmSync(lockFile(info), { force: true });
        } catch {
          // Gone already.
        }
      };
    }
    if (Date.now() > deadline) throw new Error(`worktree ${info.path} is being cleaned up by process ${holder.pid}; try again`);
    await new Promise((r) => setTimeout(r, 200));
  }
}

function stderrOf(e: unknown): string {
  const err = e as { stderr?: string; message?: string };
  return (err?.stderr || err?.message || String(e)).trim();
}
