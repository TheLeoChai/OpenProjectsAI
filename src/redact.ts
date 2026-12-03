const MASK = "[redacted]";

/** Shannon entropy in bits per character. Random tokens sit near 4-6, prose and paths well below. */
function entropy(s: string): number {
  const counts = new Map<string, number>();
  for (const ch of s) counts.set(ch, (counts.get(ch) ?? 0) + 1);
  let bits = 0;
  for (const n of counts.values()) bits -= (n / s.length) * Math.log2(n / s.length);
  return bits;
}

/**
 * Words that mark the value next to them as a secret. `sig` and `auth` are left out on purpose:
 * as substrings they match design, signal, author and the like. Session ids are left out too: they
 * are identifiers the hub prints on purpose, and masking them would make a log unusable.
 */
const SECRET_NAME =
  "(?:api[\\s_-]?key|access[\\s_-]?key|secret[\\s_-]?key|private[\\s_-]?key|account[\\s_-]?key|" +
  "shared[\\s_-]?access[\\s_-]?key|token(?!s)|secret|passw(?:or)?d|pwd|credentials?)";

/**
 * Longest stretch of name characters allowed on either side of a secret word. Unbounded, `[\w.-]*`
 * retried from every start position is quadratic on a long run of dashes.
 */
const AFFIX = "{0,64}";

/** The most characters one call looks at. The rules are linear in their input once their affixes are bounded, but only a bounded input has a bounded cost. */
const MAX_INPUT = 16 * 1024;

/**
 * Rules in the manner of gitleaks' common rules (private keys, provider token prefixes, generic
 * secret assignments), applied in order. Each keeps what identifies the line, a header or a
 * variable name, and masks the value. They are tested one by one in test/provider-health.test.mjs;
 * they were written from the published token formats and not diffed against gitleaks' current
 * rule file, so a new provider format needs a new line here.
 */
const RULES: [RegExp, string | ((...m: string[]) => string)][] = [
  // Private keys and certificates: the whole block, in any layout. `[\s\S]` crosses real newlines,
  // spaces from a joined line, and the two characters `\` `n` of a JSON-escaped one.
  [/-----BEGIN ([A-Z0-9][A-Z0-9 ]*)-----[\s\S]*?-----END \1-----/g, MASK],
  // A block whose end was cut off, or whose beginning was (an output buffer keeps only the tail).
  [/-----BEGIN [A-Z0-9][A-Z0-9 ]*-----[\s\S]*$/, MASK],
  [/^[\s\S]*?-----END [A-Z0-9][A-Z0-9 ]*-----/, MASK],
  // Body lines of a key whose BEGIN line is gone: a base64 line this long is never prose.
  [/^[A-Za-z0-9+/]{60,}={0,2}[ \t]*$/gm, MASK],
  // Header lines whose whole value is a credential: the rest of the line goes.
  [/\b((?:proxy-)?authorization|set-cookie|cookie|x-api-key)(["']?\s*[:=]\s*)[^\r\n]*/gi, `$1$2${MASK}`],
  // NAME=value, "name": "value", name: value, where the name says it is a secret.
  [
    new RegExp(
      `(["']?[\\w.-]${AFFIX}${SECRET_NAME}[\\w.-]${AFFIX}["']?\\s*[:=]\\s*)("[^"\\r\\n]*"|'[^'\\r\\n]*'|[^\\s,;&}]+)`,
      "gi",
    ),
    `$1${MASK}`,
  ],
  // Credentials in a URL's query string: ?key=..., &access_token=..., &sig=...
  [
    /([?&;](?:[\w-]{0,64}(?:key|token(?!s)|secret|signature|password|passwd|credential|auth)[\w-]{0,64}|sig|code)=)[^&\s"'#]+/gi,
    `$1${MASK}`,
  ],
  [/\b(sig|signature)=[A-Za-z0-9%+/_-]{8,}/gi, `$1=${MASK}`],
  [/\bbearer\s+[\w.~+/=-]{6,}/gi, `Bearer ${MASK}`],
  // scheme://user:password@host, where the user may be empty (redis://:pw@host) and the password
  // may itself contain a slash. The password is bounded so a run of `://x:` stays linear.
  // A port is not a password: `localhost:3000/@vite/client` and `host:443/@scope/pkg` are paths.
  [/(:\/\/[^\s/@:]{0,256}:)(?!\d{1,5}(?:[/?#]|\s|$))[^\s@]{1,1024}@/g, `$1${MASK}@`],
  // Provider token formats.
  [/\bsk-ant-[\w-]{6,}/g, MASK], // Anthropic
  [/\bsk-[A-Za-z0-9_-]{6,}/g, MASK], // OpenAI and compatible
  [/\b[sr]k_(?:live|test)_[A-Za-z0-9]{10,}/g, MASK], // Stripe
  [/\bgh[pousr]_[A-Za-z0-9]{16,}/g, MASK], // GitHub
  [/\bgithub_pat_[A-Za-z0-9_]{16,}/g, MASK],
  [/\bgl(?:pat|rt|cbt|ptt|dt|ft|imt|agent|soat|oas|wt|ffct)-[\w-]{16,}/g, MASK], // GitLab
  [/\bwhsec_[A-Za-z0-9]{16,}/g, MASK], // Stripe webhook signing secret
  [/\bSK[0-9a-fA-F]{32}\b/g, MASK], // Twilio API key
  [/\bxapp-\d-[A-Za-z0-9-]{8,}/g, MASK], // Slack app-level token
  [/\bhf_[A-Za-z0-9]{20,}/g, MASK], // Hugging Face
  [/\bnpm_[A-Za-z0-9]{20,}/g, MASK], // npm
  [/\bpypi-[A-Za-z0-9_-]{30,}/g, MASK], // PyPI
  [/\bxox[abposre]-[A-Za-z0-9-]{8,}/g, MASK], // Slack, including xoxe-1- refresh tokens
  [/\bhooks\.slack\.com\/services\/[A-Z0-9/]+[A-Za-z0-9]+/g, MASK],
  [/\b(?:AKIA|ASIA)[0-9A-Z]{12,}/g, MASK], // AWS
  [/\bAIza[0-9A-Za-z_-]{20,}/g, MASK], // Google API key
  [/\bya29\.[\w-]{20,}/g, MASK], // Google OAuth access token
  [/\bSG\.[\w-]{16,}\.[\w-]{16,}/g, MASK], // SendGrid
  [/\bdop_v1_[a-f0-9]{32,}/g, MASK], // DigitalOcean
  [/\bshp(?:at|ca|pa|ss)_[a-f0-9]{24,}/g, MASK], // Shopify
  // JWT. The first two parts are bounded so a run of `eyJ` with no dots costs a constant per start;
  // the last is not, so a long signature is masked to its end.
  [/\beyJ[\w-]{8,1024}\.[\w-]{8,4096}\.[\w-]{8,}/g, MASK],
  // A long, high-entropy token right after a key-like word, with no `=` or `:` between them
  // ("secret wJalr...", `Token "dGhp..."`). Entropy keeps ordinary words and paths out.
  [
    new RegExp(
      `(\\b[\\w.-]${AFFIX}(?:${SECRET_NAME}|key|bearer|signature)[\\w.-]${AFFIX}["']?[\\s:=,]{1,4}["']?)([A-Za-z0-9+/_=.~%-]{20,})`,
      "gi",
    ),
    (whole: string, lead: string, candidate: string) =>
      /\d/.test(candidate) && /[A-Za-z]/.test(candidate) && entropy(candidate) >= 3.3 ? `${lead}${MASK}` : whole,
  ],
];

/**
 * `text` with credentials masked. Idempotent for input within the cap, so applying it twice is
 * harmless. Input past `MAX_INPUT` is cut there and says so; what was cut is never shown.
 */
export function redactSecrets(text: string): string {
  let out = text;
  let cut = 0;
  if (out.length > MAX_INPUT) {
    // A secret split by the cap would keep its first half, and a half no longer matches any rule
    // (the `@` after a URL password, the length of a token). When the cap falls inside a run of
    // non-space characters, drop that whole run; a text with no space in it is dropped entirely.
    let end = MAX_INPUT;
    if (!/\s/.test(out[end])) while (end > 0 && !/\s/.test(out[end - 1])) end--;
    cut = out.length - end;
    out = out.slice(0, end);
  }
  for (const [pattern, replacement] of RULES) out = out.replace(pattern, replacement as never);
  return cut ? `${out}\n[${cut} more characters not shown]` : out;
}

/**
 * The last `max` characters of `text`, redacted. A tail that begins mid-line may begin mid-token,
 * and a token cut in half no longer matches any rule, so the partial first line is dropped.
 */
export function redactedTail(text: string, max: number): string {
  // The end is what matters, so cap from the start of the text, not from its end. Anything cut
  // leaves a partial first line, which is dropped below like any other.
  const capped = text.length > MAX_INPUT;
  const redacted = redactSecrets(capped ? text.slice(-MAX_INPUT) : text);
  if (redacted.length <= max && !capped) return redacted.trim();
  const cut = redacted.slice(-max);
  const nl = cut.indexOf("\n");
  return (nl === -1 ? "" : cut.slice(nl + 1)).trim();
}
