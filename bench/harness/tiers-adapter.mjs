// The boundary between the harness and the tiers prototype (milestone 1, bench/tiers/). Arms T and T+M talk only to
// this interface, so the prototype can be swapped in without touching the runner.
//
// A tiers adapter is an object with:
//   start({ dir })                       prepare an empty store under `dir`
//   render() -> string                   the byte-stable block injected at session start, resume and after an event
//   async turnEnd({ prompt, reply }) -> calls[]   fold one finished turn; returns the worker calls it made
//   async force() -> calls[]             forced compaction at the event; returns the calls it made
//   advanceClock(days)                   simulated idle (suite D); may be a no-op
// A call is { role: "worker"|"compaction"|"restore", usage:{input,output,cacheRead,cacheWrite}, costUsd, wallMs }.
// `impl` names the implementation so every result row says what actually ran.
import fs from "node:fs";
import path from "node:path";

/** Rule-based control worker (the design's "oracle-lite"): keeps lines that start with "Decision:" or "Change of plan". Free, deterministic. */
export function createStubTiers() {
  let file = null;
  const read = () => (file && fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : { high: [], turns: 0 });
  const write = (s) => fs.writeFileSync(file, JSON.stringify(s));
  const free = (role) => ({ role, usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, costUsd: 0, wallMs: 0 });
  return {
    impl: "stub",
    start({ dir }) { fs.mkdirSync(dir, { recursive: true }); file = path.join(dir, "tiers.json"); write({ high: [], turns: 0 }); },
    render() {
      const s = read();
      return s.high.length ? `Project memory (high tier)\n${[...s.high].sort().join("\n")}\n` : "";
    },
    async turnEnd({ prompt }) {
      const s = read();
      for (const l of String(prompt).split("\n")) if (/^(Decision|Change of plan)/.test(l.trim()) && !s.high.includes(l.trim())) s.high.push(l.trim());
      s.turns++;
      write(s);
      return [free("worker")];
    },
    async force() { return [free("compaction")]; },
    advanceClock() {},
  };
}

/** Use the milestone 1 module when it is present, else the stub. The runner refuses the stub for real runs. */
export async function loadTiers(root = new URL("../tiers/", import.meta.url)) {
  const entry = new URL("adapter.mjs", root);
  if (fs.existsSync(entry)) {
    const mod = await import(entry.href);
    const make = mod.createTiersAdapter ?? mod.default;
    if (typeof make === "function") return make;
  }
  return createStubTiers;
}
