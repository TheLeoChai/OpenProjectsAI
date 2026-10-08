import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseToolKinds, type ToolKind } from "./tool-kinds.js";
import type { PermissionMode } from "./types.js";

/**
 * Named agent definitions: reusable presets in Markdown files with YAML frontmatter, the
 * same shape as Claude Code's `.claude/agents/*.md`. The body is the persona.
 */
export interface AgentDefinition {
  name: string;
  description?: string;
  provider?: string;
  model?: string;
  effort?: string;
  permission_mode?: PermissionMode;
  chat_mode?: boolean;
  allow_tools?: boolean;
  orchestration?: boolean;
  isolation?: "worktree";
  tools?: ToolKind[];
  persona?: string;
  /** File the definition came from. */
  source: string;
  /** Frontmatter fields the hub does not understand, ignored. */
  ignored?: string[];
}

export interface DefinitionError {
  file: string;
  error: string;
}

type Scalar = string | boolean;
type Value = Scalar | Scalar[];

const STRING_FIELDS = ["name", "description", "provider", "model", "effort"] as const;
const BOOLEAN_FIELDS = ["chat_mode", "allow_tools", "orchestration"] as const;

/**
 * Claude Code names tools, the hub filters by ACP kind. Unlisted names (MCP tools, Task,
 * TodoWrite, ...) fall under "other".
 */
const CLAUDE_TOOL_KINDS: Record<string, ToolKind> = {
  Read: "read",
  NotebookRead: "read",
  Grep: "search",
  Glob: "search",
  LS: "search",
  Edit: "edit",
  MultiEdit: "edit",
  Write: "edit",
  NotebookEdit: "edit",
  Bash: "execute",
  BashOutput: "execute",
  KillShell: "execute",
  WebFetch: "fetch",
  WebSearch: "fetch",
};

/** Where definitions are looked for, nearest first. The first file defining a name wins. */
export function definitionDirs(
  cwd: string,
  userDir = path.join(os.homedir(), ".agent-hub", "agents"),
): { dir: string; format: "hub" | "claude" }[] {
  const dirs: { dir: string; format: "hub" | "claude" }[] = [
    { dir: path.resolve(cwd, ".agent-hub", "agents"), format: "hub" },
    { dir: path.resolve(userDir), format: "hub" },
    { dir: path.resolve(cwd, ".claude", "agents"), format: "claude" },
  ];
  // Run from the home directory, the project and user locations are the same folder.
  return dirs.filter((d, i) => dirs.findIndex((o) => o.dir === d.dir) === i);
}

/**
 * Every definition visible from `cwd`, winners only, plus the files that could not be
 * read. A bad file is reported, never thrown: one typo must not hide the others.
 */
export function loadDefinitions(
  cwd: string,
  userDir?: string,
): { definitions: AgentDefinition[]; errors: DefinitionError[] } {
  const byName = new Map<string, AgentDefinition>();
  const errors: DefinitionError[] = [];
  for (const { dir, format } of definitionDirs(cwd, userDir)) {
    let files: string[];
    try {
      files = fs.readdirSync(dir).filter((f) => f.endsWith(".md")).sort();
    } catch {
      continue;
    }
    for (const file of files) {
      const full = path.join(dir, file);
      try {
        const def = parseDefinition(fs.readFileSync(full, "utf8"), full, format);
        if (!byName.has(def.name)) byName.set(def.name, def);
      } catch (e) {
        errors.push({ file: full, error: e instanceof Error ? e.message : String(e) });
      }
    }
  }
  return { definitions: [...byName.values()], errors };
}

/** Look one definition up by name; unknown names list what is available. */
export function findDefinition(name: string, cwd: string, userDir?: string): AgentDefinition {
  const { definitions, errors } = loadDefinitions(cwd, userDir);
  const found = definitions.find((d) => d.name === name);
  if (found) return found;
  // A broken file that was probably meant to define this name is the more useful error.
  const broken = errors.find((e) => path.basename(e.file, ".md") === name);
  if (broken) throw new Error(`agent_type "${name}": ${broken.error}`);
  throw new Error(
    `unknown agent_type "${name}". Available: ${definitions.map((d) => d.name).join(", ") || "(none)"}` +
      `. Definitions are read from ${definitionDirs(cwd, userDir).map((d) => d.dir).join(", ")}` +
      (errors.length ? `. Unreadable: ${errors.map((e) => e.file).join(", ")}` : ""),
  );
}

export function parseDefinition(text: string, file: string, format: "hub" | "claude"): AgentDefinition {
  const fail = (msg: string): never => {
    throw new Error(`${file}: ${msg}`);
  };
  const match = /^﻿?---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)([\s\S]*)$/.exec(text);
  if (!match) fail("no frontmatter — the file must start with a --- block");
  const fields = parseFrontmatter(match![1], fail);
  // A file saved on Windows must give the same persona as one saved anywhere else.
  const body = match![2].replace(/\r\n/g, "\n").trim();

  const def: AgentDefinition = { name: path.basename(file, ".md"), source: file };
  const ignored: string[] = [];
  for (const [key, value] of Object.entries(fields)) {
    if ((STRING_FIELDS as readonly string[]).includes(key)) {
      if (typeof value !== "string") fail(`"${key}" must be a string`);
      if (format === "claude" && key !== "name" && key !== "description") {
        // Claude Code's model aliases (sonnet, opus, inherit) are not hub model ids.
        ignored.push(key);
        continue;
      }
      (def as unknown as Record<string, unknown>)[key] = value;
    } else if (format === "hub" && (BOOLEAN_FIELDS as readonly string[]).includes(key)) {
      if (typeof value !== "boolean") fail(`"${key}" must be true or false`);
      (def as unknown as Record<string, unknown>)[key] = value;
    } else if (format === "hub" && key === "permission_mode") {
      if (value !== "auto" && value !== "deny" && value !== "ask") fail(`"permission_mode" must be auto, deny or ask`);
      def.permission_mode = value as PermissionMode;
    } else if (format === "hub" && key === "isolation") {
      if (value !== "worktree") fail(`"isolation" must be worktree`);
      def.isolation = "worktree";
    } else if (key === "tools") {
      const items = Array.isArray(value) ? value : String(value).split(",");
      const names = items.map((t) => String(t).trim()).filter(Boolean);
      try {
        def.tools =
          format === "claude"
            ? parseToolKinds([...new Set(names.map((n) => CLAUDE_TOOL_KINDS[n] ?? "other"))])
            : parseToolKinds(names);
      } catch (e) {
        fail(e instanceof Error ? e.message : String(e));
      }
    } else {
      ignored.push(key);
    }
  }
  if (!def.name) fail(`"name" is empty`);
  if (body) def.persona = body;
  if (ignored.length) def.ignored = ignored;
  return def;
}

/**
 * The subset of YAML that agent frontmatter uses: `key: value` scalars (bare or quoted,
 * booleans), inline `[a, b]` lists, `- item` block lists, and `|` / `>` block text.
 */
function parseFrontmatter(src: string, fail: (msg: string) => never): Record<string, Value> {
  const out: Record<string, Value> = {};
  const lines = src.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line.trim() || line.trimStart().startsWith("#")) continue;
    const kv = /^([A-Za-z_][\w-]*)[ \t]*:(?:[ \t]+(.*))?$/.exec(line.trimEnd());
    if (!kv) fail(`frontmatter line ${i + 2}: expected "key: value", got ${JSON.stringify(line)}`);
    const key = kv![1];
    const raw = (kv![2] ?? "").trim();
    if (key in out) fail(`frontmatter line ${i + 2}: "${key}" appears twice`);

    // Indented continuation lines belong to this key.
    const block: string[] = [];
    while (i + 1 < lines.length && (/^[ \t]/.test(lines[i + 1]) || !lines[i + 1].trim())) {
      block.push(lines[++i]);
    }
    while (block.length && !block[block.length - 1].trim()) block.pop();

    if (raw === "|" || raw === ">" || raw === "|-" || raw === ">-") {
      const indent = Math.min(...block.filter((l) => l.trim()).map((l) => l.length - l.trimStart().length));
      const text = block.map((l) => l.slice(indent));
      out[key] = (raw.startsWith("|") ? text.join("\n") : text.join(" ").replace(/\s+/g, " ")).trim();
    } else if (raw === "" && block.length) {
      const items = block.filter((l) => l.trim());
      if (!items.every((l) => l.trim().startsWith("- "))) {
        fail(`frontmatter line ${i + 2}: "${key}" has indented lines that are not "- item" list entries`);
      }
      out[key] = items.map((l) => scalar(l.trim().slice(2).trim(), fail, key));
    } else if (block.some((l) => l.trim())) {
      fail(`frontmatter: "${key}" is followed by indented lines; use | for multi-line text`);
    } else if (raw.startsWith("[")) {
      if (!raw.endsWith("]")) fail(`frontmatter: "${key}" opens a [list] that is never closed`);
      const inner = raw.slice(1, -1).trim();
      out[key] = inner ? inner.split(",").map((s) => scalar(s.trim(), fail, key)) : [];
    } else {
      out[key] = scalar(raw, fail, key);
    }
  }
  return out;
}

function scalar(raw: string, fail: (msg: string) => never, key: string): Scalar {
  if (raw.startsWith('"')) {
    try {
      return JSON.parse(raw) as string;
    } catch {
      fail(`frontmatter: "${key}" has an unterminated or invalid "quoted" value`);
    }
  }
  if (raw.startsWith("'")) {
    if (!raw.endsWith("'") || raw.length < 2) fail(`frontmatter: "${key}" has an unterminated 'quoted' value`);
    return raw.slice(1, -1).replace(/''/g, "'");
  }
  const bare = raw.replace(/\s+#.*$/, "");
  if (bare === "true") return true;
  if (bare === "false") return false;
  return bare;
}
