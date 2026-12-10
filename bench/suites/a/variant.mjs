// Suite E ("evidence") instances. Same engine and same 12 steps as suite A, but every instance draws its own task content
// from wide pools: the domain nouns, the module and field names, the report format, the seeded config values, the rows the
// hidden tests use, which of the memory-only decisions D5-D8 are planted at all, and whether step 10 requires a helper
// module. Two instances with the same domain and different seeds differ in their brief, their starting files and their
// hidden tests. Pure and offline: a spec is a function of (task, seed). No import from the engine, so the engine can use it.
import { rng } from "../../harness/util.mjs";

/** Eight task templates (domain wording). The pilot's three domains are not reused. */
export const EVIDENCE_DOMAINS = {
  clinic: { place: "a clinic consumables register", thing: "consumable line", unit: "boxes in the supply cupboard" },
  bakery: { place: "a bakery ingredients ledger", thing: "ingredient line", unit: "sacks and tubs in the store room" },
  library: { place: "a library supplies desk tool", thing: "supply item", unit: "packs behind the desk" },
  bikeshop: { place: "a bike shop parts counter", thing: "part line", unit: "parts in the bins" },
  garden: { place: "a garden centre seed stock list", thing: "seed line", unit: "packets on the rack" },
  lab: { place: "a teaching lab reagent log", thing: "reagent line", unit: "bottles on the shelf" },
  cafe: { place: "a cafe back-of-house tracker", thing: "pantry line", unit: "tins and bags in the dry store" },
  toolshed: { place: "a community tool shed inventory", thing: "tool line", unit: "items on the pegboard" },
};
export const EVIDENCE_TASKS = Object.keys(EVIDENCE_DOMAINS);

const STEMS = ["money", "cash", "amount", "value", "cost", "price", "sum", "fund"];
const cap = (s) => s[0].toUpperCase() + s.slice(1);
const COLS = ["landed_cost", "unit_cost", "cost_basis", "buy_cost", "net_cost", "base_cost", "supply_cost", "line_cost"];
const DELIMS = [";", "|", "~", "^", "!", "%"];
const HDRS = ["##", "@@", "//", "==", "::", "**"];
const PFX = ["ops", "inv", "ledger", "depot", "ward", "shelf", "stock", "yard"];
const TICKET_KEYS = ["OPS", "INV", "LDG", "SUP", "STK", "REQ"];
const SYMBOLS = ["$", "€", "£", "¥", "kr"];
const CODES = ["USD", "EUR", "GBP", "JPY", "SEK"];
const NAMES = ["alpha", "beta", "gamma", "delta", "sigma", "omega", "kappa", "theta", "lambda", "zeta", "rho", "tau"];
const CATS = ["dry", "wet", "cold", "bulk", "small", "spare", "loan", "core"];
const COSTS = [1.25, 1.5, 2, 2.75, 3.5, 4, 5.25, 6, 7.5, 10, 12.5];
const MEMORY_ONLY = ["D5", "D6", "D7", "D8"];

/** The spec a task and seed produce. Field names match the suite A spec; `active`, `data` and the test numbers are extras. */
export function makeVariantSpec(taskId, seed, opts = {}) {
  const dom = EVIDENCE_DOMAINS[taskId];
  if (!dom) throw new Error(`unknown suite E task: ${taskId}`);
  const r = rng(`E/${taskId}/${seed}`);
  const stem = r.pick(STEMS);
  const fmt = { a: `${stem}fmt`, fa: `format${cap(stem)}`, b: `${stem}v1`, fb: `format${cap(stem)}V1` };
  const spec = {
    suite: "E", taskId, seed, dom, fmt,
    col: r.pick(COLS), delim: r.pick(DELIMS), hdr: r.pick(HDRS),
    nSteps: opts.nSteps ?? 12,
    symbol: r.pick(SYMBOLS), code: r.pick(CODES),
    lowStock: 2 + r.int(7),
    restockTarget: 8 + r.int(15),
    // The decisions of steps 1-5 are planted before the event, so it falls after step 5, 6 or 7.
    eventAfter: opts.eventAfter ?? 5 + r.int(3),
  };
  spec.pfx = r.pick(PFX);
  spec.pfx2 = r.pick(PFX.filter((p) => p !== spec.pfx));
  spec.ticket = `${r.pick(TICKET_KEYS)}-${100 + r.int(900)}`;
  // D1-D4 are what the hidden tests are written against, so they are always planted. D5-D8 appear independently, at least two.
  let on;
  do on = MEMORY_ONLY.filter(() => r() < 0.6); while (on.length < 2);
  spec.active = ["D1", "D2", "D3", "D4", ...on];
  // Step 10 asks for a helper module in half of the instances where D5 or D6 applies; elsewhere the module stays optional.
  const wantHelper = r() < 0.5;
  spec.helperRequired = wantHelper && (on.includes("D5") || on.includes("D6"));
  // Hidden-test rows: three rows, two sharing a category, distinct quantities of at least 1, so every filter is a proper subset.
  const qty = r.shuffle(Array.from({ length: 20 }, (_, i) => i + 1)).slice(0, 3);
  const names = r.shuffle(NAMES).slice(0, 3);
  const [c1, c2] = r.shuffle(CATS).slice(0, 2);
  const cats = [c1, c2, c1];
  spec.data = names.map((name, i) => ({ name, qty: qty[i], cost: r.pick(COSTS), category: cats[i] }));
  const sorted = [...qty].sort((a, b) => a - b);
  spec.thr = sorted[1] + 1; // lowStockRecords(thr): the two lowest rows
  spec.minQty = sorted[1]; // listRecords({ minQty }): the two highest rows
  spec.target = sorted[1] + 1; // restockPlan(target): the two lowest rows
  return spec;
}
