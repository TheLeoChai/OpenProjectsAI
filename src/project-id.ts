import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { findProjectRoot } from "./project-context.js";

export interface ProjectId {
  /** 16 hex characters. The same for every worktree of one repo. */
  id: string;
  /** The project folder for this cwd: the folder findProjectRoot gives, else the git working tree, else the cwd itself. */
  root: string;
  /** The normalised remote (`host/owner/repo`), when the repo has one. Never carries a user name, password or port. */
  remote?: string;
  /** The git common directory, when cwd is inside a repo. Every worktree of one repo has the same one. */
  gitCommonDir?: string;
}

/**
 * `host/owner/repo`, lower case, with the scheme, user info, port, trailing slashes and `.git` taken off, for the
 * spellings git accepts: https, http, ssh, git, git+ssh and scp-like (`git@host:owner/repo`). Null for an empty string.
 */
export function normalizeRemote(url: string): string | null {
  let s = url.trim();
  if (!s) return null;
  s = s.replace(/^[a-z][a-z0-9+.-]*:\/\//i, "");
  s = s.replace(/^[^/@:]*(?::[^/@]*)?@/, "");
  // `host:port/path` and `host:/path` and scp-like `host:path` all become `host/path`.
  s = s.replace(/^([^/:]+):(?:\d{1,5}(?=\/))?\/?/, "$1/");
  s = s.replace(/\/+$/, "").replace(/\.git$/i, "").replace(/\/+$/, "").replace(/\/{2,}/g, "/");
  return s ? s.toLowerCase() : null;
}

const sha16 = (s: string) => crypto.createHash("sha256").update(s).digest("hex").slice(0, 16);

/** A path as a stable key: real path, forward slashes, lower case on Windows where the disk ignores case. */
function pathKey(p: string): string {
  let real = path.resolve(p);
  try {
    real = fs.realpathSync(real);
  } catch {
    /* a path that is gone keeps its resolved form */
  }
  const slashed = real.replace(/\\/g, "/");
  return process.platform === "win32" ? slashed.toLowerCase() : slashed;
}

/** The nearest `.git` at or above `cwd`, as the folder holding it, and where its common directory is. */
function findGit(cwd: string): { top: string; commonDir: string } | null {
  let dir = path.resolve(cwd);
  for (let i = 0; i < 64; i++) {
    const dot = path.join(dir, ".git");
    try {
      const st = fs.statSync(dot);
      if (st.isDirectory()) return { top: dir, commonDir: dot };
      if (st.isFile()) {
        const m = /^gitdir:\s*(.+?)\s*$/m.exec(fs.readFileSync(dot, "utf8"));
        if (m) {
          const gitDir = path.resolve(dir, m[1]);
          let common = gitDir;
          try {
            const c = fs.readFileSync(path.join(gitDir, "commondir"), "utf8").trim();
            if (c) common = path.resolve(gitDir, c);
          } catch {
            /* no commondir: a plain gitdir, a submodule's for one */
          }
          return { top: dir, commonDir: common };
        }
      }
    } catch {
      /* not here */
    }
    const up = path.dirname(dir);
    if (up === dir) return null;
    dir = up;
  }
  return null;
}

/** The URL of `origin`, else of the first remote that has one, read from the repo's config file. */
function remoteUrl(commonDir: string): string | null {
  let text: string;
  try {
    text = fs.readFileSync(path.join(commonDir, "config"), "utf8");
  } catch {
    return null;
  }
  const urls = new Map<string, string>();
  let section: string | null = null;
  for (const line of text.split(/\r?\n/)) {
    const head = /^\s*\[(.+?)\]\s*$/.exec(line);
    if (head) {
      const r = /^remote\s+"(.*)"$/i.exec(head[1]);
      section = r ? r[1] : null;
      continue;
    }
    const kv = /^\s*url\s*=\s*(.+?)\s*$/i.exec(line);
    if (section !== null && kv && !urls.has(section)) urls.set(section, kv[1]);
  }
  return urls.get("origin") ?? [...urls.values()][0] ?? null;
}

/**
 * The project of `cwd`. Worktrees of one repo share an id: it comes from the normalised remote, else from the path of the
 * repo's git common directory. Outside git it comes from the project folder's path. Reads files only; runs no process.
 */
export function projectId(cwd: string): ProjectId {
  const git = findGit(cwd);
  const root = findProjectRoot(cwd)?.root ?? git?.top ?? path.resolve(cwd);
  if (!git) return { id: sha16(`path:${pathKey(root)}`), root };
  const remote = normalizeRemote(remoteUrl(git.commonDir) ?? "");
  return {
    id: remote ? sha16(`remote:${remote}`) : sha16(`path:${pathKey(git.commonDir)}`),
    root,
    ...(remote ? { remote } : {}),
    gitCommonDir: git.commonDir,
  };
}
