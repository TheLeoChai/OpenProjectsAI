// Monte Carlo power of the evidence run's batch rule (bench/reports/evidence-plan.md). Each pair draws N, M and T-rule outcomes
// independently with the given success rates (more discordance than real, correlated outcomes, so this is the harder case).
//   node bench/harness/power.mjs [sims]
import { rng } from "./util.mjs";
import { mcnemarOneSided, tangoInterval, normInv, pocockNominalOneSided } from "./sequential.mjs";

const EVID = { batch: 20, looks: 3, margin: -0.10, a1: 0.025, a2: 0.05 };

/** `agree`: the share of pairs where M simply repeats T-rule's outcome (the rest draw M on its own). 0 is the independent, harder case. */
export function simulate({ pN, pM, pT, agree = 0, sims = 2000, seed = "power" }) {
  const r = rng(seed);
  const n1 = pocockNominalOneSided(EVID.looks, EVID.a1), n2 = pocockNominalOneSided(EVID.looks, EVID.a2);
  const z2 = normInv(1 - n2);
  const stopAt = [0, 0, 0], h1Any = [0, 0, 0];
  let none = 0;
  for (let s = 0; s < sims; s++) {
    let bN = 0, cN = 0, bM = 0, cM = 0, done = false;
    for (let k = 1; k <= EVID.looks && !done; k++) {
      for (let i = 0; i < EVID.batch; i++) {
        const t = r() < pT, nn = r() < pN, m = r() < agree ? t : r() < pM;
        if (t && !nn) bN++; else if (!t && nn) cN++;
        if (t && !m) bM++; else if (!t && m) cM++;
      }
      const n = k * EVID.batch;
      const h1 = mcnemarOneSided(bN, cN) < n1;
      const h2 = tangoInterval(bM, cM, n, z2).lo > EVID.margin;
      if (h1) h1Any[k - 1]++;
      if (h1 && h2) { stopAt[k - 1]++; done = true; }
    }
    if (!done) none++;
  }
  return { stopAt: stopAt.map((x) => x / sims), supported: stopAt.reduce((a, b) => a + b, 0) / sims, none: none / sims, h1ClearedAtLook: h1Any.map((x) => x / sims) };
}

if (process.argv[1] && process.argv[1].endsWith("power.mjs")) {
  const sims = Number(process.argv[2] ?? 2000);
  const f = (x) => x.toFixed(2);
  console.log("pN pM pT -> stop at look 1, 2, 3; supported overall; not supported");
  for (const agree of [0, 0.7]) for (const [pN, pM, pT] of [[0.4, 0.9, 0.9], [0.4, 0.8, 0.8], [0.5, 0.8, 0.8], [0.4, 0.9, 0.8], [0.6, 0.8, 0.8], [0.7, 0.9, 0.9], [0.4, 0.4, 0.4], [0.4, 0.9, 0.7]]) {
    const r = simulate({ pN, pM, pT, agree, sims, seed: `power/${agree}/${pN}/${pM}/${pT}` });
    console.log(`agree ${agree}: ${pN} ${pM} ${pT} -> ${r.stopAt.map(f).join(" ")}; ${f(r.supported)}; ${f(r.none)}`);
  }
}
