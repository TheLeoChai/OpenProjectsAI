import type { ProviderConfig } from "../types.js";

/**
 * The capability descriptor: what one provider can do for each operation of the hub's
 * communication contract (docs/design/comms-contract.md, section 1.3), written as data.
 *
 * The daemon and the hub read a descriptor; they never branch on a provider's name. Adding a
 * CLI means adding one descriptor (a module under src/providers/ plus one line in index.ts, or
 * a `capabilities` block on its entry in config.json), nothing else.
 *
 * Descriptors are plain data on purpose, so `agent_status` can print them and a config file
 * can carry one. They hold no executors: the functions that perform an operation are the `run`
 * of the delivery ladder's channels (`ProviderChannels` in wake.ts), which `channels.ts`
 * lines up with these declarations. Declaring an operation here changes no behaviour.
 */

export const OP_NAMES = [
  "start_local",
  "start_cloud",
  "resume",
  "wake_idle",
  "deliver_running",
  "send",
  "notify",
  "status",
  "stop",
] as const;

export type OpName = (typeof OP_NAMES)[number];

/** `confirmed`: documented or exercised, with the source in `evidence`. `unverified`: `test` names what settles it. */
export type Verified = "confirmed" | "unverified";

/**
 * `any`: works on every session of this provider, including ones the hub did not start.
 * `hub_started`: only on sessions whose ACP adapter process the hub holds.
 */
export type Scope = "any" | "hub_started";

export type Fallback = OpName | "none";

export interface Mechanism {
  /** The concrete command, protocol call or hook that does it. */
  mechanism: string;
  verified: Verified;
  /** Required when `verified` is `unverified`: the test that would settle it. */
  test?: string;
  /** Where the claim comes from: a contract section, verification item, or source file. */
  evidence?: string;
  note?: string;
  /** Default `any`. */
  scope?: Scope;
}

export interface SupportedOp extends Mechanism {
  supported: true;
  /** Other ways to do the same thing, tried when the primary does not apply. */
  alternatives?: Mechanism[];
  /** Required when `scope` is `hub_started`: what to do for a session outside that scope. */
  elsewhere?: { fallback: Fallback; reason: string };
  /** Required on `deliver_running`: whether a message can be spliced into the turn in flight. */
  steer?: SteerDecl;
}

export interface UnsupportedOp {
  supported: false;
  /** What the daemon does instead. An operation of the same descriptor that is supported, or `none`. */
  fallback: Fallback;
  reason: string;
  /** Default `confirmed`. `unverified` is a negative nobody has tested yet. */
  verified?: Verified;
  test?: string;
  evidence?: string;
}

export type Op = SupportedOp | UnsupportedOp;

export type SteerDecl =
  | (Mechanism & { supported: true })
  | {
      supported: false;
      /** `queue`: read after the turn ends. `cancel_and_reprompt`: what `AgentRun.steer` does today. */
      fallback: "queue" | "cancel_and_reprompt";
      reason: string;
      verified?: Verified;
      test?: string;
      evidence?: string;
    };

export interface AccountRef {
  /** `main`, or the provider key of the extra account (`claude-2`). */
  id: string;
  /** The hub provider entry that starts sessions for this account. */
  providerKey: string;
  env: Record<string, string>;
  configDir?: string;
}

export interface HookInstall {
  /** Provider event name: `Stop`, `SessionStart`, `agent-turn-complete`, `AfterAgent`. */
  event: string;
  /** File `sync-cli-configs` writes. `{configDir}` is replaced per account. */
  file: string;
  purpose: string;
  verified: Verified;
  test?: string;
}

export type CloudCallback = "mcp_over_tunnel" | "provider_push" | "webhook_relay" | "status_poll_bounded";

export interface CloudDecl {
  callback: CloudCallback;
  /** Used when `callback` does not hold. */
  callbackFallback?: CloudCallback;
  callbackVerified: Verified;
  callbackTest?: string;
  /** Sending a message to a cloud session that already runs. */
  deliver: Op;
  /** What a human sets up first; `doctor` prints it. */
  needs: string[];
}

export interface ProviderDescriptor {
  /**
   * `config` for a descriptor that came from a `capabilities` block in config.json: the hub did
   * not write it and cannot vouch for it, so every claim in it is `unverified`. Absent for the
   * descriptors the hub ships.
   */
  origin?: "config";
  /** `claude`, `codex`, `antigravity`, `gemini`, `cursor`, `opencode`, `acp`. */
  key: string;
  label: string;
  /**
   * The accounts reachable for this provider, given the hub's provider entries. Optional:
   * a provider without accounts has the single `main` one. Not serialisable, so a descriptor
   * from config.json cannot carry it.
   */
  accounts?: (providers: Record<string, ProviderConfig>) => AccountRef[];
  ops: Record<OpName, Op>;
  /** How sessions the hub did not start become addressable. */
  register: { hooks: HookInstall[] };
  /** Present when the provider has a cloud. */
  cloud?: CloudDecl;
}

/** A supported operation. */
export function ok(mechanism: string, verified: Verified, extra: Partial<Omit<SupportedOp, "supported" | "mechanism" | "verified">> = {}): SupportedOp {
  return { supported: true, mechanism, verified, ...extra };
}

/** An unsupported operation and what stands in for it. */
export function no(fallback: Fallback, reason: string, extra: Partial<Omit<UnsupportedOp, "supported" | "fallback" | "reason">> = {}): UnsupportedOp {
  return { supported: false, fallback, reason, ...extra };
}

/**
 * Fill in `send`, which no provider implements: the daemon resolves the address and takes
 * the first rung of the ladder (contract 1.7) the provider's own operations allow.
 */
export function defineProvider(d: Omit<ProviderDescriptor, "ops"> & { ops: Omit<Record<OpName, Op>, "send"> }): ProviderDescriptor {
  const rungs = (["resume", "wake_idle", "deliver_running"] as const).filter((k) => d.ops[k].supported);
  const send: Op = rungs.length
    ? ok(`daemon ladder, by session state: ${rungs.join(" | ")}`, "unverified", {
        test: "daemon ladder (WP2): send reaches a stopped, an idle and a running session of this provider",
        evidence: "contract 1.7",
      })
    : no("none", "the provider supports none of resume, wake_idle, deliver_running");
  return { ...d, ops: { ...d.ops, send } };
}

function hasText(s: unknown): s is string {
  return typeof s === "string" && s.trim().length > 0;
}

/** Problems with a descriptor, empty when it is well formed. */
export function validateDescriptor(d: ProviderDescriptor): string[] {
  const errs: string[] = [];
  const at = (where: string, msg: string) => errs.push(`${d.key}.${where}: ${msg}`);
  if (!hasText(d.key)) errs.push("descriptor has no key");
  if (!hasText(d.label)) at("label", "missing");

  const unverified = (where: string, m: { verified?: Verified; test?: string }) => {
    if (m.verified === "unverified" && !hasText(m.test)) at(where, "unverified but names no test");
  };
  const mech = (where: string, m: Mechanism) => {
    if (!hasText(m.mechanism)) at(where, "no mechanism");
    if (m.verified !== "confirmed" && m.verified !== "unverified") at(where, "verified must be confirmed or unverified");
    unverified(where, m);
  };

  for (const name of OP_NAMES) {
    const op = d.ops?.[name];
    if (!op) {
      at(`ops.${name}`, "missing; declare it or mark it unsupported with a fallback");
      continue;
    }
    const where = `ops.${name}`;
    if (!op.supported) {
      if (!hasText(op.reason)) at(where, "unsupported but gives no reason");
      if (op.fallback !== "none" && !(OP_NAMES as readonly string[]).includes(op.fallback)) {
        at(where, `fallback "${op.fallback}" is neither an operation nor "none"`);
      } else if (op.fallback === name) {
        at(where, "falls back to itself");
      } else if (op.fallback !== "none") {
        const target = d.ops[op.fallback];
        if (!target) at(where, `fallback ${op.fallback} is missing`);
        else if (!target.supported) at(where, `fallback ${op.fallback} is itself unsupported`);
      }
      unverified(where, op);
      continue;
    }
    mech(where, op);
    for (const [i, alt] of (op.alternatives ?? []).entries()) mech(`${where}.alternatives[${i}]`, alt);
    if (op.scope === "hub_started") {
      if (!op.elsewhere) at(where, "scope hub_started needs an `elsewhere` fallback for other sessions");
      else if (op.elsewhere.fallback !== "none" && !d.ops[op.elsewhere.fallback]?.supported) {
        at(where, `elsewhere fallback ${op.elsewhere.fallback} is not a supported operation`);
      }
      if (op.elsewhere && !hasText(op.elsewhere.reason)) at(where, "elsewhere gives no reason");
    }
    if (name === "deliver_running") {
      if (!op.steer) at(where, "needs a `steer` declaration");
      else if (op.steer.supported) mech(`${where}.steer`, op.steer);
      else {
        if (!hasText(op.steer.reason)) at(`${where}.steer`, "unsupported but gives no reason");
        unverified(`${where}.steer`, op.steer);
      }
    }
  }

  for (const [i, h] of (d.register?.hooks ?? []).entries()) {
    const where = `register.hooks[${i}]`;
    if (!hasText(h.event) || !hasText(h.file)) at(where, "needs an event and a file");
    unverified(where, h);
  }
  if (d.cloud) {
    if (!d.cloud.callback) at("cloud", "no callback");
    if (d.cloud.callbackVerified === "unverified" && !hasText(d.cloud.callbackTest)) at("cloud", "callback unverified but names no test");
    if (d.cloud.deliver.supported) mech("cloud.deliver", d.cloud.deliver);
    else if (!hasText(d.cloud.deliver.reason)) at("cloud.deliver", "unsupported but gives no reason");
    if (!Array.isArray(d.cloud.needs)) at("cloud", "needs must be a list");
  }
  // A cloud block and the start_cloud declaration have to agree.
  if (d.cloud && d.ops?.start_cloud && !d.ops.start_cloud.supported) at("cloud", "has a cloud block but start_cloud is unsupported");
  if (!d.cloud && d.ops?.start_cloud?.supported) at("cloud", "start_cloud is supported but there is no cloud block");
  return errs;
}

export function assertValidDescriptor(d: ProviderDescriptor): ProviderDescriptor {
  const errs = validateDescriptor(d);
  if (errs.length) throw new Error(`invalid provider descriptor:\n  ${errs.join("\n  ")}`);
  return d;
}

const UNTRUSTED = "declared in config.json; the hub has not checked it";

/**
 * A descriptor from config.json with every claim demoted to `unverified`, so nothing the hub
 * did not write is ever read as confirmed (the ladder and `agent_status` treat `confirmed` as
 * evidence). Returns a copy; the config is not touched.
 */
export function untrusted(d: ProviderDescriptor): ProviderDescriptor {
  const c: ProviderDescriptor = JSON.parse(JSON.stringify(d));
  const mark = (m: { verified?: Verified; test?: string; supported?: boolean; alternatives?: Mechanism[]; steer?: SteerDecl }) => {
    m.verified = "unverified";
    m.test ??= UNTRUSTED;
    for (const a of m.alternatives ?? []) mark(a);
    if (m.steer) mark(m.steer);
  };
  for (const op of Object.values(c.ops ?? {})) mark(op);
  for (const h of c.register?.hooks ?? []) mark(h);
  if (c.cloud) {
    c.cloud.callbackVerified = "unverified";
    c.cloud.callbackTest ??= UNTRUSTED;
    mark(c.cloud.deliver);
  }
  c.origin = "config";
  return c;
}
