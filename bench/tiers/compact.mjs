// Forced compaction: fold the oldest live turns through the worker, advance the marker, and drop the session
// so the driver starts a fresh one from the rendered block.
import { enforceCaps, liveTurns, lowTokens } from "./store.mjs";

/** True when the low tier is over the cap. */
export const needsCompaction = (store, cap) => lowTokens(store) > cap;

/**
 * Fold the oldest live turns until the live tokens are at or under `keep` (default half the cap). At least
 * one turn is folded, and the newest turn always stays live. Mutates and returns the store.
 */
export async function compact(store, worker, { cap, keep = Math.floor(cap / 2), caps, step = null } = {}) {
  const live = liveTurns(store);
  let left = lowTokens(store);
  const folded = [];
  for (const t of live.slice(0, -1)) {
    if (left <= keep && folded.length) break;
    folded.push(t);
    left -= t.tokens;
  }
  if (!folded.length) return store;
  const out = await worker({ high: store.high, mid: store.mid, turns: folded, caps, role: "compaction", step });
  if (out.ok) {
    store.high = out.high;
    store.mid = out.mid;
  }
  store.compacted_through = folded[folded.length - 1].n;
  store.session = null;
  return enforceCaps(store, caps);
}
