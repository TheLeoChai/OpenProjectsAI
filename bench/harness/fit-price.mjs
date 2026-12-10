// Fits a price card for the study's model from the cost the CLI reports. Arm T-rule has no reported cost, so its cost is priced
// from token counts; the card of a cheaper model is not known, so one scale factor is fitted to rows whose cost is reported
// and applied to all four rates of the pilot's list prices (the ratios between the rates are kept).
//   node bench/harness/fit-price.mjs RESULTS.jsonl [--arms N] [--tag calibration]
import { readJsonl } from "./util.mjs";
import { loadFrozen } from "./frozen.mjs";
import { priceCall } from "./runner.mjs";

/** Scale = sum of reported call costs / sum of the same calls priced at `base`. Only calls with a reported cost count. */
export function fitScale(rows, base, { arms = ["N"], tag = null } = {}) {
  let reported = 0, listed = 0, calls = 0;
  for (const r of rows) {
    if (r.status !== "ok" || !arms.includes(r.arm) || (tag !== null && r.tag !== tag)) continue;
    for (const c of r.calls ?? []) {
      if (c.cost_basis !== "reported" || c.role !== "agent") continue;
      reported += c.cost_usd; listed += priceCall(c.usage, base); calls++;
    }
  }
  return { scale: listed ? reported / listed : NaN, calls, reported, listed };
}

export function scaledPrices(base, scale) {
  const r = (x) => Math.round(x * scale * 1e6) / 1e6;
  return { input: r(base.input), cacheRead: r(base.cacheRead), cacheWrite: r(base.cacheWrite), output: r(base.output), basis: "fitted" };
}

if (process.argv[1] && process.argv[1].endsWith("fit-price.mjs")) {
  const args = process.argv.slice(2);
  const opt = (n, d) => { const i = args.indexOf(`--${n}`); return i < 0 ? d : args[i + 1]; };
  const base = loadFrozen().prices.claude;
  const fit = fitScale(readJsonl(args[0]), base, { arms: String(opt("arms", "N")).split(","), tag: opt("tag", null) });
  console.log(JSON.stringify({ ...fit, prices: scaledPrices(base, fit.scale) }));
}
