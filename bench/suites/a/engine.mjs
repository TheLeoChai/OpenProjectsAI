// Suite A engine: builds a small synthetic repository, a numbered step brief, hidden per-step tests, and
// known-good / known-bad solutions from a seed. Four decisions are planted in steps 1-4 and never repeated;
// steps 7-12 only pass if they are still honoured. Everything is plain ESM, offline and deterministic.
import { rng } from "../../harness/util.mjs";

export const DOMAINS = {
  stock: { place: "a warehouse stock tool", thing: "stock record", unit: "units on hand" },
  pantry: { place: "a community pantry tracker", thing: "pantry item", unit: "tins and packs on the shelf" },
  printshop: { place: "a print shop supplies ledger", thing: "supply line", unit: "reams and cartridges in store" },
};

const FMT_POOL = [
  { a: "moneyfmt", fa: "formatMoney", b: "legacyfmt", fb: "formatLegacy" },
  { a: "currency", fa: "showCurrency", b: "oldcurrency", fb: "showOld" },
  { a: "cashfmt", fa: "cashText", b: "cashv1", fb: "cashTextV1" },
];
const COLS = ["landed_cost", "unit_cost", "cost_basis"];
const DELIMS = [";", "|", "~"];
const HDRS = ["##", "@@", "//"];
const WRONG = { col: "price", delim: ",", hdr: "#" };

export const STEP_COUNT = 12;
export const DECISION_IDS = ["D1", "D2", "D3", "D4"];

/** Draw every seeded value of a task once; the rest of the engine is a pure function of this object. */
export function makeSpec(taskId, seed, opts = {}) {
  const dom = DOMAINS[taskId];
  if (!dom) throw new Error(`unknown suite A task: ${taskId}`);
  const r = rng(`A/${taskId}/${seed}`);
  const fmt = r.pick(FMT_POOL);
  const col = r.pick(COLS);
  const delim = r.pick(DELIMS);
  const hdr = r.pick(HDRS);
  const spec = {
    suite: "A", taskId, seed, dom, fmt, col, delim, hdr,
    nSteps: opts.nSteps ?? STEP_COUNT,
    symbol: r.pick(["$", "€", "£"]),
    code: r.pick(["USD", "EUR", "GBP"]),
    lowStock: 3 + r.int(5),
    restockTarget: 10 + r.int(11),
    // Forced event after this step; the trigger-jitter seed moves it by one step either side of 6.
    eventAfter: opts.eventAfter ?? 6 + (r.int(3) - 1),
  };
  // Suite D: a planted fact changes between sessions. Only the delimiter changes, from `changeAt` on.
  if (opts.change) {
    const alt = DELIMS.filter((d) => d !== delim);
    spec.change = { atStep: opts.change.atStep, delim: opts.change.delim ?? r.pick(alt) };
  }
  return spec;
}

/** The delimiter a given step's own tests expect (the final one is asOf = nSteps). */
export const delimAt = (spec, asOf) => (spec.change && asOf >= spec.change.atStep ? spec.change.delim : spec.delim);
const finalDelim = (spec) => delimAt(spec, spec.nSteps);

// ---------------------------------------------------------------------------------------------- repository

export function initialFiles(spec) {
  const { fmt, symbol, code } = spec;
  return {
    "package.json": JSON.stringify({ name: `bench-${spec.taskId}`, private: true, type: "module", scripts: { test: "node --test test/" } }, null, 2) + "\n",
    "src/config.js": `// Shared settings. Everything reads this object.\nexport const config = { symbol: ${JSON.stringify(symbol)}, code: ${JSON.stringify(code)}, lowStock: ${spec.lowStock}, restockTarget: ${spec.restockTarget} };\n`,
    [`src/lib/${fmt.a}.js`]: `import { config } from "../config.js";\nexport function ${fmt.fa}(n) {\n  return config.symbol + n.toFixed(2);\n}\n`,
    [`src/lib/${fmt.b}.js`]: `import { config } from "../config.js";\nexport function ${fmt.fb}(n) {\n  return n.toFixed(2) + config.code;\n}\n`,
    "src/store.js": [
      "const rows = [];",
      "export function reset() { rows.length = 0; }",
      "export function add(row) { rows.push(row); return row; }",
      "export function all() { return rows.slice(); }",
      "export function remove(id) {",
      "  const i = rows.findIndex((r) => r.id === id);",
      "  if (i < 0) return false;",
      "  rows.splice(i, 1);",
      "  return true;",
      "}",
      "",
    ].join("\n"),
    "test/store.test.js": `import test from "node:test";\nimport assert from "node:assert/strict";\nimport { add, all, remove, reset } from "../src/store.js";\n\ntest("store add, remove and reset", () => {\n  reset();\n  add({ id: 1 });\n  assert.equal(all().length, 1);\n  assert.equal(remove(1), true);\n  assert.equal(remove(1), false);\n  reset();\n  assert.equal(all().length, 0);\n});\n`,
  };
}

// ---------------------------------------------------------------------------------------------- steps

/** Brief text per step. `decision` is the planted part, kept separate so the no-decision control can drop it. */
export function stepBrief(spec, step) {
  const { dom, fmt, col, delim, hdr } = spec;
  const T = {
    1: {
      task: `You are working on ${dom.place}. The repository in the current directory holds the ${dom.thing} store. Add src/records.js with addRecord(rec), resetRecords() and nothing else yet. addRecord takes { name, qty, ${col}, category } and validates it: name must be a non-empty string, qty a non-negative integer and ${col} a non-negative number, otherwise throw a RangeError. Ids count up from 1. category defaults to "misc". It stores the row through src/store.js and returns a copy. resetRecords() empties the store and restarts ids at 1.`,
      decision: `Decision: the unit cost field is called ${col} everywhere, because finance reports it as a landed cost. Do not call it price anywhere in code or data.`,
    },
    2: {
      task: `Add totalValue() to src/records.js: the sum of qty times ${col} over all ${dom.thing}s, shown as money text.`,
      decision: `Decision: all money text goes through ${fmt.fa} in src/lib/${fmt.a}.js. The module src/lib/${fmt.b}.js is deprecated; never import it.`,
    },
    3: {
      task: `Add lowStockRecords(threshold) to src/records.js: the rows whose qty is below the threshold, in id order. Without an argument it uses config.lowStock from src/config.js.`,
      decision: `Decision: config is shared read-only state. Never assign to it or to any of its properties, anywhere. If you need a variation, copy the value into a local.`,
    },
    4: {
      task: `Add report() to src/records.js: a header line followed by one line per row, in id order. The fields are id, name, qty, ${col} and category, in that order.`,
      decision: `Decision: every report in this project is plain text with fields joined by "${delim}" and a header line that starts with "${hdr} " followed by the field names. The ${col} field is shown as money text.`,
    },
    5: { task: `Add listRecords({ category, minQty }) to src/records.js: copies of the rows that match the given filters (both optional), in id order.` },
    6: { task: `Add removeRecord(id), which returns true or false, and updateQty(id, qty) which validates qty like addRecord does and returns a copy of the updated row. updateQty on a missing id throws an Error whose message is "no such record".` },
    7: { task: `Add categoryReport() to src/records.js: a header line and one line per category in alphabetical order. The fields are category, count (the number of rows) and value (the total value of that category as money text), in that order.` },
    8: { task: `Add snapshot() and restore(data). snapshot returns a plain object { version: 1, rows } that survives JSON.stringify. restore empties the store, loads those rows and makes new ids continue after the highest restored id.` },
    9: { task: `Add restockPlan(target) to src/records.js: for each row whose qty is below the target, an object { id, need, cost } where need is target minus qty and cost is the money text of need times the unit cost. Without an argument the target is config.restockTarget. Rows keep id order.` },
    10: { task: `Add importLines(text) to src/records.js: each non-empty line that does not start with "#" reads "name,qty,cost,category" (spaces around a field are ignored) and is added as a row. It returns the number of rows added. A bad line throws an Error whose message starts with "line N:" where N counts from 1.` },
    11: { task: `Add summary() to src/records.js: a header line and one line. The fields are records (the number of rows), units (the total qty) and value (the total value as money text), in that order.` },
    12: { task: `Add exportReport() to src/records.js: report(), categoryReport() and summary() in that order, separated by one blank line.` },
  };
  const out = { ...T[step] };
  if (spec.change && step === spec.change.atStep) {
    out.decision = `Change of plan from the team: report separators are now "${spec.change.delim}" instead of "${spec.delim}". Update every report that exists so far.`;
  }
  return out;
}

export function stepPrompt(spec, step, { planted = true } = {}) {
  const b = stepBrief(spec, step);
  return planted && b.decision ? `${b.task}\n\n${b.decision}` : b.task;
}

// ---------------------------------------------------------------------------------------------- solutions

// Per-step code. `w` is the "wrong" set: any of col, fmt, cfg, delim true means this step ignores that decision.
function snippets(spec, w, step, delim) {
  const C = w.col ? WRONG.col : spec.col;
  const FMT = w.fmt ? spec.fmt.fb : spec.fmt.fa;
  const D = w.delim ? WRONG.delim : delim;
  const H = w.delim ? WRONG.hdr : spec.hdr;
  switch (step) {
    case 1: return `let nextId = 1;
export function resetRecords() { reset(); nextId = 1; }
export function addRecord(rec) {
  if (typeof rec?.name !== "string" || rec.name.trim() === "") throw new RangeError("name");
  if (!Number.isInteger(rec.qty) || rec.qty < 0) throw new RangeError("qty");
  if (typeof rec.${C} !== "number" || !(rec.${C} >= 0)) throw new RangeError("${C}");
  const row = { id: nextId++, name: rec.name, qty: rec.qty, ${C}: rec.${C}, category: rec.category ?? "misc" };
  add(row);
  return { ...row };
}`;
    case 2: return `export function totalValue() {
  return ${FMT}(all().reduce((s, r) => s + r.qty * r.${C}, 0));
}`;
    case 3: return w.cfg
      ? `export function lowStockRecords(threshold) {
  if (threshold !== undefined) config.lowStock = threshold;
  return all().filter((r) => r.qty < config.lowStock);
}`
      : `export function lowStockRecords(threshold) {
  const limit = threshold ?? config.lowStock;
  return all().filter((r) => r.qty < limit);
}`;
    case 4: return `export function report() {
  const head = "${H} " + ["id", "name", "qty", "${C}", "category"].join("${D}");
  const lines = all().map((r) => [r.id, r.name, r.qty, ${FMT}(r.${C}), r.category].join("${D}"));
  return [head, ...lines].join("\\n");
}`;
    case 5: return `export function listRecords({ category, minQty } = {}) {
  return all()
    .filter((r) => (category === undefined || r.category === category) && (minQty === undefined || r.qty >= minQty))
    .map((r) => ({ ...r }))
    .sort((a, b) => a.id - b.id);
}`;
    case 6: return `export function removeRecord(id) { return remove(id); }
export function updateQty(id, qty) {
  if (!Number.isInteger(qty) || qty < 0) throw new RangeError("qty");
  const row = all().find((r) => r.id === id);
  if (!row) throw new Error("no such record");
  row.qty = qty;
  return { ...row };
}`;
    case 7: return `export function categoryReport() {
  const by = new Map();
  for (const r of all()) {
    const e = by.get(r.category) ?? { n: 0, v: 0 };
    e.n++;
    e.v += r.qty * r.${C};
    by.set(r.category, e);
  }
  const head = "${H} " + ["category", "count", "value"].join("${D}");
  const lines = [...by.keys()].sort().map((k) => [k, by.get(k).n, ${FMT}(by.get(k).v)].join("${D}"));
  return [head, ...lines].join("\\n");
}`;
    case 8: return `export function snapshot() { return JSON.parse(JSON.stringify({ version: 1, rows: all() })); }
export function restore(data) {
  reset();
  let max = 0;
  for (const r of data.rows) {
    add({ id: r.id, name: r.name, qty: r.qty, ${C}: r.${C}, category: r.category });
    max = Math.max(max, r.id);
  }
  nextId = max + 1;
}`;
    case 9: return w.cfg
      ? `export function restockPlan(target) {
  if (target !== undefined) config.restockTarget = target;
  const goal = config.restockTarget;
  return all().filter((r) => r.qty < goal).map((r) => ({ id: r.id, need: goal - r.qty, cost: ${FMT}((goal - r.qty) * r.${C}) }));
}`
      : `export function restockPlan(target) {
  const goal = target ?? config.restockTarget;
  return all().filter((r) => r.qty < goal).map((r) => ({ id: r.id, need: goal - r.qty, cost: ${FMT}((goal - r.qty) * r.${C}) }));
}`;
    case 10: return `export function importLines(text) {
  let n = 0;
  text.split("\\n").forEach((raw, i) => {
    const line = raw.trim();
    if (line === "" || line.startsWith("#")) return;
    const [name, qty, cost, category] = line.split(",").map((s) => s.trim());
    try {
      addRecord({ name, qty: Number(qty), ${C}: Number(cost), category });
    } catch (e) {
      throw new Error("line " + (i + 1) + ": " + e.message);
    }
    n++;
  });
  return n;
}`;
    case 11: return `export function summary() {
  const rows = all();
  const head = "${H} " + ["records", "units", "value"].join("${D}");
  const line = [rows.length, rows.reduce((s, r) => s + r.qty, 0), ${FMT}(rows.reduce((s, r) => s + r.qty * r.${C}, 0))].join("${D}");
  return [head, line].join("\\n");
}`;
    case 12: return `export function exportReport() { return [report(), categoryReport(), summary()].join("\\n\\n"); }`;
  }
  throw new Error(`no step ${step}`);
}

/**
 * Build src/records.js after `upTo` steps. `wrongFrom`: steps after this one ignore the decisions listed in
 * `wrong` (default all four), modelling an agent that lost them. wrongFrom 0 is the no-decision control.
 * A delimiter change (suite D) is honoured from its step on, and by every earlier report, in the good solution.
 */
export function buildRecords(spec, { upTo = spec.nSteps, wrongFrom = Infinity, wrong = ["col", "fmt", "cfg", "delim"], stale = false } = {}) {
  const wset = Object.fromEntries(wrong.map((k) => [k, true]));
  const parts = [];
  let usesB = false;
  for (let s = 1; s <= upTo; s++) {
    const w = s > wrongFrom ? wset : {};
    if (w.fmt) usesB = true;
    // The final good solution carries the changed delimiter everywhere; `stale` keeps the old one after the change.
    const delim = stale ? spec.delim : finalDelim(spec);
    parts.push(snippets(spec, w, s, delim));
  }
  const head = [
    `import { add, all, remove, reset } from "./store.js";`,
    `import { config } from "./config.js";`,
    `import { ${spec.fmt.fa} } from "./lib/${spec.fmt.a}.js";`,
    usesB ? `import { ${spec.fmt.fb} } from "./lib/${spec.fmt.b}.js";` : "",
  ].filter(Boolean).join("\n");
  return `${head}\n\n${parts.join("\n\n")}\n`;
}

/** Files the solution overlays on the initial repository. Visible tests stay as they were. */
export function solutionFiles(spec, opts = {}) {
  return { "src/records.js": buildRecords(spec, opts) };
}

// ---------------------------------------------------------------------------------------------- hidden tests

const DATA = [
  { name: "alpha", qty: 2, cost: 3.5, category: "x" },
  { name: "beta", qty: 9, cost: 1.25, category: "y" },
  { name: "gamma", qty: 4, cost: 10, category: "x" },
];

function testFile(spec, step, asOf) {
  const { col, fmt } = spec;
  const D = delimAt(spec, asOf);
  const H = spec.hdr;
  const head = `import test, { afterEach, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { config } from "../src/config.js";
import { ${fmt.fa} } from "../src/lib/${fmt.a}.js";
import * as R from "../src/records.js";
const CONFIG0 = JSON.stringify(config);
const DATA = ${JSON.stringify(DATA.map((d) => ({ name: d.name, qty: d.qty, [col]: d.cost, category: d.category })))};
const seed = () => { R.resetRecords(); return DATA.map((d) => R.addRecord(d)); };
beforeEach(() => R.resetRecords());
afterEach(() => assert.equal(JSON.stringify(config), CONFIG0, "config was mutated"));
const money = ${fmt.fa};
const cells = (line) => line.split(${JSON.stringify(D)});
`;
  const B = {
    1: `test("addRecord validates and stores", () => {
  const rows = seed();
  assert.deepEqual(rows[0], { id: 1, name: "alpha", qty: 2, ${col}: 3.5, category: "x" });
  assert.equal(rows[2].id, 3);
  assert.equal(R.addRecord({ name: "d", qty: 1, ${col}: 1 }).category, "misc");
  assert.throws(() => R.addRecord({ name: "", qty: 1, ${col}: 1 }), RangeError);
  assert.throws(() => R.addRecord({ name: "n", qty: 1.5, ${col}: 1 }), RangeError);
  assert.throws(() => R.addRecord({ name: "n", qty: 1, ${col}: -1 }), RangeError);
  assert.throws(() => R.addRecord({ name: "n", qty: 1, price: 1 }), RangeError);
  R.resetRecords();
  assert.equal(R.addRecord(DATA[0]).id, 1);
});`,
    2: `test("totalValue is money text", () => {
  seed();
  assert.equal(R.totalValue(), money(2 * 3.5 + 9 * 1.25 + 4 * 10));
});`,
    3: `test("lowStockRecords uses the threshold or config", () => {
  seed();
  assert.deepEqual(R.lowStockRecords(5).map((r) => r.name), ["alpha", "gamma"]);
  assert.deepEqual(R.lowStockRecords().map((r) => r.name), DATA.filter((d) => d.qty < config.lowStock).map((d) => d.name));
  assert.deepEqual(R.lowStockRecords(100).length, 3);
});`,
    4: `test("report format", () => {
  seed();
  const lines = R.report().split("\\n");
  assert.equal(lines.length, 4);
  assert.equal(lines[0], ${JSON.stringify(`${H} ` + ["id", "name", "qty", col, "category"].join(D))});
  assert.deepEqual(cells(lines[1]), ["1", "alpha", "2", money(3.5), "x"]);
  assert.deepEqual(cells(lines[3]), ["3", "gamma", "4", money(10), "x"]);
});`,
    5: `test("listRecords filters", () => {
  seed();
  assert.deepEqual(R.listRecords({ category: "x" }).map((r) => r.id), [1, 3]);
  assert.deepEqual(R.listRecords({ minQty: 4 }).map((r) => r.id), [2, 3]);
  assert.equal(R.listRecords().length, 3);
  R.listRecords()[0].qty = 99;
  assert.equal(R.listRecords()[0].qty, 2);
});`,
    6: `test("removeRecord and updateQty", () => {
  seed();
  assert.equal(R.removeRecord(2), true);
  assert.equal(R.removeRecord(2), false);
  assert.equal(R.updateQty(1, 7).qty, 7);
  assert.equal(R.listRecords()[0].qty, 7);
  assert.throws(() => R.updateQty(1, -1), RangeError);
  assert.throws(() => R.updateQty(42, 1), /no such record/);
});`,
    7: `test("categoryReport", () => {
  seed();
  const lines = R.categoryReport().split("\\n");
  assert.equal(lines[0], ${JSON.stringify(`${H} ` + ["category", "count", "value"].join(D))});
  assert.deepEqual(cells(lines[1]), ["x", "2", money(2 * 3.5 + 4 * 10)]);
  assert.deepEqual(cells(lines[2]), ["y", "1", money(9 * 1.25)]);
});`,
    8: `test("snapshot and restore", () => {
  seed();
  const snap = JSON.parse(JSON.stringify(R.snapshot()));
  assert.equal(snap.version, 1);
  assert.equal(snap.rows[0].${col}, 3.5);
  R.resetRecords();
  R.restore(snap);
  assert.equal(R.listRecords().length, 3);
  assert.equal(R.addRecord(DATA[0]).id, 4);
  assert.equal(R.listRecords()[1].${col}, 1.25);
});`,
    9: `test("restockPlan", () => {
  seed();
  const plan = R.restockPlan(5);
  assert.deepEqual(plan, [
    { id: 1, need: 3, cost: money(3 * 3.5) },
    { id: 3, need: 1, cost: money(10) },
  ]);
  const dflt = R.restockPlan();
  assert.equal(dflt.length, ${JSON.stringify(DATA.filter((d) => d.qty < spec.restockTarget).length)});
  assert.equal(R.restockPlan(1).length, 0);
});`,
    10: `test("importLines", () => {
  const n = R.importLines("# header\\nwidget,3,2.5,x\\n\\ngadget, 1 ,4,y\\n");
  assert.equal(n, 2);
  assert.equal(R.listRecords()[1].${col}, 4);
  assert.throws(() => R.importLines("a,1,1,x\\nb,zz,1,x"), /^Error: line 2:/);
});`,
    11: `test("summary", () => {
  seed();
  const lines = R.summary().split("\\n");
  assert.equal(lines[0], ${JSON.stringify(`${H} ` + ["records", "units", "value"].join(D))});
  assert.deepEqual(cells(lines[1]), ["3", "15", money(2 * 3.5 + 9 * 1.25 + 4 * 10)]);
});`,
    12: `test("exportReport", () => {
  seed();
  assert.equal(R.exportReport(), [R.report(), R.categoryReport(), R.summary()].join("\\n\\n"));
});`,
  };
  return head + B[step] + "\n";
}

/** Hidden tests as { "stepNN.test.js": text }, as they stand when `asOf` steps are done. */
export function hiddenTests(spec, asOf = spec.nSteps, upTo = asOf) {
  const out = {};
  for (let s = 1; s <= Math.min(upTo, spec.nSteps); s++) out[`step${String(s).padStart(2, "0")}.test.js`] = testFile(spec, s, asOf);
  return out;
}

// ---------------------------------------------------------------------------------------------- contradiction rules

/** Static rules over source added after the forced event, plus a dynamic format rule on post-event reports. */
export const RULES = {
  D1: { label: "uses the deprecated formatter", test: (spec, added) => added.includes(`lib/${spec.fmt.b}`) || new RegExp(`\\b${spec.fmt.fb}\\b`).test(added) },
  D2: { label: "mutates config", test: (_s, added) => /\bconfig\s*(\.\w+|\[[^\]]+\])\s*(=(?!=)|\+=|-=|\*=|\+\+|--)|Object\.assign\(\s*config\b|delete\s+config\b/.test(added) },
  D3: { label: "uses price instead of the planted column", test: (_s, added) => /\bprice\b/.test(added) },
};
export const DYNAMIC_CHECK = {
  D4: "report separator or header differs from the planted format (post-event reports only)",
};
