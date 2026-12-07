import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { ProviderConfig } from "./types.js";

/**
 * example's example 2 (7 Dec 2026): no gatekeeping of tools for workers. A hub-started worker gets the MCP servers of the
 * profile it runs in, like a session the person starts by hand, minus any server that is another agent-hub: a worker
 * that starts a second hub would run a second top-level hub of its own, beside the uplink the hub already gives it.
 *
 * Each CLI gets the same rule its own way:
 * - Claude: the adapter keeps `strictMcpConfig` (so Claude Code adds nothing on its own) and the hub passes the
 *   profile's servers, filtered, as `_meta.claudeCode.options.mcpServers`.
 * - Codex: Codex loads its config.toml itself, so when that file names an agent-hub the hub starts Codex with CODEX_HOME
 *   pointing at a mirror of the real home whose config.toml leaves it out (codexHomeMirror says why a per-session
 *   override is not enough). Sign-in, sessions and history stay in the real home.
 * - Antigravity: `agy acp` loads ~/.gemini/config/mcp_config.json and has no per-session switch, so when that file
 *   names an agent-hub the hub starts agy with `--gemini-dir` pointing at a mirror of ~/.gemini whose mcp_config.json
 *   leaves it out. Everything else in the mirror links to the real folder, so conversations stay where agy keeps them.
 */

/** `<stateDir>/profiles` for a caller that names no hub: AGENT_HUB_STATE_DIR, else ~/.agent-hub/runs (src/config.ts). */
export function defaultProfileDir(): string {
  return path.join(process.env.AGENT_HUB_STATE_DIR ?? path.join(os.homedir(), ".agent-hub", "runs"), "profiles");
}

const HUB_PACKAGE = "mcp-agent-hub";
const HUB_NAME = /^(mcp[-_])?agent[-_]hub([-_].*)?$/i;
/** Wrapper scripts read for what they start: one level deep, and only small ones. */
const WRAPPER = /\.(cmd|bat|ps1|sh)$/i;
const WRAPPER_MAX_BYTES = 64 * 1024;

/** The parts of an MCP server entry the check reads. `env` is a map, or the ACP list of `{ name, value }`. */
interface ServerSpec {
  command?: unknown;
  args?: unknown;
  env?: unknown;
  cwd?: unknown;
}

/**
 * True for an MCP server entry that starts an agent-hub. Any one of these says so:
 * - its name: `agent-hub`, `mcp-agent-hub`, `agent_hub-x`, or any name that reads `agenthub` without its separators
 *   (`my-agent-hub`, `Agent Hub`);
 * - an `AGENT_HUB_*` variable in its env (the installer writes one into the hub's entry, and no other server reads them);
 * - a command or argument, or any word of one (`cmd /c "npx -y mcp-agent-hub"`), that is the npm package or its bin
 *   shim, or a file inside a checkout of the package: the nearest package.json above the file, through junctions and
 *   relative to the entry's cwd, is `mcp-agent-hub` (dist/index.js, dist/hub.js, `tsx src/index.ts`);
 * - a wrapper script (.cmd, .bat, .ps1, .sh) whose text names any of those.
 * What it cannot see is in docs/reference.md (a binary wrapper, a command found on PATH, a path built at run time).
 */
export function isAgentHubServer(name: string, spec: unknown): boolean {
  if (HUB_NAME.test(name) || hubWords(name)) return true;
  const s = (spec ?? {}) as ServerSpec;
  if (envNames(s.env).some((k) => /^AGENT_HUB_/i.test(k))) return true;
  const cwd = typeof s.cwd === "string" && s.cwd ? s.cwd : undefined;
  const parts = [s.command, ...(Array.isArray(s.args) ? s.args : [])].filter((x): x is string => typeof x === "string");
  return parts.some((p) => pointsAtHub(p, cwd, 1, true) || words(p).some((w) => pointsAtHub(w, cwd, 1, false)));
}

/** `agenthub`, `my-agent-hub`, `Agent Hub`: "agent" then "hub" as whole words, or the word "agenthub". Not `agent-hubspot`. */
function hubWords(name: string): boolean {
  const w = name.toLowerCase().split(/[\s_.-]+/);
  return w.includes("agenthub") || w.some((x, i) => x === "agent" && w[i + 1] === "hub");
}

function envNames(env: unknown): string[] {
  if (Array.isArray(env)) return env.map((e) => (e && typeof e === "object" ? (e as { name?: unknown }).name : undefined)).filter((n): n is string => typeof n === "string");
  return env && typeof env === "object" ? Object.keys(env) : [];
}

/** The quoted parts and words of a command line given as one string. */
function words(s: string): string[] {
  const quoted = [...s.matchAll(/"([^"]*)"|'([^']*)'/g)].map((m) => m[1] ?? m[2]);
  return [...quoted, ...s.split(/[\s"']+/)].filter((w) => w.length > 0 && w !== s);
}

/**
 * `whole` is a command or argument as the entry gives it; otherwise a word split out of a longer one, which counts only
 * as the full package name (`mcp-agent-hub`), never as a bare `agent-hub` (`--exclude agent-hub` is not a hub).
 */
function pointsAtHub(arg: string, cwd: string | undefined, depth: number, whole: boolean): boolean {
  const a = arg.replace(/\\/g, "/");
  // The npm package run through npx (`mcp-agent-hub`, `mcp-agent-hub@latest`, `github:x/mcp-agent-hub`), or its global
  // bin shim (`.../npm/mcp-agent-hub.cmd`), or a folder that says so.
  if (/^((@|github:)[^/]+\/)?mcp-agent-hub(@[^/]*)?$/i.test(a)) return true;
  if (whole && /^(@[^/]+\/)?agent-hub(@[^/]*)?$/i.test(a)) return true;
  if (/(^|\/)mcp-agent-hub(\.cmd|\.ps1|\.exe)?$/i.test(a)) return true;
  if (/(^|\/)(mcp-)?agent-hub[^/]*\/(dist\/(index|hub)\.js|src\/(index|hub)\.ts)$/i.test(a)) return true;
  const file = resolvePath(arg, cwd);
  if (!file) return false;
  if (inHubPackage(file)) return true;
  if (depth > 0 && WRAPPER.test(file)) {
    try {
      if (fs.statSync(file).size > WRAPPER_MAX_BYTES) return false;
      const dir = path.dirname(file);
      const text = fs
        .readFileSync(file, "utf8")
        .replace(/%~dp0/gi, dir + path.sep)
        .replace(/\$PSScriptRoot/g, dir)
        .replace(/\$\(\s*dirname\s+"?\$0"?\s*\)|\$\{0%\/\*\}/g, dir);
      return words(text).some((w) => pointsAtHub(w.replace(/[;,()]+$/, ""), dir, depth - 1, false));
    } catch {
      return false;
    }
  }
  return false;
}

/** The file an argument names: absolute, a file: URL, or relative to the entry's cwd. It need not exist. */
function resolvePath(arg: string, cwd: string | undefined): string | null {
  let p = arg;
  if (/^file:\/\//i.test(p)) {
    try {
      p = fileURLToPath(p);
    } catch {
      return null;
    }
  }
  if (!/[\\/]/.test(p) && !/\.[a-z0-9]+$/i.test(p)) return null;
  if (!path.isAbsolute(p)) {
    if (!cwd) return null;
    p = path.resolve(cwd, p);
  }
  return p;
}

/**
 * A script of this package: a .js/.mjs/.cjs/.ts file under the `dist/` or `src/` folder of the nearest package.json
 * above it (followed through junctions), and that package.json is `mcp-agent-hub`. A dependency has its own package.json,
 * and a path elsewhere in a checkout (its docs, a worktree folder handed to another server) is not the hub.
 */
function inHubPackage(file: string): boolean {
  if (!/\.(c|m)?[jt]s$/i.test(file)) return false;
  let real = file;
  try {
    real = fs.realpathSync(file);
  } catch {
    // Use the path as given.
  }
  for (const start of new Set([path.dirname(file), path.dirname(real)])) {
    let dir = start;
    for (;;) {
      const pkg = readJson(path.join(dir, "package.json"));
      if (pkg) {
        const rel = path.relative(dir, start === path.dirname(file) ? file : real).replace(/\\/g, "/");
        if (pkg.name === HUB_PACKAGE && /^(dist|src)\//.test(rel)) return true;
        break;
      }
      const up = path.dirname(dir);
      if (up === dir) break;
      dir = up;
    }
  }
  return false;
}

export interface ProfileServers {
  servers: Record<string, unknown>;
  /** Names left out because they are an agent-hub. */
  dropped: string[];
}

function readJson(file: string): Record<string, any> | null {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8").replace(/^﻿/, "")) as Record<string, any>;
  } catch {
    return null;
  }
}

function sameDir(a: string, b: string): boolean {
  const norm = (p: string) => path.resolve(p).replace(/\\/g, "/").replace(/\/+$/, "");
  return process.platform === "win32" ? norm(a).toLowerCase() === norm(b).toLowerCase() : norm(a) === norm(b);
}

/** The Claude profile folder a provider runs in: its CLAUDE_CONFIG_DIR, else the hub's own, else none (~). */
export function claudeConfigDir(cfg: ProviderConfig): string | undefined {
  if (cfg.env?.CLAUDE_CONFIG_DIR) return cfg.env.CLAUDE_CONFIG_DIR;
  if (cfg.unsetEnv?.includes("CLAUDE_CONFIG_DIR")) return undefined;
  return process.env.CLAUDE_CONFIG_DIR || undefined;
}

/**
 * The MCP servers a Claude Code session in `cwd` would load from its profile's `.claude.json`
 * (`$CLAUDE_CONFIG_DIR/.claude.json`, else `~/.claude.json`): user scope, then the local scope of the project
 * (`projects[<cwd>].mcpServers`), which wins on a shared name, without the ones `/mcp` disabled for that project and
 * without any agent-hub. Project `.mcp.json` files and plugin servers are not read (docs/reference.md).
 */
export function claudeProfileMcpServers(configDir: string | undefined, cwd: string | undefined, home = os.homedir()): ProfileServers {
  const file = configDir ? path.join(configDir, ".claude.json") : path.join(home, ".claude.json");
  const data = readJson(file);
  if (!data) return { servers: {}, dropped: [] };
  const project = cwd ? (Object.entries((data.projects ?? {}) as Record<string, any>).find(([dir]) => sameDir(dir, cwd))?.[1] ?? {}) : {};
  const disabled = new Set<string>(Array.isArray(project.disabledMcpServers) ? project.disabledMcpServers : []);
  const merged: Record<string, unknown> = { ...(data.mcpServers ?? {}), ...(project.mcpServers ?? {}) };
  const servers: Record<string, unknown> = {};
  const dropped: string[] = [];
  for (const [name, spec] of Object.entries(merged)) {
    if (disabled.has(name) || !spec || typeof spec !== "object") continue;
    if (isAgentHubServer(name, spec)) dropped.push(name);
    else servers[name] = spec;
  }
  return { servers, dropped };
}

/** Split a TOML key path (`mcp_servers."my hub".command`) into its parts. */
function keyPath(text: string): string[] {
  const parts: string[] = [];
  for (const m of text.matchAll(/\s*(?:"((?:[^"\\]|\\.)*)"|'([^']*)'|([A-Za-z0-9_-]+))\s*(?:\.|$)/g)) {
    if (m[0] === "") break;
    parts.push(m[1] ?? m[2] ?? m[3]);
  }
  return parts;
}

/** Every string literal in a TOML value (a string, an array, an inline table), unescaped. */
function tomlStrings(value: string): string[] {
  return [...value.matchAll(/"((?:[^"\\]|\\.)*)"|'([^']*)'/g)].map((m) => (m[1] !== undefined ? m[1].replace(/\\\\/g, "\\").replace(/\\"/g, '"') : m[2]));
}

/** One statement of a TOML file (a table header or a key/value, comments dropped) and the raw lines it spans. */
interface TomlStatement {
  text: string;
  first: number;
  last: number;
  /** The MCP server this statement belongs to, by its table or its key, if any. */
  server?: string;
  /** For a key/value of a server: its key below the server's name (`["env", "A"]`, `["command"]`, `[]` for an inline table). */
  key?: string[];
  /** For a key/value: the value text. */
  value?: string;
  /** For a top-level `mcp_servers = { ... }`: its members, one per server. */
  members?: { key: string[]; value: string }[];
}

/**
 * Split config.toml into statements. A small reader rather than a TOML parser: it follows table headers
 * (`[mcp_servers.x]`), dotted keys (`mcp_servers.x.command = ...`), inline tables (`x = { command = ... }` under
 * `[mcp_servers]`), values spread over several lines and multi-line strings.
 */
function tomlStatements(configToml: string): TomlStatement[] {
  const raw = configToml.split(/\r?\n/);
  const out: TomlStatement[] = [];
  let text = "";
  let first = -1;
  let depth = 0;
  let quote: string | null = null; // ", ', """ or '''
  for (let n = 0; n < raw.length; n++) {
    const line = raw[n];
    let i = 0;
    while (i < line.length) {
      const c = line[i];
      if (quote) {
        if (c === "\\" && quote[0] === '"') {
          text += line.slice(i, i + 2);
          i += 2;
        } else if (line.startsWith(quote, i)) {
          text += quote;
          i += quote.length;
          quote = null;
        } else {
          text += c;
          i++;
        }
        continue;
      }
      if (c === "#") break;
      if (c === '"' || c === "'") {
        quote = line.startsWith(c.repeat(3), i) ? c.repeat(3) : c;
        text += quote;
        i += quote.length;
        continue;
      }
      if (c === "[" || c === "{") depth++;
      if (c === "]" || c === "}") depth--;
      text += c;
      i++;
    }
    if (text.trim() && first < 0) first = n;
    // A single-line string cannot run past the end of its line.
    if (quote && quote.length === 1) quote = null;
    if (quote) {
      text += "\n";
      continue;
    }
    if (depth <= 0) {
      depth = 0;
      if (text.trim()) out.push({ text: text.trim(), first, last: n });
      text = "";
      first = -1;
    } else text += " ";
  }
  if (text.trim()) out.push({ text: text.trim(), first, last: raw.length - 1 });

  let table: string[] = [];
  for (const st of out) {
    if (st.text.startsWith("[")) {
      const header = /^\[\[?\s*(.+?)\s*\]\]?$/.exec(st.text);
      table = header ? keyPath(header[1]) : [];
      if (table[0] === "mcp_servers" && table[1] !== undefined) st.server = table[1];
      continue;
    }
    const kv = /^((?:"(?:[^"\\]|\\.)*"|'[^']*'|[A-Za-z0-9_.\s-])+?)\s*=\s*([\s\S]*)$/.exec(st.text);
    if (!kv) continue;
    const full = [...table, ...keyPath(kv[1])];
    if (full[0] === "mcp_servers" && full[1] !== undefined) {
      st.server = full[1];
      st.key = full.slice(2);
      st.value = kv[2];
    } else if (full.length === 1 && full[0] === "mcp_servers" && kv[2].trim().startsWith("{")) {
      // `mcp_servers = { a = {...}, b = {...} }` at the top level: one statement holds every server.
      st.members = inlineMembers(kv[2]);
    }
  }
  return out;
}

/** The `key = value` members of an inline table, split at its top-level commas. */
function inlineMembers(value: string): { key: string[]; value: string }[] {
  const body = value.trim().replace(/^\{/, "").replace(/\}$/, "");
  const parts: string[] = [];
  let depth = 0;
  let quote: string | null = null;
  let cur = "";
  for (let i = 0; i < body.length; i++) {
    const c = body[i];
    if (quote) {
      if (c === "\\" && quote === '"') {
        cur += c + (body[++i] ?? "");
        continue;
      }
      if (c === quote) quote = null;
    } else if (c === '"' || c === "'") quote = c;
    else if (c === "[" || c === "{") depth++;
    else if (c === "]" || c === "}") depth--;
    else if (c === "," && depth === 0) {
      parts.push(cur);
      cur = "";
      continue;
    }
    cur += c;
  }
  parts.push(cur);
  return parts
    .map((p) => /^\s*((?:"(?:[^"\\]|\\.)*"|'[^']*'|[A-Za-z0-9_.\s-])+?)\s*=\s*([\s\S]*?)\s*$/.exec(p))
    .filter((m): m is RegExpExecArray => m !== null)
    .map((m) => ({ key: keyPath(m[1]), value: m[2] }));
}

interface CodexEntry {
  args: string[];
  env: Record<string, string>;
  cwd?: string;
}

/** Add one key of a server's entry (relative to the server: `[]` for the whole inline table) to what the check reads. */
function addCodexKey(e: CodexEntry, key: string[], value: string): void {
  const [k, sub] = key;
  if (k === undefined) for (const m of inlineMembers(value)) addCodexKey(e, m.key, m.value);
  else if (k === "command" || k === "args") e.args.push(...tomlStrings(value));
  else if (k === "cwd") e.cwd = tomlStrings(value)[0];
  else if (k === "env" && sub !== undefined) e.env[sub] = "";
  else if (k === "env") for (const m of inlineMembers(value)) if (m.key[0]) e.env[m.key[0]] = "";
}

/**
 * The names of the agent-hub entries in a Codex config.toml, read from each entry's command, args, cwd and the names
 * (not values) of its env variables.
 */
export function codexAgentHubNames(configToml: string): string[] {
  const entries = new Map<string, CodexEntry>();
  const entry = (name: string) => entries.get(name) ?? entries.set(name, { args: [], env: {} }).get(name)!;
  for (const st of tomlStatements(configToml)) {
    for (const m of st.members ?? []) if (m.key[0] !== undefined) addCodexKey(entry(m.key[0]), m.key.slice(1), m.value);
    if (st.server === undefined) continue;
    const e = entry(st.server);
    if (st.value !== undefined && st.key) addCodexKey(e, st.key, st.value);
  }
  return [...entries].filter(([name, spec]) => isAgentHubServer(name, spec)).map(([name]) => name);
}

/**
 * config.toml without the given MCP servers: their tables and sub-tables (with the comments among their keys), their
 * inline tables, their dotted keys and their members of a top-level `mcp_servers = { ... }` are left out, and every
 * other line is kept as it was. Comments just above the next table stay with that table.
 */
export function codexConfigWithout(configToml: string, names: readonly string[]): string {
  const drop = new Set(names);
  const raw = configToml.split(/(?<=\r?\n)/);
  const keep = raw.map(() => true);
  const replace = new Map<number, string>();
  const statements = tomlStatements(configToml);
  for (let s = 0; s < statements.length; s++) {
    const st = statements[s];
    if (st.members?.some((m) => drop.has(m.key[0]))) {
      const kept = st.members.filter((m) => !drop.has(m.key[0])).map((m) => `${m.key.map(tomlKey).join(".")} = ${m.value}`);
      const eol = /\r?\n$/.exec(raw[st.last] ?? "")?.[0] ?? "";
      for (let n = st.first; n <= st.last; n++) keep[n] = false;
      replace.set(st.first, `mcp_servers = { ${kept.join(", ")} }${eol}`);
      continue;
    }
    if (st.server === undefined || !drop.has(st.server)) continue;
    let end = st.last;
    if (st.text.startsWith("[")) {
      // The table's own keys run to the next header; blank lines after the last one go too, comments above the next stay.
      const nextHeader = statements.findIndex((x, i) => i > s && x.text.startsWith("["));
      const own = statements.slice(s + 1, nextHeader < 0 ? undefined : nextHeader);
      end = own.length ? own[own.length - 1].last : st.last;
      const limit = nextHeader < 0 ? raw.length - 1 : statements[nextHeader].first - 1;
      while (end < limit && raw[end + 1].trim() === "") end++;
    }
    for (let n = st.first; n <= end; n++) keep[n] = false;
  }
  return raw.map((line, n) => (keep[n] ? line : (replace.get(n) ?? ""))).join("");
}

/** A TOML key part, quoted when it is not a bare key. */
function tomlKey(k: string): string {
  return /^[A-Za-z0-9_-]+$/.test(k) ? k : JSON.stringify(k);
}

/** An ACP stdio server as the hub passes it (`env` as a name/value list). */
interface AcpStdioServer {
  name: string;
  command: string;
  args?: string[];
  env?: { name: string; value: string }[];
}

/**
 * codex-acp's CODEX_CONFIG with every agent-hub entry of the Codex home turned off, or undefined when there is none.
 *
 * codex-acp drops an ACP server whose name the Codex config already has, and the hub's own orchestration server is called
 * `agent-hub`, the name the installer gives the profile's entry. So when the hub passes a server of the same name (an
 * orchestrator worker), that entry is replaced by the hub's server rather than turned off: the worker keeps its nested hub.
 */
export function codexConfigOverride(codexHome: string, existing?: string, passed: readonly unknown[] = []): string | undefined {
  let toml: string;
  try {
    toml = fs.readFileSync(path.join(codexHome, "config.toml"), "utf8");
  } catch {
    return undefined;
  }
  const names = codexAgentHubNames(toml);
  if (names.length === 0) return undefined;
  let base: Record<string, any> = {};
  if (existing) {
    try {
      base = JSON.parse(existing) as Record<string, any>;
    } catch {
      return undefined; // Not ours to rewrite: a malformed override the person set stays as it is.
    }
  }
  const own = new Map(
    (passed as AcpStdioServer[])
      .filter((x) => x && typeof x === "object" && typeof x.name === "string" && typeof x.command === "string")
      .map((x) => [x.name, x]),
  );
  // A nested table merges into config.toml (checked with `codex -c 'mcp_servers={x={enabled=false}}' mcp list`).
  const servers = { ...(base.mcp_servers ?? {}) } as Record<string, any>;
  for (const n of names) {
    const mine = own.get(n);
    servers[n] = mine
      ? {
          ...(servers[n] ?? {}),
          enabled: true,
          command: mine.command,
          args: mine.args ?? [],
          env: Object.fromEntries((mine.env ?? []).map((e) => [e.name, e.value])),
        }
      : { ...(servers[n] ?? {}), enabled: false };
  }
  return JSON.stringify({ ...base, mcp_servers: servers });
}

/** Strip `//` and `/* *\/` comments and trailing commas, which agy accepts in mcp_config.json. Strings are kept. */
function parseJsonc(text: string): Record<string, any> | null {
  let out = "";
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === '"') {
      let j = i + 1;
      while (j < text.length && text[j] !== '"') j += text[j] === "\\" ? 2 : 1;
      out += text.slice(i, j + 1);
      i = j;
    } else if (c === "/" && text[i + 1] === "/") {
      while (i < text.length && text[i] !== "\n") i++;
      out += "\n";
    } else if (c === "/" && text[i + 1] === "*") {
      i = text.indexOf("*/", i + 2);
      if (i < 0) break;
      i++;
    } else out += c;
  }
  try {
    const v = JSON.parse(out.replace(/^﻿/, "").replace(/,(\s*[}\]])/g, "$1")) as unknown;
    return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, any>) : null;
  } catch {
    return null;
  }
}

function sameFile(a: string, b: string): boolean {
  try {
    const x = fs.statSync(a, { bigint: true });
    const y = fs.statSync(b, { bigint: true });
    return x.ino === y.ino && x.dev === y.dev;
  } catch {
    return false;
  }
}

/**
 * Link `src` at `dst`: a junction (Windows) or symlink for a folder, a hard link (else a copy) for a file. An entry that
 * is already right is left alone, so a running agy that holds a file open is not disturbed by the next launch. A new
 * entry is made under a temporary name and renamed into place, so two hubs launching at once never write through each
 * other's link (a copy onto a hard link would write into the real file). Without `copy`, a file that cannot be hard
 * linked is an error rather than a copy that would go its own way. `owned` says the hub linked this entry before; an
 * entry it did not link was written inside the mirror by the CLI and is renamed aside, never deleted.
 */
function mirror(src: string, dst: string, copy = true, owned = true): void {
  const stat = fs.statSync(src);
  let link: string | null = null;
  let exists = true;
  try {
    link = fs.readlinkSync(dst);
  } catch (e) {
    exists = (e as NodeJS.ErrnoException).code !== "ENOENT";
  }
  if (exists && link === null && !owned && !sameFile(src, dst)) {
    fs.renameSync(dst, `${dst}.mirror-only-${Date.now()}`);
    exists = false;
  }
  if (stat.isDirectory()) {
    if (link !== null && sameDir(link, src)) return;
    // A link is removed as a link (never followed: its target may be the person's real folder). A folder made inside the
    // mirror is kept aside: the CLI may have written there.
    if (link !== null) fs.unlinkSync(dst);
    else if (exists) fs.renameSync(dst, `${dst}.mirror-only-${Date.now()}`);
    try {
      fs.symlinkSync(src, dst, process.platform === "win32" ? "junction" : "dir");
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e; // Another hub made it at the same moment.
    }
    return;
  }
  if (exists && link === null && sameFile(src, dst)) return;
  const tmp = `${dst}.${process.pid}.${Date.now()}.tmp`;
  try {
    fs.linkSync(src, tmp);
  } catch (e) {
    if (!copy) throw e;
    fs.copyFileSync(src, tmp, fs.constants.COPYFILE_EXCL);
  }
  try {
    fs.renameSync(tmp, dst);
  } catch (e) {
    fs.rmSync(tmp, { force: true });
    // An entry agy holds open stays as it is; the launch goes on with it.
    if (!exists) throw e;
  }
}

const MANIFEST = ".agent-hub-mirror.json";

/**
 * Link every entry of `realDir` that `skip` does not name into `altDir`, and unlink the ones the hub linked at an earlier
 * launch whose real entry is gone (a deleted AGENTS.md, an auth.json removed by logout), so the mirror never keeps what
 * the real folder dropped. What the hub linked is listed in `altDir/.agent-hub-mirror.json`; anything else in the mirror
 * was written there by the CLI and is left alone. `onError` decides whether an entry that cannot be linked stops the launch.
 */
function linkAll(realDir: string, altDir: string, skip: (entry: string) => boolean, copy: boolean, onError: (entry: string, e: unknown) => void): void {
  const manifest = path.join(altDir, MANIFEST);
  const before = new Set<string>(((readJson(manifest) as { linked?: string[] } | null)?.linked ?? []).filter((x) => typeof x === "string"));
  const linked: string[] = [];
  const real = fs.readdirSync(realDir).filter((e) => !skip(e) && e !== MANIFEST);
  for (const entry of real) {
    try {
      mirror(path.join(realDir, entry), path.join(altDir, entry), copy, before.has(entry));
      linked.push(entry);
    } catch (e) {
      if (before.has(entry)) linked.push(entry); // Still ours, even if it could not be refreshed now.
      onError(entry, e);
    }
  }
  for (const gone of before) {
    if (real.includes(gone)) continue;
    const dst = path.join(altDir, gone);
    try {
      let isLink = false;
      try {
        fs.readlinkSync(dst);
        isLink = true;
      } catch {
        // Not a link.
      }
      // A link goes as a link; a file the hub linked is a hard link, so unlinking it leaves the real data alone.
      if (isLink || fs.lstatSync(dst).isFile()) fs.unlinkSync(dst);
    } catch {
      // Already gone, or held open: tried again at the next launch.
      if (fs.existsSync(dst)) linked.push(gone);
    }
  }
  const body = JSON.stringify({ linked: linked.sort() }) + "\n";
  const tmp = `${manifest}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, body);
  fs.renameSync(tmp, manifest);
}

/**
 * The `--gemini-dir` for a hub-started `agy acp`, or null when the real folder's mcp_config.json names no agent-hub
 * (then agy starts exactly as before). The mirror is rebuilt at every launch: each entry of the real folder is linked,
 * except config/mcp_config.json, which is written without the agent-hub entries.
 */
export function agyGeminiDir(realDir = path.join(os.homedir(), ".gemini"), profileDir = defaultProfileDir()): string | null {
  const configFile = path.join(realDir, "config", "mcp_config.json");
  let text: string;
  try {
    text = fs.readFileSync(configFile, "utf8");
  } catch {
    return null;
  }
  if (!text.trim()) return null;
  const parsed = parseJsonc(text);
  const servers = (parsed?.mcpServers ?? {}) as Record<string, unknown>;
  const hubs = Object.keys(servers).filter((n) => isAgentHubServer(n, servers[n]));
  if (!parsed || hubs.length === 0) return null;
  const kept = Object.fromEntries(Object.entries(servers).filter(([n]) => !hubs.includes(n)));
  const id = createHash("sha256").update(path.resolve(realDir)).digest("hex").slice(0, 12);
  const alt = path.join(profileDir, "agy", id);
  fs.mkdirSync(path.join(alt, "config"), { recursive: true });
  // Only the filtered mcp_config.json must be right for the launch to use the mirror. An entry that cannot be linked
  // (a file another agy holds open, say) is skipped rather than sending the worker back to the unfiltered profile.
  const leave = () => undefined;
  linkAll(realDir, alt, (e) => e === "config", true, leave);
  linkAll(path.join(realDir, "config"), path.join(alt, "config"), (e) => e === "mcp_config.json", true, leave);
  const target = path.join(alt, "config", "mcp_config.json");
  const body = JSON.stringify({ ...parsed, mcpServers: kept }, null, 2) + "\n";
  let current: string | null = null;
  try {
    current = fs.readFileSync(target, "utf8");
  } catch {
    // First launch.
  }
  if (current !== body) {
    const tmp = `${target}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmp, body);
    fs.renameSync(tmp, target);
  }
  return alt;
}

/** Where Codex keeps the person's history: made in the real home first, so the mirror links them instead of starting its own. */
const CODEX_HISTORY_DIRS = ["sessions", "archived_sessions"];
const CODEX_HISTORY_FILES = ["history.jsonl", "session_index.jsonl"];

/**
 * The CODEX_HOME for a hub-started Codex, or null when the real home's config.toml names no agent-hub (then Codex starts
 * exactly as before). Turning the entry off through CODEX_CONFIG is not enough: codex-acp gives that override only to the
 * threads it opens for the session, and also opens threads of its own (the one that writes the session title) on the
 * plain config.toml, so Codex starts every enabled server of the profile for those. The mirror's config.toml has no
 * agent-hub entry at all; every other entry links to the real home (folders as junctions, files as hard links, never
 * copies, so a refreshed sign-in reaches both). SQLite keeps its WAL beside the database, so the databases are not
 * linked: the launch sets CODEX_SQLITE_HOME to the real home instead.
 */
export interface CodexMirror {
  dir: string;
  /** The agent-hub entries left out. */
  dropped: string[];
  /** config.toml names its own `sqlite_home`, which Codex uses in the mirror as it does at home. */
  ownSqliteHome: boolean;
}

export function codexHomeMirror(realHome: string, profileDir = defaultProfileDir()): CodexMirror | null {
  let toml: string;
  try {
    toml = fs.readFileSync(path.join(realHome, "config.toml"), "utf8");
  } catch {
    return null;
  }
  const names = codexAgentHubNames(toml);
  if (names.length === 0) return null;
  // A keyring sign-in is filed under a hash of the CODEX_HOME path, which the mirror would not match.
  const store = /^\s*cli_auth_credentials_store\s*=\s*["']([^"']*)["']/m.exec(toml)?.[1];
  if (store === "keyring" || store === "auto") throw new Error(`cli_auth_credentials_store = "${store}" ties the sign-in to the CODEX_HOME path`);
  const id = createHash("sha256").update(path.resolve(realHome)).digest("hex").slice(0, 12);
  const alt = path.join(profileDir, "codex", id);
  fs.mkdirSync(alt, { recursive: true });
  for (const dir of CODEX_HISTORY_DIRS) fs.mkdirSync(path.join(realHome, dir), { recursive: true });
  for (const file of CODEX_HISTORY_FILES) fs.closeSync(fs.openSync(path.join(realHome, file), "a", 0o600));
  // Codex rewrites auth.json in place (login/src/auth/storage.rs, `save`: truncate and write), so the hard link stays
  // shared. Should a mirror's auth.json ever be its own file and newer, it holds a refreshed sign-in: stop rather than
  // replace it with an older one whose refresh token may be spent.
  const realAuth = path.join(realHome, "auth.json");
  const altAuth = path.join(alt, "auth.json");
  if (fs.existsSync(realAuth) && fs.existsSync(altAuth) && !sameFile(realAuth, altAuth) && fs.statSync(altAuth).mtimeMs > fs.statSync(realAuth).mtimeMs) {
    throw new Error(`${altAuth} is newer than ${realAuth} and not the same file; left as it is`);
  }
  linkAll(
    realHome,
    alt,
    (e) => e === "config.toml" || /\.sqlite(-wal|-shm|-journal)?$/i.test(e) || /\.mirror-only-\d+$/.test(e),
    false,
    (entry, e) => {
      // Without the real sign-in the worker cannot run; anything else is left as it was (a file another Codex holds open).
      if (entry === "auth.json") throw e;
    },
  );
  const target = path.join(alt, "config.toml");
  const body = codexConfigWithout(toml, names);
  let current: string | null = null;
  try {
    current = fs.readFileSync(target, "utf8");
  } catch {
    // First launch.
  }
  if (current !== body) {
    const tmp = `${target}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmp, body);
    fs.renameSync(tmp, target);
  }
  return { dir: alt, dropped: names, ownSqliteHome: /^\s*sqlite_home\s*=/m.test(toml) };
}

export function isClaudeProvider(provider: string, cfg: ProviderConfig): boolean {
  return (
    !!cfg.env?.CLAUDE_CONFIG_DIR ||
    /^claude(-|$)/i.test(provider) ||
    [cfg.command, ...(cfg.args ?? [])].some((a) => /claude-agent-acp/i.test(a))
  );
}

function isCodexProvider(provider: string, cfg: ProviderConfig): boolean {
  return /^codex(-|$)/i.test(provider) || [cfg.command, ...(cfg.args ?? [])].some((a) => /codex-acp/i.test(a));
}

function isAgyProvider(provider: string, cfg: ProviderConfig): boolean {
  return /^(antigravity|agy)(-|$)/i.test(provider) || /(^|[\\/])agy(\.exe|\.cmd)?$/i.test(cfg.command);
}

/**
 * The provider config to launch a worker with: unchanged, except that Codex gets a CODEX_HOME and `agy acp` a
 * `--gemini-dir` without the profile's agent-hub. Claude is handled in the session's `_meta`.
 */
export function workerLaunchConfig(
  provider: string,
  cfg: ProviderConfig,
  log: (m: string) => void = () => undefined,
  mcpServers: readonly unknown[] = [],
  profileDir = defaultProfileDir(),
): ProviderConfig {
  try {
    if (isCodexProvider(provider, cfg)) {
      const codexHome = cfg.env?.CODEX_HOME ?? process.env.CODEX_HOME ?? path.join(os.homedir(), ".codex");
      let alt: CodexMirror | null;
      try {
        alt = codexHomeMirror(codexHome, profileDir);
      } catch (e) {
        // Second best: the entry is off for the session's own threads, though not for the ones codex-acp opens itself.
        log(`could not start Codex on a copy of ${codexHome} without its agent-hub, so it is only turned off per session: ${e instanceof Error ? e.message : String(e)}`);
        const override = codexConfigOverride(codexHome, cfg.env?.CODEX_CONFIG ?? process.env.CODEX_CONFIG, mcpServers);
        return override ? { ...cfg, env: { ...(cfg.env ?? {}), CODEX_CONFIG: override } } : cfg;
      }
      if (!alt) return cfg;
      log(`Codex worker starts on ${alt.dir}: left out of ${codexHome}/config.toml as agent-hub: ${alt.dropped.join(", ")}`);
      // With no agent-hub left in the profile, codex-acp adds an orchestrator's own `agent-hub` server as it is.
      const env: Record<string, string> = { ...(cfg.env ?? {}), CODEX_HOME: alt.dir };
      if (!alt.ownSqliteHome && !cfg.env?.CODEX_SQLITE_HOME && !process.env.CODEX_SQLITE_HOME) env.CODEX_SQLITE_HOME = codexHome;
      return { ...cfg, env };
    }
    if (isAgyProvider(provider, cfg) && (cfg.args ?? [])[0] === "acp" && !(cfg.args ?? []).some((a) => /^--gemini[-_]dir/.test(a))) {
      const alt = agyGeminiDir(undefined, profileDir);
      return alt ? { ...cfg, args: [...(cfg.args ?? []), "--gemini-dir", alt] } : cfg;
    }
  } catch (e) {
    // Never stop a worker over this: it starts with the profile as it is, and the reason is in the hub's log.
    log(`could not leave the profile's agent-hub out for ${provider}: ${e instanceof Error ? e.message : String(e)}`);
  }
  return cfg;
}
