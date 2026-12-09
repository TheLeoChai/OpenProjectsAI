import { defineProvider, no, ok, type ProviderDescriptor } from "./descriptor.js";
import { acpOps } from "./acp.js";

/**
 * DeepSeek Harness (`dsh acp`). Read live against dsh 0.2.2-rc.5 with a mock model: `initialize` advertises session
 * capabilities close, list and resume, and no `loadSession`, so the hub resumes with `session/resume` (agent-run.ts
 * reattach()). A session the hub does not hold is reached by the hub's dsh plugin, which holds a websocket to the daemon
 * for it (channel_type `dsh_ws`); without the plugin the ladder queues and waits.
 */
export const dshDescriptor: ProviderDescriptor = defineProvider({
  key: "dsh",
  label: "DeepSeek Harness",
  ops: {
    ...acpOps,
    start_local: ok("ACP: dsh acp spawned by the hub, session/new", "confirmed", { evidence: "live run against dsh 0.2.2-rc.5" }),
    resume: ok("ACP session/resume (session/load is not offered)", "confirmed", {
      evidence: "live run against dsh 0.2.2-rc.5: initialize advertises sessionCapabilities.resume and no loadSession",
      scope: "hub_started",
      elsewhere: { fallback: "none", reason: "a session the hub does not hold is resumed by its own process (dsh headless --session-id, with the recorded cwd string), which the hub does not run" },
    }),
    wake_idle: ok("ACP session/prompt on the hub-held session", "confirmed", {
      evidence: "live run against dsh 0.2.2-rc.5",
      scope: "hub_started",
      alternatives: [{ mechanism: "dsh_ws: the plugin's websocket frame, then agent.followup on the idle session", verified: "unverified", test: "the plugin's own live check" }],
      elsewhere: { fallback: "deliver_running", reason: "without the dsh plugin there is no way into an idle dsh session; the message waits in the inbox" },
    }),
    deliver_running: ok("AgentRun.steer: cancel and re-prompt", "confirmed", {
      evidence: "agent-run.ts",
      steer: { supported: false, fallback: "cancel_and_reprompt", reason: "dsh acp advertises no steering extension" },
      scope: "hub_started",
      alternatives: [{ mechanism: "dsh_ws: the plugin queues the text as a followup, delivered at the next step", verified: "unverified", test: "the plugin's own live check" }],
      elsewhere: { fallback: "none", reason: "without the dsh plugin a running dsh session cannot be reached" },
    }),
    start_cloud: no("none", "dsh has no cloud session"),
  },
  register: { hooks: [] },
});
