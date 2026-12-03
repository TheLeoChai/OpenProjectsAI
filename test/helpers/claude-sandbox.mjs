// A throwaway Claude Code profile for live tests: a copy of the example profile's credentials and
// account record, with every MCP server removed (so no session loads the live hub and talks to
// the live daemon) and one trusted working directory. The real profile is only read, never written.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";

export function sourceProfile() {
  return process.env.AGENT_HUB_LIVE_CLAUDE_PROFILE ?? path.join(os.homedir(), ".claude-example");
}

/** Why the live Claude tests cannot run here, or null when they can. */
export function liveClaudeSkipReason() {
  if (process.env.AGENT_HUB_LIVE_CLAUDE !== "1") return "set AGENT_HUB_LIVE_CLAUDE=1 to run tests that start real Claude Code sessions";
  const v = spawnSync("claude", ["--version"], { encoding: "utf8", shell: process.platform === "win32" });
  if (v.status !== 0) return "claude is not installed";
  if (!fs.existsSync(path.join(sourceProfile(), ".credentials.json"))) return `no credentials in ${sourceProfile()}`;
  return null;
}

/**
 * @param {{ name?: string, settings?: object }} [opts]
 * @returns {{ root: string, configDir: string, cwd: string, env: Record<string,string>, cleanup: () => void }}
 */
export function makeClaudeSandbox(opts = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `wp3-${opts.name ?? "claude"}-`));
  // `.claude-example` makes the hooks label the account "example", as for the real second profile.
  const configDir = path.join(root, opts.profileDirName ?? "profile");
  const cwd = path.join(root, "work");
  fs.mkdirSync(configDir, { recursive: true });
  fs.mkdirSync(cwd, { recursive: true });
  const src = sourceProfile();
  fs.copyFileSync(path.join(src, ".credentials.json"), path.join(configDir, ".credentials.json"));

  const state = JSON.parse(fs.readFileSync(path.join(src, ".claude.json"), "utf8"));
  delete state.mcpServers;
  const real = fs.realpathSync(cwd);
  state.projects = {};
  for (const key of new Set([cwd, real, cwd.replaceAll("\\", "/"), real.replaceAll("\\", "/")])) {
    state.projects[key] = { allowedTools: [], mcpServers: {}, hasTrustDialogAccepted: true, hasCompletedProjectOnboarding: true };
  }
  fs.writeFileSync(path.join(configDir, ".claude.json"), JSON.stringify(state));
  fs.writeFileSync(path.join(configDir, "settings.json"), JSON.stringify(opts.settings ?? {}, null, 2));

  const env = { ...process.env, CLAUDE_CONFIG_DIR: configDir };
  for (const k of ["CLAUDECODE", "CLAUDE_CODE_ENTRYPOINT", "CLAUDE_CODE_CHILD_SESSION", "CLAUDE_CODE_SESSION_ID", "CLAUDE_CODE_MESSAGING_SOCKET", "CLAUDE_CODE_MESSAGING_TOKEN", "CLAUDE_CODE_SESSION_ATTENDED", "ANTHROPIC_API_KEY"]) delete env[k];
  return {
    root,
    configDir,
    cwd,
    env,
    cleanup() {
      try {
        fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
      } catch {
        // A just-stopped session may still hold a file for a moment.
      }
    },
  };
}
