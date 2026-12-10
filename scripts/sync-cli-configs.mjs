#!/usr/bin/env node
/**
 * Standardize openprojects MCP server configuration across all installed CLIs on this machine
 * (Claude Code, Codex CLI/Desktop, Antigravity CLI, and ~/.openprojects/config.json) so every CLI
 * tags its client identity (`OPENPROJECTS_CLIENT_CLI`) and connects to the shared SessionDaemon
 * for cross-CLI session trees and subagent-to-parent messaging.
 *
 * `--hooks` also installs the communication contract's Codex (notify, hooks.json) and Antigravity (hooks.json)
 * hooks; without it nothing about them changes.
 *
 * Claude Code: every profile found (~/.claude, ~/.claude-second...) gets the hub's MCP entry; with --claude-hooks it also gets the
 * agent-hub SessionStart, Stop and Notification hooks (hooks/claude/*), which do nothing unless the daemon runs with OPENPROJECTS_COMMS=1.
 * --claude-hooks --uninstall removes only the hooks this script wrote (their command carries --agent-hub-hook); add
 * --restore-backup to put back the newest settings.json backup that predates them instead. Other flags: --claude-profile <dir> (repeatable), --daemon-url, --token-file, --home <dir> (a sandbox home).
 *
 * `--policy-hooks` installs the PreToolUse policy hook (the next-phase design, section 1) into every Claude profile's
 * settings.json, Codex's hooks.json and agy's ~/.gemini/config/hooks.json; with `--uninstall` it removes only that hook.
 * `node dist/setup.js enable guardrails` runs it (with --no-mcp, which leaves every MCP entry and the hub config alone).
 *
 * `--compact` sets the auto compaction trigger to 70% (COMPACT_PERCENT): CLAUDE_AUTOCOMPACT_PCT_OVERRIDE in each Claude
 * profile's settings.json env, and model_auto_compact_token_limit in Codex's config.toml, computed from the model's context
 * window (--codex-context-window <tokens> when Codex does not name it). agy has no such setting and is only reported.
 *
 * Without --apply every run is a dry run, and each file it would change comes with its changed lines (`diff`).
 * Always creates a timestamped backup (<file>.bak-<ts>) before modifying any existing file, and an applying run records
 * what it wrote in ~/.openprojects/install-backups/<ts>.json. `--undo` shows, and `--undo --apply` does, putting the newest
 * such run back: each file from its backup, and a file the run created is deleted.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";
import { hubDirIn } from "../hooks/hub-names.mjs";

/** The hub's MCP server id is `openprojects`; an `agent-hub` entry from before the rename is the same hub and is renamed, never doubled. */
const HUB_ID = "openprojects";
const OLD_HUB_ID = "agent-hub";
const hubEntry = (map) => map[HUB_ID] ?? map[OLD_HUB_ID] ?? {};
const isRenamed = (map) => OLD_HUB_ID in map && !(HUB_ID in map);
function setHubEntry(map, next) {
  if (isRenamed(map)) delete map[OLD_HUB_ID];
  map[HUB_ID] = next;
}
/** The entry's env with the CLI name under OPENPROJECTS_CLIENT_CLI (the old AGENT_HUB_CLIENT_CLI key is replaced). */
function withClientCli(env, cli) {
  const { AGENT_HUB_CLIENT_CLI: _old, ...rest } = env ?? {};
  return { ...rest, OPENPROJECTS_CLIENT_CLI: cli };
}

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "..");
const hubEntryForward = path.join(repoRoot, "dist", "index.js").replace(/\\/g, "/");
const hubEntryNative = path.join(repoRoot, "dist", "index.js");

function timestamp() {
  return new Date().toISOString().replace(/[:.]/g, "-");
}

/** Copy an existing, non-empty file to a fresh `<file>.bak-<ts>` and return its path, else null. */
function takeBackup(file) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  if (!(fs.existsSync(file) && fs.statSync(file).size > 0)) return null;
  // Unique even when one run writes the same file twice in a millisecond (config.toml takes the MCP entry, the
  // notify line and the compaction limit in turn): a reused name would lose the backup --undo restores from.
  const stem = `${file}.bak-${timestamp()}`;
  let backup = stem;
  for (let n = 1; fs.existsSync(backup); n++) backup = `${stem}-${n}`;
  fs.copyFileSync(file, backup);
  return backup;
}

/** Write through `<file>.<pid>.tmp` and a rename; a failed write or rename removes the temp file before it throws. */
export function atomicWrite(file, content) {
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(tmp, content, "utf8");
    fs.renameSync(tmp, file);
  } catch (e) {
    try {
      if (fs.statSync(tmp).isFile()) fs.rmSync(tmp);
    } catch {
      // Gone already, or not ours to remove (a directory); --undo also removes a temp file left next to a file it restores.
    }
    throw e;
  }
}

/** The temp files a write of `file` can leave (`<file>.<pid>.tmp`) when its process dies between write and rename. */
function leftoverTempFiles(file) {
  const dir = path.dirname(file);
  const base = path.basename(file);
  if (!fs.existsSync(dir)) return [];
  const pattern = new RegExp(`^${base.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\.\\d+\\.tmp$`);
  return fs
    .readdirSync(dir)
    .filter((n) => pattern.test(n))
    .map((n) => path.join(dir, n))
    .filter((p) => fs.statSync(p).isFile());
}

const BOM = "﻿";

/** A text file without its UTF-8 byte-order mark, which JSON.parse refuses. */
function readText(file) {
  const text = fs.readFileSync(file, "utf8");
  return text.startsWith(BOM) ? text.slice(1) : text;
}

/**
 * `content` in the shape of the file it replaces: CRLF line endings when the file had them, and its byte-order mark
 * when it had one. The JSON is rebuilt with LF; without this a CRLF file was rewritten as LF while the dry run diff,
 * which compares lines, showed only the added lines.
 */
export function inShapeOf(before, content) {
  let out = content;
  if (/\r\n/.test(before) && !/(^|[^\r])\n/.test(before)) out = out.replace(/\r?\n/g, "\r\n");
  if (before.startsWith(BOM) && !out.startsWith(BOM)) out = BOM + out;
  return out;
}

/**
 * Codex's home: `$CODEX_HOME` when it is set and this run is for the real home, else `<home>/.codex`. One resolver for
 * the MCP entry, the hooks and the compaction limit, so they all land in the config Codex reads.
 */
export function codexHomeFor(home) {
  return process.env.CODEX_HOME && path.resolve(home) === path.resolve(os.homedir()) ? process.env.CODEX_HOME : path.join(home, ".codex");
}

/**
 * The lines that change between `before` and `after`, as `- old` and `+ new` around the first and last line that differ.
 * Not a minimal diff: the files here are rewritten whole, so trimming the common head and tail is what keeps a dry run of
 * a large .claude.json readable, and it costs nothing on a big file.
 */
export function lineDiff(before, after) {
  const a = before.replace(/\r\n/g, "\n").split("\n");
  const b = after.replace(/\r\n/g, "\n").split("\n");
  let head = 0;
  while (head < a.length && head < b.length && a[head] === b[head]) head++;
  let tail = 0;
  while (tail < a.length - head && tail < b.length - head && a[a.length - 1 - tail] === b[b.length - 1 - tail]) tail++;
  if (head === a.length && head === b.length) return [];
  return [
    `@@ line ${head + 1}`,
    ...a.slice(head, a.length - tail).map((l) => `- ${l}`),
    ...b.slice(head, b.length - tail).map((l) => `+ ${l}`),
  ];
}

/** Where each applying run records the files it wrote and their backups, so --undo can put them back. */
export function backupManifestDir(home) {
  return path.join(hubDirIn(home), "install-backups");
}

/** The auto compaction trigger every CLI is set to at install: the design default, 70% of the context window. */
export const COMPACT_PERCENT = 70;

/** A Claude settings object with the auto compaction trigger set; every other key, and every other env variable, is kept. */
export function withClaudeCompaction(settings, percent = COMPACT_PERCENT) {
  const next = structuredClone(settings);
  if (next.env !== undefined && (next.env === null || typeof next.env !== "object" || Array.isArray(next.env))) {
    throw new Error('settings.json: "env" must be an object');
  }
  next.env = { ...(next.env ?? {}), CLAUDE_AUTOCOMPACT_PCT_OVERRIDE: String(percent) };
  return next;
}

/** The value of a top-level `key = value` line in a TOML document (before its first table), or null. */
function topLevelToml(text, key) {
  const firstTable = /^[ \t]*\[/m.exec(text);
  const top = firstTable ? text.slice(0, firstTable.index) : text;
  const m = new RegExp(`^[ \\t]*${key}[ \\t]*=[ \\t]*(.+?)[ \\t]*(#.*)?$`, "m").exec(top);
  return m ? m[1].replace(/^["']|["']$/g, "") : null;
}

/**
 * The context window, in tokens, Codex uses for the model this config.toml selects: `model_context_window` if the user set
 * one, else the `context_window` of that model in Codex's own model cache (models_cache.json next to config.toml). Null when
 * neither says, and the caller then needs --codex-context-window.
 */
export function codexContextWindow(configText, codexHome) {
  const set = Number(topLevelToml(configText, "model_context_window"));
  if (Number.isInteger(set) && set > 0) return { tokens: set, source: "model_context_window in config.toml" };
  const model = topLevelToml(configText, "model");
  try {
    const cache = JSON.parse(fs.readFileSync(path.join(codexHome, "models_cache.json"), "utf8"));
    const models = Array.isArray(cache.models) ? cache.models : [];
    const found = model ? models.find((m) => m?.slug === model) : null;
    if (found && Number.isInteger(found.context_window) && found.context_window > 0) {
      return { tokens: found.context_window, source: `context_window of ${model} in models_cache.json`, model };
    }
  } catch {
    // No cache, or one we cannot read: the caller asks for the window instead of guessing.
  }
  return null;
}

/** `text` (a Codex config.toml) with a top-level `model_auto_compact_token_limit` of `limit`, replacing any earlier value. */
export function withCodexCompaction(text, limit) {
  const line = `model_auto_compact_token_limit = ${limit}`;
  const firstTable = /^[ \t]*\[/m.exec(text);
  const at = firstTable ? firstTable.index : text.length;
  const top = text.slice(0, at);
  const existing = /^[ \t]*model_auto_compact_token_limit[ \t]*=.*$/m.exec(top);
  if (existing) return text.slice(0, existing.index) + line + text.slice(existing.index + existing[0].length);
  const sep = top.length && !top.endsWith("\n") ? "\n" : "";
  return top + sep + line + "\n" + (firstTable && !top.endsWith("\n\n") ? "\n" : "") + text.slice(at);
}

/** Parse a JSON config, naming the file when it is malformed (a bare SyntaxError does not say which). */
function readJson(file) {
  try {
    return JSON.parse(readText(file));
  } catch (e) {
    throw new Error(`${file}: not valid JSON, nothing was changed (${e instanceof Error ? e.message : String(e)})`);
  }
}

function readJsonOrEmpty(file) {
  return fs.existsSync(file) && readText(file).trim() ? readJson(file) : {};
}

const hookMarker = /hooks[\\/](codex|antigravity)[\\/](hook|stop|pre-tool-use)\.mjs/;
/** The policy hook in Codex's or agy's hooks file (the Claude one is matched with its marker by isPolicyHook). */
const policyHookMarker = /hooks[\\/](codex|antigravity)[\\/]pre-tool-use\.mjs/;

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

/**
 * The policy hook entry for Codex's or agy's hooks.json. Codex runs the command through a shell; agy's matcher is a regex
 * over the tool name, and `*` matches every tool. 10 s: the hook waits at most 3 s for the daemon
 * (hooks/policy/pre-tool-use.mjs), and agy's default is 30 s.
 */
export function policyHooksTemplate(provider, { daemonUrl = null, tokenFile = null, policyFile = null } = {}) {
  const fwd = (x) => x.replace(/\\/g, "/");
  const script = fwd(path.join(repoRoot, "hooks", provider, "pre-tool-use.mjs"));
  const extra = [...(daemonUrl ? [`--url "${daemonUrl}"`] : []), ...(tokenFile ? [`--token-file "${fwd(tokenFile)}"`] : []), ...(policyFile ? [`--policy "${fwd(policyFile)}"`] : [])].join(" ");
  const command = `node "${script}"${extra ? ` ${extra}` : ""}`;
  const entry = { hooks: [{ type: "command", command, timeout: 10 }] };
  return { hooks: { PreToolUse: [provider === "antigravity" ? { matcher: "*", ...entry } : entry] } };
}

/**
 * Where the policy step keeps each profile file as it was before the first policy install, byte for byte, so `off`
 * can put it back exactly (or delete it, when the install created it). One record per file, never overwritten by a
 * later install, removed by the uninstall that uses it. No `.bak-*` files are taken for the policy hook.
 */
export function pristineDir(home) {
  return path.join(hubDirIn(home), "policy-pristine");
}

const CREATED_PARENT = ".created-agent-hub-folder";

function pristinePaths(home, file) {
  const id = createHash("sha256").update(path.resolve(file).toLowerCase()).digest("hex").slice(0, 24);
  return { meta: path.join(pristineDir(home), `${id}.json`), copy: path.join(pristineDir(home), `${id}.orig`) };
}

/** Record `file` as it is now, unless a record exists already (a second install keeps the first). */
function savePristine(home, file) {
  const p = pristinePaths(home, file);
  if (fs.existsSync(p.meta)) return;
  const parent = path.dirname(pristineDir(home));
  const parentIsNew = !fs.existsSync(parent);
  fs.mkdirSync(pristineDir(home), { recursive: true });
  // A home with no ~/.openprojects gets it only for this store; the last restore takes it away again.
  if (parentIsNew) fs.writeFileSync(path.join(pristineDir(home), CREATED_PARENT), "");
  const existed = fs.existsSync(file);
  if (existed) fs.copyFileSync(file, p.copy);
  fs.writeFileSync(p.meta, JSON.stringify({ file: path.resolve(file), existed, dirExisted: fs.existsSync(path.dirname(file)) }, null, 2) + "\n");
}

/** JSON with its keys sorted, to compare two parsed files whatever order their keys were written in. */
function stable(v) {
  if (Array.isArray(v)) return `[${v.map(stable).join(",")}]`;
  if (v && typeof v === "object") return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${stable(v[k])}`).join(",")}}`;
  return JSON.stringify(v);
}

/**
 * The uninstall of one file with a pristine record: when the file without the policy hook is the same JSON as before the
 * install (both read through the same removal, so an empty `hooks` the removal drops still counts as the same), the
 * original bytes go back (or the file goes, if the install created it, and its folder, if that was created
 * too). When something else changed in between, only the hook is taken out. The record is removed either way.
 */
function restorePristine(home, file, next, writeNormalised, remove = (x) => x) {
  const p = pristinePaths(home, file);
  if (!fs.existsSync(p.meta)) return null;
  const meta = JSON.parse(fs.readFileSync(p.meta, "utf8"));
  const original = meta.existed ? fs.readFileSync(p.copy) : null;
  let before = {};
  try {
    const text = original ? original.toString("utf8").replace(/^\uFEFF/, "").trim() : "";
    before = text ? JSON.parse(text) : {};
  } catch {
    before = undefined;
  }
  let status;
  if (before !== undefined && stable(remove(before)) === stable(next)) {
    if (original) {
      const tmp = `${file}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, original);
      fs.renameSync(tmp, file);
    } else {
      fs.rmSync(file, { force: true });
      const dir = path.dirname(file);
      if (!meta.dirExisted && fs.existsSync(dir) && fs.readdirSync(dir).length === 0) fs.rmdirSync(dir);
    }
    status = original ? "restored" : "removed";
  } else {
    writeNormalised();
    status = "updated_changed_since_install";
  }
  fs.rmSync(p.meta, { force: true });
  fs.rmSync(p.copy, { force: true });
  try {
    const left = fs.readdirSync(pristineDir(home));
    if (left.every((n) => n === CREATED_PARENT)) {
      fs.rmSync(pristineDir(home), { recursive: true, force: true });
      const parent = path.dirname(pristineDir(home));
      if (left.includes(CREATED_PARENT) && fs.readdirSync(parent).length === 0) fs.rmdirSync(parent);
    }
  } catch {
    // Not there.
  }
  return status;
}

/** `existing` without the policy hook entries (and without an event left empty by that); every other hook is kept. */
export function removePolicyHooks(existing) {
  const out = { ...existing, hooks: { ...(existing.hooks ?? {}) } };
  for (const [event, entries] of Object.entries(out.hooks)) {
    if (!Array.isArray(entries)) continue;
    const kept = entries.filter((e) => !(e.hooks ?? []).some((h) => policyHookMarker.test(String(h.command ?? ""))));
    if (kept.length) out.hooks[event] = kept;
    else if (entries.length) delete out.hooks[event];
  }
  if (Object.keys(out.hooks).length === 0) delete out.hooks;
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

/** The Claude Code profiles on this machine: ~/.claude, every CLAUDE_CONFIG_DIR a provider in ~/.openprojects/config.json uses, and ~/.claude-* directories. */
/** The `env` of every provider in the hub config (`<home>/.agent-hub/config.json` unless named): where second accounts live. */
function providerEnvs(home, hubConfig = null) {
  try {
    const cfg = JSON.parse(fs.readFileSync(hubConfig ?? path.join(hubDirIn(home), "config.json"), "utf8").replace(/^\uFEFF/, ""));
    return Object.values(cfg.providers ?? {}).map((p) => (p && typeof p.env === "object" && p.env) || {});
  } catch {
    return [];
  }
}

/**
 * The Codex homes on this machine: the default one (codexHomeFor), every provider's CODEX_HOME (`codex-b`), and
 * `~/.codex-*` folders. Only folders that exist.
 */
export function discoverCodexHomes(home, hubConfig = null) {
  const found = new Map();
  const add = (dir) => fs.existsSync(dir) && found.set(path.resolve(dir).toLowerCase(), path.resolve(dir));
  add(codexHomeFor(home));
  for (const env of providerEnvs(home, hubConfig)) if (typeof env.CODEX_HOME === "string") add(env.CODEX_HOME);
  try {
    for (const name of fs.readdirSync(home)) if (/^\.codex-[\w.-]+$/.test(name) && fs.statSync(path.join(home, name)).isDirectory()) add(path.join(home, name));
  } catch {
    // Unreadable home.
  }
  return [...found.values()];
}

/** agy's `.gemini` folders: the home's, and the one in every provider's USERPROFILE or HOME (`agy-b`). Only existing ones. */
export function discoverGeminiDirs(home, hubConfig = null) {
  const found = new Map();
  const add = (dir) => fs.existsSync(dir) && found.set(path.resolve(dir).toLowerCase(), path.resolve(dir));
  add(path.join(home, ".gemini"));
  for (const env of providerEnvs(home, hubConfig)) {
    for (const k of ["USERPROFILE", "HOME"]) if (typeof env[k] === "string") add(path.join(env[k], ".gemini"));
  }
  return [...found.values()];
}

export function discoverClaudeProfiles(home, hubConfig = null) {
  const found = new Map();
  const add = (dir) => found.set(path.resolve(dir).toLowerCase(), path.resolve(dir));
  const main = path.join(home, ".claude");
  add(main);
  for (const env of providerEnvs(home, hubConfig)) if (typeof env.CLAUDE_CONFIG_DIR === "string") add(env.CLAUDE_CONFIG_DIR);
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

/** The Claude policy hook: PreToolUse on every tool, in exec form, marked as ours. */
function claudePolicyEntry(opts) {
  const entry = claudeHookEntry("pre-tool-use.mjs", opts);
  // The policy file, for the offline fallback (rules marked fail_closed), before the marker.
  if (opts.policyFile) entry.args.splice(entry.args.length - 1, 0, "--policy", opts.policyFile.replace(/\\/g, "/"));
  return { ...entry, timeout: 10 };
}

/** A policy hook this script wrote: the marker and hooks/claude/pre-tool-use.mjs. */
function isPolicyHook(h) {
  if (typeof h?.command !== "string" || !Array.isArray(h.args)) return false;
  const parts = [h.command, ...h.args.map(String)];
  return parts.includes(HUB_HOOK_MARKER) && parts.join(" ").replace(/\\/g, "/").includes("hooks/claude/pre-tool-use.mjs");
}

/** Put the policy hook into a Claude settings object (one copy, current command), leaving every other hook alone. */
export function installClaudePolicyHook(settings, opts = {}) {
  const next = removeClaudePolicyHook(settings);
  next.hooks = next.hooks ?? {};
  const groups = Array.isArray(next.hooks.PreToolUse) ? next.hooks.PreToolUse : [];
  next.hooks.PreToolUse = [...groups, { matcher: "*", hooks: [claudePolicyEntry(opts)] }];
  return next;
}

/** Take the policy hook out of a Claude settings object and nothing else. */
export function removeClaudePolicyHook(settings) {
  const next = structuredClone(settings);
  if (!next.hooks || typeof next.hooks !== "object" || !Array.isArray(next.hooks.PreToolUse)) return next;
  const kept = [];
  for (const group of next.hooks.PreToolUse) {
    if (!Array.isArray(group?.hooks)) {
      kept.push(group);
      continue;
    }
    const hooks = group.hooks.filter((h) => !isPolicyHook(h));
    if (hooks.length) kept.push({ ...group, hooks });
    else if (hooks.length === group.hooks.length) kept.push(group);
  }
  if (kept.length) next.hooks.PreToolUse = kept;
  else delete next.hooks.PreToolUse;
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
  /** Archive folder for stopped runs. None by default: archiving stays off unless the caller names a folder. */
  archiveDir = null,
  daemonPort = 8786,
  // The communication contract's hooks (WP4) are off unless asked for: `--hooks` on the command line.
  hooks = false,
  /** Claude profile directories to configure. Default: every one found (discoverClaudeProfiles). */
  claudeProfiles = null,
  /** Install the SessionStart, Stop and Notification hooks (hooks/claude) into each Claude profile. Off unless asked. */
  claudeHooks = false,
  /** Install the PreToolUse policy hook into every Claude profile, Codex and agy (with uninstall: remove it). */
  policyHooks = false,
  /** With policyHooks: the policy file the hooks read when the hub is down (fail_closed rules). */
  policyFile = null,
  /** The hub config whose providers name second-account homes; default `<home>/.agent-hub/config.json`. */
  hubConfig = null,
  /** The hub config and the MCP entries (steps 1 to 4). Off for setup.js enable guardrails, which only touches hooks. */
  mcpEntries = true,
  /** With claudeHooks: remove the hub's hooks instead of installing them (only marked entries). */
  uninstall = false,
  /** With uninstall: put back the newest backup of settings.json taken before the hooks were installed, instead of editing it. */
  restoreBackup = false,
  /** Where the hooks find the daemon when it is not the default. */
  daemonUrl = null,
  tokenFile = null,
  /** Set the auto compaction trigger to COMPACT_PERCENT in every Claude profile and in Codex. Off unless asked: `--compact`. */
  compact = false,
  /** With compact: the Codex context window in tokens, when neither config.toml nor Codex's model cache names it. */
  codexContextWindowTokens = null,
} = {}) {
  if (apply) {
    // A dry run reads and parses every config and merges every hook file without writing. A
    // malformed one throws here, before the first write, so no failure leaves a partial install.
    syncCliConfigs({ home, apply: false, archiveDir, daemonPort, hooks, claudeProfiles, claudeHooks, policyHooks, policyFile, hubConfig, mcpEntries, uninstall, restoreBackup, daemonUrl, tokenFile, compact, codexContextWindowTokens });
  }
  const results = [];
  // Every file this run writes, with the backup taken first, so --undo can put the run back (journal) and a dry run can
  // show what would change (lastDiff, attached to the result reported right after the write).
  const journal = [];
  let manifest = null;
  // Rewritten after every write, not once at the end: a later write can still throw (on Windows a running app holding
  // its config makes renameSync fail with EPERM or EBUSY), and the files changed before it must stay undoable. Without
  // this, --undo would pick the previous run's manifest and restore older backups over this run's changes.
  const recordManifest = (status) => {
    if (!manifest) {
      fs.mkdirSync(backupManifestDir(home), { recursive: true });
      manifest = path.join(backupManifestDir(home), `${timestamp()}.json`);
    }
    fs.writeFileSync(manifest, JSON.stringify({ createdAt: new Date().toISOString(), status, files: journal }, null, 2) + "\n", "utf8");
  };
  let lastDiff = null;
  const write = (file, rebuilt) => {
    const existed = fs.existsSync(file);
    const before = existed ? fs.readFileSync(file, "utf8") : "";
    const content = inShapeOf(before, rebuilt);
    if (!apply) {
      lastDiff = { file, lines: lineDiff(before, content) };
      return null;
    }
    const backup = takeBackup(file);
    // Journaled before the write, so a write that fails (or a run killed between the temp file and the rename) is
    // still in the manifest, and --undo restores it from the backup and removes any temp file it left.
    if (!journal.some((j) => j.file === file)) {
      journal.push({ file, backup, existed, emptyBefore: existed && !before.length });
      recordManifest("partial");
    }
    atomicWrite(file, content);
    return backup;
  };
  const push = (r) => {
    if (lastDiff && lastDiff.file === r.file && /^would_/.test(r.status)) r.diff = lastDiff.lines;
    lastDiff = null;
    results.push(r);
  };

  // 1. ~/.openprojects/config.json
  if (mcpEntries) {
    const file = path.join(hubDirIn(home), "config.json");
    const existing = fs.existsSync(file) ? readJson(file) : {};
    const next = {
      ...existing,
      // Archiving is opt in. Without a folder from the caller or the existing file, neither key is written, and the
      // hub's config loader then leaves archiveOnStop off (it follows archiveDir).
      archiveDir: existing.archiveDir ?? archiveDir ?? undefined,
      archiveOnStop: existing.archiveOnStop ?? (archiveDir ? true : undefined),
      daemonPort: existing.daemonPort ?? daemonPort,
    };
    const changed = JSON.stringify(existing) !== JSON.stringify(next);
    const backup = changed ? write(file, JSON.stringify(next, null, 2) + "\n") : null;
    push({ target: "agent-hub-config", file, status: changed ? (apply ? "updated" : "would_update") : "unchanged", backup });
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
      const skip = (target, f, e) => push({ target, file: f, status: "skipped_invalid_json", error: e instanceof Error ? e.message : String(e) });

      if (mcpEntries && !(claudeHooks && uninstall)) {
        try {
          if (fs.existsSync(file)) {
            const data = JSON.parse(readText(file));
            data.mcpServers = data.mcpServers ?? {};
            const prev = hubEntry(data.mcpServers);
            const next = {
              type: "stdio",
              command: prev.command ?? "node",
              args: prev.args ?? [hubEntryForward],
              env: withClientCli(prev.env, "claude-code"),
            };
            const changed = JSON.stringify(prev) !== JSON.stringify(next) || isRenamed(data.mcpServers);
            setHubEntry(data.mcpServers, next);
            const backup = changed ? write(file, JSON.stringify(data, null, 2) + "\n") : null;
            push({ target: label, file, status: changed ? (apply ? "updated" : "would_update") : "unchanged", backup });
          } else {
            push({ target: label, file, status: "not_installed" });
          }
        } catch (e) {
          skip(label, file, e);
        }
      }

      if (claudeHooks) {
        const settingsFile = path.join(dir, "settings.json");
        const target = `${label}-hooks`;
        if (!fs.existsSync(dir)) {
          push({ target, file: settingsFile, status: "not_installed" });
          continue;
        }
        try {
          if (uninstall && restoreBackup) {
            const backupFile = fs.existsSync(settingsFile) ? newestCleanBackup(settingsFile) : null;
            if (!backupFile) {
              push({ target, file: settingsFile, status: "no_clean_backup" });
              continue;
            }
            const current = fs.readFileSync(settingsFile, "utf8");
            const backup = write(settingsFile, fs.readFileSync(backupFile, "utf8"));
            push({ target, file: settingsFile, status: apply ? "restored" : "would_restore", restoredFrom: backupFile, backup, replaced: current.length });
            continue;
          }
          const text = fs.existsSync(settingsFile) ? fs.readFileSync(settingsFile, "utf8").trim() : "";
          const existing = text ? JSON.parse(text) : {};
          const next = uninstall ? removeClaudeHooks(existing) : installClaudeHooks(existing, { daemonUrl, tokenFile });
          const changed = JSON.stringify(existing) !== JSON.stringify(next);
          const backup = changed ? write(settingsFile, JSON.stringify(next, null, 2) + "\n") : null;
          push({ target, file: settingsFile, status: changed ? (apply ? "updated" : "would_update") : "unchanged", backup });
        } catch (e) {
          skip(target, settingsFile, e);
        }
      }
    }
  }

  // 3. OpenAI Codex CLI & Desktop (~/.codex/config.toml, or $CODEX_HOME/config.toml: codexHomeFor)
  if (mcpEntries) {
    const file = path.join(codexHomeFor(home), "config.toml");
    if (fs.existsSync(file)) {
      const original = fs.readFileSync(file, "utf8");
      // An `agent-hub` entry from before the rename becomes `openprojects`, command and args kept; with both present, the old one is left alone.
      const renamed = /\[mcp_servers\.agent-hub[\].]/.test(original) && !/\[mcp_servers\.openprojects[\].]/.test(original);
      const raw = renamed
        ? original
            .replace(/\[mcp_servers\.agent-hub\.env\]/g, "[mcp_servers.openprojects.env]")
            .replace(/\[mcp_servers\.agent-hub\]/g, "[mcp_servers.openprojects]")
            .replace(/^AGENT_HUB_CLIENT_CLI(\s*=)/m, "OPENPROJECTS_CLIENT_CLI$1")
        : original;
      const hasEnvBlock = /\[mcp_servers\.openprojects\.env\]/.test(raw);
      const hasClientCli = /(?:OPENPROJECTS|AGENT_HUB)_CLIENT_CLI\s*=/.test(raw);
      let next = raw;
      let changed = renamed;
      if (!hasClientCli) {
        if (hasEnvBlock) {
          next = raw.replace(
            /(\[mcp_servers\.openprojects\.env\]\r?\n)/,
            `$1OPENPROJECTS_CLIENT_CLI = "codex"\n`,
          );
          changed = true;
        } else if (/\[mcp_servers\.openprojects\]/.test(raw)) {
          next = raw.replace(
            /(\[mcp_servers\.openprojects\][\s\S]*?)(\r?\n\[|\s*$)/,
            (m, section, tail) => `${section.trimEnd()}\n\n[mcp_servers.openprojects.env]\nOPENPROJECTS_CLIENT_CLI = "codex"\n${tail}`,
          );
          changed = true;
        } else {
          next =
            raw.trimEnd() +
            `\n\n[mcp_servers.openprojects]\nstartup_timeout_sec = 60\ncommand = '${process.execPath}'\nargs = ['${hubEntryNative}']\n\n[mcp_servers.openprojects.env]\nOPENPROJECTS_CLIENT_CLI = "codex"\n`;
          changed = true;
        }
      }
      const backup = changed ? write(file, next) : null;
      push({ target: "codex", file, status: changed ? (apply ? "updated" : "would_update") : "unchanged", backup });
    } else {
      push({ target: "codex", file, status: "not_installed" });
    }
  }

  // 4. Google Antigravity CLI (~/.gemini/config/mcp_config.json)
  if (mcpEntries) {
    const file = path.join(home, ".gemini", "config", "mcp_config.json");
    const dirExists = fs.existsSync(path.join(home, ".gemini"));
    if (dirExists) {
      let data = {};
      if (fs.existsSync(file)) {
        const text = fs.readFileSync(file, "utf8").trim();
        if (text) data = readJson(file);
      }
      data.mcpServers = data.mcpServers ?? {};
      const prev = hubEntry(data.mcpServers);
      const next = {
        command: prev.command ?? "node",
        args: prev.args ?? [hubEntryForward],
        timeoutSeconds: prev.timeoutSeconds ?? 600,
        env: withClientCli(prev.env, "antigravity"),
      };
      const changed = JSON.stringify(prev) !== JSON.stringify(next) || isRenamed(data.mcpServers);
      setHubEntry(data.mcpServers, next);
      const backup = changed ? write(file, JSON.stringify(data, null, 2) + "\n") : null;
      push({ target: "antigravity", file, status: changed ? (apply ? "updated" : "would_update") : "unchanged", backup });
    } else {
      push({ target: "antigravity", file, status: "not_installed" });
    }
  }

  // 4b. Codex and Antigravity hooks for the communication contract (only with `hooks: true`).
  if (hooks) {
    const codexHome = codexHomeFor(home);
    if (fs.existsSync(codexHome)) {
      const cfg = path.join(codexHome, "config.toml");
      const raw = fs.existsSync(cfg) ? fs.readFileSync(cfg, "utf8") : "";
      const n = withCodexNotify(raw);
      const changed = n.text !== raw;
      const backup = changed ? write(cfg, n.text) : null;
      push({
        target: "codex-notify",
        file: cfg,
        status: n.status === "foreign" ? "skipped_existing_notify" : changed ? (apply ? "updated" : "would_update") : "unchanged",
        backup,
      });

      const file = path.join(codexHome, "hooks.json");
      const prev = readJsonOrEmpty(file);
      const next = mergeHooks(prev, hooksTemplate("codex"));
      const hooksChanged = JSON.stringify(prev) !== JSON.stringify(next);
      const hooksBackup = hooksChanged ? write(file, JSON.stringify(next, null, 2) + "\n") : null;
      push({ target: "codex-hooks", file, status: hooksChanged ? (apply ? "updated" : "would_update") : "unchanged", backup: hooksBackup, note: "Codex asks you to trust a new hook once, in the TUI" });
    } else {
      push({ target: "codex-hooks", file: codexHome, status: "not_installed" });
    }

    if (fs.existsSync(path.join(home, ".gemini"))) {
      const file = path.join(home, ".gemini", "config", "hooks.json");
      const prev = readJsonOrEmpty(file);
      const next = mergeHooks(prev, hooksTemplate("antigravity"));
      const changed = JSON.stringify(prev) !== JSON.stringify(next);
      const backup = changed ? write(file, JSON.stringify(next, null, 2) + "\n") : null;
      push({ target: "antigravity-hooks", file, status: changed ? (apply ? "updated" : "would_update") : "unchanged", backup });
    } else {
      push({ target: "antigravity-hooks", file: path.join(home, ".gemini"), status: "not_installed" });
    }
  }

  // 4d. The PreToolUse policy hook (only with `policyHooks: true`): every Claude profile, Codex, agy. No `.bak-*`
  // files and no --undo journal: the pristine record (savePristine) is what `off policy` restores from.
  if (policyHooks) {
    const policyFileWrite = (file, existing, next, remove) => {
      const changed = stable(existing) !== stable(next) || !fs.existsSync(file);
      if (!apply) {
        if (uninstall && fs.existsSync(pristinePaths(home, file).meta)) return { status: "would_restore" };
        if (changed) write(file, JSON.stringify(next, null, 2) + "\n");
        return { status: changed ? "would_update" : "unchanged" };
      }
      const normalised = () => {
        fs.mkdirSync(path.dirname(file), { recursive: true });
        const before = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "";
        atomicWrite(file, inShapeOf(before, JSON.stringify(next, null, 2) + "\n"));
      };
      if (uninstall) {
        const restored = restorePristine(home, file, next, normalised, remove);
        if (restored) return { status: restored };
        if (stable(existing) !== stable(next)) {
          normalised();
          return { status: "updated" };
        }
        return { status: "unchanged" };
      }
      if (stable(existing) === stable(next) && fs.existsSync(file)) return { status: "unchanged" };
      savePristine(home, file);
      normalised();
      return { status: "updated" };
    };
    const mainDir = path.resolve(path.join(home, ".claude"));
    for (const dir of (claudeProfiles ?? discoverClaudeProfiles(home, hubConfig)).map((d) => path.resolve(d))) {
      const target = dir === mainDir ? "claude-code-policy-hook" : `claude-code:${path.basename(dir).replace(/^\.claude-?/, "") || path.basename(dir)}-policy-hook`;
      const file = path.join(dir, "settings.json");
      if (!fs.existsSync(dir)) {
        push({ target, file, status: "not_installed" });
        continue;
      }
      try {
        const text = fs.existsSync(file) ? fs.readFileSync(file, "utf8").replace(/^\uFEFF/, "").trim() : "";
        const existing = text ? JSON.parse(text) : {};
        const next = uninstall ? removeClaudePolicyHook(existing) : installClaudePolicyHook(existing, { daemonUrl, tokenFile, policyFile });
        if (uninstall && !fs.existsSync(file)) {
          push({ target, file, status: "unchanged" });
          continue;
        }
        push({ target, file, ...policyFileWrite(file, existing, next, removeClaudePolicyHook) });
      } catch (e) {
        push({ target, file, status: "skipped_invalid_json", error: e instanceof Error ? e.message : String(e) });
      }
    }
    // Every Codex home and every agy home, second accounts included (codex-b's CODEX_HOME, agy-b's USERPROFILE).
    const mainCodex = path.resolve(codexHomeFor(home)).toLowerCase();
    const mainGemini = path.resolve(path.join(home, ".gemini")).toLowerCase();
    const codexHomes = discoverCodexHomes(home, hubConfig);
    const geminiDirs = discoverGeminiDirs(home, hubConfig);
    const others = [
      ...(codexHomes.length ? codexHomes : [codexHomeFor(home)]).map((dir) => [
        path.resolve(dir).toLowerCase() === mainCodex ? "codex-policy-hook" : `codex-policy-hook:${path.basename(dir)}`,
        dir,
        path.join(dir, "hooks.json"),
        "codex",
        "Codex asks you to trust a new hook once, in the TUI (/hooks)",
      ]),
      ...(geminiDirs.length ? geminiDirs : [path.join(home, ".gemini")]).map((dir) => [
        path.resolve(dir).toLowerCase() === mainGemini ? "antigravity-policy-hook" : `antigravity-policy-hook:${path.basename(path.dirname(dir))}`,
        dir,
        path.join(dir, "config", "hooks.json"),
        "antigravity",
        undefined,
      ]),
    ];
    for (const [target, dir, file, provider, note] of others) {
      if (!fs.existsSync(dir)) {
        push({ target, file: dir, status: "not_installed" });
        continue;
      }
      try {
        if (uninstall && !fs.existsSync(file)) {
          push({ target, file, status: "unchanged" });
          continue;
        }
        const prev = readJsonOrEmpty(file);
        const next = uninstall ? removePolicyHooks(prev) : mergeHooks(prev, policyHooksTemplate(provider, { daemonUrl, tokenFile, policyFile }));
        push({ target, file, ...policyFileWrite(file, prev, next, removePolicyHooks), ...(note && !uninstall ? { note } : {}) });
      } catch (e) {
        push({ target, file, status: "skipped_invalid_json", error: e instanceof Error ? e.message : String(e) });
      }
    }
  }

  // 4c. The auto compaction trigger (only with `compact: true`). docs/install/cli-settings.md says what each key does and cites the vendor.
  if (compact) {
    const mainDir = path.resolve(path.join(home, ".claude"));
    for (const dir of (claudeProfiles ?? discoverClaudeProfiles(home)).map((d) => path.resolve(d))) {
      const target = dir === mainDir ? "claude-code-compaction" : `claude-code:${path.basename(dir).replace(/^\.claude-?/, "") || path.basename(dir)}-compaction`;
      const file = path.join(dir, "settings.json");
      if (!fs.existsSync(dir)) {
        push({ target, file, status: "not_installed" });
        continue;
      }
      try {
        const text = fs.existsSync(file) ? fs.readFileSync(file, "utf8").trim() : "";
        const existing = text ? JSON.parse(text) : {};
        const next = withClaudeCompaction(existing);
        const changed = JSON.stringify(existing) !== JSON.stringify(next);
        const backup = changed ? write(file, JSON.stringify(next, null, 2) + "\n") : null;
        const previous = existing.env?.CLAUDE_AUTOCOMPACT_PCT_OVERRIDE;
        push({ target, file, status: changed ? (apply ? "updated" : "would_update") : "unchanged", backup, ...(changed && previous !== undefined ? { previous } : {}) });
      } catch (e) {
        push({ target, file, status: "skipped_invalid_json", error: e instanceof Error ? e.message : String(e) });
      }
    }

    const codexHome = codexHomeFor(home);
    const cfg = path.join(codexHome, "config.toml");
    if (!fs.existsSync(codexHome)) {
      push({ target: "codex-compaction", file: cfg, status: "not_installed" });
    } else {
      const raw = fs.existsSync(cfg) ? fs.readFileSync(cfg, "utf8") : "";
      const given = Number(codexContextWindowTokens);
      const window = Number.isInteger(given) && given > 0 ? { tokens: given, source: "--codex-context-window" } : codexContextWindow(raw, codexHome);
      if (!window) {
        push({
          target: "codex-compaction",
          file: cfg,
          status: "needs_context_window",
          note: "Neither model_context_window in config.toml nor Codex's models_cache.json names the window; pass --codex-context-window <tokens>",
        });
      } else {
        const limit = Math.floor((window.tokens * COMPACT_PERCENT) / 100);
        const next = withCodexCompaction(raw, limit);
        const changed = next !== raw;
        const backup = changed ? write(cfg, next) : null;
        push({
          target: "codex-compaction",
          file: cfg,
          status: changed ? (apply ? "updated" : "would_update") : "unchanged",
          backup,
          note: `model_auto_compact_token_limit = ${limit}: ${COMPACT_PERCENT}% of ${window.tokens} tokens (${window.source}); run again after changing the model`,
        });
      }
    }

    push({
      target: "antigravity-compaction",
      file: path.join(home, ".gemini", "antigravity-cli", "settings.json"),
      status: "no_setting",
      note: "agy has no documented compaction threshold; it compacts near the model's context limit on its own. Nothing was changed.",
    });
  }

  // 5. Cursor (~/.cursor/mcp.json — only update if file already exists)
  if (mcpEntries) {
    const file = path.join(home, ".cursor", "mcp.json");
    if (fs.existsSync(file)) {
      // An empty or whitespace-only file (Cursor leaves a 0-byte one) is an empty config, as for the other CLIs.
      const data = readJsonOrEmpty(file);
      data.mcpServers = data.mcpServers ?? {};
      const prev = hubEntry(data.mcpServers);
      const next = {
        command: prev.command ?? "node",
        args: prev.args ?? [hubEntryForward],
        env: withClientCli(prev.env, "cursor"),
      };
      const changed = JSON.stringify(prev) !== JSON.stringify(next) || isRenamed(data.mcpServers);
      setHubEntry(data.mcpServers, next);
      const backup = changed ? write(file, JSON.stringify(data, null, 2) + "\n") : null;
      push({ target: "cursor", file, status: changed ? (apply ? "updated" : "would_update") : "unchanged", backup });
    } else {
      push({ target: "cursor", file, status: "skipped_no_mcp_json" });
    }
  }

  // 6. OpenCode (~/.config/opencode/opencode.json — only update if local file exists)
  if (mcpEntries) {
    const file = path.join(home, ".config", "opencode", "opencode.json");
    if (fs.existsSync(file)) {
      const data = readJson(file);
      data.mcp = data.mcp ?? {};
      const prev = hubEntry(data.mcp);
      const next = {
        type: "local",
        command: prev.command ?? ["node", hubEntryForward],
        enabled: true,
        environment: withClientCli(prev.environment, "opencode"),
      };
      const changed = JSON.stringify(prev) !== JSON.stringify(next) || isRenamed(data.mcp);
      setHubEntry(data.mcp, next);
      const backup = changed ? write(file, JSON.stringify(data, null, 2) + "\n") : null;
      push({ target: "opencode", file, status: changed ? (apply ? "updated" : "would_update") : "unchanged", backup });
    } else {
      push({ target: "opencode", file, status: "skipped_remote_or_absent" });
    }
  }

  if (apply && journal.length) {
    recordManifest("complete");
    results.push({ target: "undo-manifest", file: manifest, status: "written", note: "node scripts/sync-cli-configs.mjs --undo --apply puts these files back" });
  }
  return results;
}

/**
 * Put back every file the newest applying run wrote: from the backup it took, or by deleting a file that run created.
 * The file as it is now is backed up first, so an undo can itself be undone by hand. The manifest is renamed
 * `<name>.undone` once every file is restored, so the next --undo reaches the run before it.
 */
export function undoLastRun({ home = os.homedir(), apply = false } = {}) {
  const dir = backupManifestDir(home);
  const manifests = fs.existsSync(dir) ? fs.readdirSync(dir).filter((n) => n.endsWith(".json")).sort() : [];
  if (!manifests.length) return [{ target: "undo", file: dir, status: "nothing_to_undo" }];
  const manifest = path.join(dir, manifests[manifests.length - 1]);
  const { files } = readJson(manifest);
  const results = [];
  for (const entry of [...files].reverse()) {
    const { file, backup, existed, emptyBefore } = entry;
    const current = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : null;
    if (backup && !fs.existsSync(backup)) {
      results.push({ target: "undo", file, status: "backup_missing", backup });
      continue;
    }
    const restored = backup ? fs.readFileSync(backup, "utf8") : existed && emptyBefore ? "" : null;
    // Temp files a failed or killed write of this file left behind (`<file>.<pid>.tmp`); they go with the undo.
    const temps = leftoverTempFiles(file);
    const tempNote = temps.length ? { tempFiles: temps } : {};
    if (!apply) {
      results.push({ target: "undo", file, status: restored === null ? "would_delete" : "would_restore", restoredFrom: backup ?? null, diff: lineDiff(current ?? "", restored ?? ""), ...tempNote });
      continue;
    }
    const saved = current !== null && current.length ? `${file}.bak-${timestamp()}` : null;
    if (saved) fs.copyFileSync(file, saved);
    if (restored === null) {
      if (current !== null) fs.rmSync(file);
      results.push({ target: "undo", file, status: "deleted", backup: saved, ...tempNote });
    } else {
      atomicWrite(file, restored);
      results.push({ target: "undo", file, status: "restored", restoredFrom: backup ?? null, backup: saved, ...tempNote });
    }
    for (const t of temps) fs.rmSync(t, { force: true });
  }
  if (apply && !results.some((r) => r.status === "backup_missing")) fs.renameSync(manifest, `${manifest}.undone`);
  results.push({ target: "undo-manifest", file: manifest, status: apply ? "used" : "would_use" });
  return results;
}

const SWITCHES = ["--apply", "--dry-run", "--undo", "--compact", "--hooks", "--claude-hooks", "--policy-hooks", "--no-mcp", "--uninstall", "--restore-backup"];
const VALUE_FLAGS = ["--home", "--claude-profile", "--daemon-url", "--token-file", "--codex-context-window"];
const USAGE = `usage: node scripts/sync-cli-configs.mjs [--apply] [--compact] [--hooks] [--claude-hooks [--uninstall [--restore-backup]]] [--policy-hooks [--uninstall]] [--no-mcp]
       [--claude-profile <dir>]... [--daemon-url <url>] [--token-file <file>] [--codex-context-window <tokens>] [--home <dir>]
       node scripts/sync-cli-configs.mjs --undo [--apply] [--home <dir>]
Without --apply every run is a dry run. --home <dir> works on a sandbox home instead of the real one.`;

/**
 * The first argument this script does not know, or a value flag with no value after it, else null. Checked before
 * anything runs: an unknown flag (`--help`) used to fall through to a dry run against the real home.
 */
export function badArgument(args) {
  for (let i = 0; i < args.length; i++) {
    if (SWITCHES.includes(args[i])) continue;
    if (VALUE_FLAGS.includes(args[i])) {
      // An empty value (`--home ""`) counts as missing: as a home it made every target relative to the current folder.
      if (i + 1 >= args.length || args[i + 1].startsWith("--") || args[i + 1].trim() === "") return `${args[i]} needs a value`;
      i++;
      continue;
    }
    return `unknown argument: ${args[i]}`;
  }
  return null;
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
  const bad = badArgument(process.argv.slice(2));
  if (bad) {
    console.error(`${bad}\n${USAGE}`);
    process.exit(2);
  }
  const apply = process.argv.includes("--apply") && !process.argv.includes("--dry-run");
  const flag = (name) => (process.argv.includes(name) ? process.argv[process.argv.indexOf(name) + 1] : null);
  const profiles = process.argv.flatMap((a, i) => (a === "--claude-profile" ? [process.argv[i + 1]] : []));
  if (process.argv.includes("--undo")) {
    const out = undoLastRun({ apply, home: flag("--home") ?? os.homedir() });
    console.log(JSON.stringify({ mode: apply ? "undo" : "undo-dry-run", results: out }, null, 2));
    process.exit(0);
  }
  const out = syncCliConfigs({
    compact: process.argv.includes("--compact"),
    codexContextWindowTokens: flag("--codex-context-window"),
    apply,
    hooks: process.argv.includes("--hooks"),
    claudeHooks: process.argv.includes("--claude-hooks"),
    policyHooks: process.argv.includes("--policy-hooks"),
    mcpEntries: !process.argv.includes("--no-mcp"),
    uninstall: process.argv.includes("--uninstall"),
    restoreBackup: process.argv.includes("--restore-backup"),
    claudeProfiles: profiles.length ? profiles : null,
    daemonUrl: flag("--daemon-url"),
    tokenFile: flag("--token-file"),
    home: flag("--home") ?? os.homedir(),
  });
  console.log(JSON.stringify({ mode: apply ? "apply" : "dry-run", results: out }, null, 2));
}
