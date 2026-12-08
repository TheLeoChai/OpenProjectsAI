import fs from "node:fs";
import path from "node:path";

/**
 * Removal that never follows a link (review of PR #12, F1).
 *
 * `git worktree remove --force` on git 2.52.0.windows.1 empties the target of a junction inside the tree, and an agent
 * makes exactly such a junction to save disk (`mklink /J node_modules ...`). So nothing here hands a tree to git or to a
 * recursive delete before every symlink and junction in it has been removed as a link: lstat never follows one, and a
 * link is unlinked (a directory junction or symlink with rmdir), so what it points at is never touched. A hard link
 * loses only its own name.
 */

function sameOrInside(child: string, parent: string): boolean {
  const rel = path.relative(parent, child);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

function realOrNull(p: string): string | null {
  try {
    return fs.realpathSync.native(p);
  } catch {
    return null;
  }
}

const HELD = new Set(["EBUSY", "EPERM", "ENOTEMPTY", "EACCES"]);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Run `op`, retrying while Windows holds the entry for a moment (a just-killed process, a scanner). About 12 s in all. */
async function retried(op: () => void, attempts: number): Promise<void> {
  for (let i = 1; ; i++) {
    try {
      op();
      return;
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code ?? "";
      if (code === "ENOENT") return;
      if (i >= attempts || !HELD.has(code)) throw e;
      await sleep(Math.min(100 * i, 1000));
    }
  }
}

function unlinkLink(p: string): void {
  try {
    fs.unlinkSync(p);
  } catch (e) {
    // A directory junction or directory symlink on Windows: rmdir removes the link, never what it points at.
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return;
    fs.rmdirSync(p);
  }
}

/**
 * Every symlink and junction under `dir`, removed as links. Returns how many. Folders reached only through a link are
 * never entered. Used before anything (git included) deletes the tree.
 */
export async function unlinkLinksIn(dir: string, attempts = 20): Promise<number> {
  let n = 0;
  const walk = async (p: string): Promise<void> => {
    let names: string[];
    try {
      names = fs.readdirSync(p);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return;
      throw e;
    }
    for (const name of names) {
      const child = path.join(p, name);
      let st: fs.Stats;
      try {
        st = fs.lstatSync(child);
      } catch {
        continue;
      }
      if (st.isSymbolicLink()) {
        await retried(() => unlinkLink(child), attempts);
        n++;
      } else if (st.isDirectory()) {
        await walk(child);
      }
    }
  };
  const top = fs.lstatSync(dir, { throwIfNoEntry: false });
  if (!top || top.isSymbolicLink() || !top.isDirectory()) return 0;
  await walk(dir);
  return n;
}

/**
 * Remove `target` and everything under it without following links. Refuses unless `target` is strictly inside `within`
 * both as written and once the folders above it are resolved, so a junction planted higher up cannot redirect it. A
 * `target` that is itself a link is unlinked as a link.
 */
export async function removeTreeNoFollow(target: string, within: string, attempts = 20): Promise<void> {
  const abs = path.resolve(target);
  const root = path.resolve(within);
  if (abs === root || !sameOrInside(abs, root)) throw new Error(`refusing to remove ${abs}: it is not inside ${root}`);
  const realRoot = realOrNull(root);
  const realParent = realOrNull(path.dirname(abs));
  if (!realRoot || !realParent || !sameOrInside(realParent, realRoot)) {
    throw new Error(`refusing to remove ${abs}: the folder above it resolves outside ${root}`);
  }
  const remove = async (p: string): Promise<void> => {
    const st = fs.lstatSync(p, { throwIfNoEntry: false });
    if (!st) return;
    if (st.isSymbolicLink()) return retried(() => unlinkLink(p), attempts);
    if (st.isDirectory()) {
      for (const name of fs.readdirSync(p)) await remove(path.join(p, name));
      return retried(() => fs.rmdirSync(p), attempts);
    }
    // A read-only file (git's pack files) cannot be unlinked on Windows until it is writable.
    return retried(() => {
      try {
        fs.unlinkSync(p);
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "EPERM") throw e;
        fs.chmodSync(p, 0o666);
        fs.unlinkSync(p);
      }
    }, attempts);
  };
  await remove(abs);
}
