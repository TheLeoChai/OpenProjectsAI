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
