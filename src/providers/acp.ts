import { defineProvider, no, ok, type Op, type OpName, type ProviderDescriptor } from "./descriptor.js";

/**
 * What every provider the hub starts through an ACP adapter can do, whatever the provider.
 * Each operation here is code in agent-run.ts / registry.ts today. Provider descriptors spread
 * this and override what their CLI does better.
 *
 * This is also the descriptor of a CLI the hub has never heard of: a new entry in config.json
 * with a command that speaks ACP is usable on these terms with no new code.
 */
const hubOnly = (why: string) => ({ scope: "hub_started" as const, elsewhere: { fallback: "none" as const, reason: why } });

export const acpOps: Omit<Record<OpName, Op>, "send"> = {
  start_local: ok("ACP session/new on an adapter process the hub spawns", "confirmed", { evidence: "agent-run.ts, production use" }),
  start_cloud: no("none", "an ACP adapter has no cloud session; the provider's own CLI may, see its descriptor", { evidence: "contract 2.4" }),
  resume: ok("ACP session/resume, else session/load, whichever the adapter advertises", "confirmed", {
    evidence: "agent-run.ts reattach()",
    note: "fails with a clear error when the adapter advertises neither",
    ...hubOnly("a session the hub does not hold has no ACP channel"),
  }),
  wake_idle: ok("ACP session/prompt on the hub-held session", "confirmed", {
    evidence: "agent-run.ts, production use",
    ...hubOnly("no mechanism known for a session the hub does not hold; the ladder queues and waits"),
  }),
  deliver_running: ok("AgentRun.steer: ACP _session/steering, else cancel and re-prompt", "confirmed", {
    evidence: "agent-run.ts:605-641",
    steer: {
      supported: false,
      fallback: "cancel_and_reprompt",
      reason: "steering is advertised per adapter at runtime and is not recorded; until a descriptor says an adapter advertises it, assume cancel and re-prompt",
    },
    ...hubOnly("no mechanism known for a session the hub does not hold"),
  }),
  notify: ok("ACP stopReason on session/prompt becomes AgentRun.onTurnEnd", "confirmed", {
    evidence: "registry.ts:314",
    ...hubOnly("a session the hub did not start needs the provider's hook or notify script; see its descriptor"),
  }),
  status: ok("AgentRun.state held in process", "confirmed", {
    evidence: "agent-run.ts",
    ...hubOnly("no mechanism known for a session the hub does not hold"),
  }),
  stop: ok("ACP session/close (not on Windows), then process-tree kill", "confirmed", {
    evidence: "agent-run.ts:425",
    ...hubOnly("no mechanism known for a session the hub does not hold"),
  }),
};

export const acpDescriptor: ProviderDescriptor = defineProvider({
  key: "acp",
  label: "Generic ACP adapter",
  ops: acpOps,
  register: { hooks: [] },
});
