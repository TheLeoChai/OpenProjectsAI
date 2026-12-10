// Suite A registry: three task templates (domains), each generated from a seed. Suite E ("evidence") reuses the engine with
// eight other domains and per-instance content (see variant.mjs); it is selected by the `variant` spec option.
import { DOMAINS, makeSpec, initialFiles, stepPrompt, solutionFiles, hiddenTests, STEP_COUNT, isActive } from "./engine.mjs";
import { EVIDENCE_DOMAINS, EVIDENCE_TASKS } from "./variant.mjs";
export * from "./grade.mjs";
export { DOMAINS, makeSpec, initialFiles, stepPrompt, solutionFiles, hiddenTests, STEP_COUNT, isActive, EVIDENCE_DOMAINS, EVIDENCE_TASKS };
export const TASKS = Object.keys(DOMAINS);
