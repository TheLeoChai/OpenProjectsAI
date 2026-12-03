#!/usr/bin/env node
/**
 * Standardize mcp-agent-hub MCP server configuration across all installed CLIs on this machine
 * (Claude Code, Codex CLI/Desktop, Antigravity CLI, and ~/.agent-hub/config.json) so every CLI
 * tags its client identity (`AGENT_HUB_CLIENT_CLI`) and connects to the shared SessionDaemon
 * for cross-CLI session trees and subagent-to-parent messaging.
 *
 * Claude Code: every profile found (~/.claude, ~/.claude-example...) gets the hub's MCP entry; with --claude-hooks it also gets the
 * agent-hub SessionStart, Stop and Notification hooks (hooks/claude/*), which do nothing unless the daemon runs with AGENT_HUB_COMMS=1.
 * Other flags: --claude-profile <dir> (repeatable), --daemon-url, --token-file, --home <dir> (a sandbox home).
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

/** The Claude Code profiles on this machine: ~/.claude, every CLAUDE_CONFIG_DIR a provider in ~/.agent-hub/config.json uses, and ~/.claude-* directories. */
export function discoverClaudeProfiles(home) {
  const found = new Map();
  const add = (dir) => found.set(path.resolve(dir).toLowerCase(), path.resolve(dir));
  const main = path.join(home, ".claude");
  add(main);
  try {
    const cfg = JSON.parse(fs.readFileSync(path.join(home, ".agent-hub", "config.json"), "utf8"));
    for (const p of Object.values(cfg.providers ?? {})) if (p?.env?.CLAUDE_CONFIG_DIR) add(p.env.CLAUDE_CONFIG_DIR);
  } catch {
    // No config: the directories below still count.
  }
  try {
    for (const name of fs.readdirSync(home)) {
      if (/^\.claude-[\w.-]+$/.test(name) && fs.statSync(path.join(home, name)).isDirectory()) add(path.join(home, name));
    }
  } catch {
    // Unreadable home.
  }
  return [...found.values()];
}

const CLAUDE_HOOKS = [
  ["SessionStart", "session-start.mjs"],
  ["Stop", "stop.mjs"],
  ["Notification", "notification.mjs"],
];

function claudeHookCommand(file, { daemonUrl, tokenFile }) {
  const fwd = (x) => x.replace(/\\/g, "/");
  return [
    `"${fwd(process.execPath)}"`,
    `"${fwd(path.join(repoRoot, "hooks", "claude", file))}"`,
    daemonUrl ? `--url "${daemonUrl}"` : "",
    tokenFile ? `--token-file "${fwd(tokenFile)}"` : "",
  ]
    .filter(Boolean)
    .join(" ");
}

/**
 * Put the three agent-hub hooks into a Claude settings object, leaving every other hook alone. A hook of
 * ours that is already there unchanged stays where it is; one with a stale command is replaced.
 */
export function installClaudeHooks(settings, opts = {}) {
  const next = structuredClone(settings);
  next.hooks = next.hooks ?? {};
  for (const [event, file] of CLAUDE_HOOKS) {
    const marker = `hooks/claude/${file}`;
    const wanted = claudeHookCommand(file, opts);
    const groups = Array.isArray(next.hooks[event]) ? next.hooks[event] : [];
    let present = false;
    const kept = [];
    for (const group of groups) {
      const hooks = (group.hooks ?? []).filter((h) => {
        if (typeof h.command !== "string" || !h.command.replace(/\\/g, "/").includes(marker)) return true;
        if (h.command === wanted && !present) {
          present = true;
          return true;
        }
        return false; // a stale or duplicate copy of ours
      });
      if (hooks.length) kept.push({ ...group, hooks });
    }
    if (!present) kept.push({ hooks: [{ type: "command", command: wanted, timeout: 10 }] });
    next.hooks[event] = kept;
  }
  return next;
}

export function syncCliConfigs({
  home = os.homedir(),
  apply = false,
  archiveDir = "example\example",
  daemonPort = 8786,
  /** Claude profile directories to configure. Default: every one found (discoverClaudeProfiles). */
  claudeProfiles = null,
  /** Install the SessionStart, Stop and Notification hooks (hooks/claude) into each Claude profile. Off unless asked. */
  claudeHooks = false,
  /** Where the hooks find the daemon when it is not the default. */
  daemonUrl = null,
  tokenFile = null,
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

  // 2. Claude Code: the hub's MCP entry in every profile's .claude.json, and with claudeHooks the three hooks in its settings.json.
  {
    const mainDir = path.resolve(path.join(home, ".claude"));
    for (const dir of (claudeProfiles ?? discoverClaudeProfiles(home)).map((d) => path.resolve(d))) {
      const isMain = dir === mainDir;
      const account = isMain ? "main" : path.basename(dir).replace(/^\.claude-?/, "") || path.basename(dir);
      const label = isMain ? "claude-code" : `claude-code:${account}`;
      const file = isMain ? path.join(home, ".claude.json") : path.join(dir, ".claude.json");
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
        results.push({ target: label, file, status: changed ? (apply ? "updated" : "would_update") : "unchanged", backup });
      } else {
        results.push({ target: label, file, status: "not_installed" });
      }

      if (claudeHooks) {
        const settingsFile = path.join(dir, "settings.json");
        if (!fs.existsSync(dir)) {
          results.push({ target: `${label}-hooks`, file: settingsFile, status: "not_installed" });
          continue;
        }
        const text = fs.existsSync(settingsFile) ? fs.readFileSync(settingsFile, "utf8").trim() : "";
        const existing = text ? JSON.parse(text) : {};
        const next = installClaudeHooks(existing, { daemonUrl, tokenFile });
        const changed = JSON.stringify(existing) !== JSON.stringify(next);
        const backup = changed ? backupAndWrite(settingsFile, JSON.stringify(next, null, 2) + "\n", apply) : null;
        results.push({ target: `${label}-hooks`, file: settingsFile, status: changed ? (apply ? "updated" : "would_update") : "unchanged", backup });
      }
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
  const flag = (name) => (process.argv.includes(name) ? process.argv[process.argv.indexOf(name) + 1] : null);
  const profiles = process.argv.flatMap((a, i) => (a === "--claude-profile" ? [process.argv[i + 1]] : []));
  const out = syncCliConfigs({
    apply,
    claudeHooks: process.argv.includes("--claude-hooks"),
    claudeProfiles: profiles.length ? profiles : null,
    daemonUrl: flag("--daemon-url"),
    tokenFile: flag("--token-file"),
    home: flag("--home") ?? os.homedir(),
  });
  console.log(JSON.stringify({ mode: apply ? "apply" : "dry-run", results: out }, null, 2));
}
