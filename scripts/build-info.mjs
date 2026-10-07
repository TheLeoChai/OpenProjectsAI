#!/usr/bin/env node
// Records which source a build came from, so a running hub can say whether it is the newest one.
// Usage: node scripts/build-info.mjs [outDir=dist] [root=this repo]
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(process.argv[3] ?? path.join(path.dirname(fileURLToPath(import.meta.url)), ".."));
const out = path.resolve(process.argv[2] ?? path.join(root, "dist"));

function git(...args) {
  try {
    return execFileSync("git", args, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], windowsHide: true }).trim();
  } catch {
    return null;
  }
}

// Must match depsHash() in src/self-update.ts, which compares against it to decide on `npm install`.
const hash = createHash("sha256");
for (const name of ["package.json", "package-lock.json"]) {
  try {
    hash.update(fs.readFileSync(path.join(root, name)));
  } catch {
    hash.update(`(no ${name})`);
  }
}

const status = git("status", "--porcelain", "--untracked-files=no");
const info = {
  version: JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8")).version,
  commit: git("rev-parse", "HEAD"),
  branch: git("symbolic-ref", "--short", "-q", "HEAD"),
  dirty: status === null ? null : status.length > 0,
  built_at: new Date().toISOString(),
  deps_hash: hash.digest("hex"),
};
fs.mkdirSync(out, { recursive: true });
fs.writeFileSync(path.join(out, "build-info.json"), JSON.stringify(info, null, 2) + "\n");
