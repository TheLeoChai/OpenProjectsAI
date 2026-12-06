/**
 * Claude Code cloud sessions, read over HTTPS. UNDOCUMENTED: this is the API `claude --teleport` itself calls (seen in
 * its debug log on Claude Code 2.1.335, 3 Dec 2026), not a published interface. The docs list no Sessions or events
 * API (https://code.claude.com/docs/en/claude-code-on-the-web), so any of the paths and field names below can change
 * without notice. Everything that depends on them is in this one file: a changed shape must surface as
 * `ShapeError` (one warning and a "reply path unavailable" note on the lane), never as a crash.
 *
 * Seen for real (audit report `cloud-verify`, example43DGj7eiN27LK2cCT, and this PR's live test):
 * - `GET /v1/code/sessions/<id>` (at the top level, or wrapped in `response_shape`): `worker_status: "idle"`, `status_bucket: "completed"`, `status: "active"`,
 *   `external_metadata.turn.ended_at: 1796331385269` (ms), `post_turn_summary: {status_category: "completed",
 *   status_detail, needs_action: ""}`, `requires_action_details_list: []`, `last_event_at`.
 * - `GET /v1/code/sessions/<id>/teleport-events`: `{data: [...]}`, each event's `payload` (or the event itself) has a
 *   `type`; an `assistant` event's `message.content` is a list of `{type: "text", text}` parts, and each turn ends
 *   with a `system` event of subtype `stop_hook_summary`. Every event has `created_at` (ISO time, microseconds).
 * UNVERIFIED: the value of `status_bucket` / `status_category` for a failed turn (only "completed" was seen), and
 * whether the events list is paged for long sessions (15 events came back as one page).
 */

export const CLAUDE_API_BASE = process.env.AGENT_HUB_CLAUDE_API_BASE ?? "https://api.anthropic.com";
export const sessionPath = (id: string) => `/v1/code/sessions/${encodeURIComponent(id)}`;
export const eventsPath = (id: string) => `${sessionPath(id)}/teleport-events`;

/** The headers the CLI sends. `anthropic-beta` turned out not to be needed. The token is never logged. */
export function apiHeaders(token: string, orgUuid?: string | null): Record<string, string> {
  return {
    Authorization: `Bearer ${token}`,
    "anthropic-version": "2023-06-01",
    ...(orgUuid ? { "x-organization-uuid": orgUuid } : {}),
  };
}

/** The response did not have the shape this module expects: the API changed, or this is not that API. */
export class ShapeError extends Error {}

/** Values seen or expected for a failed turn. UNVERIFIED: only "completed" has been seen. */
const FAILED = new Set(["failed", "failure", "error", "errored"]);
/** Values a finished turn is known to carry. Anything else is reported once as unknown and treated as a finished turn. */
const KNOWN = new Set(["completed", "idle", "needs_action", "requires_action", "waiting", ...FAILED]);
/** A remote status that means the session is over and takes no more turns. */
const ENDED = new Set(["archived", "deleted", "ended", "stopped", "terminated"]);

export interface TurnState {
  /** When the last turn ended (ms since epoch), or null if no turn has ended yet. */
  turnEndedAt: number | null;
  /** True when the worker is not running a turn. */
  idle: boolean;
  outcome: "completed" | "turn_end" | "waiting_input" | "failed";
  /** The bucket or category value when it is not one this module knows. */
  unknownBucket: string | null;
  detail: string | null;
  /** The remote session is over (archived, deleted): stop polling it. */
  ended: boolean;
  lastEventAt: number | null;
}

const obj = (v: unknown): Record<string, unknown> | null => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null);
const strOf = (v: unknown): string | null => (typeof v === "string" && v ? v : null);
const timeOf = (v: unknown): number | null => {
  if (typeof v === "number" && Number.isFinite(v)) return v;
  if (typeof v === "string" && v) {
    const t = Date.parse(v);
    return Number.isNaN(t) ? null : t;
  }
  return null;
};

/** Read the session resource. Throws `ShapeError` when it is not the shape described above. */
export function parseSession(body: unknown): TurnState {
  const outer = obj(body);
  if (!outer) throw new ShapeError("the session resource is not a JSON object");
  // Seen live on 3 Dec 2026 (21:21Z): the same fields wrapped as {"response_shape": {...}}; the audit run earlier
  // that day read them at the top level. Both are accepted.
  const s = outer.worker_status === undefined && obj(outer.response_shape) ? obj(outer.response_shape)! : outer;
  const worker = strOf(s.worker_status);
  if (worker === null) throw new ShapeError("the session resource has no worker_status");
  const turn = obj(obj(s.external_metadata)?.turn);
  const turnEndedAt = timeOf(turn?.ended_at);
  if (turn?.ended_at !== undefined && turn?.ended_at !== null && turnEndedAt === null) throw new ShapeError("external_metadata.turn.ended_at is not a time");
  const summary = obj(s.post_turn_summary);
  const category = strOf(summary?.status_category)?.toLowerCase() ?? null;
  const bucket = strOf(s.status_bucket)?.toLowerCase() ?? null;
  const needsAction = strOf(summary?.needs_action);
  const requires = s.requires_action_details_list;
  if (requires !== undefined && requires !== null && !Array.isArray(requires)) throw new ShapeError("requires_action_details_list is not a list");
  const requiresAction = Array.isArray(requires) && requires.length > 0;
  const failed = (bucket && FAILED.has(bucket)) || (category && FAILED.has(category));
  const unknown = [bucket, category].find((v) => v && !KNOWN.has(v)) ?? null;
  const outcome: TurnState["outcome"] = failed
    ? "failed"
    : requiresAction
      ? "waiting_input"
      : category === "completed" && !needsAction
        ? "completed"
        : "turn_end";
  const remote = strOf(s.status)?.toLowerCase() ?? null;
  return {
    turnEndedAt,
    idle: worker.toLowerCase() === "idle",
    outcome,
    unknownBucket: unknown,
    detail: strOf(summary?.status_detail) ?? needsAction,
    ended: remote !== null && ENDED.has(remote),
    lastEventAt: timeOf(s.last_event_at),
  };
}

/** The last assistant text in the events list, or null if there is none. Throws `ShapeError` when the list is missing. */
export function lastAssistantText(body: unknown): string | null {
  const data = obj(body)?.data;
  if (!Array.isArray(data)) throw new ShapeError("the events response has no data list");
  for (let i = data.length - 1; i >= 0; i--) {
    const ev = obj(data[i]);
    const p = obj(ev?.payload) ?? ev;
    if (!p || (p.type ?? ev?.type) !== "assistant") continue;
    const content = obj(p.message)?.content;
    const text = typeof content === "string" ? content : Array.isArray(content) ? content.map((c) => (obj(c)?.type === "text" && typeof obj(c)?.text === "string" ? (obj(c)!.text as string) : "")).join("") : "";
    if (text.trim()) return text.trim();
  }
  return null;
}

export interface EndedTurn {
  /** When the turn's closing `stop_hook_summary` event was written (ms). A little before `turn.ended_at`. */
  endedAt: number;
  /** The turn's last assistant text, or null if it had none. */
  text: string | null;
}

/**
 * Every turn whose closing `stop_hook_summary` event is later than `sinceMs`, oldest first, each with its last
 * assistant text. Two turns can end inside one poll interval (seen live: a second message pushed 4 s after the
 * first), and the session resource names only the latest. Null when the list has no such markers at all, so the
 * caller falls back to the latest turn alone. Throws `ShapeError` when the list is missing.
 */
export function turnsSince(body: unknown, sinceMs: number): EndedTurn[] | null {
  const data = obj(body)?.data;
  if (!Array.isArray(data)) throw new ShapeError("the events response has no data list");
  const turns: EndedTurn[] = [];
  let text: string | null = null;
  let markers = 0;
  for (const raw of data) {
    const ev = obj(raw);
    const p = obj(ev?.payload) ?? ev;
    if (!p) continue;
    const type = p.type ?? ev?.type;
    if (type === "assistant") {
      const content = obj(p.message)?.content;
      const t = typeof content === "string" ? content : Array.isArray(content) ? content.map((c) => (obj(c)?.type === "text" && typeof obj(c)?.text === "string" ? (obj(c)!.text as string) : "")).join("") : "";
      if (t.trim()) text = t.trim();
    } else if (type === "system" && p.subtype === "stop_hook_summary") {
      markers++;
      const at = timeOf(ev?.created_at ?? p.created_at ?? p.timestamp);
      if (at !== null && at > sinceMs) turns.push({ endedAt: at, text });
      text = null;
    }
  }
  return markers ? turns : null;
}
