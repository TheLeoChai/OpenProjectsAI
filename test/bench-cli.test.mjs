import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { parseClaudeStream, parseCodexEvents, buildArgs, invoke, looksLikeLimit, UsageLimitError, profileSettings, writeProfileSettings } from "../bench/harness/cli.mjs";
import { buildFrozen, loadFrozen, hashText } from "../bench/harness/frozen.mjs";
import { ensureLme, stratifiedSubset, scoreLme, stratum, lmeSessions, generateFacts, scoreFact } from "../bench/suites/b/index.mjs";
import { scrub } from "../bench/harness/util.mjs";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// Shapes captured from real print-mode output (ids and paths replaced).
const CLAUDE = [
  { type: "system", subtype: "init", session_id: "s-1", model: "claude-sonnet-5-5" },
  { type: "assistant", message: { content: [{ type: "tool_use", name: "Bash", input: { command: "npm test" } }, { type: "tool_use", name: "Read", input: { file_path: "src/a.js" } }, { type: "text", text: "ok" }] } },
  { type: "rate_limit_event", rate_limit_info: {} },
  { type: "result", subtype: "success", is_error: false, result: "ok", session_id: "s-1", total_cost_usd: 0.0123, usage: { input_tokens: 2, cache_creation_input_tokens: 30, cache_read_input_tokens: 400, output_tokens: 4 }, modelUsage: { "claude-sonnet-5-5": {} } },
].map((e) => JSON.stringify(e)).join("\n");
const CODEX = [
  { type: "thread.started", thread_id: "t-1" }, { type: "turn.started" },
  { type: "item.completed", item: { id: "i0", type: "command_execution", command: "ls" } },
  { type: "item.completed", item: { id: "i1", type: "agent_message", text: "ok" } },
  { type: "turn.completed", usage: { input_tokens: 19137, cached_input_tokens: 12416, cache_write_input_tokens: 0, output_tokens: 5, reasoning_output_tokens: 0 } },
].map((e) => JSON.stringify(e)).join("\n");

test("claude stream-json parses into the shared result shape", () => {
  const r = parseClaudeStream(CLAUDE);
  assert.deepEqual(r.usage, { input: 2, output: 4, cacheRead: 400, cacheWrite: 30 });
  assert.equal(r.costUsd, 0.0123);
  assert.equal(r.model, "claude-sonnet-5-5");
  assert.deepEqual(r.tools.map((t) => t.command ?? t.file), ["npm test", "src/a.js"]);
  assert.equal(r.isError, false);
  assert.equal(parseClaudeStream("garbage").isError, true);
});

test("codex events parse; uncached input is split from the cached share", () => {
  const r = parseCodexEvents(CODEX);
  assert.deepEqual(r.usage, { input: 6721, output: 5, cacheRead: 12416, cacheWrite: 0, reasoning: 0 });
  assert.equal(r.session, "t-1");
  assert.equal(r.text, "ok");
  assert.deepEqual(r.tools, [{ name: "Bash", command: "ls" }]);
  assert.equal(r.costUsd, null);
});

test("claude clean profile: trimmed flags, settings drop the global CLAUDE.md, native memory is on only for the arm that asks", () => {
  const c = buildArgs({ harness: "claude", model: "m", settingsFile: "s.json" });
  for (const f of ["--strict-mcp-config", "--disable-slash-commands", "--tools", "--settings"]) assert.ok(c.includes(f), f);
  assert.equal(c[c.indexOf("--setting-sources") + 1], "project");
  assert.ok(!c.includes("--safe-mode") && !c.includes("--bare"), "safe-mode and bare would also switch native auto-memory off");
  assert.ok(!buildArgs({ harness: "claude", model: "m", slash: true }).includes("--disable-slash-commands"), "the /compact call keeps commands on");
  const off = profileSettings(null), on = profileSettings("run\\memory");
  assert.deepEqual(off.claudeMdExcludes, ["**/CLAUDE.md", "**/CLAUDE.local.md"]);
  assert.equal(off.autoMemoryEnabled, false);
  assert.ok(!("autoMemoryDirectory" in off));
  assert.deepEqual([on.autoMemoryEnabled, on.autoMemoryDirectory], [true, "run/memory"]);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "profile-"));
  assert.deepEqual(JSON.parse(fs.readFileSync(writeProfileSettings(dir, "mem"), "utf8")), profileSettings("mem"));
});

test("invoke on the claude path writes the profile settings and passes them; codex is disabled and never spawns", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "profile-"));
  let argv = null;
  const spy = (bin, a) => { argv = a; return fakeSpawn(CLAUDE)(); };
  await invoke({ harness: "claude", prompt: "hi", cwd: ".", model: "m", spawnFn: spy, memoryDir: path.join(dir, "memory"), profileDir: dir });
  const file = argv[argv.indexOf("--settings") + 1].replace(/^"|"$/g, "");
  assert.equal(JSON.parse(fs.readFileSync(file, "utf8")).autoMemoryEnabled, true);
  await invoke({ harness: "claude", prompt: "hi", cwd: ".", model: "m", spawnFn: spy, profileDir: dir });
  assert.equal(JSON.parse(fs.readFileSync(argv[argv.indexOf("--settings") + 1].replace(/^"|"$/g, ""), "utf8")).autoMemoryEnabled, false);
  let spawned = false;
  await assert.rejects(invoke({ harness: "codex", prompt: "hi", cwd: ".", model: "m", spawnFn: () => { spawned = true; } }), /disabled/);
  assert.equal(spawned, false);
});

test("argument lists: no api key flags, resume by id, prompts go on stdin", () => {
  const c = buildArgs({ harness: "claude", model: "m", session: "abc" });
  assert.ok(c.includes("--resume") && c.includes("abc") && c.includes("stream-json"));
  assert.ok(!c.some((a) => /api|key|token/i.test(a)));
  assert.deepEqual(buildArgs({ harness: "codex", model: "m", session: "abc" }).slice(0, 3), ["exec", "resume", "--json"]);
  assert.equal(buildArgs({ harness: "codex", model: "m" }).at(-1), "-");
  assert.throws(() => buildArgs({ harness: "x" }));
});

function fakeSpawn(stdout, stderr = "") {
  return () => {
    const child = new EventEmitter();
    child.stdout = new PassThrough(); child.stderr = new PassThrough();
    child.stdin = new PassThrough();
    child.kill = () => {};
    const seen = [];
    child.stdin.on("data", (d) => seen.push(String(d)));
    child.stdin.on("end", () => { child.stdout.end(stdout); child.stderr.end(stderr); setTimeout(() => child.emit("close", 0), 5); });
    child.stdinSeen = seen;
    return child;
  };
}

test("invoke runs a CLI through the injected spawn and reports wall time", async () => {
  const r = await invoke({ harness: "claude", prompt: "hi", cwd: ".", model: "claude-sonnet-5-5", spawnFn: fakeSpawn(CLAUDE) });
  assert.equal(r.text, "ok");
  assert.ok(r.wallMs >= 0);
});

test("a usage-limit message rejects with UsageLimitError so the batch can stop and resume", async () => {
  assert.ok(looksLikeLimit("You have hit your usage limit"));
  assert.ok(!looksLikeLimit("all good"));
  await assert.rejects(invoke({ harness: "claude", prompt: "x", cwd: ".", model: "m", spawnFn: fakeSpawn("", "Claude usage limit reached") }), UsageLimitError);
});

test("the frozen config file matches the code that builds it, and prompt hashes ignore line endings", () => {
  assert.deepEqual(buildFrozen(), loadFrozen());
  assert.equal(hashText("a\r\nb"), hashText("a\nb"));
  const f = loadFrozen();
  assert.ok(f.arms.length === 4 && f.harnesses.claude.model && f.harnesses.codex.model);
  assert.ok(Object.keys(f.hashes.stepPrompts).length === 3 * 3 * 5);
  assert.ok(f.seeds.content.length === 5);
  assert.deepEqual(f.activeHarnesses, ["claude"]);
  assert.equal(f.harnesses.codex.disabled, true);
  assert.equal(f.harnesses.claude.model, "claude-sonnet-5-5");
  assert.equal(f.caps.maxConcurrency, 2);
  assert.deepEqual(f.stage0, { suite: "A", harness: "claude", arms: ["N", "M"], tasks: 3, seeds: 2, repeats: 1, concurrency: 2 });
  assert.ok(!JSON.stringify(f).match(/[A-Za-z]:\\|@[a-z0-9-]+\.[a-z]/i));
});

test("suite B: stratified subset is seeded and balanced; scripted scoring; download checks the size", async () => {
  const types = ["single-session-user", "multi-session", "temporal-reasoning", "knowledge-update"];
  const items = Array.from({ length: 120 }, (_, i) => ({ question_id: `q${i}${i % 10 === 0 ? "_abs" : ""}`, question_type: types[i % 4], question: "?", answer: "blue", haystack_sessions: [[{ role: "user", content: "hi" }]], haystack_dates: ["d"] }));
  const a = stratifiedSubset(items, { perStratum: 3, seed: 1 }), b = stratifiedSubset(items, { perStratum: 3, seed: 1 });
  assert.deepEqual(a.map((i) => i.question_id), b.map((i) => i.question_id));
  for (const s of ["single-session", "multi-session", "temporal", "knowledge-update", "abstention"]) assert.equal(a.filter((i) => stratum(i) === s).length, 3, s);
  assert.deepEqual(scoreLme({ question_id: "x", question_type: "multi-session", answer: "Blue Sky" }, "It was the blue sky!"), { correct: true, needsJudge: false, heuristic: false });
  assert.equal(scoreLme({ question_id: "x", question_type: "single-session-preference", answer: "likes tea" }, "tea").needsJudge, true);
  assert.equal(scoreLme({ question_id: "x_abs", question_type: "multi-session", answer: "n/a" }, "That was not mentioned.").correct, true);
  assert.deepEqual(lmeSessions(items[0])[0], { date: "d", text: "user: hi" });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lme-"));
  await assert.rejects(ensureLme(dir, { fetchFn: async () => ({ ok: true, arrayBuffer: async () => new ArrayBuffer(10) }) }), /size/);
  const f = await ensureLme(dir, { expectedBytes: 10, fetchFn: async () => ({ ok: true, arrayBuffer: async () => new ArrayBuffer(10) }) });
  assert.equal(fs.statSync(f).size, 10);
});

test("suite B: 20 synthetic facts, each stated once, with exact answers", () => {
  const g = generateFacts(3);
  assert.equal(g.questions.length, 20);
  const all = g.sessions.map((s) => s.text).join("\n");
  for (const q of g.questions) { assert.ok(all.includes(q.answer), q.id); assert.ok(scoreFact(q, `It is ${q.answer}.`)); assert.ok(!scoreFact(q, "no idea")); }
  assert.deepEqual(generateFacts(3), g);
  assert.notDeepEqual(generateFacts(4).questions.map((q) => q.answer), g.questions.map((q) => q.answer));
});

test("scrub removes paths, emails, uuids and tokens from nested rows", () => {
  const s = JSON.stringify(scrub({ a: ["C:\\Users\\x\\f.js", { b: "mail me@site.org id 123e4567-e89b-12d3-a456-426614174000 tok ghp_abcdefghijklmnop" }] })); // leak-check:allow deliberate fake
  assert.ok(!/Users|@site|123e4567|ghp_/.test(s), s);
});
