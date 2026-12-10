// The hooks' copy of src/names.ts (hooks import nothing from dist/, so they run while the hub is rebuilt).
// OPENPROJECTS_* env vars mirror onto the old AGENT_HUB_* names, which the hooks read; the state folder is
// ~/.openprojects, with ~/.agent-hub used while it is the only one that exists. Hooks never move folders: the hub does.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export function normalizeEnv(env = process.env) {
  for (const key of Object.keys(env)) {
    if (!key.startsWith("OPENPROJECTS_")) continue;
    const value = env[key];
    if (value === undefined || value === "") continue;
    env["AGENT_HUB_" + key.slice("OPENPROJECTS_".length)] = value;
  }
}

normalizeEnv();

const isDir = (p) => {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
};

/** `<home>/.openprojects`, or `<home>/.agent-hub` when only that one exists. */
export function hubDirIn(home) {
  const next = path.join(home, ".openprojects");
  const old = path.join(home, ".agent-hub");
  return !isDir(next) && isDir(old) ? old : next;
}

export const hubDir = () => hubDirIn(os.homedir());
