#!/usr/bin/env node
/**
 * Standardize mcp-agent-hub MCP server configuration across all installed CLIs on this machine
 * (Claude Code, Codex CLI/Desktop, Antigravity CLI, and ~/.agent-hub/config.json) so every CLI
 * tags its client identity (`AGENT_HUB_CLIENT_CLI`) and connects to the shared SessionDaemon
 * for cross-CLI session trees and subagent-to-parent messaging.
 *
 * `--hooks` also installs the communication contract's Codex (notify, hooks.json) and Antigravity (hooks.json)
 * hooks; without it nothing about them changes.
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

/** Parse a JSON config, naming the file when it is malformed (a bare SyntaxError does not say which). */
function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (e) {
    throw new Error(`${file}: not valid JSON, nothing was changed (${e instanceof Error ? e.message : String(e)})`);
  }
}

function readJsonOrEmpty(file) {
  return fs.existsSync(file) && fs.readFileSync(file, "utf8").trim() ? readJson(file) : {};
}

const hookMarker = /hooks[\\/](codex|antigravity)[\\/](hook|stop)\.mjs/;

/** A hooks.json template with its `{{HOOKS_DIR}}` filled in for this checkout. */
function hooksTemplate(provider) {
  const dir = path.join(repoRoot, "hooks", provider).replace(/\\/g, "/");
  const text = fs.readFileSync(path.join(repoRoot, "hooks", provider, "hooks.json"), "utf8");
  return JSON.parse(text.replaceAll("{{HOOKS_DIR}}", dir));
}

/** `existing` with the hub's hook entries replaced by the template's; every other hook is kept. */
export function mergeHooks(existing, template) {
  if (existing === null || typeof existing !== "object" || Array.isArray(existing)) {
    throw new Error("hooks file must be a JSON object");
  }
  if (existing.hooks !== undefined && (existing.hooks === null || typeof existing.hooks !== "object" || Array.isArray(existing.hooks))) {
    throw new Error('hooks file: "hooks" must be an object keyed by event');
  }
  for (const [event, entries] of Object.entries(existing.hooks ?? {})) {
    if (!Array.isArray(entries)) throw new Error(`hooks file: "hooks.${event}" must be an array`);
  }
  const out = { ...existing, hooks: { ...(existing.hooks ?? {}) } };
  for (const [event, entries] of Object.entries(template.hooks)) {
    const kept = (out.hooks[event] ?? []).filter((e) => !(e.hooks ?? []).some((h) => hookMarker.test(String(h.command ?? ""))));
    out.hooks[event] = [...kept, ...entries];
  }
  return out;
}

/** `text` (a Codex config.toml) with a top-level `notify` line for the hub, unless one is already set. */
export function withCodexNotify(text) {
  const line = `notify = ["node", "${path.join(repoRoot, "hooks", "codex", "notify.mjs").replace(/\\/g, "/")}"]`;
  const existing = /^[ \t]*notify[ \t]*=.*$/m.exec(text);
  if (existing) return /notify\.mjs/.test(existing[0]) ? { text: text.replace(existing[0], line), status: "ours" } : { text, status: "foreign" };
  // A top-level key must come before the first table.
  const firstTable = /^\[/m.exec(text);
  const at = firstTable ? firstTable.index : text.length;
  return { text: text.slice(0, at) + line + "\n" + (firstTable ? "\n" : "") + text.slice(at), status: "added" };
}

export function syncCliConfigs({
  home = os.homedir(),
  apply = false,
  archiveDir = "example\example",
  daemonPort = 8786,
  // The communication contract's hooks (WP4) are off unless asked for: `--hooks` on the command line.
  hooks = false,
} = {}) {
  if (apply) {
    // A dry run reads and parses every config and merges every hook file without writing. A
    // malformed one throws here, before the first write, so no failure leaves a partial install.
    syncCliConfigs({ home, apply: false, archiveDir, daemonPort, hooks });
  }
  const results = [];

  // 1. ~/.agent-hub/config.json
  {
    const file = path.join(home, ".agent-hub", "config.json");
    const existing = fs.existsSync(file) ? readJson(file) : {};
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
      const data = readJson(file);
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
        if (text) data = readJson(file);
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

  // 4b. Codex and Antigravity hooks for the communication contract (only with `hooks: true`).
  if (hooks) {
    const codexHome = process.env.CODEX_HOME && home === os.homedir() ? process.env.CODEX_HOME : path.join(home, ".codex");
    if (fs.existsSync(codexHome)) {
      const cfg = path.join(codexHome, "config.toml");
      const raw = fs.existsSync(cfg) ? fs.readFileSync(cfg, "utf8") : "";
      const n = withCodexNotify(raw);
      const changed = n.text !== raw;
      const backup = changed ? backupAndWrite(cfg, n.text, apply) : null;
      results.push({
        target: "codex-notify",
        file: cfg,
        status: n.status === "foreign" ? "skipped_existing_notify" : changed ? (apply ? "updated" : "would_update") : "unchanged",
        backup,
      });

      const file = path.join(codexHome, "hooks.json");
      const prev = readJsonOrEmpty(file);
      const next = mergeHooks(prev, hooksTemplate("codex"));
      const hooksChanged = JSON.stringify(prev) !== JSON.stringify(next);
      const hooksBackup = hooksChanged ? backupAndWrite(file, JSON.stringify(next, null, 2) + "\n", apply) : null;
      results.push({ target: "codex-hooks", file, status: hooksChanged ? (apply ? "updated" : "would_update") : "unchanged", backup: hooksBackup, note: "Codex asks you to trust a new hook once, in the TUI" });
    } else {
      results.push({ target: "codex-hooks", file: codexHome, status: "not_installed" });
    }

    if (fs.existsSync(path.join(home, ".gemini"))) {
      const file = path.join(home, ".gemini", "config", "hooks.json");
      const prev = readJsonOrEmpty(file);
      const next = mergeHooks(prev, hooksTemplate("antigravity"));
      const changed = JSON.stringify(prev) !== JSON.stringify(next);
      const backup = changed ? backupAndWrite(file, JSON.stringify(next, null, 2) + "\n", apply) : null;
      results.push({ target: "antigravity-hooks", file, status: changed ? (apply ? "updated" : "would_update") : "unchanged", backup });
    } else {
      results.push({ target: "antigravity-hooks", file: path.join(home, ".gemini"), status: "not_installed" });
    }
  }

  // 5. Cursor (~/.cursor/mcp.json — only update if file already exists)
  {
    const file = path.join(home, ".cursor", "mcp.json");
    if (fs.existsSync(file)) {
      const data = readJson(file);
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
      const data = readJson(file);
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
  const out = syncCliConfigs({ apply, hooks: process.argv.includes("--hooks") });
  console.log(JSON.stringify({ mode: apply ? "apply" : "dry-run", results: out }, null, 2));
}
