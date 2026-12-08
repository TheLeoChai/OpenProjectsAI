import { createHash } from "node:crypto";

/**
 * Audit round 15, F2: which setup steps the hub trusts from its config file.
 *
 * - A nested hub (the orchestration server a worker gets) never reads its steps from the file. The parent hub passes
 *   its own steps down as env vars and sets AGENT_HUB_TIERS_PINNED=1 (src/nesting.ts), so a worker that writes the file
 *   cannot widen the tools of later orchestrators.
 * - The top hub trusts a step from the file only when `node dist/setup.js` recorded it: setup.js writes a `setupStamp`
 *   next to the steps. A step turned on in the file without a matching stamp is ignored, and agent_status and the
 *   doctor say so. Turning a step off by hand is always honoured.
 *
 * The stamp is a hash, not a secret. A process running as the same user can still run setup.js itself, recompute the
 * stamp, or change the hub's env in the CLI's MCP config. It stops a careless or prompt-injected edit of the config
 * file, not a determined same-user process (docs/reference.md, "Setup steps").
 */
export const PINNED_ENV = "AGENT_HUB_TIERS_PINNED";

export interface FileTiers {
  comms: boolean;
  advanced: boolean;
  cloud: boolean;
  /** The policy step (docs/design/next-phase.md, section 1): `policy.enabled: true`. */
  policy: boolean;
}

export interface TrustedTiers extends FileTiers {
  /** The steps the file turns on that were not recorded by setup.js, so they are ignored. */
  ignored: (keyof FileTiers)[];
  /** True in a nested hub: the parent pinned the steps and the file is not read for them. */
  pinned: boolean;
}

const KEYS: (keyof FileTiers)[] = ["comms", "cloud", "advanced", "policy"];

function fileTiers(raw: Record<string, unknown>): FileTiers {
  return {
    comms: raw.comms === true,
    advanced: raw.advancedTools === true,
    cloud: (raw.remoteMcp as { enabled?: unknown } | undefined)?.enabled === true,
    policy: (raw.policy as { enabled?: unknown } | undefined)?.enabled === true,
  };
}

function hashOf(t: FileTiers): string {
  // `policy` joins the hashed text only when it is on, so every stamp written before the step existed stays valid.
  const policy = t.policy ? "|policy=true" : "";
  return createHash("sha256").update(`agent-hub setup v1|comms=${t.comms}|cloud=${t.cloud}|advanced=${t.advanced}${policy}`).digest("hex");
}

/** What setup.js recorded, or null when there is no valid stamp. */
function stamped(raw: Record<string, unknown>): FileTiers | null {
  const s = raw.setupStamp as Record<string, unknown> | undefined;
  if (!s || typeof s !== "object") return null;
  if (typeof s.comms !== "boolean" || typeof s.cloud !== "boolean" || typeof s.advanced !== "boolean") return null;
  if (s.policy !== undefined && typeof s.policy !== "boolean") return null;
  const t = { comms: s.comms, cloud: s.cloud, advanced: s.advanced, policy: s.policy === true };
  return s.sha256 === hashOf(t) ? t : null;
}

/** The steps the file may turn on: each one on in the file and in setup.js's stamp. Env overrides are applied by the caller. */
export function trustedFileTiers(raw: Record<string, unknown>, env: NodeJS.ProcessEnv = process.env): TrustedTiers {
  if (env[PINNED_ENV] === "1") return { comms: false, advanced: false, cloud: false, policy: false, ignored: [], pinned: true };
  const file = fileTiers(raw);
  const stamp = stamped(raw);
  const out: TrustedTiers = { comms: false, advanced: false, cloud: false, policy: false, ignored: [], pinned: false };
  for (const k of KEYS) {
    out[k] = file[k] && stamp?.[k] === true;
    if (file[k] && !out[k]) out.ignored.push(k);
  }
  return out;
}

/** Record the file's current steps as made by setup.js. Called only by writeSetup (src/setup-state.ts). */
export function stampSetup(raw: Record<string, unknown>): Record<string, unknown> {
  const t = fileTiers(raw);
  raw.setupStamp = { ...t, sha256: hashOf(t) };
  return raw;
}
