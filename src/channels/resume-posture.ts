import type { SessionRecord } from "../session-db.js";
import type { ChannelOutcome } from "../wake.js";

/**
 * The permission mode a hub-started agent was dispatched with, as its hub recorded it on the session row
 * (`channel_endpoint.hub_permission_mode`, src/registry.ts). Undefined for a session a person started by hand, or one
 * registered before the hub recorded it: those keep the vendor's own default when resumed.
 *
 * A resumed process runs headless: there is no ACP client to ask, so a request the live agent's hub would have answered
 * (`auto` allows, `deny` cancels, `ask` parks it for agent_permission, src/agent-run.ts handlePermission) is answered by
 * the vendor instead. Each resume channel turns this mode into the vendor's own flags for the same posture.
 */
export type HubPermissionMode = "auto" | "deny" | "ask";

export function hubPermissionMode(session: SessionRecord): HubPermissionMode | undefined {
  const v = session.channel_endpoint?.hub_permission_mode;
  return v === "auto" || v === "deny" || v === "ask" ? v : undefined;
}

/**
 * The refusal for an `ask` agent: no headless resume can park a permission request where agent_permission answers it,
 * so the message is not run in a process that would deny (or block on) every request. Final, so the sender is told once.
 */
export function askModeRefusal(session: SessionRecord, vendor: string): ChannelOutcome {
  const who = session.name ?? session.session_id;
  return {
    ok: false,
    permanent: true,
    detail:
      `${who} was dispatched with permission_mode "ask", and a ${vendor} resumed by the hub runs headless, where its permission ` +
      `requests cannot be parked for agent_permission; it was not resumed. Resume it live (agent_resume) and send again`,
  };
}
