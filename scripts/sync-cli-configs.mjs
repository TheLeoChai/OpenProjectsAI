#!/usr/bin/env node
/**
 * Standardize mcp-agent-hub MCP server configuration across all installed CLIs on this machine
 * (Claude Code, Codex CLI/Desktop, Antigravity CLI, and ~/.agent-hub/config.json) so every CLI
 * tags its client identity (`AGENT_HUB_CLIENT_CLI`) and connects to the shared SessionDaemon
 * for cross-CLI session trees and subagent-to-parent messaging.
 *
 * Always creates a timestamped backup (<file>.bak-<ts>) before modifying any existing file.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "..");
const hubEntryForward = path.join(repoRoot, "dist", "index.js").replace(/\\/g, "/");
const hubEntryNative = path.join(repoRoot, "dist", "index.js");

function timestamp() {
  return new Date().toISOString().replace(/[:.]/g, "-");
}

function backupAndWrite(file, content, apply) {
  let backup = null;
  if (apply) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    if (fs.existsSync(file) && fs.statSync(file).size > 0) {
      backup = `${file}.bak-${timestamp()}`;
      fs.copyFileSync(file, backup);
    }
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, content, "utf8");
    fs.renameSync(tmp, file);
  }
  return backup;
}

export function syncCliConfigs({
  home = os.homedir(),
  apply = false,
  archiveDir = "example\example",
  daemonPort = 8786,
} = {}) {
  const results = [];

  // 1. ~/.agent-hub/config.json
  {
    const file = path.join(home, ".agent-hub", "config.json");
    const existing = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : {};
    const next = {
      ...existing,
      archiveDir: existing.archiveDir ?? archiveDir,
      archiveOnStop: existing.archiveOnStop ?? true,
      daemonPort: existing.daemonPort ?? daemonPort,
    };
    const changed = JSON.stringify(existing) !== JSON.stringify(next);
    const backup = changed ? backupAndWrite(file, JSON.stringify(next, null, 2) + "\n", apply) : null;
    results.push({ target: "agent-hub-config", file, status: changed ? (apply ? "updated" : "would_update") : "unchanged", backup });
  }

  // 2. Claude Code (~/.claude.json)
  {
    const file = path.join(home, ".claude.json");
    if (fs.existsSync(file)) {
      const data = JSON.parse(fs.readFileSync(file, "utf8"));
      data.mcpServers = data.mcpServers ?? {};
      const prev = data.mcpServers["agent-hub"] ?? {};
      const next = {
        type: "stdio",
        command: prev.command ?? "node",
        args: prev.args ?? [hubEntryForward],
        env: { ...(prev.env ?? {}), AGENT_HUB_CLIENT_CLI: "claude-code" },
      };
      const changed = JSON.stringify(prev) !== JSON.stringify(next);
      data.mcpServers["agent-hub"] = next;
      const backup = changed ? backupAndWrite(file, JSON.stringify(data, null, 2) + "\n", apply) : null;
      results.push({ target: "claude-code", file, status: changed ? (apply ? "updated" : "would_update") : "unchanged", backup });
    } else {
      results.push({ target: "claude-code", file, status: "not_installed" });
    }
  }

  // 3. OpenAI Codex CLI & Desktop (~/.codex/config.toml)
  {
    const file = path.join(home, ".codex", "config.toml");
    if (fs.existsSync(file)) {
      const raw = fs.readFileSync(file, "utf8");
      const hasEnvBlock = /\[mcp_servers\.agent-hub\.env\]/.test(raw);
      const hasClientCli = /AGENT_HUB_CLIENT_CLI\s*=/.test(raw);
      let next = raw;
      let changed = false;
      if (!hasClientCli) {
        if (hasEnvBlock) {
          next = raw.replace(
            /(\[mcp_servers\.agent-hub\.env\]\r?\n)/,
            `$1AGENT_HUB_CLIENT_CLI = "codex"\n`,
          );
          changed = true;
        } else if (/\[mcp_servers\.agent-hub\]/.test(raw)) {
          next = raw.replace(
            /(\[mcp_servers\.agent-hub\][\s\S]*?)(\r?\n\[|\s*$)/,
            (m, section, tail) => `${section.trimEnd()}\n\n[mcp_servers.agent-hub.env]\nAGENT_HUB_CLIENT_CLI = "codex"\n${tail}`,
          );
          changed = true;
        } else {
          next =
            raw.trimEnd() +
            `\n\n[mcp_servers.agent-hub]\nstartup_timeout_sec = 60\ncommand = '${process.execPath}'\nargs = ['${hubEntryNative}']\n\n[mcp_servers.agent-hub.env]\nAGENT_HUB_CLIENT_CLI = "codex"\n`;
          changed = true;
        }
      }
      const backup = changed ? backupAndWrite(file, next, apply) : null;
      results.push({ target: "codex", file, status: changed ? (apply ? "updated" : "would_update") : "unchanged", backup });
    } else {
      results.push({ target: "codex", file, status: "not_installed" });
    }
  }

  // 4. Google Antigravity CLI (~/.gemini/config/mcp_config.json)
  {
    const file = path.join(home, ".gemini", "config", "mcp_config.json");
    const dirExists = fs.existsSync(path.join(home, ".gemini"));
    if (dirExists) {
      let data = {};
      if (fs.existsSync(file)) {
        const text = fs.readFileSync(file, "utf8").trim();
        if (text) data = JSON.parse(text);
      }
      data.mcpServers = data.mcpServers ?? {};
      const prev = data.mcpServers["agent-hub"] ?? {};
      const next = {
        command: prev.command ?? "node",
        args: prev.args ?? [hubEntryForward],
        timeoutSeconds: prev.timeoutSeconds ?? 600,
        env: { ...(prev.env ?? {}), AGENT_HUB_CLIENT_CLI: "antigravity" },
      };
      const changed = JSON.stringify(prev) !== JSON.stringify(next);
      data.mcpServers["agent-hub"] = next;
      const backup = changed ? backupAndWrite(file, JSON.stringify(data, null, 2) + "\n", apply) : null;
      results.push({ target: "antigravity", file, status: changed ? (apply ? "updated" : "would_update") : "unchanged", backup });
    } else {
      results.push({ target: "antigravity", file, status: "not_installed" });
    }
  }

  // 5. Cursor (~/.cursor/mcp.json — only update if file already exists)
  {
    const file = path.join(home, ".cursor", "mcp.json");
    if (fs.existsSync(file)) {
      const data = JSON.parse(fs.readFileSync(file, "utf8"));
      data.mcpServers = data.mcpServers ?? {};
      const prev = data.mcpServers["agent-hub"] ?? {};
      const next = {
        command: prev.command ?? "node",
        args: prev.args ?? [hubEntryForward],
        env: { ...(prev.env ?? {}), AGENT_HUB_CLIENT_CLI: "cursor" },
      };
      const changed = JSON.stringify(prev) !== JSON.stringify(next);
      data.mcpServers["agent-hub"] = next;
      const backup = changed ? backupAndWrite(file, JSON.stringify(data, null, 2) + "\n", apply) : null;
      results.push({ target: "cursor", file, status: changed ? (apply ? "updated" : "would_update") : "unchanged", backup });
    } else {
      results.push({ target: "cursor", file, status: "skipped_no_mcp_json" });
    }
  }

  // 6. OpenCode (~/.config/opencode/opencode.json — only update if local file exists)
  {
    const file = path.join(home, ".config", "opencode", "opencode.json");
    if (fs.existsSync(file)) {
      const data = JSON.parse(fs.readFileSync(file, "utf8"));
      data.mcp = data.mcp ?? {};
      const prev = data.mcp["agent-hub"] ?? {};
      const next = {
        type: "local",
        command: prev.command ?? ["node", hubEntryForward],
        enabled: true,
        environment: { ...(prev.environment ?? {}), AGENT_HUB_CLIENT_CLI: "opencode" },
      };
      const changed = JSON.stringify(prev) !== JSON.stringify(next);
      data.mcp["agent-hub"] = next;
      const backup = changed ? backupAndWrite(file, JSON.stringify(data, null, 2) + "\n", apply) : null;
      results.push({ target: "opencode", file, status: changed ? (apply ? "updated" : "would_update") : "unchanged", backup });
    } else {
      results.push({ target: "opencode", file, status: "skipped_remote_or_absent" });
    }
  }

  return results;
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
  const apply = process.argv.includes("--apply") && !process.argv.includes("--dry-run");
  const out = syncCliConfigs({ apply });
  console.log(JSON.stringify({ mode: apply ? "apply" : "dry-run", results: out }, null, 2));
}
