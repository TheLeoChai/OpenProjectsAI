#!/usr/bin/env node
/**
 * The setup steps of design rule 3 (src/setup-state.ts). Each step is recorded in the hub's config file; nothing here
 * starts, stops or installs anything else.
 *
 *   node dist/setup.js                 what is set up, and how to set up the rest
 *   node dist/setup.js comms           agents message each other (also: cloud, advanced)
 *   node dist/setup.js policy          the tool-call policy: policy.json, the PreToolUse policy hook in every CLI profile
 *                                      (options: --home <dir>, which also moves the hub config, policy.json and
 *                                      the token file to <dir>/.agent-hub; --claude-profile <dir>...;
 *                                      --daemon-url <url>; --token-file <file>; --dry-run)
 *   node dist/setup.js dsh             DeepSeek Harness: install the hub's plugin and MCP entry in a dsh profile
 *                                      (options: --dsh-home <dir>, default $DSH_HOME or ~/.dsh; --profile <name>..., default
 *                                      acp; --plugin <dir>; --tool-timeout-ms <n>, at least 600000; --dry-run)
 *   node dist/setup.js off dsh         remove them again
 *   node dist/setup.js off <step>      take a step back out (off policy also removes the policy hook)
 *   node dist/setup.js accept          accept the steps the file turns on now (a config from before setup stamps)
 *   node dist/setup.js azure ...       the Azure gate's setup values in policy.json (dev and prod subscriptions, identity)
 */
import path from "node:path";
import { defaultConfigPath } from "./remote/callers.js";
import { defaultDshHome, setupDsh, type DshSetupOptions } from "./setup-dsh.js";
import { setupPolicyHooks } from "./setup-policy.js";
import { applyAzureSetup, type AzureSetupOptions } from "./azure/setup.js";
import { defaultPolicyPath } from "./policy/evaluate.js";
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
      "       node dist/setup.js [off] policy [--home <dir>] [--claude-profile <dir>]... [--daemon-url <url>] [--token-file <file>] [--dry-run]\n" +
      "       node dist/setup.js azure [--dev-subscription <id or name>]... [--prod-subscription <id or name>]... [--prod-name <name>]... [--identity user | --azure-config-dir <dir>] [--home <dir>]",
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
} else if (args[0] === "dsh" || (args[0] === "off" && args[1] === "dsh")) {
  // Not a step of its own (it turns no tool tier on): the hub's plugin and MCP entry in a dsh profile.
  const off = args[0] === "off";
  const rest = args.slice(off ? 2 : 1);
  const opts: DshSetupOptions = {};
  for (let i = 0; i < rest.length; i++) {
    if (rest[i] === "--dry-run") {
      opts.dryRun = true;
      continue;
    }
    const v = rest[i + 1];
    if (!v || v.startsWith("--")) usage();
    if (rest[i] === "--dsh-home") opts.dshHome = v;
    else if (rest[i] === "--profile") (opts.profiles ??= []).push(v);
    else if (rest[i] === "--plugin") opts.pluginDir = v;
    else if (rest[i] === "--tool-timeout-ms" && Number.isFinite(Number(v))) opts.toolTimeoutMs = Number(v);
    else usage();
    i++;
  }
  const r = await setupDsh(!off, opts);
  for (const line of r.lines) console.log(`- ${line}`);
  if (!r.ok) process.exit(1);
  if (!opts.dryRun && !off) console.log(`- Workers: the hub starts dsh through its \`dsh\` provider (dsh acp); dsh home ${opts.dshHome ?? defaultDshHome()}. dsh's own keys stay in its .credentials.yaml, which this step never touches.`);
} else if (args[0] === "azure") {
  // Not a step of its own: the Azure gate's setup values, in policy.json, used by the policy step's `azure` rule.
  const opts: AzureSetupOptions = {};
  let home: string | null = null;
  const rest = args.slice(1);
  for (let i = 0; i < rest.length; i++) {
    const v = rest[i + 1];
    if (!v || v.startsWith("--")) usage();
    if (rest[i] === "--dev-subscription") (opts.devSubscriptions ??= []).push(v);
    else if (rest[i] === "--prod-subscription") (opts.prodSubscriptions ??= []).push(v);
    else if (rest[i] === "--prod-name") (opts.prodNames ??= []).push(v);
    else if (rest[i] === "--identity" && v === "user") opts.identity = { kind: "user" };
    else if (rest[i] === "--azure-config-dir") opts.identity = { kind: "config_dir", azure_config_dir: path.resolve(v) };
    else if (rest[i] === "--home") home = v;
    else usage();
    i++;
  }
  const file = home ? path.join(path.resolve(home), ".agent-hub", "policy.json") : defaultPolicyPath();
  try {
    for (const line of applyAzureSetup(file, opts)) console.log(`- ${line}`);
  } catch (e) {
    console.error(`The Azure settings were not written: ${e instanceof Error ? e.message : String(e)}`);
    process.exit(1);
  }
  if (!setupState(home ? path.join(path.resolve(home), ".agent-hub", "config.json") : defaultConfigPath()).policy.on) {
    console.log(`- The rule acts once the policy step is set up: ${setupCommand("policy")}`);
  }
  console.log("- Add the gate to your CLI as a server named azure, e.g. `claude mcp add azure -- node <this checkout>/dist/azure/gate-server.js`; workers the hub starts get it from your profile.");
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
