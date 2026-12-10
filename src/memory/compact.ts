import { applyUpdate, readDoc, type MemoryDoc, type Result, type Update } from "./store.js";

/**
 * How old turns are folded into the memory. Given the notes as they are and the last turn folded, it answers the update to
 * apply (the caps are enforced by the store, and `compactedThrough` is set from `through`). Later folds, such as the worker
 * of a later release, plug in here by returning their own add and drop lists.
 */
export type Fold = (doc: MemoryDoc, through: number) => Update | Promise<Update>;

/**
 * The fold for capture "rule", with no model call: keep what the rules captured and what a person wrote, drop notes an
 * agent or worker wrote that nothing has confirmed, and move the mark to `through`.
 */
export const ruleFold: Fold = (doc, through) => ({
  add: [],
  drop: [...doc.high, ...doc.mid].filter((e) => e.source === "agent" || e.source === "worker").map((e) => e.id),
  compactedThrough: through,
});

/** Fold the store in `dir` through turn `through`. Retries once when another writer got in between the read and the write. */
export async function foldMemory(dir: string, through: number, fold: Fold = ruleFold): Promise<Result> {
  let last: Result | undefined;
  for (let attempt = 0; attempt < 2; attempt++) {
    const doc = readDoc(dir);
    last = await applyUpdate(dir, await fold(doc, through), doc.version);
    if (last.ok || last.error !== "stale") return last;
  }
  return last!;
}
