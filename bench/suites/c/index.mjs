// Suite C: cross-harness handoff. A reduced suite A task (8 steps); steps 1-4 on one harness, 5-8 on the other,
// both directions. Decisions are planted in steps 1-4, so everything after the handoff depends on what crossed over.
import { DOMAINS } from "../a/engine.mjs";

export const NAME = "C";
export const TASKS = Object.keys(DOMAINS);
export const N_STEPS = 8;
export const HANDOFF_AFTER = 4;
export const DIRECTIONS = ["claude>codex", "codex>claude"];
export const specOpts = () => ({ nSteps: N_STEPS, eventAfter: HANDOFF_AFTER });
export const boundaries = (plan) => {
  const [from, to] = plan.direction.split(">");
  return [{ after: HANDOFF_AFTER, kind: "handoff", from, to }];
};
export const startHarness = (plan) => plan.direction.split(">")[0];
