// A throwaway upstream repo and a clone of it, standing in for origin and the hub's checkout.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { removeDir } from "./hub-client.mjs";

const buildInfo = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "scripts", "build-info.mjs");

const identity = {
  GIT_AUTHOR_NAME: "test",
  GIT_AUTHOR_EMAIL: "test@example.com",
  GIT_COMMITTER_NAME: "test",
  GIT_COMMITTER_EMAIL: "test@example.com",
};

export function git(cwd, ...args) {
  return execFileSync("git", args, { cwd, encoding: "utf8", env: { ...process.env, ...identity }, stdio: ["ignore", "pipe", "pipe"] }).trim();
}

/** "Compiles" src/app.js into outDir and records build-info the way `npm run build` does. */
export async function fakeBuild(outDir, root) {
  fs.mkdirSync(outDir, { recursive: true });
  fs.copyFileSync(path.join(root, "src", "app.js"), path.join(outDir, "app.js"));
  execFileSync(process.execPath, [buildInfo, outDir, root]);
}

export function makeProject(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-hub-selfupdate-"));
  t.after(() => removeDir(dir));
  const upstream = path.join(dir, "upstream");
  const checkout = path.join(dir, "checkout");
  fs.mkdirSync(path.join(upstream, "src"), { recursive: true });
  git(upstream, "init", "-q", "-b", "main");
  // Git for Windows defaults core.autocrlf to true, which would check app.js out as "v1\r\n".
  git(upstream, "config", "core.autocrlf", "false");
  fs.writeFileSync(path.join(upstream, "package.json"), JSON.stringify({ name: "fake", version: "1.0.0" }, null, 2) + "\n");
  fs.writeFileSync(path.join(upstream, "src", "app.js"), "v1\n");
  fs.writeFileSync(path.join(upstream, ".gitignore"), "dist/\n.dist-*/\n.self-update/\nnode_modules/\n");
  git(upstream, "add", "-A");
  git(upstream, "commit", "-q", "-m", "v1");
  git(dir, "clone", "-q", "-c", "core.autocrlf=false", upstream, checkout);
  fs.mkdirSync(path.join(checkout, "node_modules"));

  /** Commit `files` (path -> content) upstream; returns the new commit. */
  const push = (files, message = "change") => {
    for (const [file, content] of Object.entries(files)) fs.writeFileSync(path.join(upstream, file), content);
    git(upstream, "add", "-A");
    git(upstream, "commit", "-q", "-m", message);
    return git(upstream, "rev-parse", "HEAD");
  };
  const app = () => fs.readFileSync(path.join(checkout, "dist", "app.js"), "utf8");
  const built = () => JSON.parse(fs.readFileSync(path.join(checkout, "dist", "build-info.json"), "utf8"));
  const leftovers = () => fs.readdirSync(checkout).filter((n) => n.startsWith(".dist-"));
  return { dir, upstream, checkout, push, app, built, leftovers };
}
