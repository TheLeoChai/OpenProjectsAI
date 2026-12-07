export type ProviderErrorKind = "auth_required" | "rate_limited" | "turn_failed";

const RATE_LIMIT =
  /rate[\s_-]?limit|usage[\s_-]?limit|\bquota\b|too many requests|\b429\b|\b(?:hit|reached|exceeded)\s+(?:your|the|this)\s+[\w\s-]{0,20}?limit|credit balance|out of (?:credits|usage)|insufficient (?:credits|quota|funds)/i;
const AUTH =
  /\b401\b|unauthori[sz]ed|authenticat|not (?:logged|signed) in|\blog ?in\b|\bsign ?in\b|credential|oauth|(?:api[\s_-]?key|token)\b[^.]{0,30}\b(?:revoked|expired|invalid|missing)|invalid[\s_-]?(?:x-)?(?:api[\s_-]?key|token)/i;

/**
 * What a provider's rejection of a prompt most likely means, read from its message and data. This
 * is for telling a person or an orchestrator what to do next. It is a guess from text, and the
 * text can echo the user's own prompt, so it is never used to decide whether a turn ran (see
 * `refusedBeforeRun`). A usage limit is checked first because its text can mention an account or
 * a plan, which must not read as a sign-in problem.
 */
export function classifyProviderError(message: string, data?: unknown): ProviderErrorKind {
  let extra = "";
  if (data !== undefined && data !== null) {
    try {
      extra = typeof data === "string" ? data : JSON.stringify(data).slice(0, 500);
    } catch {
      extra = "";
    }
  }
  if (structuredRateLimit(data)) return "rate_limited";
  const text = `${message} ${extra}`;
  if (RATE_LIMIT.test(text)) return "rate_limited";
  if (AUTH.test(text)) return "auth_required";
  return "turn_failed";
}

/**
 * `data.reason` values an adapter documents on an error it returns before it starts a turn.
 * claude-agent-acp's `--hide-claude-auth` blocks a turn with authRequired and this reason
 * (hide-claude-auth.ts); a plain authRequired carries none and is also raised mid-turn, when
 * the CLI reports a sign-out after the request was sent, so it does not count.
 */
const PRE_TURN_REASONS = new Set(["claude_subscription_not_supported"]);

/** JSON-RPC codes for a request refused as malformed, which no adapter answers after starting work. */
const MALFORMED_REQUEST = new Set([-32600, -32602]);

/**
 * Whether a failed prompt provably never reached the model, so that sending the same prompt again
 * cannot do the work twice. Three things must hold: the adapter had sent no session update and
 * asked for no permission for this turn (`sawActivity` is false), and the error is one it
 * documents as a refusal before the turn: a malformed-request code, or an error whose structured
 * `data.reason` is in the adapter's list. The message is never read. Silence is not proof: a
 * turn can run for seconds without a notification, and a usage limit or auth error can come back
 * from the middle of one, so those stay unresolved and are released by a person.
 */
export function refusedBeforeRun(code: unknown, data: unknown, sawActivity: boolean): boolean {
  if (sawActivity || typeof code !== "number") return false;
  if (MALFORMED_REQUEST.has(code)) return true;
  const reason = data !== null && typeof data === "object" ? (data as { reason?: unknown }).reason : undefined;
  return typeof reason === "string" && PRE_TURN_REASONS.has(reason);
}

/** Codex's `codexErrorInfo` values for a capped account (codex-acp 2.13.0, STRING_CODEX_ERROR_CATEGORIES). */
const CODEX_LIMIT_CODES = new Set(["usageLimitExceeded", "rateLimitExceeded"]);

/**
 * Whether an adapter's structured error data says the turn was stopped by a usage or rate limit. Read before
 * the text, because it is the adapter's own classification: claude-agent-acp puts `errorKind: "rate_limit"` in
 * the error data (result-end.js `turnErrorData`), codex-acp puts `codexErrorInfo: "usageLimitExceeded"` or an
 * object carrying `httpStatusCode: 429`. A new vendor that says the same in one of these shapes needs no code.
 */
export function structuredRateLimit(data: unknown): boolean {
  if (data === null || typeof data !== "object") return false;
  const d = data as { errorKind?: unknown; codexErrorInfo?: unknown };
  if (d.errorKind === "rate_limit" || d.errorKind === "rate_limited") return true;
  const info = d.codexErrorInfo;
  if (typeof info === "string") return CODEX_LIMIT_CODES.has(info);
  if (info !== null && typeof info === "object") {
    const details = Object.values(info as Record<string, unknown>)[0] as { httpStatusCode?: unknown } | undefined;
    return details?.httpStatusCode === 429;
  }
  return false;
}

/** A reset time given as epoch seconds, epoch milliseconds or an ISO string, as an ISO string; undefined when unreadable. */
function asResetTime(v: unknown, nowMs: number): string | undefined {
  let ms: number | undefined;
  if (typeof v === "number" && Number.isFinite(v) && v > 0) ms = v < 1e12 ? v * 1000 : v;
  else if (typeof v === "string" && /^\d{10,13}$/.test(v)) ms = Number(v) < 1e12 ? Number(v) * 1000 : Number(v);
  else if (typeof v === "string" && /^\d{4}-\d{2}-\d{2}T/.test(v)) ms = Date.parse(v);
  // A reset in the past or more than 40 days out is a misread, not a time worth waiting for.
  if (ms === undefined || !Number.isFinite(ms) || ms < nowMs - 60_000 || ms > nowMs + 40 * 86_400_000) return undefined;
  return new Date(ms).toISOString();
}

const RESET_KEYS = ["resetsAt", "resets_at", "resetAt", "reset_at", "retryAt", "retry_at"];
const RESET_IN_KEYS = ["resetsInSeconds", "resets_in_seconds", "retryAfterSeconds", "retry_after_seconds", "retryAfter", "retry_after"];
const UNIT_MS: Record<string, number> = { d: 86_400_000, h: 3_600_000, m: 60_000, s: 1000 };

/**
 * When a usage or rate limit says the account can run again, as an ISO time, or undefined when the provider does
 * not say. Structured data first: claude-agent-acp's `rateLimit.resetsAt` (epoch seconds, from the turn's last
 * `rate_limit_event`), or any reset field a few levels into the data. Then the text: Claude's legacy
 * `usage limit reached|<epoch>`, an ISO time, or a relative "try again in 2 hours 5 minutes" / "resets in 3h 20m".
 * A clock time with no date or zone ("try again at 5:05 PM", which Codex writes) is not guessed at.
 */
export function rateLimitResetAt(message: string, data?: unknown, nowMs = Date.now()): string | undefined {
  const seen = new Set<unknown>();
  const walk = (v: unknown, depth: number): string | undefined => {
    if (v === null || typeof v !== "object" || depth > 4 || seen.has(v)) return undefined;
    seen.add(v);
    const o = v as Record<string, unknown>;
    for (const k of RESET_KEYS) {
      const t = asResetTime(o[k], nowMs);
      if (t) return t;
    }
    for (const k of RESET_IN_KEYS) {
      const n = typeof o[k] === "number" ? (o[k] as number) : typeof o[k] === "string" ? Number(o[k]) : NaN;
      if (Number.isFinite(n) && n > 0 && n < 40 * 86_400) return new Date(nowMs + n * 1000).toISOString();
    }
    for (const child of Object.values(o)) {
      const t = walk(child, depth + 1);
      if (t) return t;
    }
    return undefined;
  };
  const fromData = walk(data, 0);
  if (fromData) return fromData;
  // codex-acp sends "Internal error" as the message and the readable text in `data.message` / `additionalDetails`.
  const d = data !== null && typeof data === "object" ? (data as Record<string, unknown>) : {};
  const text = [message ?? "", d.message, d.additionalDetails].filter((s) => typeof s === "string").join(" ");
  const legacy = /limit reached\|(\d{10,13})/i.exec(text);
  if (legacy) {
    const t = asResetTime(legacy[1], nowMs);
    if (t) return t;
  }
  const iso = /\b(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2}))/.exec(text);
  if (iso) {
    const t = asResetTime(iso[1], nowMs);
    if (t) return t;
  }
  const rel = /\b(?:try again|resets?|retry|available again)\s+in\s+((?:\d+\s*(?:days?|d|hours?|hrs?|h|minutes?|mins?|m|seconds?|secs?|s)\b[\s,]*(?:and\s+)?)+)/i.exec(text);
  if (rel) {
    let ms = 0;
    for (const m of rel[1].matchAll(/(\d+)\s*(d|h|m|s)[a-z]*/gi)) ms += Number(m[1]) * UNIT_MS[m[2].toLowerCase()];
    if (ms > 0 && ms < 40 * 86_400_000) return new Date(nowMs + ms).toISOString();
  }
  return undefined;
}
