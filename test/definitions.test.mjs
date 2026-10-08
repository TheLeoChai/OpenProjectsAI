import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { findDefinition, loadDefinitions, parseDefinition } from "../dist/definitions.js";
import { startHub } from "./fixtures/hub-client.mjs";

function write(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-hub-defs-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const REVIEWER = `---
name: reviewer
description: "Reviews a diff: blunt, brief"
provider: fake2
model: model-x
effort: high
tools: read-only
# comments are fine
isolation: worktree
---
You are a skeptical staff engineer.
Point out what breaks.
`;

test("frontmatter parses into a definition, body as persona", () => {
  const def = parseDefinition(REVIEWER, "/x/reviewer.md", "hub");
  assert.deepEqual(def, {
    name: "reviewer",
    description: "Reviews a diff: blunt, brief",
    provider: "fake2",
    model: "model-x",
    effort: "high",
    tools: ["read", "search", "think", "fetch"],
    isolation: "worktree",
    persona: "You are a skeptical staff engineer.\nPoint out what breaks.",
    source: "/x/reviewer.md",
  });

  const lists = parseDefinition(
    "---\ntools:\n  - read\n  - edit\nchat_mode: false\ndescription: |\n  line one\n  line two\ncolor: red\n---\n",
    "/x/builder.md",
    "hub",
  );
  assert.equal(lists.name, "builder", "the file name is the default name");
  assert.deepEqual(lists.tools, ["read", "edit"]);
  assert.equal(lists.chat_mode, false);
  assert.equal(lists.description, "line one\nline two");
  assert.deepEqual(lists.ignored, ["color"]);
  assert.equal(lists.persona, undefined);
});

test("definitions saved with CRLF line endings parse the same as LF ones", (t) => {
  const crlf = (s) => s.replace(/\n/g, "\r\n");
  assert.deepEqual(
    parseDefinition(crlf(REVIEWER), "/x/reviewer.md", "hub"),
    parseDefinition(REVIEWER, "/x/reviewer.md", "hub"),
  );
  const blocks = "---\ntools:\n  - read\n  - edit\ndescription: |\n  line one\n  line two\n---\n";
  const def = parseDefinition(crlf(blocks), "/x/builder.md", "hub");
  assert.deepEqual(def.tools, ["read", "edit"]);
  assert.equal(def.description, "line one\nline two");

  // And from disk, through the same path agent_type takes, with a byte-order mark too.
  const dir = tempDir(t);
  write(path.join(dir, ".agent-hub", "agents", "reviewer.md"), "﻿" + crlf(REVIEWER));
  const { definitions, errors } = loadDefinitions(dir, path.join(dir, "no-user-dir"));
  assert.deepEqual(errors, []);
  assert.equal(definitions[0].description, "Reviews a diff: blunt, brief");
  assert.equal(definitions[0].persona, "You are a skeptical staff engineer.\nPoint out what breaks.");
});

test("Claude Code definitions map the fields the hub understands and note the rest", () => {
  const def = parseDefinition(
    "---\nname: code-reviewer\ndescription: Reviews code\ntools: Read, Grep, Glob, Bash, mcp__x__y\nmodel: sonnet\ncolor: blue\n---\nReview carefully.",
    "/p/.claude/agents/code-reviewer.md",
    "claude",
  );
  assert.equal(def.name, "code-reviewer");
  assert.deepEqual(def.tools, ["read", "search", "execute", "other"]);
  assert.equal(def.model, undefined, "Claude Code model aliases are not hub model ids");
  assert.deepEqual(def.ignored, ["model", "color"]);
  assert.equal(def.persona, "Review carefully.");
});

test("malformed frontmatter is an error naming the file", () => {
  assert.throws(() => parseDefinition("no frontmatter", "/x/a.md", "hub"), /\/x\/a\.md: no frontmatter/);
  assert.throws(() => parseDefinition("---\nname reviewer\n---\n", "/x/b.md", "hub"), /\/x\/b\.md: frontmatter line 2: expected "key: value"/);
  assert.throws(() => parseDefinition("---\nchat_mode: maybe\n---\n", "/x/c.md", "hub"), /\/x\/c\.md: "chat_mode" must be true or false/);
  assert.throws(() => parseDefinition("---\ntools: [read, bash]\n---\n", "/x/d.md", "hub"), /\/x\/d\.md: unknown tool kind\(s\): bash/);
  assert.throws(() => parseDefinition('---\nname: "open\n---\n', "/x/e.md", "hub"), /\/x\/e\.md: .*quoted/);
  assert.throws(() => parseDefinition("---\npermission_mode: yolo\n---\n", "/x/f.md", "hub"), /permission_mode/);
});

test("project definitions win over user ones; bad files are reported, not thrown", (t) => {
  const dir = tempDir(t);
  const project = path.join(dir, "project");
  const user = path.join(dir, "home", ".agent-hub", "agents");
  write(path.join(user, "reviewer.md"), "---\ndescription: user-level\n---\nuser persona");
  write(path.join(user, "solo.md"), "---\ndescription: only in home\n---\n");
  write(path.join(project, ".agent-hub", "agents", "reviewer.md"), "---\ndescription: project-level\n---\nproject persona");
  write(path.join(project, ".agent-hub", "agents", "broken.md"), "---\nname: [oops\n---\n");
  write(path.join(project, ".claude", "agents", "claude-only.md"), "---\nname: claude-only\ndescription: from claude\n---\n");
  write(path.join(project, ".claude", "agents", "solo.md"), "---\ndescription: shadowed by home\n---\n");

  const { definitions, errors } = loadDefinitions(project, user);
  const byName = Object.fromEntries(definitions.map((d) => [d.name, d]));
  assert.deepEqual(Object.keys(byName).sort(), ["claude-only", "reviewer", "solo"]);
  assert.equal(byName.reviewer.description, "project-level");
  assert.equal(byName.solo.description, "only in home");
  assert.equal(errors.length, 1);
  assert.match(errors[0].file, /broken\.md$/);

  assert.equal(findDefinition("reviewer", project, user).persona, "project persona");
  assert.throws(() => findDefinition("nope", project, user), /unknown agent_type "nope". Available: reviewer, solo, claude-only/);
  assert.throws(() => findDefinition("broken", project, user), /agent_type "broken": .*broken\.md: frontmatter: "name" opens a \[list\]/);
});

test("agent_dispatch(agent_type) applies the preset, and explicit parameters override it", async (t) => {
  const hub = await startHub(t, { providers: { fake: {}, fake2: {} } });
  write(path.join(hub.home, ".agent-hub", "agents", "reviewer.md"), REVIEWER.replace("isolation: worktree\n", ""));

  const listed = await hub.call("agent_types", {});
  assert.deepEqual(listed.definitions.map((d) => [d.name, d.description]), [["reviewer", "Reviews a diff: blunt, brief"]]);
  assert.equal(listed.search_path.length, 2, "cwd is HOME here, so the two .agent-hub dirs are one");
  for (const dir of listed.search_path) {
    // Fails on Windows when only HOME is isolated: os.homedir() there reads USERPROFILE.
    const rel = path.relative(hub.home, dir);
    assert.ok(!rel.startsWith("..") && !path.isAbsolute(rel), `${dir} is outside the test's home`);
  }

  const r = await hub.call("agent_dispatch", { agent_type: "reviewer", prompt: "look", wait: true });
  assert.equal(r.provider, "fake2");
  assert.equal(r.model, "model-x");
  assert.deepEqual(r.tools, ["read", "search", "think", "fetch"]);
  assert.match(r.reply, /^heard 1: Your role in this conversation: You are a skeptical staff engineer\./);
  assert.equal(r.agent_type.name, "reviewer");
  assert.ok(hub.providerCalls("fake2").some((c) => c.method === "session/set_model" && c.modelId === "model-x"));
  const events = (await hub.call("agent_transcript", { agent_id: r.agent_id, mode: "full" })).events;
  assert.ok(events.some((e) => e.kind === "config_skipped" && /^effort/.test(e.text)), "effort was passed on");

  const o = await hub.call("agent_dispatch", {
    agent_type: "reviewer", prompt: "look", provider: "fake", model: "model-y", persona: "a cheerleader", tools: "all", wait: true,
  });
  assert.equal(o.provider, "fake");
  assert.equal(o.model, "model-y");
  assert.equal(o.tools.length, 9);
  assert.match(o.reply, /Your role in this conversation: a cheerleader/);

  const unknown = await hub.call("agent_dispatch", { agent_type: "nobody", prompt: "x" });
  assert.match(unknown.error, /unknown agent_type "nobody". Available: reviewer/);

  // agent_ask picks a preset on creation only.
  const a = await hub.call("agent_ask", { agent: "rev", agent_type: "reviewer", message: "hi" });
  assert.equal(a.created, true);
  assert.equal(a.agent_type.name, "reviewer");
  assert.match(a.reply, /You are a skeptical staff engineer/);
  const b = await hub.call("agent_ask", { agent: "rev", agent_type: "nobody", message: "again" });
  assert.equal(b.error, undefined, "agent_type is ignored once the agent exists");
});

test("a malformed definition fails the dispatch with the file named, and the server lives on", async (t) => {
  const hub = await startHub(t);
  write(path.join(hub.home, ".agent-hub", "agents", "bad.md"), "---\nname: bad\nchat_mode: perhaps\n---\n");
  const r = await hub.call("agent_dispatch", { agent_type: "bad", prompt: "x" });
  assert.match(r.error, /bad\.md: "chat_mode" must be true or false/);
  const listed = await hub.call("agent_types", {});
  assert.equal(listed.errors.length, 1);
  assert.ok((await hub.call("agent_status", {})).agents, "still serving");
});
