#!/usr/bin/env node
/**
 * The setup steps of example's example 3 (src/setup-state.ts). Each step is recorded in the hub's config file; nothing here
 * starts, stops or installs anything else.
 *
 *   node dist/setup.js                 what is set up, and how to set up the rest
 *   node dist/setup.js comms           agents message each other (also: cloud, advanced)
 *   node dist/setup.js policy          the tool-call policy: policy.json, the PreToolUse policy hook in every CLI profile
 *                                      (options: --home <dir>, which also moves the hub config, policy.json and
 *                                      the token file to <dir>/.agent-hub; --claude-profile <dir>...;
 *                                      --daemon-url <url>; --token-file <file>; --dry-run)
 *   node dist/setup.js off <step>      take a step back out (off policy also removes the policy hook)
 *   node dist/setup.js accept          accept the steps the file turns on now (a config from before setup stamps)
 */
import path from "node:path";
import { defaultConfigPath } from "./remote/callers.js";
import { setupPolicyHooks } from "./setup-policy.js";
import { SETUP_STEPS, acceptSetup, describeSetup, fileSteps, setupCommand, setupState, unstampedSteps, writeSetup, type SetupStep } from "./setup-state.js";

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
  policy: [
    "Stop a running session daemon once, so the next one serves POST /v1/hooks/decide; until then the hook lets the CLI decide, except that rules marked fail_closed deny.",
    "Restart the CLI you use the hub from, so agents it starts in `auto` are checked against the policy.",
    "Codex asks you to trust the new hook once: run /hooks in the Codex TUI. Codex hooks cannot ask, so a call the policy says needs approval is refused in a hand-started Codex session.",
    "Edit policy.json to change the rules; the daemon and the hub read it again when it changes.",
  ],
};

const POLICY_VALUE_FLAGS = ["--home", "--claude-profile", "--daemon-url", "--token-file"];

function usage(): never {
  console.error(
    `usage: node dist/setup.js [${SETUP_STEPS.join("|")}] | off <step> | accept\n` +
      "       node dist/setup.js [off] policy [--home <dir>] [--claude-profile <dir>]... [--daemon-url <url>] [--token-file <file>] [--dry-run]",
  );
  process.exit(2);
}

function status(file = defaultConfigPath()): void {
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
  const rest = args.slice(off ? 2 : 1);
  if (!SETUP_STEPS.includes(step) || (step !== "policy" && rest.length)) usage();
  let file = defaultConfigPath();
  if (step === "policy") {
    const flags: Record<string, string[]> = {};
    let dryRun = false;
    for (let i = 0; i < rest.length; i++) {
      if (rest[i] === "--dry-run") dryRun = true;
      else if (POLICY_VALUE_FLAGS.includes(rest[i]) && rest[i + 1] && !rest[i + 1].startsWith("--")) (flags[rest[i]] ??= []).push(rest[++i]);
      else usage();
    }
    const one = (k: string) => flags[k]?.[flags[k].length - 1] ?? null;
    // --home moves everything the step writes: the CLI profiles, the hub config, the policy file and the token the hooks
    // read, so a sandbox home never touches the real ~/.agent-hub.
    const home = one("--home");
    const hubDir = home ? path.join(path.resolve(home), ".agent-hub") : null;
    if (hubDir) file = path.join(hubDir, "config.json");
    // A call the policy parks for approval is answered with agent_permission, a tool of the advanced step.
    if (!off && !setupState(file).advanced.on) {
      console.error(`The policy step needs the advanced step first (agent_permission answers the calls it parks): ${setupCommand("advanced")}`);
      process.exit(1);
    }
    // Hooks first: a profile that cannot be changed leaves the step not set up, rather than set up with no hook.
    const r = await setupPolicyHooks(!off, {
      home: home ?? undefined,
      claudeProfiles: flags["--claude-profile"] ?? null,
      daemonUrl: one("--daemon-url"),
      tokenFile: one("--token-file") ?? (hubDir ? path.join(hubDir, "daemon.token") : null),
      ...(hubDir ? { policyFile: path.join(hubDir, "policy.json") } : {}),
      hubConfig: file,
      dryRun,
    });
    for (const line of r.lines) console.log(`- ${line}`);
    if (dryRun) process.exit(r.ok ? 0 : 1);
    if (!r.ok && !off) {
      console.error("The policy step was not recorded: fix the problem above and run it again.");
      process.exit(1);
    }
  }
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
  const env = { comms: "AGENT_HUB_COMMS", cloud: "AGENT_HUB_REMOTE", advanced: "AGENT_HUB_ADVANCED", policy: "AGENT_HUB_POLICY" }[step];
  if (process.env[env] !== undefined) console.log(`Note: ${env}=${process.env[env]} in this environment overrides the file.`);
  status(file);
}
