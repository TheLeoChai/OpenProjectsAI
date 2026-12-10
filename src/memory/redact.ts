import { redactSecrets } from "../redact.js";

const MASK = "[redacted]";
/** Under the 16 KB each `redactSecrets` call looks at, so no chunk is ever cut or truncated by it. */
export const CHUNK = 8 * 1024;

/**
 * `redactSecrets` over the whole of `text`. A single call stops at 16 KB, so a long turn would lose its tail or hide it;
 * this one cuts the text into chunks of at most `chunk` characters at a line break (else at any white space), so a
 * secret is never split, and joins the redacted chunks back. A run of 8 KB with no white space in it is no prose and is
 * masked whole. Idempotent, like `redactSecrets`.
 */
export function redactChunked(text: string, chunk: number = CHUNK): string {
  if (text.length <= chunk) return redactSecrets(text);
  const out: string[] = [];
  let pos = 0;
  while (pos < text.length) {
    let end = Math.min(pos + chunk, text.length);
    if (end < text.length && !/\s/.test(text[end])) {
      let cut = text.lastIndexOf("\n", end - 1);
      if (cut <= pos) {
        cut = end - 1;
        while (cut > pos && !/\s/.test(text[cut])) cut--;
      }
      if (cut > pos) end = cut + 1;
      else {
        // One unbroken run longer than a chunk: mask it to its end.
        let run = end;
        while (run < text.length && !/\s/.test(text[run])) run++;
        out.push(MASK);
        pos = run;
        continue;
      }
    }
    out.push(redactSecrets(text.slice(pos, end)));
    pos = end;
  }
  return out.join("");
}
