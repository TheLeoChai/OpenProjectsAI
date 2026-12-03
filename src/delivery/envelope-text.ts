/**
 * How a message body is made safe to show a model inside the hub's envelope (PR #34 review, rounds 1 and 2).
 *
 * The envelope is made of lines that begin `[agent-hub]`. A body that can start a line with those characters,
 * however disguised, can forge a second envelope. Two rules, neither of which enumerates tricks:
 *
 * - Text from a stranger (a remote cloud lane, a GitHub event: `metadata.untrusted`) is FENCED: every line gets a
 *   `| ` prefix, line breaks of every kind are turned into real ones first, and Unicode format characters
 *   (category Cf: zero-width characters, bidi overrides, the soft hyphen, the BOM) are removed. No line of it can
 *   begin anything, so there is nothing to disguise.
 * - Any other body is canonicalised for the check only (NFKC, format characters removed, dash look-alikes folded)
 *   and any line that still contains `[agent-hub]` is prefix-escaped with a backslash.
 */

/** Every line break a renderer or a model might treat as one: CRLF, CR, LF, VT, FF, NEL, LS, PS. */
const LINE_BREAKS = new RegExp(String.raw`\r\n|[\r\n\v\f\u0085\u2028\u2029]`);
const FORMAT_CHARS = /\p{Cf}/gu;
const CONTROL_CHARS = /[\u0000-\u0008\u000e-\u001f\u007f]/g;
const DASHES = new RegExp(String.raw`[\u2010-\u2015\u2212\ufe58\ufe63\uff0d]`, "g");
const MARKER = /\[\s*agent[\s-]*hub\s*\]/i;

export function splitLines(text: string): string[] {
  return text.split(LINE_BREAKS);
}

/** The form of a line the marker check looks at: what a reader would see, not what was typed. */
function canonical(line: string): string {
  return line.normalize("NFKC").replace(FORMAT_CHARS, "").replace(DASHES, "-");
}

/** Prefix-escape every line that contains the envelope marker once disguises are undone. Other lines are untouched. */
export function escapeEnvelopeMarkers(body: string): string {
  return splitLines(body)
    .map((line) => (MARKER.test(canonical(line)) ? `\\${line}` : line))
    .join("\n");
}

/** Fence text from a stranger: every line prefixed `| `, format and control characters removed. */
export function fenceUntrustedBody(body: string): string {
  return splitLines(body.replace(FORMAT_CHARS, ""))
    .map((line) => `| ${line.replace(CONTROL_CHARS, "")}`)
    .join("\n");
}

/** A message whose text a stranger wrote: a remote cloud session or an outside event. */
export function isUntrusted(msg: { metadata: Record<string, unknown> | null }): boolean {
  const m = msg.metadata;
  return m?.untrusted === true || typeof m?.remote_caller === "string" || m?.relay !== undefined;
}
