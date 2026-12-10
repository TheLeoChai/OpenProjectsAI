// The driver is the hub for the prototype: it owns the prompt loop, the store, the worker call after every
// turn, forced compaction and session replacement. `call` and `worker` are injected so tests can stub them.
import { byteLength, enforceCaps, loadStore, saveStore } from "./store.mjs";
import { render } from "./render.mjs";
import { compact, needsCompaction } from "./compact.mjs";

export const RESTORE_SUFFIX = "\n\nThis is your saved memory from earlier work. Reply with only: OK";

/**
 * Run `steps` (one prompt each) for one agent. Resumes from the store file: step i is `store.turns.length`,
 * and a missing session always starts with a restore call carrying the rendered block, so a killed run
 * continues exactly the way a compacted one does.
 *
 * opts: { storeFile, agent, harness, steps, call, worker, compactCap, caps, budget, onStep }
 * Returns the final store.
 */
export async function runTask(opts) {
  const { storeFile, agent, harness, steps, call, worker, compactCap, caps, budget } = opts;
  const store = loadStore(storeFile, agent, harness);
  while (store.turns.length < steps.length) {
    const step = store.turns.length + 1;
    if (needsCompaction(store, compactCap)) {
      await compact(store, worker, { cap: compactCap, caps, step });
      saveStore(storeFile, store, caps);
    }
    if (!store.session) {
      const block = render(store, { budget });
      const r = await call({ role: "restore", prompt: block + RESTORE_SUFFIX, injectedBytes: byteLength(block), step });
      store.session = r.sessionId;
      saveStore(storeFile, store, caps);
    }
    const prompt = steps[step - 1];
    const r = await call({ role: "agent", prompt, step, resume: store.session });
    const turn = { n: step, prompt, reply: r.text, tokens: Math.ceil(byteLength(prompt + r.text) / 4) };
    store.turns.push(turn);
    // Persist the turn before the worker runs, so a kill during the worker loses only the memory update.
    saveStore(storeFile, store, caps);
    const out = await worker({ high: store.high, mid: store.mid, turns: [turn], caps, role: "worker", step });
    if (out.ok) { store.high = out.high; store.mid = out.mid; }
    saveStore(storeFile, enforceCaps(store, caps), caps);
    opts.onStep?.(step, store);
  }
  return store;
}
