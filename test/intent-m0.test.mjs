// Intent tests for milestone M0 (template, opinion and limit rows with history, behind a switch) of
// the long-memory design, docs/design/long-memory-agents.md. The plain-words version of every
// scenario, with where it came from in example's own words, is docs/testing/intent-tests.md; the ids
// below (M0-01 ...) are the ones used there.
//
// Written against the M0 builder's PR #27, which exposes: the switch AGENT_HUB_MEMORY (on, 1 or
// true; anything else is off) or "memory": true in config.json; the TemplateStore in
// src/template-store.ts; the `agent-hub` CLI (seed, export, put-template, replace-opinions);
// and a read-only agent_admin tool (history, diff, show) that exists only with the switch on.
// Rows and files live next to the database named by AGENT_HUB_SESSIONS_DB.
//
// Three kinds of test live here:
//   * Guards (M0-01, M0-02) run today and must stay green for the life of the feature: with the
//     switch off the hub behaves as it did before the feature existed.
//   * Tests that need the M0 code (HAS_M0). Before #27 is merged they are `todo`: node:test runs
//     the body and reports it, but a failure does not fail `npm test`. Once src/template-store.ts
//     is built they switch themselves to real tests, so no one has to remember to unmark them.
//   * Tests that stay `todo` because #27 does not satisfy the scenario yet (M0-13).
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { after } from "node:test";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { SessionDb } from "../dist/session-db.js";
import { startHub } from "./fixtures/hub-client.mjs";

const repoRoot = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
/** True once the M0 code is in this build. */
const HAS_M0 = fs.existsSync(path.join(repoRoot, "dist", "template-store.js"));
const needsM0 = { todo: HAS_M0 ? false : "needs the M0 rows (PR #27)" };

const SWITCH = "AGENT_HUB_MEMORY";
const DB_ENV = "AGENT_HUB_SESSIONS_DB";
const example = { actor: "example", reason: "intent test", evidence: "intent-m0" };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Tables the feature adds. With the switch off none of them may appear. */
const NEW_TABLES = ["templates", "opinions", "limits", "projects"];
const hasNewTable = (n) => NEW_TABLES.includes(n) || n.endsWith("_history");

/** Folders to remove once every test in the file is done: hubs close in their own after hooks, which run later than a test's. */
const toRemove = [];
after(() => {
  for (const dir of toRemove) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

function tempDir() {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "agent-hub-intent-m0-")));
  toRemove.push(dir);
  return dir;
}

/**
 * Start a hub with extra environment for the hub child. The child copies the environment when it
 * is spawned, so the values are put back as soon as it is up and one test cannot leak into the next.
 */
async function startHubWith(t, env, options) {
  const saved = new Map();
  for (const [key, value] of Object.entries(env)) {
    saved.set(key, process.env[key]);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  try {
    return await startHub(t, options);
  } finally {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

const tablesOf = (dbPath) => {
  if (!fs.existsSync(dbPath)) return [];
  const db = new DatabaseSync(dbPath);
  try {
    return db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((r) => r.name);
  } finally {
    db.close();
  }
};

/** A store on `dbPath`, closed at the end of the test (Windows keeps the file locked until then). */
async function openStore(t, dbPath) {
  const { TemplateStore } = await import("../dist/template-store.js");
  const store = new TemplateStore(dbPath);
  let open = true;
  const close = () => {
    if (open) store.close();
    open = false;
  };
  t.after(close);
  store.closeNow = close;
  return store;
}

const reviewer = (extra = {}) => ({
  name: "reviewer",
  description: "Reviews a diff",
  tags: ["pr"],
  role: "You review diffs and say plainly what breaks.",
  method: ["Read the whole diff before commenting.", "Name the root cause, not the symptom."],
  ...extra,
});

// ---- M0-01 and M0-02: guards that run today -------------------------------------------------

test("M0-01 switch off: the database gains none of the new tables, whatever the switch says", async (t) => {
  // "shadow" is on purpose: M0 treats every value except on, 1 and true as off, so a staging
  // value the hub does not know yet fails closed instead of switching the feature on.
  for (const mode of [undefined, "off", "banana", "shadow"]) {
    const dir = tempDir(t);
    const db = path.join(dir, "sessions.db");
    new SessionDb(db).close(); // a database that already exists, like the live one
    const hub = await startHubWith(t, { [SWITCH]: mode, [DB_ENV]: db });
    assert.match((await hub.call("agent_ask", { agent: "a", message: "hello" })).reply, /^heard 1: /);
    await hub.call("agent_types", {});
    await hub.close();

    const leaked = tablesOf(db).filter(hasNewTable);
    assert.deepEqual(leaked, [], `switch ${mode === undefined ? "unset" : `"${mode}"`} created ${leaked.join(", ")}`);
  }
});

test("M0-02 switch off: the hub behaves as before, writes no new folders, and agent_admin is not offered", async (t) => {
  const dir = tempDir(t);
  const db = path.join(dir, "state", "sessions.db");
  fs.mkdirSync(path.dirname(db), { recursive: true });
  if (HAS_M0) {
    // Rows exist, as after `agent-hub seed`; an off hub must not look at them.
    const store = await openStore(t, db);
    store.putTemplate(reviewer(), example);
    store.closeNow();
  }
  const hub = await startHubWith(t, { [SWITCH]: undefined, [DB_ENV]: db });

  assert.match((await hub.call("agent_ask", { agent: "a", message: "hello" })).reply, /^heard 1: /);
  const listed = await hub.call("agent_types", {});
  assert.deepEqual(listed.definitions, [], "no template row shows up as an agent type");
  const refused = await hub.call("agent_dispatch", { agent_type: "reviewer", prompt: "go" });
  assert.match(refused.error, /unknown agent_type "reviewer"/);
  const admin = await hub.call("agent_admin", { action: "show" }).catch((e) => ({ error: String(e) }));
  assert.match(admin.error, /not found/i, "agent_admin is not registered while off");

  for (const folder of ["agents", "export"]) {
    assert.equal(fs.existsSync(path.join(path.dirname(db), folder)), false, `${folder}/ appeared next to the database`);
    assert.equal(fs.existsSync(path.join(hub.home, ".agent-hub", folder)), false, `${folder}/ appeared in the hub's home`);
  }
});

// ---- M0-03 onward: pass on the M0 build, todo before it -------------------------------------

test("M0-03 a template is a stored row with a version and a first history entry", needsM0, async (t) => {
  const dir = tempDir(t);
  const db = path.join(dir, "sessions.db");
  const store = await openStore(t, db);
  store.putTemplate(reviewer(), { actor: "example", reason: "first draft" });
  store.closeNow();

  const hub = await startHubWith(t, { [SWITCH]: "on", [DB_ENV]: db });
  const shown = await hub.call("agent_admin", { action: "show", table: "templates", key: "reviewer" });
  assert.equal(shown.row.version, 1);
  assert.match(shown.row.method.join("\n"), /Name the root cause/);
  const history = await hub.call("agent_admin", { action: "history", table: "templates", key: "reviewer" });
  assert.deepEqual(history.changes.map((c) => [c.kind, c.actor, c.reason]), [["create", "example", "first draft"]]);
});

test("M0-04 a hand edit shows in diff with who, when and why, and the old version stays readable", needsM0, async (t) => {
  const dir = tempDir(t);
  const db = path.join(dir, "sessions.db");
  const store = await openStore(t, db);
  store.putTemplate(reviewer(), { actor: "example", reason: "first draft" });
  await sleep(25);
  const beforeEdit = new Date().toISOString();
  await sleep(25);
  store.putTemplate(reviewer({ method: [...reviewer().method, "Say what you did not check."] }), { actor: "example", reason: "example added a rule" });
  store.closeNow();

  const hub = await startHubWith(t, { [SWITCH]: "on", [DB_ENV]: db });
  const diff = await hub.call("agent_admin", { action: "diff", table: "templates", key: "reviewer" });
  assert.equal(diff.change.actor, "example");
  assert.equal(diff.change.reason, "example added a rule");
  assert.ok(diff.change.at, "the change is dated");
  assert.match(diff.diff, /^\+ 3\. Say what you did not check\.$/m);

  const then = await hub.call("agent_admin", { action: "show", table: "templates", key: "reviewer", at: beforeEdit });
  assert.equal(then.row.method.length, 2, "as of before the edit the template has its two rules");
});

test("M0-05 a template over the size limit is refused through the CLI, the limit is named, nothing is stored", needsM0, async (t) => {
  const dir = tempDir(t);
  const db = path.join(dir, "sessions.db");
  const file = path.join(dir, "big.json");
  fs.writeFileSync(file, JSON.stringify({ name: "bloated", role: "x".repeat(20000) }));
  const { run } = await import("../dist/cli.js");

  assert.throws(() => run(["put-template", file, "--db", db, "--reason", "intent test"], () => undefined), /template_bytes = \d+/);
  const store = await openStore(t, db);
  assert.deepEqual(store.listTemplates(), [], "the refused template left no row");
  assert.deepEqual(store.history("templates"), [], "and no history");
});

test("M0-06 a limit cannot be written below its floor or above its ceiling", needsM0, async (t) => {
  const store = await openStore(t, path.join(tempDir(t), "sessions.db"));
  const before = JSON.stringify(store.listLimits());
  const limit = store.listLimits().find((l) => l.name === "template_bytes");
  assert.ok(limit.floor < limit.ceiling, "the limit has a real range");

  assert.throws(() => store.setLimit("template_bytes", limit.ceiling + 1, example), /must be a whole number from/);
  assert.throws(() => store.setLimit("template_bytes", limit.floor - 1, example), /must be a whole number from/);
  assert.throws(() => store.setLimit("template_bytes", 5000.5, example), /whole number/);
  assert.equal(JSON.stringify(store.listLimits()), before, "refused writes change nothing");
  assert.equal(store.history("limits", "template_bytes").length, 1, "and leave no history row");
});

test("M0-07 rows work as agent types, and are also rendered as definition files next to the database", needsM0, async (t) => {
  const dir = tempDir(t);
  const db = path.join(dir, "sessions.db");
  const store = await openStore(t, db);
  store.putTemplate(reviewer(), example);
  store.closeNow();

  const hub = await startHubWith(t, { [SWITCH]: "on", [DB_ENV]: db });
  const listed = await hub.call("agent_types", {});
  assert.deepEqual(listed.definitions.map((d) => [d.name, d.source]), [["reviewer", "db:templates/reviewer@v1"]]);

  const file = path.join(dir, "agents", "reviewer.md");
  assert.ok(fs.existsSync(file), "the definition file is rendered from the row");
  assert.match(fs.readFileSync(file, "utf8"), /Generated from the database row/);

  const r = await hub.call("agent_dispatch", { agent_type: "reviewer", prompt: "review this", wait: true });
  assert.match(r.reply, /Name the root cause/, "the agent started from the template text");
});

test("M0-08 every provider gets the same opinions and template, word for word and in the same order", needsM0, async (t) => {
  const dir = tempDir(t);
  const db = path.join(dir, "sessions.db");
  const store = await openStore(t, db);
  store.putOpinion({ rule_id: "core-1", tier: "core", position: 1, text: "Push for the root root cause and fix that, not the symptom." }, example);
  store.putOpinion({ rule_id: "core-2", tier: "core", position: 2, text: "Say what you verified and what you did not." }, example);
  store.putTemplate(reviewer(), example);
  store.closeNow();

  const hub = await startHubWith(t, { [SWITCH]: "on", [DB_ENV]: db }, { providers: { fa: {}, fb: {}, fc: {} } });
  const heard = {};
  for (const provider of ["fa", "fb", "fc"]) {
    const r = await hub.call("agent_dispatch", { agent_type: "reviewer", provider, prompt: "state three rules", wait: true });
    assert.equal(r.error, undefined, r.error);
    heard[provider] = r.reply.replace(/^heard 1: /, "");
  }
  for (const [provider, text] of Object.entries(heard)) {
    const at = (s) => text.indexOf(s);
    assert.ok(at("Push for the root root cause") >= 0 && at("Say what you verified") >= 0, `${provider} is missing a core rule`);
    assert.ok(at("Push for the root root cause") < at("You are working from the template"), `${provider}: opinion must come before the template`);
    assert.ok(at("You are working from the template") < at("state three rules"), `${provider}: template must come before the task`);
  }
  assert.equal(heard.fb, heard.fa, "provider fb got different text from fa");
  assert.equal(heard.fc, heard.fa, "provider fc got different text from fa");
});

test("M0-09 a situational opinion reaches an agent only when its template carries the tag", needsM0, async (t) => {
  const dir = tempDir(t);
  const db = path.join(dir, "sessions.db");
  const store = await openStore(t, db);
  store.putOpinion({ rule_id: "core-1", tier: "core", text: "Always say what you did not check." }, example);
  store.putOpinion({ rule_id: "sec-1", tier: "situational", tag: "security", text: "Treat any token in a log as already leaked." }, example);
  store.putTemplate(reviewer({ name: "plain", tags: ["pr"] }), example);
  store.putTemplate(reviewer({ name: "sec", tags: ["pr", "security"] }), example);
  store.closeNow();

  const hub = await startHubWith(t, { [SWITCH]: "on", [DB_ENV]: db });
  const plain = await hub.call("agent_dispatch", { agent_type: "plain", prompt: "go", wait: true });
  const sec = await hub.call("agent_dispatch", { agent_type: "sec", prompt: "go", wait: true });
  assert.match(plain.reply, /did not check/, "the core tier reaches everyone");
  assert.doesNotMatch(plain.reply, /already leaked/, "the security rule stays out of an untagged template");
  assert.match(sec.reply, /already leaked/, "the tagged template gets it");
});

test("M0-10 export writes readable files from the rows and never reads them back", needsM0, async (t) => {
  const dir = tempDir(t);
  const db = path.join(dir, "sessions.db");
  const store = await openStore(t, db);
  store.putTemplate(reviewer(), example);
  store.closeNow();
  const { run } = await import("../dist/cli.js");
  run(["export", "--db", db], () => undefined);

  const file = path.join(dir, "export", "templates", "reviewer.md");
  assert.match(fs.readFileSync(file, "utf8"), /Name the root cause/);
  fs.appendFileSync(file, "\n3. A rule typed into the export.\n");

  const hub = await startHubWith(t, { [SWITCH]: "on", [DB_ENV]: db });
  const r = await hub.call("agent_dispatch", { agent_type: "reviewer", prompt: "go", wait: true });
  assert.doesNotMatch(r.reply, /typed into the export/, "an agent never sees an edit made to the export");
  const shown = await hub.call("agent_admin", { action: "show", table: "templates", key: "reviewer" });
  assert.doesNotMatch(JSON.stringify(shown), /typed into the export/, "the row is unchanged");
  await hub.close();

  run(["export", "--db", db], () => undefined);
  assert.doesNotMatch(fs.readFileSync(file, "utf8"), /typed into the export/, "the next export overwrote the edit");
});

test("M0-11 a hand edit is undone by putting the old text back: a new version, nothing edited in place", needsM0, async (t) => {
  const dir = tempDir(t);
  const db = path.join(dir, "sessions.db");
  const store = await openStore(t, db);
  store.putTemplate(reviewer(), { actor: "example", reason: "first draft" });
  store.putTemplate(reviewer({ method: [...reviewer().method, "A rule example later dislikes."] }), { actor: "example", reason: "try a rule" });
  store.putTemplate(reviewer(), { actor: "example", reason: "undo" });
  store.closeNow();

  const hub = await startHubWith(t, { [SWITCH]: "on", [DB_ENV]: db });
  const now = await hub.call("agent_admin", { action: "show", table: "templates", key: "reviewer" });
  assert.equal(now.row.version, 3, "the undo is version 3, not an overwrite of version 2");
  assert.doesNotMatch(now.row.method.join("\n"), /later dislikes/);
  const history = await hub.call("agent_admin", { action: "history", table: "templates", key: "reviewer" });
  assert.deepEqual(history.changes.map((c) => c.reason), ["undo", "try a rule", "first draft"]);
  const version2 = history.changes[0].prior;
  assert.match(version2.method.join("\n"), /later dislikes/, "version 2 is still readable from the history");
});

test("M0-12 a hub pointed at its own database keeps every row and file out of the live folder", needsM0, async (t) => {
  const dir = tempDir(t);
  const db = path.join(dir, "next", "sessions.db");
  fs.mkdirSync(path.dirname(db), { recursive: true });
  const store = await openStore(t, db);
  store.putTemplate(reviewer(), example);
  store.closeNow();
  const { run } = await import("../dist/cli.js");

  const hub = await startHubWith(t, { [SWITCH]: "on", [DB_ENV]: db });
  await hub.call("agent_types", {});
  run(["export", "--db", db], () => undefined);

  assert.ok(fs.existsSync(path.join(path.dirname(db), "agents", "reviewer.md")), "definition file next to the database");
  assert.ok(fs.existsSync(path.join(path.dirname(db), "export", "templates", "reviewer.md")), "export next to the database");
  for (const leaked of ["agents", "export", "sessions.db"]) {
    assert.equal(fs.existsSync(path.join(hub.home, ".agent-hub", leaked)), false, `${leaked} leaked into the hub's own home`);
  }
});

test("M0-13 the template size limit starts at 8 KB with a 12 KB ceiling", { todo: "PR #27 starts template_bytes at 12288, which is the ceiling; the design says the live cap starts at 8 KB" }, async (t) => {
  if (!HAS_M0) assert.fail("needs the M0 rows (PR #27)");
  const store = await openStore(t, path.join(tempDir(t), "sessions.db"));
  const limit = store.listLimits().find((l) => l.name === "template_bytes");
  assert.equal(limit.value, 8192, "a new install's live cap");
  assert.equal(limit.ceiling, 12288, "the ceiling example asked about");
});
