import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { defaultConfigPath } from "./remote/callers.js";
import { PINNED_ENV, fileLayers, readConfigFile } from "./layer-flags.js";

/**
 * The hub's layers (release 1.0). Core is always on and needs no setup. Every other layer is off until
 * `node dist/setup.js enable <layer>` records it in the hub's config file, and `disable <layer>` takes it back out.
 * The config file is the one source of truth and a hand edit of it is honoured exactly like the command's own write;
 * the environment variables below still override the file, and a start-up warning names every place where the two
 * disagree or where the file asks for something a layer that is off would give.
 *
 * - core: the tools of README Part 1, the providers, worktree isolation, the reaper. No daemon, no config edit.
 * - comms: agents and sessions message each other (agent_notify, agent_send `to`, session_* tools, child_reply,
 *   parent_message, the delivery daemon). Key `comms: true`.
 * - guardrails: the tool-call policy (not a sandbox): policy.json, the hook decide endpoint, the PreToolUse hook in every
 *   CLI profile, and the asking mode for hub-started agents in `auto`. Key `policy.enabled: true`.
 * - cloud: summon Claude cloud lanes and read their replies. Key `remoteMcp.enabled: true` (kept from before the
 *   layers), and comms with it, because cloud replies come back through the daemon.
 * - extras: the hub's other tools (presets, resume, permissions, claims, the housekeeping report). Key `advancedTools: true`.
 * - labs: features with no support promise (agy cloud, Routines, the remote MCP endpoint with the tunnel and the webhook
 *   relay, the Azure gate, the DB proxy, the dsh provider and plugin, agent_wake and agent_events). Key `labs: true`.
 * - memory: a per-project memory that a hub-started agent receives at create and resume (src/memory). Experimental, off
 *   by default; with it off nothing runs and no file is written. Key `memory: true`.
 */
export const LAYERS = ["core", "comms", "guardrails", "cloud", "extras", "labs", "memory"] as const;
export type Layer = (typeof LAYERS)[number];
/** The layers `enable` and `disable` change: every one but core. */
export const SETUP_STEPS = LAYERS.filter((l) => l !== "core") as Exclude<Layer, "core">[];
export type SetupStep = (typeof SETUP_STEPS)[number];

/** The beginner tools of README Part 1, registered whatever is enabled. */
export const SIMPLE_TOOLS = [
  "agent_dispatch",
  "agent_wait",
  "agent_status",
  "agent_stop",
  "agent_ask",
  "agent_send",
  "agent_transcript",
  "agent_models",
  "hub_version",
] as const;

/** Registered once comms is enabled: messaging between sessions. agent_send also gains its `to` and `reply_to` parameters. */
export const COMMS_TOOLS = ["agent_notify", "session_tree", "session_list", "session_inbox", "child_reply", "parent_message"] as const;

/** Registered once cloud is enabled. */
export const CLOUD_TOOLS = ["cloud_summon"] as const;

/** Registered once extras is enabled. */
export const EXTRAS_TOOLS = ["agent_types", "agent_resume", "agent_permission", "agent_release_claim", "hub_housekeeping"] as const;

/** Registered once labs is enabled. */
export const LABS_TOOLS = ["agent_events", "agent_wake"] as const;

export interface StepState {
  on: boolean;
  /** Where the answer came from: the env override, the config file, or nothing (not enabled). */
  source: "env" | "config" | "none";
}

export type SetupState = Record<Layer, StepState>;

const ENV_OF: Record<SetupStep, string> = {
  comms: "AGENT_HUB_COMMS",
  guardrails: "AGENT_HUB_POLICY",
  cloud: "AGENT_HUB_REMOTE",
  extras: "AGENT_HUB_ADVANCED",
  labs: "AGENT_HUB_LABS",
  memory: "AGENT_HUB_MEMORY",
};

const WHAT: Record<Layer, string> = {
  core: "dispatch, wait, status, stop, ask, send, transcript, models and hub_version, with worktree isolation and the reaper",
  comms: `messaging between agents and sessions (agent_send \`to\`, ${COMMS_TOOLS.join(", ")})`,
  guardrails: "the tool-call policy, which is not a sandbox (policy.json, the PreToolUse hook in Claude, Codex and agy, POST /v1/hooks/decide, and policy checks for hub-started agents)",
  cloud: `Claude cloud lanes (${CLOUD_TOOLS.join(", ")}, and replies without a tunnel); enables comms too`,
  extras: `the other hub tools (${EXTRAS_TOOLS.join(", ")})`,
  labs: `features with no support promise (agy cloud, Routines, the remote MCP endpoint, tunnel and webhook relay, the Azure gate, the DB proxy, the dsh provider and plugin, ${LABS_TOOLS.join(" and ")})`,
  memory: "a per-project memory (experimental): notes recorded for the project are given to a hub-started agent when it is created or resumed",
};

/**
 * What is enabled. An env var that is set decides its layer (`1` on, anything else off); OPENPROJECTS_REMOTE keeps its own
 * rule (`1` on, `0` off, else the file). A nested hub reads its layers from the env its parent pinned, never from the file.
 */
export function setupState(configPath = defaultConfigPath(), env: NodeJS.ProcessEnv = process.env): SetupState {
  const file = fileLayers(readConfigFile(configPath), env);
  const state = { core: { on: true, source: "none" } } as SetupState;
  for (const step of SETUP_STEPS) {
    const v = env[ENV_OF[step]];
    const envDecides = step === "cloud" ? v === "1" || v === "0" : v !== undefined;
    if (envDecides) state[step] = { on: v === "1", source: "env" };
    else state[step] = { on: file[step], source: file[step] ? "config" : "none" };
  }
  return state;
}

/** The command that enables a layer, with the absolute path of this build's setup script. */
export function setupCommand(layer: SetupStep): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  // Installed from npm (npx or a global install): this build sits in a node_modules folder.
  if (here.split(path.sep).includes("node_modules")) return `npx openprojects enable ${layer}`;
  return `node "${path.join(here, "setup.js")}" enable ${layer}`;
}

/**
 * Start-up warnings about the config file: every place where what the file says is not what the hub does, or where a
 * hand edit asks for something its layer would give. Empty when the file and the environment agree.
 */
export function setupWarnings(configPath = defaultConfigPath(), env: NodeJS.ProcessEnv = process.env): string[] {
  if (env[PINNED_ENV] === "1") return [];
  const raw = readConfigFile(configPath);
  const file = fileLayers(raw, env);
  const state = setupState(configPath, env);
  const out: string[] = [];
  for (const step of SETUP_STEPS) {
    if (state[step].source === "env" && state[step].on !== file[step]) {
      out.push(`${ENV_OF[step]}=${env[ENV_OF[step]]} in the environment overrides the config file, which has ${step} ${file[step] ? "on" : "off"}.`);
    }
  }
  const remote = (raw.remoteMcp ?? {}) as { db?: unknown };
  const labsFeatures: string[] = [];
  if (Array.isArray(raw.remote_callers) && raw.remote_callers.length) labsFeatures.push("remote MCP callers (remote_callers)");
  if (remote.db !== undefined) labsFeatures.push("the DB proxy (remoteMcp.db)");
  const cloud = (raw.cloud ?? {}) as { routines?: unknown; antigravity?: unknown };
  if (cloud.routines !== undefined) labsFeatures.push("Routines (cloud.routines)");
  if (cloud.antigravity !== undefined) labsFeatures.push("agy cloud (cloud.antigravity)");
  if (labsFeatures.length && !state.labs.on) {
    out.push(`the config file sets up ${labsFeatures.join(", ")}, which are labs features and stay off: run ${setupCommand("labs")} and restart the CLI.`);
  }
  if (raw.setupStamp !== undefined) out.push("the config file has an obsolete setupStamp. It is ignored: the file is honoured as it is. The next enable or disable removes it.");
  return out;
}

/** The layers the config file turns on. */
export function fileSteps(configPath = defaultConfigPath()): SetupStep[] {
  const f = fileLayers(readConfigFile(configPath), {});
  return SETUP_STEPS.filter((s) => f[s]);
}

let atStart: SetupState | null = null;
/** This hub process's layers, read once: the tool list it registered at startup and what it pins for nested hubs. */
export function processSetup(): SetupState {
  return (atStart ??= setupState());
}

/** The env a parent hub gives its nested hub: its own layers, pinned, so the nested hub never reads them from the file. */
export function pinnedSetupEnv(state: SetupState = processSetup()): Record<string, string> {
  const env: Record<string, string> = { [PINNED_ENV]: "1" };
  for (const step of SETUP_STEPS) env[ENV_OF[step]] = state[step].on ? "1" : "0";
  return env;
}

/** One line per layer for agent_status and the doctor: what it gives and, when it is off, how to enable it. */
export function describeSetup(state: SetupState = setupState()): Record<Layer, string> {
  const out = {} as Record<Layer, string>;
  out.core = `always on: ${WHAT.core}`;
  for (const step of SETUP_STEPS) {
    const s = state[step];
    out[step] = s.on
      ? `enabled${s.source === "env" ? ` (by ${ENV_OF[step]} in the environment)` : ""}: ${WHAT[step]}`
      : `not enabled${s.source === "env" ? ` (${ENV_OF[step]} in the environment turns it off)` : ""}. Gives ${WHAT[step]}. Enable it with: ${setupCommand(step)}`;
  }
  return out;
}

/**
 * Record a layer (or its removal) in the config file, keeping every other key. Written to a temp file and renamed, so a
 * reader never sees half a file. Cloud on also turns comms on; cloud off leaves comms alone. The obsolete `setupStamp`
 * of earlier versions is dropped.
 */
export function writeSetup(step: SetupStep, on: boolean, configPath = defaultConfigPath()): Record<string, unknown> {
  const raw = readConfigFile(configPath);
  const section = (key: string) => (raw[key] && typeof raw[key] === "object" ? (raw[key] as Record<string, unknown>) : {});
  if (step === "comms") raw.comms = on;
  if (step === "extras") raw.advancedTools = on;
  if (step === "labs") raw.labs = on;
  if (step === "memory") raw.memory = on;
  if (step === "cloud") {
    raw.remoteMcp = { ...section("remoteMcp"), enabled: on };
    if (on) raw.comms = true;
  }
  if (step === "guardrails") raw.policy = { ...section("policy"), enabled: on };
  delete raw.setupStamp;
  fs.mkdirSync(path.dirname(configPath), { recursive: true });
  const tmp = `${configPath}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(raw, null, 2) + "\n");
  fs.renameSync(tmp, configPath);
  return raw;
}
