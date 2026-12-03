import { defineProvider, ok, type ProviderDescriptor } from "./descriptor.js";
import { acpOps } from "./acp.js";

/**
 * Cursor CLI (`cursor-agent acp`, or `agent`). The contract's matrix does not cover it, so this
 * declares only what the hub does through ACP and marks the one thing that depends on the
 * adapter as unverified. Cursor's own CLI features (cloud agents, resume flags) are not claimed.
 */
export const cursorDescriptor: ProviderDescriptor = defineProvider({
  key: "cursor",
  label: "Cursor CLI",
  ops: {
    ...acpOps,
    start_local: ok("ACP: cursor-agent acp spawned by the hub, session/new", "confirmed", { evidence: "config.ts" }),
    resume: ok("ACP session/resume or session/load, if the adapter advertises one", "unverified", {
      evidence: "agent-run.ts reattach()",
      test: "read agentCapabilities.loadSession and sessionCapabilities.resume from cursor-agent acp initialize",
      scope: "hub_started",
      elsewhere: { fallback: "none", reason: "no Cursor CLI resume mechanism has been checked" },
    }),
  },
  register: { hooks: [] },
});
