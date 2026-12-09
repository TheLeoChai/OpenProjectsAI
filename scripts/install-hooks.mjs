#!/usr/bin/env node
/**
 * Opt-in git hook: runs `scripts/check-leaks.mjs --staged` before every commit in this checkout.
 * Nothing installs it by itself. Remove it with `--uninstall`.
 *
 * Usage: node scripts/install-hooks.mjs [--uninstall] [--force]
 *   --force replaces a pre-commit hook this script did not write (the old one is kept as pre-commit.bak).
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const TAG = "# agent-hub leak check (scripts/install-hooks.mjs)";
// A checkout without the checker (an old branch, another repository) must not block a commit.
const HOOK = `#!/bin/sh
${TAG}
checker="$(git rev-parse --show-toplevel)/scripts/check-leaks.mjs"
if [ ! -f "$checker" ]; then
  echo "leak check skipped: scripts/check-leaks.mjs is not in this checkout" >&2
  exit 0
fi
exec node "$checker" --staged
`;

/** Installs or removes the hook in `hooksDir`. Returns what happened: installed, removed, already, absent, or foreign (not touched). */
export function setHook(hooksDir, { uninstall = false, force = false } = {}) {
  const file = path.join(hooksDir, "pre-commit");
  const existing = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : null;
  const ours = existing !== null && existing.includes(TAG);
  if (uninstall) {
    if (existing === null) return "absent";
    if (!ours) return "foreign";
    fs.rmSync(file);
    return "removed";
  }
  if (ours && existing === HOOK) return "already";
  if (existing !== null && !ours) {
    if (!force) return "foreign";
    fs.copyFileSync(file, `${file}.bak`);
  }
  fs.mkdirSync(hooksDir, { recursive: true });
  fs.writeFileSync(file, HOOK, { mode: 0o755 });
  return "installed";
}

/** True when `core.hooksPath` comes from the global or system git config, so a hook there would run in every repository. */
export function hooksPathIsShared(cwd = process.cwd()) {
  const get = (...a) => {
    try {
      return execFileSync("git", ["-C", cwd, "config", ...a, "core.hooksPath"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
    } catch {
      return "";
    }
  };
  return get("--get") !== "" && get("--local", "--get") === "";
}

function main(argv) {
  const known = new Set(["--uninstall", "--force"]);
  if (argv.some((a) => !known.has(a))) {
    console.error("usage: node scripts/install-hooks.mjs [--uninstall] [--force]");
    return 2;
  }
  let hooksDir;
  try {
    hooksDir = path.resolve(execFileSync("git", ["rev-parse", "--git-path", "hooks"], { encoding: "utf8" }).trim());
  } catch {
    console.error("install-hooks: not inside a git checkout");
    return 2;
  }
  if (hooksPathIsShared()) {
    console.error("install-hooks: core.hooksPath is set in your global or system git config, so a hook there would run in every repository. Unset it, or set it for this repository only, and run this again.");
    return 1;
  }
  const result = setHook(hooksDir, { uninstall: argv.includes("--uninstall"), force: argv.includes("--force") });
  const say = {
    installed: "pre-commit hook installed. Set LEAK_TERMS_FILE (or LEAK_TERMS) to add your own private terms.",
    already: "pre-commit hook is already installed.",
    removed: "pre-commit hook removed.",
    absent: "no pre-commit hook to remove.",
    foreign: "a pre-commit hook this script did not write exists; left alone (use --force to replace it).",
  };
  console.log(`install-hooks: ${say[result]}`);
  return result === "foreign" ? 1 : 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
  process.exitCode = main(process.argv.slice(2));
}
