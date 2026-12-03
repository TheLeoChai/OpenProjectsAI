export type ProviderErrorKind = "auth_required" | "rate_limited" | "turn_failed";

const RATE_LIMIT =
  /rate[\s_-]?limit|usage[\s_-]?limit|\bquota\b|too many requests|\b429\b|(?:hit|reached|exceeded)\b[^.]{0,40}\blimit|limit (?:reached|exceeded)|out of (?:credits|usage)/i;
const AUTH =
  /\b401\b|unauthori[sz]ed|authenticat|not (?:logged|signed) in|\blog ?in\b|\bsign ?in\b|credential|oauth|(?:api[\s_-]?key|token)\b[^.]{0,30}\b(?:revoked|expired|invalid|missing)|invalid[\s_-]?(?:api[\s_-]?key|token)/i;

/**
 * What a provider's rejection of a prompt means, read from its message and data. The JSON-RPC
 * code does not say: ACP gives -32000 to authRequired, but adapters also use it for errors that
 * have nothing to do with credentials. A usage limit is checked first because its text can
 * mention an account or a plan, which must not read as a sign-in problem.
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

/** JSON-RPC codes for a request the adapter refused to run at all: invalid request / params. */
const REJECTED_BEFORE_RUN = new Set([-32600, -32602]);

/**
 * Whether a failed prompt provably never reached the model. A credentials or limit refusal, or an
 * invalid request, is answered before the turn starts, so resending cannot do anything twice. The
 * same error after the turn produced output is a mid-turn failure, which is not safe to resend.
 */
export function refusedBeforeRun(kind: ProviderErrorKind, code: unknown, producedOutput: boolean): boolean {
  if (producedOutput) return false;
  return kind !== "turn_failed" || (typeof code === "number" && REJECTED_BEFORE_RUN.has(code));
}
