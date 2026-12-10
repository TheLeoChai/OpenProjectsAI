import fs from "node:fs";

/** Set by a parent hub in the env of its nested hub: the nested hub's layers come from the env, never from the file. */
export const PINNED_ENV = "AGENT_HUB_TIERS_PINNED";

/** The layers the config file turns on, by the key each one has always used. Core is always on and has no key. */
export interface FileLayers {
  comms: boolean;
  guardrails: boolean;
  cloud: boolean;
  extras: boolean;
  labs: boolean;
  memory: boolean;
}

/** The config file as an object; a missing, unreadable or non-object file is empty. */
export function readConfigFile(configPath: string): Record<string, unknown> {
  try {
    const raw = JSON.parse(fs.readFileSync(configPath, "utf8").replace(/^﻿/, "")) as unknown;
    return raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

/** What the file turns on. Every layer is off in a nested hub, whose parent pinned its layers in the env. */
export function fileLayers(raw: Record<string, unknown>, env: NodeJS.ProcessEnv = process.env): FileLayers {
  if (env[PINNED_ENV] === "1") return { comms: false, guardrails: false, cloud: false, extras: false, labs: false, memory: false };
  const on = (v: unknown) => (v as { enabled?: unknown } | undefined)?.enabled === true;
  return { comms: raw.comms === true, guardrails: on(raw.policy), cloud: on(raw.remoteMcp), extras: raw.advancedTools === true, labs: raw.labs === true, memory: raw.memory === true };
}
