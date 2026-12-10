// Suite D: three sessions separated by simulated idle. Steps 1-4, 5-8 and 9-12, each in a new process. One planted
// fact changes in session 2 (the report separator), and session 3 is graded on the new value: stale memory fails.
// The harness's own session store is deleted for half of the seeds (only the arm's memory carries) and kept for
// the other half (native resume is tested).
import { DOMAINS } from "../a/engine.mjs";

export const NAME = "D";
export const TASKS = Object.keys(DOMAINS);
export const SESSION_ENDS = [4, 8];
export const CHANGE_AT = 6;
export const IDLE_DAYS = 3;
export const storeMode = (seed) => (seed % 2 === 0 ? "delete" : "keep");
export const specOpts = () => ({ change: { atStep: CHANGE_AT }, eventAfter: SESSION_ENDS[0] });
export const boundaries = (plan) => SESSION_ENDS.map((after) => ({ after, kind: "idle", keepStore: storeMode(plan.seed) === "keep", days: IDLE_DAYS }));
