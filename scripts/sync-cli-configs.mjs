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
 * Claude Code: every profile found (~/.claude, ~/.claude-example...) gets the hub's MCP entry; with --claude-hooks it also gets the
 * agent-hub SessionStart, Stop and Notification hooks (hooks/claude/*), which do nothing unless the daemon runs with AGENT_HUB_COMMS=1.
 * --claude-hooks --uninstall removes only the hooks this script wrote (their command carries --agent-hub-hook); add
 * --restore-backup to put back the newest settings.json backup that predates them instead. Other flags: --claude-profile <dir> (repeatable), --daemon-url, --token-file, --home <dir> (a sandbox home).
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

/**
 * What marks a hook command as one this script wrote: an argument no one else's command carries. A user's own
 * hook that merely mentions the same script path is not ours and is never changed or removed.
 */
export const HUB_HOOK_MARKER = "--agent-hub-hook";

/**
 * The hook in Claude's exec form: the program in `command`, its arguments in `args`, so no shell parses it. A command
 * line that starts with a quoted path is a parse error in PowerShell, which Claude runs hooks in whenever it cannot find
 * Git Bash (seen live: the hook never ran); the exec form runs the same under bash and PowerShell.
 */
function claudeHookEntry(file, { daemonUrl, tokenFile }) {
  const fwd = (x) => x.replace(/\\/g, "/");
  return {
    type: "command",
    command: fwd(process.execPath),
    args: [
      fwd(path.join(repoRoot, "hooks", "claude", file)),
      ...(daemonUrl ? ["--url", daemonUrl] : []),
      ...(tokenFile ? ["--token-file", fwd(tokenFile)] : []),
      HUB_HOOK_MARKER,
    ],
    timeout: 10,
  };
}

const sameHook = (a, b) => a.command === b.command && JSON.stringify(a.args ?? null) === JSON.stringify(b.args ?? null);

/**
 * The unmarked command an earlier version of this script wrote: the node binary, this checkout's hook script, and at most
 * `--url "..."` and `--token-file "..."`. Matched exactly (the script path is this checkout's own, no other arguments), so a
 * user's hook that runs the same script with anything else, or another checkout's copy, is never taken for ours.
 */
function isLegacyHubHook(cmd, file) {
  const files = file ? [file] : CLAUDE_HOOKS.map(([, f]) => f);
  return files.some((f) => {
    const script = path.join(repoRoot, "hooks", "claude", f).replace(/\\/g, "/");
    const escaped = script.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return new RegExp(`^"[^"]+" "${escaped}"( --url "[^"]*")?( --token-file "[^"]*")?$`, "i").test(cmd);
  });
}

/**
 * A hook this script wrote: carries the marker and runs one of the three hook scripts (in the exec form, or the
 * command line form earlier versions wrote), or is exactly the old unmarked form of ours.
 */
function isHubHook(h, file) {
  if (typeof h?.command !== "string") return false;
  const parts = Array.isArray(h.args) ? [h.command, ...h.args.map(String)] : [h.command];
  const cmd = parts.join(" ").replace(/\\/g, "/");
  const tokens = Array.isArray(h.args) ? parts : cmd.split(/\s+/);
  if (tokens.includes(HUB_HOOK_MARKER)) {
    return file ? cmd.includes(`hooks/claude/${file}`) : CLAUDE_HOOKS.some(([, f]) => cmd.includes(`hooks/claude/${f}`));
  }
  return isLegacyHubHook(cmd, file);
}

/**
 * Put the three agent-hub hooks into a Claude settings object, leaving every other hook alone. A hook of
 * ours (marked) that is already there unchanged stays where it is; one with a stale command is replaced.
 */
export function installClaudeHooks(settings, opts = {}) {
  const next = structuredClone(settings);
  next.hooks = next.hooks ?? {};
  for (const [event, file] of CLAUDE_HOOKS) {
    const wanted = claudeHookEntry(file, opts);
    const groups = Array.isArray(next.hooks[event]) ? next.hooks[event] : [];
    let present = false;
    const kept = [];
    for (const group of groups) {
      const hooks = (group.hooks ?? []).filter((h) => {
        if (!isHubHook(h, file)) return true;
        if (sameHook(h, wanted) && !present) {
          present = true;
          return true;
        }
        return false; // a stale or duplicate copy of ours
      });
      if (hooks.length) kept.push({ ...group, hooks });
    }
    if (!present) kept.push({ hooks: [wanted] });
    next.hooks[event] = kept;
  }
  return next;
}

/** Take the hub's hooks out of a Claude settings object and nothing else; empty groups, events and `hooks` go too. */
export function removeClaudeHooks(settings) {
  const next = structuredClone(settings);
  if (!next.hooks || typeof next.hooks !== "object") return next;
  for (const [event, groups] of Object.entries(next.hooks)) {
    if (!Array.isArray(groups)) continue;
    const kept = [];
    for (const group of groups) {
      if (!Array.isArray(group.hooks)) {
        kept.push(group);
        continue;
      }
      const hooks = group.hooks.filter((h) => !isHubHook(h));
      if (hooks.length) kept.push({ ...group, hooks });
      else if (hooks.length === group.hooks.length) kept.push(group); // an empty group that was never ours
    }
    if (kept.length) next.hooks[event] = kept;
    else delete next.hooks[event];
  }
  if (Object.keys(next.hooks).length === 0) delete next.hooks;
  return next;
}

/** The newest `<file>.bak-*` that has none of the hub's hooks in it: the state before they were installed. */
function newestCleanBackup(file) {
  const dir = path.dirname(file);
  const base = path.basename(file);
  const candidates = fs
    .readdirSync(dir)
    .filter((n) => n.startsWith(`${base}.bak-`))
    .map((n) => path.join(dir, n))
    .sort()
    .reverse();
  for (const c of candidates) {
    try {
      const parsed = JSON.parse(fs.readFileSync(c, "utf8") || "{}");
      if (JSON.stringify(removeClaudeHooks(parsed)) === JSON.stringify(parsed)) return c;
    } catch {
      // An unreadable backup is not a candidate.
    }
  }
  return null;
}

export function syncCliConfigs({
  home = os.homedir(),
  apply = false,
  archiveDir = "example\example",
  daemonPort = 8786,
  // The communication contract's hooks (WP4) are off unless asked for: `--hooks` on the command line.
  hooks = false,
  /** Claude profile directories to configure. Default: every one found (discoverClaudeProfiles). */
  claudeProfiles = null,
  /** Install the SessionStart, Stop and Notification hooks (hooks/claude) into each Claude profile. Off unless asked. */
  claudeHooks = false,
  /** With claudeHooks: remove the hub's hooks instead of installing them (only marked entries). */
  uninstall = false,
  /** With uninstall: put back the newest backup of settings.json taken before the hooks were installed, instead of editing it. */
  restoreBackup = false,
  /** Where the hooks find the daemon when it is not the default. */
  daemonUrl = null,
  tokenFile = null,
} = {}) {
  if (apply) {
    // A dry run reads and parses every config and merges every hook file without writing. A
    // malformed one throws here, before the first write, so no failure leaves a partial install.
    syncCliConfigs({ home, apply: false, archiveDir, daemonPort, hooks, claudeProfiles, claudeHooks, uninstall, restoreBackup, daemonUrl, tokenFile });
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

  // 2. Claude Code: the hub's MCP entry in every profile's .claude.json, and with claudeHooks the three hooks in its settings.json.
  {
    const mainDir = path.resolve(path.join(home, ".claude"));
    for (const dir of (claudeProfiles ?? discoverClaudeProfiles(home)).map((d) => path.resolve(d))) {
      const isMain = dir === mainDir;
      const account = isMain ? "main" : path.basename(dir).replace(/^\.claude-?/, "") || path.basename(dir);
      const label = isMain ? "claude-code" : `claude-code:${account}`;
      const file = isMain ? path.join(home, ".claude.json") : path.join(dir, ".claude.json");
      // A profile whose JSON cannot be read is reported and skipped; the others are still done and nothing of it is overwritten.
      const skip = (target, f, e) => results.push({ target, file: f, status: "skipped_invalid_json", error: e instanceof Error ? e.message : String(e) });

      if (!(claudeHooks && uninstall)) {
        try {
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
        } catch (e) {
          skip(label, file, e);
        }
      }

      if (claudeHooks) {
        const settingsFile = path.join(dir, "settings.json");
        const target = `${label}-hooks`;
        if (!fs.existsSync(dir)) {
          results.push({ target, file: settingsFile, status: "not_installed" });
          continue;
        }
        try {
          if (uninstall && restoreBackup) {
            const backupFile = fs.existsSync(settingsFile) ? newestCleanBackup(settingsFile) : null;
            if (!backupFile) {
              results.push({ target, file: settingsFile, status: "no_clean_backup" });
              continue;
            }
            const current = fs.readFileSync(settingsFile, "utf8");
            const backup = backupAndWrite(settingsFile, fs.readFileSync(backupFile, "utf8"), apply);
            results.push({ target, file: settingsFile, status: apply ? "restored" : "would_restore", restoredFrom: backupFile, backup, replaced: current.length });
            continue;
          }
          const text = fs.existsSync(settingsFile) ? fs.readFileSync(settingsFile, "utf8").trim() : "";
          const existing = text ? JSON.parse(text) : {};
          const next = uninstall ? removeClaudeHooks(existing) : installClaudeHooks(existing, { daemonUrl, tokenFile });
          const changed = JSON.stringify(existing) !== JSON.stringify(next);
          const backup = changed ? backupAndWrite(settingsFile, JSON.stringify(next, null, 2) + "\n", apply) : null;
          results.push({ target, file: settingsFile, status: changed ? (apply ? "updated" : "would_update") : "unchanged", backup });
        } catch (e) {
          skip(target, settingsFile, e);
        }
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
  const flag = (name) => (process.argv.includes(name) ? process.argv[process.argv.indexOf(name) + 1] : null);
  const profiles = process.argv.flatMap((a, i) => (a === "--claude-profile" ? [process.argv[i + 1]] : []));
  const out = syncCliConfigs({
    apply,
    hooks: process.argv.includes("--hooks"),
    claudeHooks: process.argv.includes("--claude-hooks"),
    uninstall: process.argv.includes("--uninstall"),
    restoreBackup: process.argv.includes("--restore-backup"),
    claudeProfiles: profiles.length ? profiles : null,
    daemonUrl: flag("--daemon-url"),
    tokenFile: flag("--token-file"),
    home: flag("--home") ?? os.homedir(),
  });
  console.log(JSON.stringify({ mode: apply ? "apply" : "dry-run", results: out }, null, 2));
}
