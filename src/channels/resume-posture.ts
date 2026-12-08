import type { SessionRecord } from "../session-db.js";
import type { ChannelOutcome } from "../wake.js";

/**
 * The permission mode a hub-started agent was dispatched with, as its hub recorded it on the session row
 * (`channel_endpoint.hub_permission_mode`, src/registry.ts). Undefined for a session a person started by hand, which keeps
 * the vendor's own default when resumed, and for one the hub registered before it recorded this, which resumePosture
 * treats as `deny`.
 *
 * A resumed process runs headless: there is no ACP client to ask, so a request the live agent's hub would have answered
 * (`auto` allows, `deny` cancels, `ask` parks it for agent_permission, src/agent-run.ts handlePermission) is answered by
 * the vendor instead. Each resume channel turns the posture into the vendor's own flags for the same answers.
 */
export type HubPermissionMode = "auto" | "deny" | "ask";

/**
 * The endpoint keys only the hub (the daemon's admin token) may write: a session must not grant itself a posture.
 * `hub_chat_mode`: dispatched with chat_mode, whose live agent was held to discussion (src/registry.ts). `hub_posture_source`:
 * who set the posture when the hub did not, `session_child` for a child a session credential registered (the daemon
 * records it as deny, src/session-daemon.ts).
 */
export const HUB_POSTURE_KEYS = ["hub_permission_mode", "hub_tools", "hub_tools_enforcement", "hub_chat_mode", "hub_posture_source"] as const;

/** A session the hub registered for an agent it started (`acp-<vendor>`), as opposed to one a person started by hand. */
export function isHubStarted(session: Pick<SessionRecord, "cli_type">): boolean {
  return /^acp-/i.test(session.cli_type ?? "");
}

export function hubPermissionMode(session: SessionRecord): HubPermissionMode | undefined {
  const v = session.channel_endpoint?.hub_permission_mode;
  return v === "auto" || v === "deny" || v === "ask" ? v : undefined;
}

/**
 * The dispatch's tool allowlist (`agent_dispatch tools`). Any explicit list counts, even one naming every kind: the hub
 * filtered that agent's requests by kind, and a kind added to TOOL_KINDS later is not on the list. Only no list at all
 * means unrestricted.
 */
export function hubToolAllowlist(session: SessionRecord): string[] | undefined {
  const v = session.channel_endpoint?.hub_tools;
  return Array.isArray(v) ? v.map(String) : undefined;
}

/**
 * What the resume may do without asking:
 * - `full`: the hub approved every request (`auto`, no allowlist), so the vendor's approve-everything flag;
 * - `restricted`: `auto` with a tool allowlist. The hub filtered requests by kind, and no vendor flag filters by ACP kind,
 *   so the resume gets no approve-everything flag: the vendor's own default (agy, Codex) or Claude's dontAsk;
 * - `deny`, `ask`, or undefined: nothing recorded on a session a person started by hand, which keeps the vendor's default.
 *   A hub-started row with nothing recorded is `deny`.
 */
export type ResumePosture = "full" | "restricted" | "deny" | "ask";

export function resumePosture(session: SessionRecord): ResumePosture | undefined {
  const mode = hubPermissionMode(session);
  // chat_mode held the live agent to discussion whatever its permission mode (audit round 19, R19-6): never the
  // approve-everything flag, even when the dispatch said `auto`.
  if (mode === "auto") return hubToolAllowlist(session) || session.channel_endpoint?.hub_chat_mode === true ? "restricted" : "full";
  if (mode) return mode;
  // A row the hub created with nothing recorded (an agent registered before the hub recorded its posture): the most
  // restrictive posture, not the vendor's default, which may write files or approve everything (audit round 19, R19-2).
  return isHubStarted(session) ? "deny" : undefined;
}

/**
 * The notice for an agent resumed in the most restrictive posture because its row records none (a hub-started row) or
 * because a session credential registered it (the daemon pinned it to deny), or undefined.
 * `how` names the vendor's mode (agy's plan mode, Codex's read-only sandbox, Claude's dontAsk).
 */
export function unrecordedPostureNotice(session: SessionRecord, how: string): string | undefined {
  const who = session.name ?? session.session_id;
  // A child a session credential registered: the daemon pinned it to deny, and the sender is told so (audit round 20, R20-4).
  if (session.channel_endpoint?.hub_posture_source === "session_child" && hubPermissionMode(session) === "deny") {
    return `${who} was registered by another agent's session, not by a hub, so it has no permissions of its own and was resumed in the most restrictive mode (${how}): it could read but not edit, run commands or call tools that need approval. Dispatch it from a hub to give it its own permissions`;
  }
  if (hubPermissionMode(session) || !isHubStarted(session)) return undefined;
  return `${who} has no recorded permission mode (it was registered before the hub recorded one), so it was resumed in the most restrictive mode (${how}): it could read but not edit, run commands or call tools that need approval. Dispatch it again to give it its own permissions`;
}

/**
 * The refusal for an `ask` agent: no headless resume can park a permission request where agent_permission answers it,
 * so the message is not run in a process that would deny (or block on) every request. `hubCanResume`: while the hub that
 * dispatched it runs, the ladder holds the message for agent_resume there; otherwise it fails once, and the ladder adds
 * the advice that fits the sender.
 */
export function askModeRefusal(session: SessionRecord, vendor: string): ChannelOutcome {
  const who = session.name ?? session.session_id;
  return {
    ok: false,
    permanent: true,
    hubCanResume: true,
    detail: `${who} was dispatched with permission_mode "ask", and a ${vendor} resumed by the daemon runs headless, where its permission requests cannot be parked for agent_permission; it was not resumed`,
  };
}
