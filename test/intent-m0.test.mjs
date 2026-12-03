// Intent tests for milestone M0 (rows, templates, opinions, limits, export, agent_admin) of the
// long-memory design, docs/design/long-memory-agents.md. The plain-words version of every
// scenario, with where it came from in example's own words, is docs/testing/intent-tests.md; the ids
// below (M0-01 ...) are the ones used there.
//
// Two kinds of test live here:
//   * Guards that pass today (M0-01, M0-02): with the feature switch off, the hub behaves as it
//     did before the feature existed. They must stay green for the life of the feature.
//   * `todo` tests: the M0 builder's PR turns each one green by deleting `todo`. node:test still
//     runs a todo body and reports it, but a failing todo does not fail `npm test`.
//
// CONTRACT ASSUMPTIONS. The design names `agent_admin` with the actions history, diff, show,
// export and limits, and the env var below is the switch the staging plan asks for. It does not
// say how a hand edit is made, so these tests assume `agent_admin({ action: "put", kind, name,
// ... })` and `action: "restore"`. If the builder picks other names, change the helpers in the
// section marked CONTRACT and nothing else: the assertions are about behaviour, not field names.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { SessionDb } from "../dist/session-db.js";
import { startHub } from "./fixtures/hub-client.mjs";

/** The master switch. Unset means off. Not in src/config.ts yet: M0 adds it. */
const SWITCH = "AGENT_HUB_LONG_MEMORY";

/** Tables and folders the feature adds. With the switch off none of them may appear. */
const NEW_TABLES = [
  "projects", "templates", "opinions", "limits", "agents", "agent_memory", "agent_sessions", "turns",
  "routing_decisions", "dream_runs", "changes", "remote_callers",
];
const NEW_FOLDERS = ["agents", "export", "dreams", "shadow"];

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-hub-intent-m0-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  return dir;
}

/**
 * Start a hub with the switch set to `mode` (undefined leaves it unset). The hub child copies
 * the environment when it is spawned, so the value is put back as soon as the hub is up and
 * one test cannot leak a setting into the next.
 */
async function startHubWithSwitch(t, mode, options, extraEnv = {}) {
  const saved = new Map();
  const set = (key, value) => {
    if (!saved.has(key)) saved.set(key, process.env[key]);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  };
  set(SWITCH, mode);
  for (const [key, value] of Object.entries(extraEnv)) set(key, value);
  try {
    return await startHub(t, options);
  } finally {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

/** Call a tool, turning "no such tool" (thrown by the client) into the same shape as an error. */
async function tryCall(hub, name, args) {
  try {
    return await hub.call(name, args);
  } catch (e) {
    return { error: String(e?.message ?? e) };
  }
}

// ---- CONTRACT: how the tests talk to the M0 builder's tool ---------------------------------

const admin = (hub, args) => hub.call("agent_admin", args);
const putTemplate = (hub, name, body, extra = {}) =>
  admin(hub, { action: "put", kind: "template", name, body, reason: "intent test", ...extra });
const putOpinion = (hub, rule_id, text, tier = "core") =>
  admin(hub, { action: "put", kind: "opinion", name: rule_id, body: text, tier, reason: "intent test" });
const everything = (value) => JSON.stringify(value);

const REVIEWER_V1 = [
  "Role: you review a diff and say plainly what breaks.",
  "Method:",
  "1. Read the whole diff before commenting.",
  "2. Name the root cause, not the symptom.",
].join("\n");

// ---- M0-01 and M0-02: guards that pass today ----------------------------------------------

test("M0-01 switch off: the database gains none of the new tables", (t) => {
  const dir = tempDir(t);
  const dbPath = path.join(dir, "sessions.db");
  for (const mode of [undefined, "off", "banana"]) {
    const before = process.env[SWITCH];
    if (mode === undefined) delete process.env[SWITCH];
    else process.env[SWITCH] = mode;
    try {
      new SessionDb(dbPath).close();
    } finally {
      if (before === undefined) delete process.env[SWITCH];
      else process.env[SWITCH] = before;
    }
    const db = new DatabaseSync(dbPath);
    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((r) => r.name);
    db.close();
    const leaked = tables.filter((n) => NEW_TABLES.includes(n) || n.endsWith("_history"));
    assert.deepEqual(leaked, [], `switch ${mode === undefined ? "unset" : `"${mode}"`} created ${leaked.join(", ")}`);
  }
});

test("M0-02 switch off: a normal hub works, writes none of the new folders, and agent_admin does nothing", async (t) => {
  for (const mode of [undefined, "off", "banana"]) {
    const hub = await startHubWithSwitch(t, mode);
    // The old behaviour is intact: an ordinary ask is answered.
    const r = await hub.call("agent_ask", { agent: "a", message: "hello" });
    assert.match(r.reply, /^heard 1: /);

    // agent_admin is either not offered at all or says the feature is off and changes nothing.
    const put = await tryCall(hub, "agent_admin", { action: "put", kind: "template", name: "reviewer", body: REVIEWER_V1 });
    assert.ok(put.error || /off/i.test(everything(put)), `agent_admin must refuse while off, got ${everything(put)}`);
    assert.doesNotMatch(everything(put), /"version"\s*:\s*1/, "no template may be created while off");

    const home = path.join(hub.home, ".agent-hub");
    for (const folder of NEW_FOLDERS) {
      assert.equal(fs.existsSync(path.join(home, folder)), false, `${folder}/ appeared with the switch ${mode ?? "unset"}`);
    }
    await hub.close();
  }
});

// ---- M0-03 onward: the M0 builder turns these green ----------------------------------------

test("M0-03 a template is a stored row with a version and a first history entry", { todo: "M0 builds templates" }, async (t) => {
  const hub = await startHubWithSwitch(t, "on");
  const put = await putTemplate(hub, "reviewer", REVIEWER_V1);
  assert.equal(put.error, undefined, put.error);

  const shown = await admin(hub, { action: "show", kind: "template", name: "reviewer" });
  assert.match(everything(shown), /Name the root cause/);
  assert.match(everything(shown), /"version"\s*:\s*1/);

  const history = await admin(hub, { action: "history", kind: "template", name: "reviewer" });
  assert.equal(history.error, undefined, history.error);
  assert.match(everything(history), /intent test/, "the history row carries the reason");
});

test("M0-04 a hand edit shows in diff with who, when and why, and the old text is kept", { todo: "M0 builds history and diff" }, async (t) => {
  const hub = await startHubWithSwitch(t, "on");
  await putTemplate(hub, "reviewer", REVIEWER_V1);
  await putTemplate(hub, "reviewer", `${REVIEWER_V1}\n3. Say what you did not check.`, { reason: "example added a rule" });

  const diff = await admin(hub, { action: "diff", kind: "template", name: "reviewer", from: 1, to: 2 });
  assert.equal(diff.error, undefined, diff.error);
  assert.match(everything(diff), /Say what you did not check/, "the added line is in the diff");
  assert.match(everything(diff), /example added a rule/, "the reason is in the diff");

  const old = await admin(hub, { action: "show", kind: "template", name: "reviewer", version: 1 });
  assert.doesNotMatch(everything(old), /did not check/, "version 1 is still exactly what it was");
});

test("M0-05 a template over the body limit is refused and the limit is named", { todo: "M0 builds the ceiling" }, async (t) => {
  const hub = await startHubWithSwitch(t, "on");
  const tooBig = `${REVIEWER_V1}\n${"3. A rule that goes on. ".repeat(900)}`; // about 20 KB, over the 12 KB ceiling
  const refused = await putTemplate(hub, "bloated", tooBig);
  assert.ok(refused.error, "an oversized template must be refused");
  assert.match(refused.error, /template[_ ]body/i, "the message names the limit");
  assert.match(refused.error, /12\s?KB|12288|8\s?KB|8192/i, "the message gives the number");

  const shown = await tryCall(hub, "agent_admin", { action: "show", kind: "template", name: "bloated" });
  assert.ok(shown.error, "nothing was stored");
});

test("M0-06 a limit cannot be written below its floor or above its ceiling", { todo: "M0 builds limits with floor and ceiling" }, async (t) => {
  const hub = await startHubWithSwitch(t, "on");
  const before = await admin(hub, { action: "limits" });
  assert.match(everything(before), /template_body/, "the starting limits are listed");

  const above = await admin(hub, { action: "put", kind: "limit", name: "template_body", body: "13000", reason: "intent test" });
  assert.ok(above.error, "12 KB is the ceiling, 13000 bytes must be refused");
  const below = await admin(hub, { action: "put", kind: "limit", name: "template_body", body: "1000", reason: "intent test" });
  assert.ok(below.error, "4 KB is the floor, 1000 bytes must be refused");

  const after = await admin(hub, { action: "limits" });
  assert.equal(everything(after), everything(before), "refused writes change nothing");
});

test("M0-07 a template row is rendered as a definition file, which agent_types and agent_type use", { todo: "M0 renders definition files" }, async (t) => {
  const hub = await startHubWithSwitch(t, "on");
  await putTemplate(hub, "reviewer", REVIEWER_V1, { tags: ["reviewer"] });

  const file = path.join(hub.home, ".agent-hub", "agents", "reviewer.md");
  assert.ok(fs.existsSync(file), "the definition file is written from the row");
  assert.match(fs.readFileSync(file, "utf8"), /generated/i, "the file says it is generated");

  const types = await hub.call("agent_types", { cwd: hub.dir });
  assert.match(everything(types), /reviewer/);

  const r = await hub.call("agent_dispatch", { agent_type: "reviewer", cwd: hub.dir, prompt: "review this", wait: true });
  assert.match(r.reply, /Name the root cause/, "the agent was started from the template text");
});

test("M0-08 every provider receives the same opinion rules, in the same place", { todo: "M0 builds opinions and the renderer" }, async (t) => {
  const hub = await startHubWithSwitch(t, "on", { providers: { fa: {}, fb: {}, fc: {} } });
  const rules = [
    ["core-root-cause", "Push for the root root cause and fix that, not the symptom."],
    ["core-evidence", "Say what you verified and what you did not."],
  ];
  for (const [id, text] of rules) await putOpinion(hub, id, text);
  await putTemplate(hub, "reviewer", REVIEWER_V1, { tags: ["reviewer"] });

  const seen = {};
  for (const provider of ["fa", "fb", "fc"]) {
    await hub.call("agent_dispatch", { provider, agent_type: "reviewer", cwd: hub.dir, prompt: "review this", wait: true });
    seen[provider] = hub.prompts(provider)[0];
    assert.ok(seen[provider], `${provider} received a prompt`);
  }
  const textOf = (p) => (typeof p === "string" ? p : everything(p));
  for (const provider of Object.keys(seen)) {
    const text = textOf(seen[provider]);
    for (const [, rule] of rules) assert.ok(text.includes(rule), `${provider} is missing: ${rule}`);
    // Order: opinion first, then the template, then the task.
    const at = (s) => text.indexOf(s);
    assert.ok(at(rules[0][1]) < at("Name the root cause"), `${provider}: opinion must come before the template`);
    assert.ok(at("Name the root cause") < at("review this"), `${provider}: template must come before the task`);
  }
});

test("M0-09 a situational opinion reaches an agent only when its template carries the tag", { todo: "M0 builds opinion tiers" }, async (t) => {
  const hub = await startHubWithSwitch(t, "on");
  await putOpinion(hub, "core-1", "Always say what you did not check.");
  await putOpinion(hub, "sec-1", "Treat any token in a log as already leaked.", "security");
  await putTemplate(hub, "plain", REVIEWER_V1, { tags: ["reviewer"] });
  await putTemplate(hub, "sec", REVIEWER_V1, { tags: ["reviewer", "security"] });

  const plain = await hub.call("agent_dispatch", { agent_type: "plain", cwd: hub.dir, prompt: "go", wait: true });
  const sec = await hub.call("agent_dispatch", { agent_type: "sec", cwd: hub.dir, prompt: "go", wait: true });
  assert.match(plain.reply, /did not check/, "the core tier reaches everyone");
  assert.doesNotMatch(plain.reply, /already leaked/, "the security rule stays out of an untagged template");
  assert.match(sec.reply, /already leaked/, "the tagged template gets it");
});

test("M0-10 export writes readable files from the rows and never reads them back", { todo: "M0 builds export" }, async (t) => {
  const hub = await startHubWithSwitch(t, "on");
  await putTemplate(hub, "reviewer", REVIEWER_V1);
  const exported = await admin(hub, { action: "export" });
  assert.equal(exported.error, undefined, exported.error);

  const dir = path.join(hub.home, ".agent-hub", "export");
  const files = fs.readdirSync(dir, { recursive: true }).map(String);
  const file = files.find((f) => /reviewer.*\.md$/.test(f));
  assert.ok(file, `an exported file for the template, saw: ${files.join(", ")}`);

  // Edit the export, export again: the row is unchanged and the edit is overwritten.
  fs.appendFileSync(path.join(dir, file), "\n3. A rule typed into the export.\n");
  await admin(hub, { action: "export" });
  const shown = await admin(hub, { action: "show", kind: "template", name: "reviewer" });
  assert.doesNotMatch(everything(shown), /typed into the export/);
  assert.doesNotMatch(fs.readFileSync(path.join(dir, file), "utf8"), /typed into the export/);
});

test("M0-11 restoring an old version adds a new history entry and edits nothing in place", { todo: "M0 builds restore from history" }, async (t) => {
  const hub = await startHubWithSwitch(t, "on");
  await putTemplate(hub, "reviewer", REVIEWER_V1);
  await putTemplate(hub, "reviewer", `${REVIEWER_V1}\n3. A rule example later dislikes.`);

  const restored = await admin(hub, { action: "restore", kind: "template", name: "reviewer", version: 1, reason: "undo" });
  assert.equal(restored.error, undefined, restored.error);

  const now = await admin(hub, { action: "show", kind: "template", name: "reviewer" });
  assert.doesNotMatch(everything(now), /later dislikes/, "the current text is version 1's text again");
  assert.match(everything(now), /"version"\s*:\s*3/, "the restore is version 3, not an overwrite of version 2");

  const bad = await admin(hub, { action: "show", kind: "template", name: "reviewer", version: 2 });
  assert.match(everything(bad), /later dislikes/, "version 2 is still readable");
});

test("M0-12 AGENT_HUB_HOME moves every long-memory file, so a test hub never writes the live folder", { todo: "M0 adds AGENT_HUB_HOME" }, async (t) => {
  const alt = path.join(tempDir(t), "hub-home");
  const hub = await startHubWithSwitch(t, "on", undefined, { AGENT_HUB_HOME: alt });
  await putTemplate(hub, "reviewer", REVIEWER_V1);
  await admin(hub, { action: "export" });

  assert.ok(fs.existsSync(path.join(alt, "agents", "reviewer.md")), "the definition file is under AGENT_HUB_HOME");
  assert.ok(fs.existsSync(path.join(alt, "export")), "the export is under AGENT_HUB_HOME");
  for (const folder of NEW_FOLDERS) {
    assert.equal(fs.existsSync(path.join(hub.home, ".agent-hub", folder)), false, `${folder}/ leaked into the real home`);
  }
});
