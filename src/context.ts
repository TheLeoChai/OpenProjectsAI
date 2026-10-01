import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import type { AgentRun } from "./agent-run.js";

/**
 * Context a new agent starts with, instead of the orchestrator restating it by hand: a
 * brief, files, and another agent's turn history, all placed before the first prompt.
 */
export interface ContextSpec {
  text?: string;
  files?: string[];
  from_agent?: string;
}

/** Caps, in bytes. Context is a head start, not a way to ship a repository. */
export const CONTEXT_LIMITS = {
  text: 64 * 1024,
  file: 64 * 1024,
  files: 256 * 1024,
  transcript: 64 * 1024,
};

interface LoadedFile {
  path: string;
  content: string;
  bytes: number;
  sent: number;
}

/** Everything read up front, so a missing file fails the call before an agent is spawned. */
export interface LoadedContext {
  text?: { content: string; bytes: number; sent: number };
  files: LoadedFile[];
  from?: { agentId: string; name?: string; turns: number; content: string; bytes: number; sent: number };
}

/** Cut to a byte budget without splitting a UTF-8 character. */
function clip(s: string, max: number): { content: string; bytes: number; sent: number } {
  const buf = Buffer.from(s, "utf8");
  if (buf.length <= max) return { content: s, bytes: buf.length, sent: buf.length };
  let end = max;
  while (end > 0 && (buf[end] & 0xc0) === 0x80) end--;
  return { content: buf.subarray(0, end).toString("utf8"), bytes: buf.length, sent: end };
}

/**
 * The most recent turns that fit the cap, oldest first. Older turns are dropped whole
 * rather than the newest being cut, since the latest state is what a successor needs.
 */
function renderTurns(run: AgentRun, max: number) {
  const rendered = run.turns.map(
    (t) => `### Turn ${t.index + 1}\n\n**Asked:**\n${t.prompt}\n\n**Replied:**\n${t.text || "(no reply)"}`,
  );
  const total = Buffer.byteLength(rendered.join("\n\n"), "utf8");
  const kept: string[] = [];
  let used = 0;
  for (let i = rendered.length - 1; i >= 0; i--) {
    const size = Buffer.byteLength(rendered[i], "utf8") + 2;
    if (used + size > max) break;
    kept.unshift(rendered[i]);
    used += size;
  }
  // A single turn larger than the whole budget is still worth its first part.
  if (!kept.length && rendered.length) {
    const last = clip(rendered[rendered.length - 1], max);
    return { content: last.content, turns: 1, bytes: total, sent: last.sent };
  }
  const content = kept.join("\n\n");
  return { content, turns: kept.length, bytes: total, sent: Buffer.byteLength(content, "utf8") };
}

export function loadContext(
  spec: ContextSpec,
  cwd: string,
  findAgent: (ref: string) => AgentRun | null,
): LoadedContext {
  const loaded: LoadedContext = { files: [] };
  if (spec.text) loaded.text = clip(spec.text, CONTEXT_LIMITS.text);

  let budget = CONTEXT_LIMITS.files;
  for (const file of spec.files ?? []) {
    const full = path.resolve(cwd, file);
    let raw: Buffer;
    try {
      raw = fs.readFileSync(full);
    } catch (e) {
      throw new Error(`context.files: cannot read ${full}: ${(e as NodeJS.ErrnoException).code ?? String(e)}`);
    }
    if (raw.subarray(0, 8000).includes(0)) {
      throw new Error(`context.files: ${full} looks binary; only text files can be attached`);
    }
    const c = clip(raw.toString("utf8"), Math.min(CONTEXT_LIMITS.file, budget));
    budget -= c.sent;
    loaded.files.push({ path: full, ...c });
  }

  if (spec.from_agent) {
    const source = findAgent(spec.from_agent);
    if (!source) {
      throw new Error(
        `context.from_agent: no live agent "${spec.from_agent}". Its turn history is only held while ` +
          "it runs in this hub; resume it first with agent_resume.",
      );
    }
    loaded.from = { agentId: source.id, name: source.name, ...renderTurns(source, CONTEXT_LIMITS.transcript) };
  }
  return loaded;
}

/**
 * The text to put before the first prompt, and the resource blocks to send with it. Files go
 * as ACP embedded resources where the adapter takes them, and inline as text otherwise.
 */
export function renderContext(loaded: LoadedContext, embedded: boolean): { prefix: string; resources: unknown[] } {
  const parts: string[] = [];
  const resources: unknown[] = [];
  if (loaded.text) {
    parts.push(`## Context\n\n${loaded.text.content}${cutNote(loaded.text)}`);
  }
  if (loaded.from) {
    const who = loaded.from.name ? `"${loaded.from.name}"` : loaded.from.agentId;
    parts.push(
      `## Conversation so far with agent ${who}\n\nYou are taking over from it; this is what it was ` +
        `asked and what it answered.${loaded.from.sent < loaded.from.bytes ? " Earlier turns were left out for length." : ""}\n\n` +
        loaded.from.content,
    );
  }
  if (loaded.files.length) {
    if (embedded) {
      parts.push(
        `## Attached files\n\n${loaded.files.map((f) => `- ${f.path}${cutNote(f)}`).join("\n")}`,
      );
      for (const f of loaded.files) {
        resources.push({
          type: "resource",
          resource: { uri: pathToFileURL(f.path).href, mimeType: "text/plain", text: f.content },
        });
      }
    } else {
      parts.push(
        "## Attached files\n\n" +
          loaded.files.map((f) => `### ${f.path}${cutNote(f)}\n\n\`\`\`\n${f.content}\n\`\`\``).join("\n\n"),
      );
    }
  }
  return { prefix: parts.length ? `${parts.join("\n\n")}\n\n---\n\n` : "", resources };
}

function cutNote(c: { bytes: number; sent: number }): string {
  return c.sent < c.bytes ? ` (truncated: first ${c.sent} of ${c.bytes} bytes)` : "";
}

/** What was attached and what was cut, for the tool result. */
export function describeContext(loaded: LoadedContext, embedded: boolean) {
  const truncated =
    (loaded.text && loaded.text.sent < loaded.text.bytes) ||
    loaded.files.some((f) => f.sent < f.bytes) ||
    (loaded.from && loaded.from.sent < loaded.from.bytes);
  return {
    context: {
      ...(loaded.text ? { text: { bytes: loaded.text.bytes, sent: loaded.text.sent } } : {}),
      ...(loaded.files.length
        ? {
            files: loaded.files.map((f) => ({ path: f.path, bytes: f.bytes, sent: f.sent })),
            files_attached_as: embedded ? "resource" : "inline_text",
          }
        : {}),
      ...(loaded.from
        ? {
            from_agent: {
              agent_id: loaded.from.agentId,
              turns: loaded.from.turns,
              bytes: loaded.from.bytes,
              sent: loaded.from.sent,
            },
          }
        : {}),
    },
    context_truncated: Boolean(truncated),
  };
}
