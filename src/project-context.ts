import fs from "node:fs";
import path from "node:path";

/**
 * The project context convention (docs/project-context.md). A project is a folder with an instructions file and,
 * optionally, a knowledge folder. When an agent starts with a cwd inside one, the hub puts the instructions and the
 * knowledge (or an index of it) before the first prompt, through the same `context` prefix for every provider.
 *
 * Deterministic on purpose: the text depends only on the files (sorted paths, sizes, contents), never on the clock or
 * the order the disk lists them, so a provider's prompt cache stays valid from one session to the next.
 */

/** In order of precedence. The first one found marks the project root. */
export const INSTRUCTION_FILES = [".agent-hub/project.md", "AGENTS.md"] as const;
export const KNOWLEDGE_DIRS = [".agent-hub/knowledge", "knowledge"] as const;

/** Bytes. Instructions are cut here; the knowledge files are inlined only if all of them fit, else only the index goes. */
export const PROJECT_CONTEXT_LIMITS = { instructions: 16 * 1024, knowledgeInline: 16 * 1024, indexFiles: 200 };

export interface ProjectContext {
  root: string;
  instructions: { file: string; bytes: number; sent: number };
  knowledge?: { dir: string; files: number; bytes: number; inlined: boolean; indexed: number };
  /** Bytes of the injected text. */
  injected_bytes: number;
  prefix: string;
}

/** The nearest folder at or above `cwd` that holds an instructions file; the walk ends at a git root. */
export function findProjectRoot(cwd: string): { root: string; file: string } | null {
  let dir = path.resolve(cwd);
  for (let i = 0; i < 40; i++) {
    for (const f of INSTRUCTION_FILES) {
      try {
        if (fs.statSync(path.join(dir, f)).isFile()) return { root: dir, file: f };
      } catch {
        /* not here */
      }
    }
    if (fs.existsSync(path.join(dir, ".git"))) return null;
    const up = path.dirname(dir);
    if (up === dir) return null;
    dir = up;
  }
  return null;
}

function clip(buf: Buffer, max: number): string {
  if (buf.length <= max) return buf.toString("utf8");
  let end = max;
  while (end > 0 && (buf[end] & 0xc0) === 0x80) end--;
  return buf.subarray(0, end).toString("utf8");
}

/** Files under `dir`, sorted by relative path with `/` separators; dot-folders and node_modules are skipped. */
function listFiles(dir: string): { rel: string; bytes: number }[] {
  const out: { rel: string; bytes: number }[] = [];
  const walk = (d: string, prefix: string) => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(d, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (e.name.startsWith(".") || e.name === "node_modules") continue;
      if (e.isDirectory()) walk(path.join(d, e.name), `${prefix}${e.name}/`);
      else if (e.isFile()) out.push({ rel: `${prefix}${e.name}`, bytes: fs.statSync(path.join(d, e.name)).size });
    }
  };
  walk(dir, "");
  return out.sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0));
}

/** `codexLoadsAgentsMd`: Codex reads AGENTS.md itself, so when that is the instructions file they are not sent a second time. */
export function loadProjectContext(cwd: string, opts: { codexLoadsAgentsMd?: boolean } = {}): ProjectContext | null {
  const found = findProjectRoot(cwd);
  if (!found) return null;
  const raw = fs.readFileSync(path.join(found.root, found.file));
  const text = clip(raw, PROJECT_CONTEXT_LIMITS.instructions);
  const sent = Buffer.byteLength(text, "utf8");
  const parts = ["## Project context (applied by agent-hub)"];
  if (opts.codexLoadsAgentsMd && found.file === "AGENTS.md") {
    parts.push(`Project root: ${found.root}\nThe project instructions are in AGENTS.md, which this CLI loads itself.`);
  } else {
    parts.push(
      `Project root: ${found.root}\nInstructions file: ${found.file}${sent < raw.length ? ` (truncated: first ${sent} of ${raw.length} bytes)` : ""}`,
      `### Project instructions\n\n${text}`,
    );
  }

  let knowledge: ProjectContext["knowledge"];
  const kdir = KNOWLEDGE_DIRS.find((d) => fs.existsSync(path.join(found.root, d)) && fs.statSync(path.join(found.root, d)).isDirectory());
  if (kdir) {
    const abs = path.join(found.root, kdir);
    const all = listFiles(abs);
    const bytes = all.reduce((n, f) => n + f.bytes, 0);
    const shown = all.slice(0, PROJECT_CONTEXT_LIMITS.indexFiles);
    const bodies = new Map<string, string>();
    if (bytes <= PROJECT_CONTEXT_LIMITS.knowledgeInline && all.length <= PROJECT_CONTEXT_LIMITS.indexFiles) {
      for (const f of shown) {
        const b = fs.readFileSync(path.join(abs, f.rel));
        if (!b.subarray(0, 8000).includes(0)) bodies.set(f.rel, b.toString("utf8"));
      }
    }
    const inlined = bodies.size > 0;
    parts.push(
      `### Knowledge index\n\nFolder: ${abs}\n${shown.map((f) => `- ${f.rel} (${f.bytes} bytes)`).join("\n") || "(empty)"}` +
        (all.length > shown.length ? `\n- ... and ${all.length - shown.length} more files` : ""),
    );
    if (inlined) {
      parts.push(
        "### Knowledge files\n\n" + [...bodies].map(([rel, body]) => `#### ${rel}\n\n\`\`\`\n${body}\n\`\`\``).join("\n\n"),
      );
    } else if (all.length) {
      parts.push(`The knowledge folder is too large to include (${bytes} bytes). Read the files you need from ${abs}.`);
    }
    knowledge = { dir: abs, files: all.length, bytes, inlined, indexed: shown.length };
  }

  const prefix = `${parts.join("\n\n")}\n\n---\n\n`;
  return {
    root: found.root,
    instructions: { file: found.file, bytes: raw.length, sent },
    ...(knowledge ? { knowledge } : {}),
    injected_bytes: Buffer.byteLength(prefix, "utf8"),
    prefix,
  };
}

/** What the hub reports to the caller: what was applied, not the text. */
export function describeProjectContext(p: ProjectContext) {
  const { prefix: _prefix, ...rest } = p;
  return rest;
}
