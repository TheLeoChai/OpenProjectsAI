import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ProviderConfig } from "./types.js";

/**
 * example's example 2 (7 Dec 2026): no gatekeeping of tools for workers. A hub-started worker gets the MCP servers of the
 * profile it runs in, like a session the person starts by hand, minus any server that is another agent-hub: a worker
 * that starts a second hub would run a second top-level hub of its own, beside the uplink the hub already gives it.
 *
 * Each CLI gets the same rule its own way:
 * - Claude: the adapter keeps `strictMcpConfig` (so Claude Code adds nothing on its own) and the hub passes the
 *   profile's servers, filtered, as `_meta.claudeCode.options.mcpServers`.
 * - Codex: Codex loads its config.toml itself; the hub turns each agent-hub entry off for this launch with
 *   `mcp_servers.<name>.enabled = false` through codex-acp's CODEX_CONFIG override.
 * - Antigravity: `agy acp` loads ~/.gemini/config/mcp_config.json and has no per-session switch, so when that file
 *   names an agent-hub the hub starts agy with `--gemini-dir` pointing at a mirror of ~/.gemini whose mcp_config.json
 *   leaves it out. Everything else in the mirror links to the real folder, so conversations stay where agy keeps them.
 */

const HUB_NAME = /^(mcp[-_])?agent[-_]hub([-_].*)?$/i;

/** True for an MCP server entry that starts an agent-hub: by its name, or by a command or arg that points at one. */
export function isAgentHubServer(name: string, spec: unknown): boolean {
  if (HUB_NAME.test(name)) return true;
  const s = (spec ?? {}) as { command?: unknown; args?: unknown };
  const parts = [s.command, ...(Array.isArray(s.args) ? s.args : [])].filter((x): x is string => typeof x === "string");
  return parts.some(pointsAtHub);
}

function pointsAtHub(arg: string): boolean {
  const a = arg.replace(/\\/g, "/");
  // A checkout or install whose folder says so: .../mcp-agent-hub/dist/index.js, .../agent-hub-dev/dist/hub.js.
  if (/(^|\/)(mcp-)?agent-hub[^/]*\/dist\/(index|hub)\.js$/i.test(a)) return true;
  // The npm package run through npx, or its global bin shim (`.../npm/mcp-agent-hub.cmd`).
  if (/^(@[^/]+\/)?(mcp-)?agent-hub(@[^/]*)?$/i.test(a)) return true;
  if (/(^|\/)mcp-agent-hub(\.cmd|\.ps1|\.exe)?$/i.test(a)) return true;
  // Any other dist/index.js whose package is this one (a checkout in a folder with another name).
  if (/\/dist\/index\.js$/i.test(a)) {
    try {
      const pkg = JSON.parse(fs.readFileSync(path.join(path.dirname(path.dirname(a)), "package.json"), "utf8")) as { name?: string };
      return pkg.name === "mcp-agent-hub";
    } catch {
      return false;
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

/**
 * The names of the agent-hub entries in a Codex config.toml. A small reader rather than a TOML parser: it follows table
 * headers (`[mcp_servers.x]`), dotted keys (`mcp_servers.x.command = ...`), inline tables (`x = { command = ... }` under
 * `[mcp_servers]`) and values spread over several lines, and collects every string each server's entry holds.
 */
export function codexAgentHubNames(configToml: string): string[] {
  // Join a value that spans lines (an open array or inline table) into one logical line, and drop comments.
  const logical: string[] = [];
  let pending = "";
  let depth = 0;
  for (const raw of configToml.split(/\r?\n/)) {
    let line = "";
    let quote: string | null = null;
    for (let i = 0; i < raw.length; i++) {
      const c = raw[i];
      if (quote) {
        line += c;
        if (c === "\\" && quote === '"') line += raw[++i] ?? "";
        else if (c === quote) quote = null;
      } else if (c === "#") break;
      else {
        if (c === '"' || c === "'") quote = c;
        if (c === "[" || c === "{") depth++;
        if (c === "]" || c === "}") depth--;
        line += c;
      }
    }
    pending += (pending ? " " : "") + line;
    // A table header opens and closes on its own line, so depth is back to 0 after it.
    if (depth <= 0) {
      depth = 0;
      if (pending.trim()) logical.push(pending.trim());
      pending = "";
    }
  }
  if (pending.trim()) logical.push(pending.trim());

  const entries = new Map<string, string[]>();
  const add = (name: string, strings: string[]) => entries.set(name, [...(entries.get(name) ?? []), ...strings]);
  let table: string[] = [];
  for (const line of logical) {
    const header = /^\[\[?\s*(.+?)\s*\]\]?$/.exec(line);
    if (header && !line.includes("=")) {
      table = keyPath(header[1]);
      if (table[0] === "mcp_servers" && table[1] !== undefined) add(table[1], []);
      continue;
    }
    const kv = /^((?:"(?:[^"\\]|\\.)*"|'[^']*'|[A-Za-z0-9_.\s-])+?)\s*=\s*(.*)$/.exec(line);
    if (!kv) continue;
    const full = [...table, ...keyPath(kv[1])];
    if (full[0] !== "mcp_servers" || full[1] === undefined) continue;
    add(full[1], tomlStrings(kv[2]));
  }
  // The command and args are among the strings; isAgentHubServer looks at each of them.
  return [...entries].filter(([name, strings]) => isAgentHubServer(name, { args: strings })).map(([name]) => name);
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
 * other's link (a copy onto a hard link would write into the real file).
 */
function mirror(src: string, dst: string): void {
  const stat = fs.statSync(src);
  let link: string | null = null;
  let exists = true;
  try {
    link = fs.readlinkSync(dst);
  } catch (e) {
    exists = (e as NodeJS.ErrnoException).code !== "ENOENT";
  }
  if (stat.isDirectory()) {
    if (link !== null && sameDir(link, src)) return;
    // A link is removed as a link (never followed: its target may be the person's real folder). Anything else in its
    // place was made inside the mirror itself and may go.
    if (link !== null) fs.unlinkSync(dst);
    else if (exists) fs.rmSync(dst, { recursive: true, force: true });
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
  } catch {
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

/**
 * The `--gemini-dir` for a hub-started `agy acp`, or null when the real folder's mcp_config.json names no agent-hub
 * (then agy starts exactly as before). The mirror is rebuilt at every launch: each entry of the real folder is linked,
 * except config/mcp_config.json, which is written without the agent-hub entries.
 */
export function agyGeminiDir(realDir = path.join(os.homedir(), ".gemini"), hubHome = path.join(os.homedir(), ".agent-hub")): string | null {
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
  const alt = path.join(hubHome, "agy-profile", id);
  fs.mkdirSync(path.join(alt, "config"), { recursive: true });
  // Only the filtered mcp_config.json must be right for the launch to use the mirror. An entry that cannot be linked
  // (a file another agy holds open, say) is skipped rather than sending the worker back to the unfiltered profile.
  const each = (from: string, to: string) => {
    try {
      mirror(from, to);
    } catch {
      // Left as it was.
    }
  };
  for (const entry of fs.readdirSync(realDir)) {
    if (entry === "config") continue;
    each(path.join(realDir, entry), path.join(alt, entry));
  }
  for (const entry of fs.readdirSync(path.join(realDir, "config"))) {
    if (entry === "mcp_config.json") continue;
    each(path.join(realDir, "config", entry), path.join(alt, "config", entry));
  }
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
 * The provider config to launch a worker with: unchanged, except that Codex gets a CODEX_CONFIG that turns off the
 * profile's agent-hub, and `agy acp` gets a `--gemini-dir` without it. Claude is handled in the session's `_meta`.
 */
export function workerLaunchConfig(
  provider: string,
  cfg: ProviderConfig,
  log: (m: string) => void = () => undefined,
  mcpServers: readonly unknown[] = [],
): ProviderConfig {
  try {
    if (isCodexProvider(provider, cfg)) {
      const codexHome = cfg.env?.CODEX_HOME ?? process.env.CODEX_HOME ?? path.join(os.homedir(), ".codex");
      const override = codexConfigOverride(codexHome, cfg.env?.CODEX_CONFIG ?? process.env.CODEX_CONFIG, mcpServers);
      return override ? { ...cfg, env: { ...(cfg.env ?? {}), CODEX_CONFIG: override } } : cfg;
    }
    if (isAgyProvider(provider, cfg) && (cfg.args ?? [])[0] === "acp" && !(cfg.args ?? []).some((a) => /^--gemini[-_]dir/.test(a))) {
      const alt = agyGeminiDir();
      return alt ? { ...cfg, args: [...(cfg.args ?? []), "--gemini-dir", alt] } : cfg;
    }
  } catch (e) {
    // Never stop a worker over this: it starts with the profile as it is, and the reason is in the hub's log.
    log(`could not leave the profile's agent-hub out for ${provider}: ${e instanceof Error ? e.message : String(e)}`);
  }
  return cfg;
}
