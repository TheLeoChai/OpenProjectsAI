import type { ChannelOp, LadderOpName } from "../wake.js";
import type { Fallback, Mechanism, Op, OpName, ProviderDescriptor, SteerDecl } from "./descriptor.js";

/**
 * The descriptor, seen as the delivery ladder sees it.
 *
 * The daemon's `ProviderChannels` (wake.ts) has ops `start`, `wake`, `deliver`, `steer`,
 * `interrupt`, `resume`, `cloud_push`, `stop` and `notify`, each a `run` plus a mechanism or an
 * `unsupported` with a fallback. The descriptor names operations by the contract's vocabulary
 * and says more (scope, alternatives, accounts). This file is the one mapping between them, so
 * there is a single description of what a provider can do: a channel module takes
 * `channelView(descriptor, ...)` and adds `run` to each supported declaration.
 */

/** A `ChannelOp` without its executor. Assignable to `ChannelOp` once `run` is added. */
export type ChannelDecl = Omit<Extract<ChannelOp, { supported: true }>, "run"> | Extract<ChannelOp, { supported: false }>;

export interface ChannelView {
  key: string;
  ops: Record<LadderOpName, ChannelDecl>;
}

/** The ladder operation a descriptor operation is. Operations with no ladder equivalent are absent. */
export const LADDER_OF: Partial<Record<OpName, LadderOpName>> = {
  start_local: "start",
  wake_idle: "wake",
  deliver_running: "deliver",
  resume: "resume",
  stop: "stop",
  notify: "notify",
};

/** A fallback the ladder can follow: only the ladder's own operations; anything else is `none`. */
function ladderFallback(f: Fallback): LadderOpName | "none" {
  return LADDER_OF[f as OpName] ?? "none";
}

const covers = (m: Mechanism, hubStarted: boolean): boolean => (m.scope ?? "any") === "any" || hubStarted;

function decl(op: Op, hubStarted: boolean): ChannelDecl {
  if (!op.supported) return { supported: false, fallback: ladderFallback(op.fallback), reason: op.reason };
  if (covers(op, hubStarted)) return { supported: true, mechanism: op.mechanism, verified: op.verified };
  // The primary needs a hub-held adapter and this session is not one: another mechanism, else the declared fallback.
  const alt = (op.alternatives ?? []).find((a) => covers(a, hubStarted));
  if (alt) return { supported: true, mechanism: alt.mechanism, verified: alt.verified };
  const e = op.elsewhere ?? { fallback: "none" as const, reason: "needs a hub-held session" };
  return { supported: false, fallback: ladderFallback(e.fallback), reason: e.reason };
}

/** `steer` is a part of `deliver_running`: what a mid-turn splice does, or what it degrades to. */
function steerDecl(d: ProviderDescriptor, hubStarted: boolean): ChannelDecl {
  const run = d.ops.deliver_running;
  if (!run.supported) {
    return { supported: false, fallback: "deliver", reason: `cannot steer: ${run.reason}` };
  }
  const s: SteerDecl | undefined = run.steer;
  if (!s) return { supported: false, fallback: "deliver", reason: "steer is not declared" };
  if (!s.supported) {
    return { supported: false, fallback: s.fallback === "cancel_and_reprompt" ? "interrupt" : "deliver", reason: s.reason };
  }
  if (covers(s, hubStarted)) return { supported: true, mechanism: s.mechanism, verified: s.verified };
  return { supported: false, fallback: "deliver", reason: `${s.mechanism} needs a session the hub holds` };
}

/**
 * Cancel the turn and prompt again. Not a provider feature: it is what the hub does to any
 * session whose ACP adapter it holds (AgentRun.cancel, then a new prompt, agent-run.ts).
 */
function interruptDecl(d: ProviderDescriptor, hubStarted: boolean): ChannelDecl {
  const start = d.ops.start_local;
  if (!hubStarted || !start.supported) {
    return { supported: false, fallback: "deliver", reason: "the hub can cancel a turn only on a session whose adapter it holds" };
  }
  // As sure as the provider's ACP start: a descriptor from config.json cannot make this confirmed.
  return { supported: true, mechanism: "ACP session/cancel, then session/prompt with the message", verified: start.verified };
}

/**
 * What the ladder may use for a session of this provider. `hubStarted` says whether the hub
 * holds the session's ACP adapter; operations declared `hub_started` do not apply otherwise.
 * `cloud_push` is `cloud.deliver`, and is unsupported for a provider with no cloud.
 */
export function channelView(d: ProviderDescriptor, opts: { hubStarted: boolean }): ChannelView {
  const { hubStarted } = opts;
  return {
    key: d.key,
    ops: {
      start: decl(d.ops.start_local, hubStarted),
      wake: decl(d.ops.wake_idle, hubStarted),
      deliver: decl(d.ops.deliver_running, hubStarted),
      steer: steerDecl(d, hubStarted),
      interrupt: interruptDecl(d, hubStarted),
      resume: decl(d.ops.resume, hubStarted),
      cloud_push: d.cloud ? decl(d.cloud.deliver, hubStarted) : { supported: false, fallback: "none", reason: "the provider has no cloud" },
      stop: decl(d.ops.stop, hubStarted),
      notify: decl(d.ops.notify, hubStarted),
    },
  };
}
