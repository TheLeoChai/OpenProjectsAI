const MASK = "[redacted]";

/**
 * Each rule keeps what identifies the line (a header or variable name) and masks the value.
 * Adapter stderr is untrusted text that routinely echoes request headers and environment, so
 * anything that leaves the hub passes through here first.
 */
const RULES: [RegExp, string][] = [
  // Header lines whose whole value is a credential: the rest of the line goes.
  [/\b((?:proxy-)?authorization|set-cookie|cookie|x-api-key)(["']?\s*[:=]\s*)[^\r\n]*/gi, `$1$2${MASK}`],
  // NAME=value / "name": "value" where the name says it is a secret.
  [
    /(["']?[\w.-]*(?:api[_-]?key|token|secret|passw(?:or)?d|credential|private[_-]?key)[\w.-]*["']?\s*[:=]\s*)("[^"\r\n]*"|'[^'\r\n]*'|[^\s,;&}]+)/gi,
    `$1${MASK}`,
  ],
  [/\bbearer\s+[\w.~+/=-]{6,}/gi, `Bearer ${MASK}`],
  // Credentials in a URL: scheme://user:password@host.
  [/(\b[a-z][a-z0-9+.-]*:\/\/)[^\s/@:]+:[^\s/@]+@/gi, `$1${MASK}@`],
  // Well-known token shapes, wherever they appear.
  [/\bsk-[A-Za-z0-9_-]{6,}/g, MASK],
  [/\bgh[pousr]_[A-Za-z0-9]{16,}/g, MASK],
  [/\bgithub_pat_[A-Za-z0-9_]{16,}/g, MASK],
  [/\bxox[abposr]-[A-Za-z0-9-]{8,}/g, MASK],
  [/\bAKIA[0-9A-Z]{12,}/g, MASK],
  [/\bAIza[0-9A-Za-z_-]{20,}/g, MASK],
  [/\beyJ[\w-]{8,}\.[\w-]{8,}\.[\w-]{8,}/g, MASK],
];

/** `text` with credentials masked. Idempotent, so applying it twice is harmless. */
export function redactSecrets(text: string): string {
  let out = text;
  for (const [pattern, replacement] of RULES) out = out.replace(pattern, replacement);
  return out;
}

/**
 * The last `max` characters of `text`, redacted. A tail that begins mid-line may begin mid-token,
 * and a token cut in half no longer matches any rule, so the partial first line is dropped.
 */
export function redactedTail(text: string, max: number): string {
  const redacted = redactSecrets(text);
  if (redacted.length <= max) return redacted.trim();
  const cut = redacted.slice(-max);
  const nl = cut.indexOf("\n");
  return (nl === -1 ? "" : cut.slice(nl + 1)).trim();
}
