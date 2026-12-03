import type { HubConfig, ProviderConfig } from "../types.js";
import { acpDescriptor } from "./acp.js";
import { antigravityDescriptor } from "./antigravity.js";
import { claudeDescriptor } from "./claude.js";
import { codexDescriptor } from "./codex.js";
import { cursorDescriptor } from "./cursor.js";
import {
  assertValidDescriptor,
  OP_NAMES,
  type AccountRef,
  type Op,
  type ProviderDescriptor,
} from "./descriptor.js";
import { geminiDescriptor } from "./gemini.js";
import { opencodeDescriptor } from "./opencode.js";

export * from "./descriptor.js";
export * from "./channels.js";

/**
 * Every descriptor the hub ships, keyed by the provider name used in config.json. Adding a CLI
 * is a new module under src/providers/ and one line here, or no code at all: a provider entry
 * whose command speaks ACP gets the generic `acp` descriptor, and a `capabilities` block on
 * the entry replaces it.
 */
export const DESCRIPTORS: Record<string, ProviderDescriptor> = Object.fromEntries(
  [claudeDescriptor, codexDescriptor, antigravityDescriptor, geminiDescriptor, cursorDescriptor, opencodeDescriptor].map(
    (d) => [d.key, d],
  ),
);

export { acpDescriptor };

export interface ResolvedProvider {
  descriptor: ProviderDescriptor;
  /** The account this provider entry is, when the descriptor has accounts. */
  account?: AccountRef;
}

/**
 * The descriptor for a provider entry. Order: a `capabilities` block on the entry; the shipped
 * descriptor of that name; Claude when the entry sets CLAUDE_CONFIG_DIR (another Claude
 * account); the generic ACP descriptor. Pure: ignores the feature switch.
 */
export function resolveProvider(name: string, providers: Record<string, ProviderConfig>): ResolvedProvider {
  const cfg = providers[name];
  let descriptor: ProviderDescriptor;
  if (cfg?.capabilities) {
    descriptor = assertValidDescriptor({ ...cfg.capabilities, key: cfg.capabilities.key ?? name });
  } else if (DESCRIPTORS[name]) {
    descriptor = DESCRIPTORS[name];
  } else if (cfg?.env?.CLAUDE_CONFIG_DIR) {
    descriptor = claudeDescriptor;
  } else {
    descriptor = acpDescriptor;
  }
  const account = descriptor.accounts?.(providers).find((a) => a.providerKey === name);
  return { descriptor, ...(account ? { account } : {}) };
}

/**
 * The communication contract's feature switch, `comms` / AGENT_HUB_COMMS=1: the same one the
 * delivery daemon reads (PR #31). Off, the hub is as it was.
 */
export function providerCapabilitiesEnabled(config: Pick<HubConfig, "comms">): boolean {
  return config.comms === true;
}

export interface CapabilitySummary {
  provider: string;
  descriptor: string;
  label: string;
  account?: AccountRef;
  accounts?: AccountRef[];
  ops: Record<string, Op>;
  register: ProviderDescriptor["register"];
  cloud?: ProviderDescriptor["cloud"];
}

/** A descriptor as plain JSON: accounts evaluated. */
export function summarize(name: string, providers: Record<string, ProviderConfig>): CapabilitySummary {
  const { descriptor, account } = resolveProvider(name, providers);
  const ops = Object.fromEntries(OP_NAMES.map((op) => [op, descriptor.ops[op]]));
  const accounts = descriptor.accounts?.(providers);
  return {
    provider: name,
    descriptor: descriptor.key,
    label: descriptor.label,
    ...(account ? { account } : {}),
    ...(accounts && descriptor.key === name ? { accounts } : {}),
    ops,
    register: descriptor.register,
    ...(descriptor.cloud ? { cloud: descriptor.cloud } : {}),
  };
}

/**
 * What `agent_status` reports under `capabilities`, or undefined while the switch is off.
 * One entry per configured provider.
 */
export function listCapabilities(config: Pick<HubConfig, "comms" | "providers">): CapabilitySummary[] | undefined {
  if (!providerCapabilitiesEnabled(config)) return undefined;
  return Object.keys(config.providers).map((name) => summarize(name, config.providers));
}
