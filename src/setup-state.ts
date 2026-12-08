import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { defaultConfigPath, remoteEnabled } from "./remote/callers.js";
import { PINNED_ENV, stampSetup, trustedFileTiers } from "./setup-stamp.js";

/**
 * example's example 3 (7 Dec 2026): no gatekeeping by switches. The simple tools are always there; a complex feature is
 * inactive until a setup step has recorded it in the hub's config file (`node dist/setup.js <step>`, or the installer
 * after its consent page). The environment variables still work, as overrides of what the file says.
 *
 * Each step is the config key it writes:
 * - comms: `comms: true`. Agents and sessions message each other (agent_notify, agent_send `to`, session_* tools,
 *   child_reply, parent_message, the delivery daemon).
 * - cloud: `remoteMcp.enabled: true`, and comms with it, because cloud replies come back through the daemon's poller.
 * - advanced: `advancedTools: true`. The hub's other tools (presets, resume, permissions, claims, login, adapter
 *   updates, the build report, the event bus and wake-ups).
 * - policy: `policy.enabled: true` (docs/design/next-phase.md, section 1). The policy file, the hook decide endpoint,
 *   the PreToolUse policy hook in every CLI profile, and the asking mode for hub-started agents in `auto`.
 */
export const SETUP_STEPS = ["comms", "cloud", "advanced", "policy"] as const;
export type SetupStep = (typeof SETUP_STEPS)[number];

/** The beginner tools of README Part 1, registered whatever is set up. */
export const SIMPLE_TOOLS = [
  "agent_dispatch",
  "agent_wait",
  "agent_status",
  "agent_stop",
  "agent_ask",
  "agent_send",
  "agent_transcript",
  "agent_models",
] as const;

/**
 * Registered once comms is set up: messaging between sessions. agent_send also gains its `to` and `reply_to`
 * parameters.
 */
export const COMMS_TOOLS = ["agent_notify", "session_tree", "session_list", "session_inbox", "child_reply", "parent_message"] as const;

/** Registered once the advanced step is set up. */
export const ADVANCED_TOOLS = [
  "agent_types",
  "agent_resume",
  "agent_permission",
  "agent_release_claim",
  "agent_auth",
  "agent_update",
  "hub_version",
  "agent_events",
  "agent_wake",
  "hub_housekeeping",
] as const;

export interface StepState {
  on: boolean;
  /** Where the answer came from: the env override, the config file, or nothing (not set up). */
  source: "env" | "config" | "none";
}

export type SetupState = Record<SetupStep, StepState>;

const ENV_OF: Record<SetupStep, string> = {
  comms: "AGENT_HUB_COMMS",
  cloud: "AGENT_HUB_REMOTE",
  advanced: "AGENT_HUB_ADVANCED",
  policy: "AGENT_HUB_POLICY",
};

const WHAT: Record<SetupStep, string> = {
  comms: `messaging between agents and sessions (agent_send \`to\`, ${COMMS_TOOLS.join(", ")})`,
  cloud: "cloud sessions (summon, replies without a tunnel, the remote MCP endpoint); sets up comms too",
  advanced: `the other hub tools (${ADVANCED_TOOLS.join(", ")})`,
  policy: "the tool-call policy (policy.json, the PreToolUse policy hook in Claude, Codex and agy, POST /v1/hooks/decide, and policy checks for hub-started agents)",
};

function readConfig(configPath: string): Record<string, unknown> {
  try {
    const raw = JSON.parse(fs.readFileSync(configPath, "utf8").replace(/^﻿/, "")) as unknown;
    return raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

/**
 * What is set up. An env var that is set decides its step (`1` on, anything else off), the same rule the hub has always
 * used for AGENT_HUB_COMMS; `AGENT_HUB_REMOTE` keeps its own rule (`1` on, `0` off, else the file), read by remoteEnabled.
 */
export function setupState(configPath = defaultConfigPath(), env: NodeJS.ProcessEnv = process.env): SetupState {
  const trusted = trustedFileTiers(readConfig(configPath), env);
  const state = {} as SetupState;
  for (const step of SETUP_STEPS) {
    const v = env[ENV_OF[step]];
    if (step === "cloud") {
      const envDecides = v === "1" || v === "0";
      state.cloud = { on: remoteEnabled(configPath, env), source: envDecides ? "env" : trusted.cloud ? "config" : "none" };
    } else if (v !== undefined) {
      state[step] = { on: v === "1", source: "env" };
    } else {
      const on = trusted[step];
      state[step] = { on, source: on ? "config" : "none" };
    }
  }
  return state;
}

/** The command that sets a step up, with the absolute path of this build's setup script. */
export function setupCommand(step: SetupStep): string {
  const script = path.join(path.dirname(fileURLToPath(import.meta.url)), "setup.js");
  return `node "${script}" ${step}`;
}

/**
 * Audit round 15, F2: the steps the config file turns on that the hub ignores, because setup.js did not record them
 * (src/setup-stamp.ts). Null when there are none, or in a nested hub, whose steps the parent pinned.
 */
export function setupWarning(configPath = defaultConfigPath(), env: NodeJS.ProcessEnv = process.env): string | null {
  // A step whose env var decides is not left off by the file, so it is not reported.
  const envDecides = (step: SetupStep) => (step === "cloud" ? env.AGENT_HUB_REMOTE === "1" || env.AGENT_HUB_REMOTE === "0" : env[ENV_OF[step]] !== undefined);
  const ignored = unstampedSteps(configPath, env).filter((step) => !envDecides(step));
  if (ignored.length === 0) return null;
  return (
    `ignored: the config file turns on ${ignored.join(", ")}, but that was not recorded by setup.js (no matching setupStamp), ` +
    `so the hub leaves it off. If you made this change, run ${ignored.map((s) => setupCommand(s)).join(" and ")}, or ${setupCommand("accept" as SetupStep)} to accept the file as it is, and restart the CLI. ` +
    "If you did not, something edited the hub config by hand (for example a worker): check the file."
  );
}

/**
 * Record the steps the file turns on now as set up by setup.js (`node dist/setup.js accept`). For a config written
 * before the stamp existed, or by hand on purpose. Returns the steps it accepted.
 */
export function acceptSetup(configPath = defaultConfigPath()): SetupStep[] {
  const raw = readConfig(configPath);
  const accepted = unstampedSteps(configPath, {});
  stampSetup(raw);
  fs.mkdirSync(path.dirname(configPath), { recursive: true });
  const tmp = `${configPath}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(raw, null, 2) + "\n");
  fs.renameSync(tmp, configPath);
  return accepted;
}

/** The steps the config file turns on, stamped or not. */
export function fileSteps(configPath = defaultConfigPath()): SetupStep[] {
  const t = trustedFileTiers(readConfig(configPath), {});
  return SETUP_STEPS.filter((step) => t[step] || t.ignored.includes(step));
}

/** The steps the config file turns on without setup.js's stamp. */
export function unstampedSteps(configPath = defaultConfigPath(), env: NodeJS.ProcessEnv = process.env): SetupStep[] {
  return trustedFileTiers(readConfig(configPath), env).ignored;
}

let atStart: SetupState | null = null;
/** This hub process's steps, read once: the tool list it registered at startup and what it pins for nested hubs. */
export function processSetup(): SetupState {
  return (atStart ??= setupState());
}

/** The env a parent hub gives its nested hub: its own steps, pinned, so the nested hub never reads them from the file. */
export function pinnedSetupEnv(state: SetupState = processSetup()): Record<string, string> {
  const env: Record<string, string> = { [PINNED_ENV]: "1" };
  for (const step of SETUP_STEPS) env[ENV_OF[step]] = state[step].on ? "1" : "0";
  return env;
}

/** One line per step for agent_status and the doctor: what it gives and, when it is not set up, how to set it up. */
export function describeSetup(state: SetupState = setupState()): Record<SetupStep, string> {
  const out = {} as Record<SetupStep, string>;
  for (const step of SETUP_STEPS) {
    const s = state[step];
    out[step] = s.on
      ? `set up${s.source === "env" ? ` (by ${ENV_OF[step]} in the environment)` : ""}: ${WHAT[step]}`
      : `not set up${s.source === "env" ? ` (${ENV_OF[step]} in the environment turns it off)` : ""}. Gives ${WHAT[step]}. Set it up with: ${setupCommand(step)}`;
  }
  return out;
}

/**
 * Record a step (or its removal) in the config file, keeping every other key. Written to a temp file and renamed, so a
 * reader never sees half a file. Cloud on also turns comms on; cloud off leaves comms alone.
 */
export function writeSetup(step: SetupStep, on: boolean, configPath = defaultConfigPath()): Record<string, unknown> {
  const raw = readConfig(configPath);
  // Audit round 15, F2: a step some other writer turned on is not stamped by running setup.js for another step. It is
  // turned back off here; `setup.js <that step>` turns it on properly.
  for (const ignored of trustedFileTiers(raw, {}).ignored) {
    if (ignored === step) continue;
    if (ignored === "comms") raw.comms = false;
    if (ignored === "advanced") raw.advancedTools = false;
    if (ignored === "cloud") raw.remoteMcp = { ...(raw.remoteMcp as Record<string, unknown>), enabled: false };
    if (ignored === "policy") raw.policy = { ...(raw.policy as Record<string, unknown>), enabled: false };
  }
  if (step === "comms") raw.comms = on;
  if (step === "advanced") raw.advancedTools = on;
  if (step === "cloud") {
    const section = raw.remoteMcp && typeof raw.remoteMcp === "object" ? (raw.remoteMcp as Record<string, unknown>) : {};
    raw.remoteMcp = { ...section, enabled: on };
    if (on) raw.comms = true;
  }
  if (step === "policy") {
    const section = raw.policy && typeof raw.policy === "object" ? (raw.policy as Record<string, unknown>) : {};
    raw.policy = { ...section, enabled: on };
  }
  stampSetup(raw);
  fs.mkdirSync(path.dirname(configPath), { recursive: true });
  const tmp = `${configPath}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(raw, null, 2) + "\n");
  fs.renameSync(tmp, configPath);
  return raw;
}
