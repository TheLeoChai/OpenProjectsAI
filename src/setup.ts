#!/usr/bin/env node
/**
 * The setup steps of example's example 3 (src/setup-state.ts). Each step is recorded in the hub's config file; nothing here
 * starts, stops or installs anything else.
 *
 *   node dist/setup.js                 what is set up, and how to set up the rest
 *   node dist/setup.js comms           agents message each other (also: cloud, advanced)
 *   node dist/setup.js off <step>      take a step back out
 *   node dist/setup.js accept          accept the steps the file turns on now (a config from before setup stamps)
 */
import { defaultConfigPath } from "./remote/callers.js";
import { SETUP_STEPS, acceptSetup, describeSetup, fileSteps, setupState, unstampedSteps, writeSetup, type SetupStep } from "./setup-state.js";

const NEXT: Record<SetupStep, string[]> = {
  comms: [
    "Restart the CLI you use the hub from, so it reads the new tool list.",
    "If a session daemon is already running, stop it once so the next hub starts it with comms (docs/learn/02-two-agents-talking.md, step 2).",
  ],
  cloud: [
    "Restart the CLI you use the hub from, and stop a running session daemon once (as for comms).",
    "Then run `node dist/cloud/cli.js doctor` for what each cloud provider still needs (docs/learn/03-cloud-session.md).",
  ],
  advanced: ["Restart the CLI you use the hub from, so it reads the new tool list."],
};

function usage(): never {
  console.error(`usage: node dist/setup.js [${SETUP_STEPS.join("|")}] | off <step> | accept`);
  process.exit(2);
}

function status(): void {
  const file = defaultConfigPath();
  console.log(`hub config: ${file}`);
  for (const [step, line] of Object.entries(describeSetup(setupState(file)))) console.log(`  ${step}: ${line}`);
}

const args = process.argv.slice(2);
if (args.length === 0 || args[0] === "status") {
  status();
} else if (args[0] === "accept") {
  if (args.length > 1) usage();
  const accepted = acceptSetup(defaultConfigPath());
  console.log(accepted.length ? `Accepted as set up: ${accepted.join(", ")}. Restart the CLI you use the hub from.` : "Nothing to accept: every step the file turns on was recorded by setup.js.");
  status();
} else {
  const off = args[0] === "off";
  const step = (off ? args[1] : args[0]) as SetupStep;
  if (!SETUP_STEPS.includes(step) || args.length > (off ? 2 : 1)) usage();
  const file = defaultConfigPath();
  // Audit round 15, F2: a step turned on in the file without setup.js is turned back off rather than stamped.
  const unstamped = unstampedSteps(file, {});
  writeSetup(step, !off, file);
  const after = fileSteps(file);
  const cleared = unstamped.filter((s) => !after.includes(s));
  if (cleared.length) {
    console.log(`Note: the file turned on ${cleared.join(", ")} without setup.js. That is now off. Run setup.js for each step you want.`);
  }
  console.log(off ? `${step} is no longer set up (${file}).` : `${step} is set up (${file}).`);
  if (!off) for (const line of NEXT[step]) console.log(`- ${line}`);
  const env = { comms: "AGENT_HUB_COMMS", cloud: "AGENT_HUB_REMOTE", advanced: "AGENT_HUB_ADVANCED" }[step];
  if (process.env[env] !== undefined) console.log(`Note: ${env}=${process.env[env]} in this environment overrides the file.`);
  status();
}
