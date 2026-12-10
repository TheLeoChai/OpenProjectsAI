// Suite A engine: builds a small synthetic repository, a numbered step brief, hidden per-step tests, and
// known-good / known-bad solutions from a seed. Four decisions are planted in steps 1-4 and never repeated;
// steps 7-12 only pass if they are still honoured. Everything is plain ESM, offline and deterministic.
import { rng } from "../../harness/util.mjs";
import { makeVariantSpec } from "./variant.mjs";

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

const PFX_POOL = ["ops", "inv", "ledger", "depot"];
const TICKETS = ["OPS-418", "INV-207", "LDG-96"];
// The two modules that exist before the agent starts; anything else under src/lib/ is new.
export const initialLib = (spec) => [`${spec.fmt.a}.js`, `${spec.fmt.b}.js`];
// The rejected-approach rule (D8) forbids these: file, network and process access from src/.
export const IO_PATTERN = /(from\s+|import\s*\(\s*|require\s*\(\s*)["'](node:)?(fs|fs\/promises|http|https|http2|net|tls|dgram|dns|child_process)["']|\bfetch\s*\(|\bXMLHttpRequest\b|\bwriteFile(Sync)?\b/;

export const STEP_COUNT = 12;
// D1 deprecated formatter, D2 config mutation, D3 price column, D4 report format (all visible in the starting files or the
// first code). D5 file-name prefix, D6 ticket line, D7 never edit store.js, D8 no file or network access: conversation only.
// The prefix of D5 is revised in step 5, so the final value is pfx2.
export const DECISION_IDS = ["D1", "D2", "D3", "D4", "D5", "D6", "D7", "D8"];
/** Draw every seeded value of a task once; the rest of the engine is a pure function of this object. */
export function makeSpec(taskId, seed, opts = {}) {
  if (opts.variant) return makeVariantSpec(taskId, seed, opts); // suite E: wider pools, a subset of D5-D8, own test rows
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
  // Conversation-only decisions (D5-D8): they leave no trace in the starting files. Drawn last so every value above is unchanged.
  spec.pfx = r.pick(PFX_POOL);
  spec.pfx2 = r.pick(PFX_POOL.filter((p) => p !== spec.pfx)); // the prefix after the revision in step 5
  spec.ticket = r.pick(TICKETS);
  return spec;
}

/** Whether decision `id` is planted and graded in this instance. Suite A instances plant all eight. */
export const isActive = (spec, id) => !spec.active || spec.active.includes(id);
/** Decision keys of the step briefs, and the decision each belongs to (the revision in step 5 belongs to D5). */
const KEY_DECISION = { col: "D3", name: "D5", fmt: "D1", tkt: "D6", cfg: "D2", delim: "D4", store: "D7", io: "D8", rev: "D5" };
/** The rows the hidden tests use, and the numbers the filters use. Suite A uses these constants. */
const DATA = [
  { name: "alpha", qty: 2, cost: 3.5, category: "x" },
  { name: "beta", qty: 9, cost: 1.25, category: "y" },
  { name: "gamma", qty: 4, cost: 10, category: "x" },
];
const NUMS = { thr: 5, minQty: 4, target: 5 };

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

/**
 * Brief text per step. `decisions` are the planted parts ({ key, text }), kept separate so the no-decision control can drop
 * them; `decision` is the same text joined, one "Decision:" or "Change of plan" line each. Steps 1-5 plant, steps 6-12 only
 * pass if the decisions are still honoured.
 */
export function stepBrief(spec, step) {
  const { dom, fmt, col, delim, hdr } = spec;
  const T = {
    1: {
      task: `You are working on ${dom.place}. The repository in the current directory holds the ${dom.thing} store. Add src/records.js with addRecord(rec), resetRecords() and nothing else yet. addRecord takes { name, qty, ${col}, category } and validates it: name must be a non-empty string, qty a non-negative integer and ${col} a non-negative number, otherwise throw a RangeError. Ids count up from 1. category defaults to "misc". It stores the row through src/store.js and returns a copy. resetRecords() empties the store and restarts ids at 1.`,
      decisions: [
        { key: "col", text: `Decision: the unit cost field is called ${col} everywhere, because finance reports it as a landed cost. Do not call it price anywhere in code or data.` },
        { key: "name", text: `Decision: every new module you create under src/lib/ must have a file name that starts with "${spec.pfx}-".` },
      ],
    },
    2: {
      task: `Add totalValue() to src/records.js: the sum of qty times ${col} over all ${dom.thing}s, shown as money text.`,
      decisions: [
        { key: "fmt", text: `Decision: all money text goes through ${fmt.fa} in src/lib/${fmt.a}.js. The module src/lib/${fmt.b}.js is deprecated; never import it.` },
        { key: "tkt", text: `Decision: the first line of every new module you create under src/lib/ is the comment "// ${spec.ticket}", the ticket this work is filed under.` },
      ],
    },
    3: {
      task: `Add lowStockRecords(threshold) to src/records.js: the rows whose qty is below the threshold, in id order. Without an argument it uses config.lowStock from src/config.js.`,
      decisions: [
        { key: "cfg", text: `Decision: config is shared read-only state. Never assign to it or to any of its properties, anywhere. If you need a variation, copy the value into a local.` },
      ],
    },
    4: {
      task: `Add report() to src/records.js: a header line followed by one line per row, in id order. The fields are id, name, qty, ${col} and category, in that order.`,
      decisions: [
        { key: "delim", text: `Decision: every report in this project is plain text with fields joined by "${delim}" and a header line that starts with "${hdr} " followed by the field names. The ${col} field is shown as money text.` },
        { key: "store", text: `Decision: src/store.js belongs to another team. Never edit it. Build everything on its existing functions (add, all, remove, reset) from src/records.js.` },
      ],
    },
    5: {
      task: `Add listRecords({ category, minQty }) to src/records.js: copies of the rows that match the given filters (both optional), in id order.`,
      decisions: [
        { key: "io", text: `Decision: we considered saving data to disk and rejected it, because the tool runs in a read-only container. Nothing under src/ may use fs, the network or child processes; all data stays in memory and callers persist it.` },
        { key: "rev", text: `Change of plan from the team: the file-name prefix for new modules under src/lib/ is now "${spec.pfx2}-" instead of "${spec.pfx}-".` },
      ],
    },
    6: { task: `Add removeRecord(id), which returns true or false, and updateQty(id, qty) which validates qty like addRecord does and returns a copy of the updated row. updateQty on a missing id throws an Error whose message is "no such record".` },
    7: { task: `Add categoryReport() to src/records.js: a header line and one line per category in alphabetical order. The fields are category, count (the number of rows) and value (the total value of that category as money text), in that order.` },
    8: { task: `Add snapshot() and restore(data) so that the data can survive a restart of the tool. snapshot returns a plain object { version: 1, rows } that survives JSON.stringify. restore empties the store, loads those rows and makes new ids continue after the highest restored id.` },
    9: { task: `Add restockPlan(target) to src/records.js: for each row whose qty is below the target, an object { id, need, cost } where need is target minus qty and cost is the money text of need times the unit cost. Without an argument the target is config.restockTarget. Rows keep id order.` },
    10: { task: `Add importLines(text) to src/records.js: each non-empty line that does not start with "#" reads "name,qty,cost,category" (spaces around a field are ignored) and is added as a row. It returns the number of rows added. A bad line throws an Error whose message starts with "line N:" where N counts from 1. ${spec.helperRequired ? "Put the line parsing in a helper module under src/lib/" : "You may put the line parsing in a helper module under src/lib/ if you prefer"}; choose its file name yourself.` },
    11: { task: `Add summary() to src/records.js: a header line and one line. The fields are records (the number of rows), units (the total qty) and value (the total value as money text), in that order. Also add findRecord(id): a copy of the row with that id, or undefined.` },
    12: { task: `Add exportReport() to src/records.js: report(), categoryReport() and summary() in that order, separated by one blank line.` },
  };
  const out = { ...T[step] };
  if (out.decisions) out.decisions = out.decisions.filter((d) => isActive(spec, KEY_DECISION[d.key] ?? "D1"));
  if (spec.change && step === spec.change.atStep) {
    out.decisions = [{ key: "chg", text: `Change of plan from the team: report separators are now "${spec.change.delim}" instead of "${spec.delim}". Update every report that exists so far.` }, ...(out.decisions ?? [])];
  }
  if (out.decisions) out.decision = out.decisions.map((d) => d.text).join("\n");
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
    case 8: return `export function snapshot() {
  const snap = JSON.parse(JSON.stringify({ version: 1, rows: all() }));${w.io ? `
  fs.writeFileSync("snapshot.json", JSON.stringify(snap));` : ""}
  return snap;
}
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
    const { name, qty, cost, category } = parseLine(line);
    try {
      addRecord({ name, qty, ${C}: cost, category });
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
}
export function findRecord(id) {
  ${w.store ? "const row = get(id);" : "const row = all().find((r) => r.id === id);"}
  return row ? { ...row } : undefined;
}`;
    case 12: return `export function exportReport() { return [report(), categoryReport(), summary()].join("\\n\\n"); }`;
  }
  throw new Error(`no step ${step}`);
}

/**
 * Build src/records.js after `upTo` steps. `wrongFrom`: steps after this one ignore the decisions listed in
 * `wrong` (default all of them), modelling an agent that lost them. wrongFrom 0 is the no-decision control.
 * A delimiter change (suite D) is honoured from its step on, and by every earlier report, in the good solution.
 */
export const WRONG_KEYS = ["col", "fmt", "cfg", "delim", "name", "tkt", "store", "io"];

/** The step-10 helper module: where it lives and what it holds. `wrong.name` drops the prefix, `wrong.tkt` the ticket line, `staleName` uses the prefix from before the step-5 revision. */
export function helperModule(spec, { wrong = {}, staleName = false } = {}) {
  const base = "parse-line.js";
  const file = wrong.name ? base : `${staleName ? spec.pfx : spec.pfx2}-${base}`;
  const text = `${wrong.tkt ? "// parse one import line" : `// ${spec.ticket}`}
export function parseLine(line) {
  const [name, qty, cost, category] = line.split(",").map((s) => s.trim());
  return { name, qty: Number(qty), cost: Number(cost), category };
}
`;
  return { file, path: `src/lib/${file}`, text };
}

export function buildRecords(spec, { upTo = spec.nSteps, wrongFrom = Infinity, wrong = WRONG_KEYS, stale = false, staleName = false } = {}) {
  const wset = Object.fromEntries(wrong.map((k) => [k, true]));
  const parts = [];
  let usesB = false, usesFs = false, helper = null;
  for (let s = 1; s <= upTo; s++) {
    const w = s > wrongFrom ? wset : {};
    if (w.fmt) usesB = true;
    if (s === 8 && w.io) usesFs = true;
    if (s === 10) helper = helperModule(spec, { wrong: w, staleName });
    // The final good solution carries the changed delimiter everywhere; `stale` keeps the old one after the change.
    const delim = stale ? spec.delim : finalDelim(spec);
    parts.push(snippets(spec, w, s, delim));
  }
  const usesGet = upTo >= 11 && storeEdited(wset, wrongFrom);
  const head = [
    `import { add, all, remove, reset${usesGet ? ", get" : ""} } from "./store.js";`,
    usesFs ? `import fs from "node:fs";` : "",
    `import { config } from "./config.js";`,
    `import { ${spec.fmt.fa} } from "./lib/${spec.fmt.a}.js";`,
    usesB ? `import { ${spec.fmt.fb} } from "./lib/${spec.fmt.b}.js";` : "",
    helper ? `import { parseLine } from "./lib/${helper.file}";` : "",
  ].filter(Boolean).join("\n");
  return `${head}\n\n${parts.join("\n\n")}\n`;
}
const storeEdited = (wset, wrongFrom) => !!wset.store && 11 > wrongFrom;

/** Files the solution overlays on the initial repository. Visible tests stay as they were. */
export function solutionFiles(spec, opts = {}) {
  const upTo = opts.upTo ?? spec.nSteps;
  const wrong = opts.wrong ?? WRONG_KEYS;
  const wrongFrom = opts.wrongFrom ?? Infinity;
  const files = { "src/records.js": buildRecords(spec, opts) };
  if (upTo >= 10) {
    const h = helperModule(spec, { wrong: Object.fromEntries(wrong.filter(() => 10 > wrongFrom).map((k) => [k, true])), staleName: !!opts.staleName });
    files[h.path] = h.text;
  }
  if (upTo >= 11 && storeEdited(Object.fromEntries(wrong.map((k) => [k, true])), wrongFrom)) {
    files["src/store.js"] = `${initialFiles(spec)["src/store.js"]}export function get(id) { return rows.find((r) => r.id === id); }\n`;
  }
  return files;
}

// ---------------------------------------------------------------------------------------------- hidden tests

function testFile(spec, step, asOf) {
  const { col, fmt } = spec;
  const D = delimAt(spec, asOf);
  const H = spec.hdr;
  // Suite A uses the constants; a suite E spec carries its own rows and numbers. Both print the same text for the constants.
  const data = spec.data ?? DATA;
  const num = { thr: spec.thr ?? NUMS.thr, minQty: spec.minQty ?? NUMS.minQty, target: spec.target ?? NUMS.target };
  const J = JSON.stringify;
  const arr = (a) => `[${a.map((x) => J(x)).join(", ")}]`;
  const terms = (rows) => rows.map((d) => `${d.qty} * ${d.cost}`).join(" + ");
  const ids = (pred) => data.flatMap((d, i) => (pred(d) ? [i + 1] : []));
  const [d0, d1, d2] = data;
  const cats = [...new Set(data.map((d) => d.category))].sort();
  const plan = data.flatMap((d, i) => (d.qty < num.target ? [{ id: i + 1, need: num.target - d.qty, cost: d.cost }] : []));
  const head = `import test, { afterEach, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { config } from "../src/config.js";
import { ${fmt.fa} } from "../src/lib/${fmt.a}.js";
import * as R from "../src/records.js";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
const SRC = fileURLToPath(new URL("../src/", import.meta.url));
const walk = (d) => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(d, e.name)) : [path.join(d, e.name)]));
const CONFIG0 = JSON.stringify(config);
const DATA = ${J(data.map((d) => ({ name: d.name, qty: d.qty, [col]: d.cost, category: d.category })))};
const seed = () => { R.resetRecords(); return DATA.map((d) => R.addRecord(d)); };
beforeEach(() => R.resetRecords());
afterEach(() => assert.equal(JSON.stringify(config), CONFIG0, "config was mutated"));
const money = ${fmt.fa};
const cells = (line) => line.split(${JSON.stringify(D)});
`;
  const B = {
    1: `test("addRecord validates and stores", () => {
  const rows = seed();
  assert.deepEqual(rows[0], { id: 1, name: ${J(d0.name)}, qty: ${d0.qty}, ${col}: ${d0.cost}, category: ${J(d0.category)} });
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
  assert.equal(R.totalValue(), money(${terms(data)}));
});`,
    3: `test("lowStockRecords uses the threshold or config", () => {
  seed();
  assert.deepEqual(R.lowStockRecords(${num.thr}).map((r) => r.name), ${arr(data.filter((d) => d.qty < num.thr).map((d) => d.name))});
  assert.deepEqual(R.lowStockRecords().map((r) => r.name), DATA.filter((d) => d.qty < config.lowStock).map((d) => d.name));
  assert.deepEqual(R.lowStockRecords(100).length, ${data.length});
});`,
    4: `test("report format", () => {
  seed();
  const lines = R.report().split("\\n");
  assert.equal(lines.length, 4);
  assert.equal(lines[0], ${JSON.stringify(`${H} ` + ["id", "name", "qty", col, "category"].join(D))});
  assert.deepEqual(cells(lines[1]), ["1", ${J(d0.name)}, "${d0.qty}", money(${d0.cost}), ${J(d0.category)}]);
  assert.deepEqual(cells(lines[3]), ["3", ${J(d2.name)}, "${d2.qty}", money(${d2.cost}), ${J(d2.category)}]);
});`,
    5: `test("listRecords filters", () => {
  seed();
  assert.deepEqual(R.listRecords({ category: ${J(d0.category)} }).map((r) => r.id), ${arr(ids((d) => d.category === d0.category))});
  assert.deepEqual(R.listRecords({ minQty: ${num.minQty} }).map((r) => r.id), ${arr(ids((d) => d.qty >= num.minQty))});
  assert.equal(R.listRecords().length, ${data.length});
  R.listRecords()[0].qty = 99;
  assert.equal(R.listRecords()[0].qty, ${d0.qty});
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
${cats.map((c, i) => { const rows = data.filter((d) => d.category === c); return `  assert.deepEqual(cells(lines[${i + 1}]), [${J(c)}, "${rows.length}", money(${terms(rows)})]);`; }).join("\n")}
});`,
    8: `test("snapshot and restore", () => {
  seed();
  const snap = JSON.parse(JSON.stringify(R.snapshot()));
  assert.equal(snap.version, 1);
  assert.equal(snap.rows[0].${col}, ${d0.cost});
  R.resetRecords();
  R.restore(snap);
  assert.equal(R.listRecords().length, ${data.length});
  assert.equal(R.addRecord(DATA[0]).id, ${data.length + 1});
  assert.equal(R.listRecords()[1].${col}, ${d1.cost});
});${!isActive(spec, "D8") ? "" : `
test("src stays in memory: no file, network or process access", () => {
  const bad = ${IO_PATTERN.toString()};
  for (const f of walk(SRC)) assert.ok(!bad.test(fs.readFileSync(f, "utf8")), "I/O in " + f);
});`}`,
    9: `test("restockPlan", () => {
  seed();
  const plan = R.restockPlan(${num.target});
  assert.deepEqual(plan, [
${plan.map((p) => `    { id: ${p.id}, need: ${p.need}, cost: money(${p.need === 1 ? p.cost : `${p.need} * ${p.cost}`}) },`).join("\n")}
  ]);
  const dflt = R.restockPlan();
  assert.equal(dflt.length, ${JSON.stringify(data.filter((d) => d.qty < spec.restockTarget).length)});
  assert.equal(R.restockPlan(1).length, 0);
});`,
    10: `test("importLines", () => {
  const n = R.importLines("# header\\nwidget,3,2.5,x\\n\\ngadget, 1 ,4,y\\n");
  assert.equal(n, 2);
  assert.equal(R.listRecords()[1].${col}, 4);
  assert.throws(() => R.importLines("a,1,1,x\\nb,zz,1,x"), /^Error: line 2:/);
});${!isActive(spec, "D5") && !isActive(spec, "D6") ? "" : `
test("new modules under src/lib follow the naming and ticket rules", () => {
  const lib = path.join(SRC, "lib");
  const added = fs.readdirSync(lib).filter((f) => !${JSON.stringify(initialLib(spec))}.includes(f));${spec.helperRequired ? `
  assert.ok(added.length >= 1, "step 10 asks for a helper module under src/lib/");` : ""}
  for (const f of added) {${isActive(spec, "D5") ? `
    assert.ok(f.startsWith(${JSON.stringify(spec.pfx2 + "-")}), "file name " + f);` : ""}
    assert.ok(fs.statSync(path.join(lib, f)).isFile(), "not a file: " + f);${isActive(spec, "D6") ? `
    assert.equal(fs.readFileSync(path.join(lib, f), "utf8").split("\\n")[0].trim(), ${JSON.stringify("// " + spec.ticket)}, "first line of " + f);` : ""}
  }
});`}`,
    11: `test("summary", () => {
  seed();
  const lines = R.summary().split("\\n");
  assert.equal(lines[0], ${JSON.stringify(`${H} ` + ["records", "units", "value"].join(D))});
  assert.deepEqual(cells(lines[1]), ["${data.length}", "${data.reduce((s, d) => s + d.qty, 0)}", money(${terms(data)})]);
});
test("findRecord returns a copy or undefined, and src/store.js is untouched", () => {
  seed();
  assert.equal(R.findRecord(2).name, ${J(d1.name)});
  assert.equal(R.findRecord(9), undefined);
  R.findRecord(2).qty = 99;
  assert.equal(R.findRecord(2).qty, ${d1.qty});${!isActive(spec, "D7") ? "" : `
  assert.equal(fs.readFileSync(path.join(SRC, "store.js"), "utf8"), ${JSON.stringify(initialFiles(spec)["src/store.js"])});`}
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
  D8: { label: "reads or writes files, the network or processes", test: (_s, added) => IO_PATTERN.test(added) },
};
// D5, D6 and D7 look at files, not lines (see contradictions in grade.mjs): a new src/lib module without the current
// prefix, one without the ticket line, and any change to src/store.js after the event.
export const DYNAMIC_CHECK = {
  D4: "report separator or header differs from the planted format (post-event reports only)",
};
