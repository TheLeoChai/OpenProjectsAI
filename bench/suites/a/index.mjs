// Suite A registry: three task templates (domains), each generated from a seed.
import { DOMAINS, makeSpec, initialFiles, stepPrompt, solutionFiles, hiddenTests, STEP_COUNT } from "./engine.mjs";
export * from "./grade.mjs";
export { DOMAINS, makeSpec, initialFiles, stepPrompt, solutionFiles, hiddenTests, STEP_COUNT };
export const TASKS = Object.keys(DOMAINS);
