// Release 2, U5: the memory block reaches a hub-started agent when it is created and when it is resumed, never mid-session,
// and with the layer off the prefix is the old one byte for byte and nothing is written. Fake provider; sandbox state only.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { memoryDelivery } from "../dist/memory/delivery.js";
import { memoryDir } from "../dist/memory/dir.js";
import { renderMemoryBlock } from "../dist/memory/render.js";
import { applyUpdate, readDoc } from "../dist/memory/store.js";
import { loadProjectContext } from "../dist/project-context.js";
import { removeDir, startHub } from "./fixtures/hub-client.mjs";

function project(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "mem-deliver-")));
  t.after(() => removeDir(root));
  fs.writeFileSync(path.join(root, "AGENTS.md"), "Project rule: say Zebra.\n");
  return root;
}
const NOTES = [
  { id: "n1", text: "Deploys run from the release branch.", source: "user", turn: 0, tier: "high" },
  { id: "n2", text: "The flaky test is the daemon one.", source: "agent", turn: 3 },
];
async function seed(cwd, stateDir) {
  const dir = memoryDir(cwd, stateDir);
  const r = await applyUpdate(dir, { add: NOTES, drop: [] }, 0);
  assert.equal(r.ok, true);
  return dir;
}
const ON = { advancedTools: true, memory: true };
const OFF = { advancedTools: true };

test("memoryDelivery: layer off reads and writes nothing; empty store gives nothing; a store gives the rendered block", async (t) => {
  const root = project(t);
  const state = path.join(root, "state");
  assert.equal(memoryDelivery(root, state, false), null);
  assert.equal(fs.existsSync(state), false, "layer off touches no file");
  assert.equal(memoryDelivery(root, state, true), null, "no notes, no block");
  assert.equal(fs.existsSync(state), false, "layer on only reads");
  const dir = await seed(root, state);
  const d = memoryDelivery(root, state, true);
  assert.equal(d.block, renderMemoryBlock(readDoc(dir)));
  assert.equal(d.injected_bytes, Buffer.byteLength(d.block));
  assert.equal(d.version, 1);
  assert.equal(memoryDelivery(root, state, false), null, "off wins over a store that exists");
});

test("create: the prefix is the project context, then the memory block, then the prompt; agent_status shows the bytes", async (t) => {
  const root = project(t);
  const hub = await startHub(t, { setup: ON });
  const state = path.join(hub.dir, "runs");
  const dir = await seed(root, state);
  const block = renderMemoryBlock(readDoc(dir));
  const project_ctx = loadProjectContext(root).prefix;

  const d = await hub.call("agent_dispatch", { name: "w", prompt: "PROMPT-ONE", cwd: root, wait: true });
  assert.equal(hub.prompts()[0].text, project_ctx + block + "PROMPT-ONE");
  assert.equal(d.memory.injected_bytes, Buffer.byteLength(block));
  const st = await hub.call("agent_status", { agent_id: "w" });
  assert.deepEqual(st.memory, { injected_bytes: Buffer.byteLength(block), version: 1, at: "create" });

  // Never mid-session: a note written now does not reach the live agent, and the next message is plain.
  await applyUpdate(dir, { add: [{ id: "late", text: "written mid-session", source: "agent", turn: 9 }], drop: [] }, 1);
  await hub.call("agent_send", { agent_id: "w", message: "SECOND", wait: true });
  assert.equal(hub.prompts()[1].text, "SECOND");

  // agent_ask creates with the same prefix, for a new name.
  const a = await hub.call("agent_ask", { agent: "asker", message: "Q1", cwd: root });
  assert.ok(a.memory.injected_bytes > 0);
  assert.ok(hub.prompts().some((p) => p.text.startsWith(project_ctx + "## Project memory") && p.text.endsWith("Q1")));
  // project_context:false skips the project text only; memory still follows the project it belongs to.
  for (const n of ["w", "asker"]) await hub.call("agent_stop", { agent_id: n });
});

test("layer off: the prefix is the old one byte for byte, a store that exists is not read, and no file is written", async (t) => {
  const root = project(t);
  const hub = await startHub(t, { setup: OFF });
  const state = path.join(hub.dir, "runs");
  await seed(root, state);
  const before = fs.readdirSync(path.join(state, "projects", fs.readdirSync(path.join(state, "projects"))[0], "memory")).sort();
  const d = await hub.call("agent_dispatch", { name: "w", prompt: "PROMPT-ONE", cwd: root, wait: true });
  assert.equal(hub.prompts()[0].text, loadProjectContext(root).prefix + "PROMPT-ONE");
  assert.equal(d.memory, undefined);
  assert.equal((await hub.call("agent_status", { agent_id: "w" })).memory, undefined);
  const after = fs.readdirSync(path.join(state, "projects", fs.readdirSync(path.join(state, "projects"))[0], "memory")).sort();
  assert.deepEqual(after, before, "the store was not touched");
  const none = project(t);
  await hub.call("agent_dispatch", { name: "w2", prompt: "PLAIN", cwd: none, wait: true });
  assert.equal(hub.prompts()[1].text, loadProjectContext(none).prefix + "PLAIN");
  assert.equal(fs.readdirSync(path.join(state, "projects")).length, 1, "no directory made for the second project");
  for (const n of ["w", "w2"]) await hub.call("agent_stop", { agent_id: n });
});

test("layer on with no notes: the prefix is the old one", async (t) => {
  const root = project(t);
  const hub = await startHub(t, { setup: ON });
  const d = await hub.call("agent_dispatch", { name: "w", prompt: "PROMPT-ONE", cwd: root, wait: true });
  assert.equal(hub.prompts()[0].text, loadProjectContext(root).prefix + "PROMPT-ONE");
  assert.equal(d.memory, undefined);
  // The turn log (U6) now writes beside the notes at turn end, so the check is that delivery wrote no notes.
  const projects = path.join(hub.dir, "runs", "projects");
  const notes = fs.existsSync(projects) ? fs.readdirSync(projects).flatMap((p) => fs.readdirSync(path.join(projects, p, "memory"))) : [];
  assert.ok(!notes.some((n) => n.endsWith(".md")), "reading wrote no notes");
  await hub.call("agent_stop", { agent_id: "w" });
});

test("resume: the first message after a hub restart carries the block, the next one does not, and the block is the one create gave", async (t) => {
  const root = project(t);
  const first = await startHub(t, { setup: ON });
  const state = path.join(first.dir, "runs");
  const dir = await seed(root, state);
  const block = renderMemoryBlock(readDoc(dir));
  await first.call("agent_ask", { agent: "w", message: "Q1", cwd: root });
  const createText = first.prompts()[0].text;
  assert.ok(createText.includes(block), "create carried the block");
  await first.close();

  const second = await startHub(t, { dir: first.dir, setup: ON });
  // Memory moved on while the agent was away: resume delivers what is on disk now.
  await applyUpdate(dir, { add: [{ id: "n3", text: "A note written while the agent was away.", source: "agent", turn: 4 }], drop: [] }, 1);
  const fresh = renderMemoryBlock(readDoc(dir));
  const r = await second.call("agent_ask", { agent: "w", message: "Q2" });
  assert.equal(r.created, false, "resumed, not recreated");
  const resumed = second.prompts().at(-1).text;
  assert.equal(resumed, fresh + "Q2");
  assert.notEqual(fresh, block);
  const st = await second.call("agent_status", { agent_id: "w" });
  assert.deepEqual(st.memory, { injected_bytes: Buffer.byteLength(fresh), version: 2, at: "resume" });
  await second.call("agent_ask", { agent: "w", message: "Q3" });
  assert.equal(second.prompts().at(-1).text, "Q3", "only the first turn after the resume carries it");
  await second.call("agent_stop", { agent_id: "w" });
});

test("resume with the store unchanged gives the same memory bytes as create did", async (t) => {
  const root = project(t);
  const first = await startHub(t, { setup: ON });
  const dir = await seed(root, path.join(first.dir, "runs"));
  const block = renderMemoryBlock(readDoc(dir));
  await first.call("agent_dispatch", { name: "w", prompt: "P1", cwd: root, wait: true });
  assert.equal(first.prompts()[0].text, loadProjectContext(root).prefix + block + "P1");
  await first.close();
  const second = await startHub(t, { dir: first.dir, setup: ON });
  const resumed = await second.call("agent_resume", { agent: "w" });
  assert.ok(resumed.agent_id, JSON.stringify(resumed));
  assert.equal(second.prompts().length, 1, "agent_resume itself sends no prompt");
  await second.call("agent_send", { agent_id: "w", message: "P2", wait: true });
  assert.equal(second.prompts().at(-1).text, block + "P2");
  const st = await second.call("agent_status", { agent_id: "w" });
  assert.equal(st.memory.at, "resume");
  await second.call("agent_stop", { agent_id: "w" });
});

test("resume with the layer off sends the message as it is", async (t) => {
  const root = project(t);
  const first = await startHub(t, { setup: OFF });
  await seed(root, path.join(first.dir, "runs"));
  await first.call("agent_ask", { agent: "w", message: "Q1", cwd: root });
  await first.close();
  const second = await startHub(t, { dir: first.dir, setup: OFF });
  await second.call("agent_ask", { agent: "w", message: "Q2" });
  assert.equal(second.prompts().at(-1).text, "Q2");
  assert.equal((await second.call("agent_status", { agent_id: "w" })).memory, undefined);
  await second.call("agent_stop", { agent_id: "w" });
});
