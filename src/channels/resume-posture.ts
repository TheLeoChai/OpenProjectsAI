import type { SessionRecord } from "../session-db.js";
import type { ChannelOutcome } from "../wake.js";

/**
 * The permission mode a hub-started agent was dispatched with, as its hub recorded it on the session row
 * (`channel_endpoint.hub_permission_mode`, src/registry.ts). Undefined for a session a person started by hand, or one
 * registered before the hub recorded it: those keep the vendor's own default when resumed.
 *
 * A resumed process runs headless: there is no ACP client to ask, so a request the live agent's hub would have answered
 * (`auto` allows, `deny` cancels, `ask` parks it for agent_permission, src/agent-run.ts handlePermission) is answered by
 * the vendor instead. Each resume channel turns the posture into the vendor's own flags for the same answers.
 */
export type HubPermissionMode = "auto" | "deny" | "ask";

/** The endpoint keys only the hub (the daemon's admin token) may write: a session must not grant itself a posture. */
export const HUB_POSTURE_KEYS = ["hub_permission_mode", "hub_tools", "hub_tools_enforcement"] as const;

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
 * - `deny`, `ask`, or undefined (nothing recorded: the vendor's default).
 */
export type ResumePosture = "full" | "restricted" | "deny" | "ask";

export function resumePosture(session: SessionRecord): ResumePosture | undefined {
  const mode = hubPermissionMode(session);
  if (mode === "auto") return hubToolAllowlist(session) ? "restricted" : "full";
  return mode;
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
