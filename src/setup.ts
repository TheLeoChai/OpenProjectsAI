#!/usr/bin/env node
/**
 * The hub's layers (src/setup-state.ts). `enable` and `disable` record a layer in the hub's config file; nothing here
 * starts, stops or installs anything else. Core is always on.
 *
 *   node dist/setup.js                       which layers are enabled, and how to enable the rest
 *   node dist/setup.js enable <layer>        layers: core, comms, guardrails, cloud, extras, labs, memory
 *   node dist/setup.js disable <layer>       take a layer back out (disable guardrails also removes the policy hook)
 *   node dist/setup.js enable guardrails     the tool-call policy, not a sandbox: policy.json and the PreToolUse policy hook
 *                                            in every CLI profile (options: --home <dir>, which also moves the hub config,
 *                                            policy.json and the token file to <dir>/.agent-hub; --claude-profile <dir>...;
 *                                            --daemon-url <url>; --token-file <file>; --dry-run)
 *   node dist/setup.js dsh                   labs: install the hub's plugin and MCP entry in a dsh profile
 *                                            (options: --dsh-home <dir>, default $DSH_HOME or ~/.dsh; --profile <name>..., default
 *                                            acp; --plugin <dir>; --tool-timeout-ms <n>, at least 600000; --dry-run)
 *   node dist/setup.js off dsh               labs: remove them again
 *   node dist/setup.js azure ...             labs: the Azure gate's setup values in policy.json (dev and prod subscriptions, identity)
 */
import path from "node:path";
import { defaultConfigPath } from "./remote/callers.js";
import { hubDirIn } from "./names.js";
import { defaultDshHome, setupDsh, type DshSetupOptions } from "./setup-dsh.js";
import { setupPolicyHooks } from "./setup-policy.js";
import { applyAzureSetup, type AzureSetupOptions } from "./azure/setup.js";
import { defaultPolicyPath } from "./policy/evaluate.js";
import { LAYERS, SETUP_STEPS, describeSetup, setupCommand, setupState, setupWarnings, writeSetup, type SetupStep } from "./setup-state.js";

const NEXT: Record<SetupStep, string[]> = {
  comms: [
    "Restart the CLI you use the hub from, so it reads the new tool list.",
    "If a session daemon is already running, stop it once so the next hub starts it with comms (docs/learn/02-two-agents-talking.md, step 2).",
  ],
  cloud: [
    "Restart the CLI you use the hub from, and stop a running session daemon once (as for comms).",
    "Then run `node dist/cloud/cli.js doctor` for what each cloud provider still needs (docs/learn/03-cloud-session.md).",
  ],
  extras: ["Restart the CLI you use the hub from, so it reads the new tool list."],
  guardrails: [
    "Stop a running session daemon once, so the next one serves POST /v1/hooks/decide; until then the hook lets the CLI decide, except that rules marked fail_closed deny.",
    "Restart the CLI you use the hub from, so agents it starts in `auto` are checked against the policy.",
    "Codex asks you to trust the new hook once: run /hooks in the Codex TUI. Codex hooks cannot ask, so a call the policy says needs approval is refused in a hand-started Codex session.",
    "Edit policy.json to change the rules; the daemon and the hub read it again when it changes.",
  ],
  labs: [
    "Restart the CLI you use the hub from, and stop a running session daemon once. Labs features have no support promise and may change or go.",
  ],
  memory: ["Restart the CLI you use the hub from. Agents the hub creates or resumes after that receive the project's memory; it is experimental."],
};

const POLICY_VALUE_FLAGS = ["--home", "--claude-profile", "--daemon-url", "--token-file"];

function usage(): never {
  console.error(
    `usage: node dist/setup.js [status] | enable <layer> | disable <layer>     (layers: ${LAYERS.join(", ")})\n` +
      "       node dist/setup.js enable guardrails [--home <dir>] [--claude-profile <dir>]... [--daemon-url <url>] [--token-file <file>] [--dry-run]\n" +
      "       labs: node dist/setup.js [off] dsh [...] | azure [--dev-subscription <id or name>]... [--prod-subscription <id or name>]... [--prod-name <name>]... [--identity user | --azure-config-dir <dir>] [--home <dir>]",
  );
  process.exit(2);
}

/** A labs-only command: refused with the command that enables labs unless it is. */
function needLabs(file = defaultConfigPath()): void {
  if (!setupState(file).labs.on) {
    console.error(`This is a labs feature and labs is not enabled. Enable it first: ${setupCommand("labs")}`);
    process.exit(1);
  }
}

function status(file = defaultConfigPath()): void {
  console.log(`hub config: ${file}`);
  for (const [step, line] of Object.entries(describeSetup(setupState(file)))) console.log(`  ${step}: ${line}`);
  for (const w of setupWarnings(file)) console.log(`  warning: ${w}`);
}

const args = process.argv.slice(2);
if (args.length === 0 || args[0] === "status") {
  status();
} else if (args[0] === "dsh" || (args[0] === "off" && args[1] === "dsh")) {
  // Labs, and not a layer of its own: the hub's plugin and MCP entry in a dsh profile.
  needLabs();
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
  // Labs, and not a layer of its own: the Azure gate's setup values, in policy.json, used by the policy's `azure` rule.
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
  const file = home ? path.join(hubDirIn(path.resolve(home)), "policy.json") : defaultPolicyPath();
  needLabs(home ? path.join(hubDirIn(path.resolve(home)), "config.json") : defaultConfigPath());
  try {
    for (const line of applyAzureSetup(file, opts)) console.log(`- ${line}`);
  } catch (e) {
    console.error(`The Azure settings were not written: ${e instanceof Error ? e.message : String(e)}`);
    process.exit(1);
  }
  if (!setupState(home ? path.join(hubDirIn(path.resolve(home)), "config.json") : defaultConfigPath()).guardrails.on) {
    console.log(`- The rule acts once the guardrails layer is enabled: ${setupCommand("guardrails")}`);
  }
  console.log("- Add the gate to your CLI as a server named azure, e.g. `claude mcp add azure -- node <this checkout>/dist/azure/gate-server.js`; workers the hub starts get it from your profile.");
} else if (args[0] === "enable" || args[0] === "disable") {
  const off = args[0] === "disable";
  const layer = args[1];
  const rest = args.slice(2);
  if (layer === "core") {
    if (off || rest.length) {
      console.error("core is always on and cannot be disabled.");
      process.exit(2);
    }
    console.log("core is always on: nothing to enable.");
    process.exit(0);
  }
  const step = layer as SetupStep;
  if (!SETUP_STEPS.includes(step) || (step !== "guardrails" && rest.length)) usage();
  let file = defaultConfigPath();
  if (step === "guardrails") {
    const flags: Record<string, string[]> = {};
    let dryRun = false;
    for (let i = 0; i < rest.length; i++) {
      if (rest[i] === "--dry-run") dryRun = true;
      else if (POLICY_VALUE_FLAGS.includes(rest[i]) && rest[i + 1] && !rest[i + 1].startsWith("--")) (flags[rest[i]] ??= []).push(rest[++i]);
      else usage();
    }
    const one = (k: string) => flags[k]?.[flags[k].length - 1] ?? null;
    // --home moves everything the layer writes: the CLI profiles, the hub config, the policy file and the token the hooks
    // read, so a sandbox home never touches the real ~/.openprojects.
    const home = one("--home");
    const hubDir = home ? hubDirIn(path.resolve(home)) : null;
    if (hubDir) file = path.join(hubDir, "config.json");
    // Hooks first: a profile that cannot be changed leaves the layer not enabled, rather than enabled with no hook.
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
      console.error("The guardrails layer was not recorded: fix the problem above and run it again.");
      process.exit(1);
    }
    // A call the policy parks for approval is answered with agent_permission, a tool of extras.
    if (!off && !setupState(file).extras.on) {
      writeSetup("extras", true, file);
      console.log("- extras is enabled too: agent_permission, which answers the calls the policy parks, is one of its tools.");
    }
  }
  writeSetup(step, !off, file);
  console.log(off ? `${step} is disabled (${file}).` : `${step} is enabled (${file}).`);
  if (!off) for (const line of NEXT[step]) console.log(`- ${line}`);
  const env = { comms: "AGENT_HUB_COMMS", cloud: "AGENT_HUB_REMOTE", extras: "AGENT_HUB_ADVANCED", guardrails: "AGENT_HUB_POLICY", labs: "AGENT_HUB_LABS", memory: "AGENT_HUB_MEMORY" }[step];
  if (process.env[env] !== undefined) console.log(`Note: ${env}=${process.env[env]} in this environment overrides the file.`);
  status(file);
} else {
  if (SETUP_STEPS.includes(args[0] as SetupStep) || args[0] === "off" || args[0] === "accept" || args[0] === "advanced") {
    console.error(`The old setup steps are gone. Use: node dist/setup.js ${args[0] === "off" ? "disable" : "enable"} <layer>${args[0] === "accept" ? " (a config file you edited by hand is honoured as it is; nothing to accept)" : ""}`);
    process.exit(2);
  }
  usage();
}
