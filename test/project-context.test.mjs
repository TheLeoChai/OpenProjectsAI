// The project context convention: instructions plus a knowledge folder reach every provider's first prompt.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { PROJECT_CONTEXT_LIMITS, findProjectRoot, loadProjectContext } from "../dist/project-context.js";
import { removeDir, startHub } from "./fixtures/hub-client.mjs";

const tmp = (t) => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "projctx-")));
  t.after(() => removeDir(dir));
  return dir;
};
const write = (file, text) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
};

test("a project is found from a subfolder; .agent-hub/project.md wins over AGENTS.md; a git root ends the search", (t) => {
  const root = tmp(t);
  write(path.join(root, "AGENTS.md"), "plain");
  write(path.join(root, "src", "deep", "x.txt"), "");
  assert.deepEqual(findProjectRoot(path.join(root, "src", "deep")), { root, file: "AGENTS.md" });
  write(path.join(root, ".agent-hub", "project.md"), "named");
  assert.equal(findProjectRoot(root).file, ".agent-hub/project.md");
  const nested = path.join(root, "other");
  write(path.join(nested, "a.txt"), "");
  fs.mkdirSync(path.join(nested, ".git"));
  assert.equal(findProjectRoot(nested), null, "the nested repo is not part of the outer project");
  const bare = tmp(t);
  assert.equal(findProjectRoot(bare), null);
});

test("small knowledge is inlined, sorted, with an index; the text is identical on every load", (t) => {
  const root = tmp(t);
  write(path.join(root, "AGENTS.md"), "Always say PINEAPPLE first.\n");
  write(path.join(root, "knowledge", "b.md"), "bravo fact: the vault code is 4471\n");
  write(path.join(root, "knowledge", "a", "z.md"), "alpha\n");
  const one = loadProjectContext(root);
  const two = loadProjectContext(root);
  assert.equal(one.prefix, two.prefix, "deterministic, so the prompt cache stays valid");
  assert.match(one.prefix, /Always say PINEAPPLE first/);
  assert.ok(one.prefix.indexOf("- a/z.md") < one.prefix.indexOf("- b.md"), "index is sorted");
  assert.match(one.prefix, /vault code is 4471/);
  assert.equal(one.knowledge.inlined, true);
  assert.equal(one.knowledge.files, 2);
  write(path.join(root, ".agent-hub", "knowledge", "only.md"), "x");
  assert.equal(loadProjectContext(root).knowledge.dir, path.join(root, ".agent-hub", "knowledge"), ".agent-hub/knowledge wins");
});

test("over the cap only the index goes, and the agent is told to read the files; huge instructions are cut", (t) => {
  const root = tmp(t);
  write(path.join(root, "AGENTS.md"), "x".repeat(PROJECT_CONTEXT_LIMITS.instructions + 500));
  write(path.join(root, "knowledge", "big.md"), "SECRETFACT ".repeat(2000));
  const p = loadProjectContext(root);
  assert.equal(p.knowledge.inlined, false);
  assert.doesNotMatch(p.prefix, /SECRETFACT/);
  assert.match(p.prefix, /- big\.md \(22000 bytes\)/);
  assert.match(p.prefix, /too large to include/);
  assert.equal(p.instructions.sent, PROJECT_CONTEXT_LIMITS.instructions);
  assert.match(p.prefix, /truncated: first 16384 of 16884 bytes/);
});

test("the hub puts project context before the first prompt on dispatch and ask, and reports it in agent_status", async (t) => {
  const root = tmp(t);
  write(path.join(root, "AGENTS.md"), "Project rule: call the owner Zebra.\n");
  write(path.join(root, "knowledge", "facts.md"), "The launch date is 14 March.\n");
  const sub = path.join(root, "pkg");
  fs.mkdirSync(sub);
  const hub = await startHub(t);

  const d = await hub.call("agent_dispatch", { name: "w", prompt: "PROMPT-ONE", cwd: sub, wait: true });
  assert.equal(d.project_context.root, root);
  assert.equal(d.project_context.knowledge.inlined, true);
  const first = hub.prompts()[0].text;
  assert.ok(first.startsWith("## Project context"), "before everything else");
  assert.match(first, /call the owner Zebra/);
  assert.match(first, /launch date is 14 March/);
  assert.ok(first.endsWith("PROMPT-ONE"));
  const st = await hub.call("agent_status", { agent_id: "w" });
  assert.equal(st.project_context.instructions.file, "AGENTS.md");

  // Same text for a second agent: byte-identical prefix.
  await hub.call("agent_dispatch", { name: "w2", prompt: "PROMPT-ONE", cwd: sub, wait: true });
  assert.equal(hub.prompts()[1].text, first);

  // Opt out, and no project: nothing is added.
  await hub.call("agent_dispatch", { name: "w3", prompt: "PLAIN", cwd: sub, project_context: false, wait: true });
  assert.equal(hub.prompts()[2].text, "PLAIN");
  const none = tmp(t);
  const n = await hub.call("agent_dispatch", { name: "w4", prompt: "PLAIN", cwd: none, wait: true });
  assert.equal(n.project_context, undefined);

  // agent_ask applies it when it creates the agent, not on the second round.
  const a = await hub.call("agent_ask", { agent: "asker", message: "Q1", cwd: sub });
  assert.equal(a.project_context.root, root);
  const prompts = hub.prompts().map((p) => p.text);
  assert.ok(prompts.some((p) => p.startsWith("## Project context") && p.endsWith("Q1")));
  await hub.call("agent_ask", { agent: "asker", message: "Q2" });
  assert.ok(hub.prompts().map((p) => p.text).includes("Q2"), "the follow-up carries no project block");
  for (const n of ["w", "w2", "w3", "w4", "asker"]) await hub.call("agent_stop", { agent_id: n });
});

test("Codex loads AGENTS.md itself, so the hub does not send it a second time but keeps the knowledge index", (t) => {
  const root = tmp(t);
  write(path.join(root, "AGENTS.md"), "Always say PINEAPPLE first.\n");
  write(path.join(root, "knowledge", "a.md"), "alpha fact\n");
  const codex = loadProjectContext(root, { codexLoadsAgentsMd: true });
  assert.doesNotMatch(codex.prefix, /PINEAPPLE/);
  assert.match(codex.prefix, /alpha fact/);
  assert.match(loadProjectContext(root).prefix, /PINEAPPLE/, "other providers still get it");
  write(path.join(root, ".agent-hub", "project.md"), "Say KIWI.\n");
  assert.match(loadProjectContext(root, { codexLoadsAgentsMd: true }).prefix, /KIWI/, "project.md is not a file Codex loads");
});
