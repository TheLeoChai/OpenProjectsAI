import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

/** Where a turn's prompt was read from, so delivery can be checked against the file. */
export interface PromptSource {
  path: string;
  /** Hex sha256 of the file as read, before any strip_trailing_newline. */
  sha256: string;
  bytes: number;
  stripped_trailing_newline?: boolean;
}

export const DEFAULT_MESSAGE_FILE_MAX_BYTES = 256 * 1024;

/**
 * Read a prompt body from a file, unchanged. This exists so an orchestrator can hand over a
 * prepared packet without re-emitting it through its own output, so nothing here trims,
 * normalises line endings or drops a BOM: the bytes in the file are the bytes sent.
 */
export function readMessageFile(
  file: string,
  maxBytes: number,
  stripTrailingNewline = false,
): { text: string; source: PromptSource } {
  // Relative to what? The hub's cwd and the agent's cwd differ, and guessing wrong sends the wrong file.
  if (!path.isAbsolute(file)) throw new Error(`message_file must be an absolute path, got "${file}"`);
  let stat: fs.Stats;
  try {
    stat = fs.statSync(file);
  } catch (e) {
    throw new Error(`message_file: cannot read ${file}: ${(e as NodeJS.ErrnoException).code ?? String(e)}`);
  }
  if (!stat.isFile()) throw new Error(`message_file: ${file} is not a regular file`);
  if (stat.size > maxBytes) {
    throw new Error(`message_file: ${file} is ${stat.size} bytes, over the ${maxBytes}-byte cap (messageFileMaxBytes)`);
  }
  const buf = fs.readFileSync(file);
  // Checked again on the bytes actually read, in case the file grew after the stat.
  if (buf.length > maxBytes) {
    throw new Error(`message_file: ${file} is ${buf.length} bytes, over the ${maxBytes}-byte cap (messageFileMaxBytes)`);
  }
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(buf);
  } catch {
    throw new Error(`message_file: ${file} is not valid UTF-8`);
  }
  const source: PromptSource = {
    path: file,
    sha256: createHash("sha256").update(buf).digest("hex"),
    bytes: buf.length,
  };
  if (stripTrailingNewline) {
    const stripped = text.replace(/\r?\n$/, "");
    if (stripped !== text) source.stripped_trailing_newline = true;
    text = stripped;
  }
  if (!text) throw new Error(`message_file: ${file} is empty`);
  return { text, source };
}
