import type { Fallback, Mechanism, Op, ProviderDescriptor } from "./descriptor.js";

/**
 * The descriptor, seen as the delivery ladder sees it.
 *
 * PR #31 (WP2) gave the daemon `ProviderChannels` in wake.ts: ops named `wake`, `deliver`,
 * `resume` and `cloud_push`, each `{ supported: true, mechanism, verified?, run }` or
 * `{ supported: false, fallback, reason }`. The descriptor names the same operations by the
 * contract's vocabulary (`wake_idle`, `deliver_running`, `resume`, and `cloud.deliver`) and
 * says more (steer, scope, alternatives, accounts). This file is the one mapping between the
 * two, so there is a single description of what a provider can do and the channel work
 * packages (WP3 to WP5) only add `run` to each declaration.
 *
 * `ChannelDecl` and `LadderOpName` below are the shapes of #31's `ChannelOp` (without `run`)
 * and `LadderOpName`, written out because wake.ts is not on main yet. When #31 merges, delete
 * them here and import those two from wake.ts; `ChannelDecl` is assignable to `ChannelOp`
 * minus `run`, so nothing else changes.
 */
export type LadderOpName = "wake" | "deliver" | "resume" | "cloud_push";

export type ChannelDecl =
  | { supported: true; mechanism: string; verified: "confirmed" | "unverified" }
  | { supported: false; fallback: LadderOpName | "none"; reason: string };

export interface ChannelView {
  key: string;
  ops: Record<LadderOpName, ChannelDecl>;
}

/** Which ladder operation each descriptor operation is. */
export const LADDER_OF = {
  wake_idle: "wake",
  deliver_running: "deliver",
  resume: "resume",
} as const;

/** A fallback the ladder can follow: only the ladder's own operations; anything else is `none`. */
function ladderFallback(f: Fallback): LadderOpName | "none" {
  return (LADDER_OF as Record<string, LadderOpName>)[f] ?? "none";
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
      wake: decl(d.ops.wake_idle, hubStarted),
      deliver: decl(d.ops.deliver_running, hubStarted),
      resume: decl(d.ops.resume, hubStarted),
      cloud_push: d.cloud ? decl(d.cloud.deliver, hubStarted) : { supported: false, fallback: "none", reason: "the provider has no cloud" },
    },
  };
}
