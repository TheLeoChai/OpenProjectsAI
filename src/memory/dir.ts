import os from "node:os";
import path from "node:path";
import { projectId } from "../project-id.js";

/** The hub's state dir when the caller names none: the same default as src/config.ts. */
const defaultStateDir = () => process.env.AGENT_HUB_STATE_DIR ?? path.join(os.homedir(), ".agent-hub", "runs");

/**
 * Where the memory of the project holding `cwd` lives. In a git repo: `<git common dir>/agent-hub/memory`, which every
 * worktree of the repo shares and which git never tracks. Elsewhere: `<state dir>/projects/<project id>/memory`.
 * Computes a path only; nothing is read from or written to it.
 */
export function memoryDir(cwd: string, stateDir: string = defaultStateDir()): string {
  const p = projectId(cwd);
  if (p.gitCommonDir) return path.join(p.gitCommonDir, "agent-hub", "memory");
  return path.join(stateDir, "projects", p.id, "memory");
}
