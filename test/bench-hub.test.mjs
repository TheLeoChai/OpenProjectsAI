// Arm T-rule: the runner drives a hub (a fake one here, the real one in the live smoke) and logs what the hub did.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { executeCoding, runId, execute } from "../bench/harness/runner.mjs";
import { stage1Plans, reusedRows } from "../bench/harness/batch.mjs";
import { allocatePorts, hubEnv, toolFromCall, transcriptModels, HUB_MODEL_ALIAS, HUB_CLAUDE_OPTIONS, PORT_FIRST, PORT_LAST } from "../bench/harness/hub-driver.mjs";
import { makeSpec } from "../bench/suites/a/index.mjs";
import { fakeAgent, baseDeps, CFG } from "./helpers/bench-fakes.mjs";

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "bench-hub-"));
const mk = (p) => { const x = { suite: "A", repeat: 0, harness: "claude", seed: 1, task: "stock", event: "restart", arm: "T-rule", ...p }; x.id = runId(x); return x; };

/** A hub stand-in: the fake agent behind the same interface as hub-driver's startHub. */
function fakeHub(inv, { restartMode = "resume" } = {}) {
  const log = { prompts: [], restarts: 0, closed: false, settled: 0 };
  let session = null, injected = 0, n = 0;
  const hub = {
    restartMode, ports: { events: 9600, daemon: 9601 },
    readMemory: () => ({ sizes: n >= 12 ? { "high.md": 40, "mid.md": 10, "turns.jsonl": 900, "metrics.jsonl": 300 } : {}, notes: `Decision: all money text goes through ${makeSpec("stock", 1).fmt.fa}` }),
    settle: async () => { log.settled++; },
    takeInjected() { const v = injected; injected = 0; return v; },
    async turn(prompt) { n++; log.prompts.push(prompt); const r = await inv({ harness: "claude", prompt, cwd: hub.ws, session }); session = r.session; return r; },
    async restart() { log.restarts++; session = null; injected += 321; },
    async close() { log.closed = true; },
  };
  return { hub, log, factory: ({ ws }) => { hub.ws = ws; return hub; } };
}

test("arm T-rule: steps go through the hub, the event is a hub restart, injected bytes and memory files are logged", async () => {
  const inv = fakeAgent();
  const { log, factory } = fakeHub(inv);
  const runsDir = tmp();
  const row = await executeCoding(mk({}), baseDeps({ invoke: async () => { throw new Error("the direct CLI must not be used"); }, runsDir, hubFactory: factory }));
  const spec = makeSpec("stock", 1);
  assert.equal(row.status, "ok");
  assert.equal(row.arm, "T-rule");
  assert.equal(row.tiers_impl, "hub-rule");
  assert.equal(log.prompts.length, 12);
  assert.equal(log.restarts, 1);
  assert.equal(log.closed, true, "the hub is closed before the run folder is removed");
  assert.deepEqual(row.event, { kind: "restart", kind_effective: "restart", after_step: spec.eventAfter, fired: true });
  assert.equal(row.injected_bytes.restart, 321);
  assert.equal(row.injected_bytes.total, 321);
  assert.equal(row.calls.find((c) => c.step === spec.eventAfter + 1).injected_bytes, 321);
  assert.equal(row.memory.files_written, 2, "the two store files; the turn and metrics logs are not notes");
  assert.equal(row.memory.hub.capture, "rule");
  assert.equal(row.memory.hub.delivery, "resume");
  assert.ok(row.memory.decision_capture.rate > 0);
  const note = CFG.armPrompts.captureNote;
  assert.equal(note, "When you are given or make an important decision, constraint or preference, state it on its own line starting with 'Decision:'.");
  assert.deepEqual(CFG.armPrompts.captureNoteArms, ["T-rule"]);
  assert.ok(log.prompts.every((p) => p.endsWith(`\n\n${note}`) && !p.includes(CFG.armPrompts.memoryNote)), "the capture line where arm M has its memory line, on every step");
  assert.ok(row.cache_hit.run > 0.5 && row.cost_usd > 0, "same row fields as N and M");
});

test("arm T-rule with a cold restart logs the delivery as a create", async () => {
  const { factory } = fakeHub(fakeAgent(), { restartMode: "cold" });
  const row = await executeCoding(mk({}), baseDeps({ runsDir: tmp(), hubFactory: factory }));
  assert.equal(row.memory.hub.delivery, "create");
});

test("arm T-rule refuses other suites and events, and a missing hub driver", async () => {
  const deps = baseDeps({ runsDir: tmp(), hubFactory: fakeHub(fakeAgent()).factory });
  await assert.rejects(executeCoding(mk({ event: "compact" }), deps), /restart event only/);
  await assert.rejects(executeCoding(mk({ suite: "C", direction: "claude-codex" }), deps), /suite A with a restart/);
  await assert.rejects(executeCoding(mk({}), baseDeps({ runsDir: tmp() })), /hub driver/);
});

test("execute closes the hub of a run that failed half way", async () => {
  const { hub, log, factory } = fakeHub(fakeAgent());
  hub.turn = async () => { throw new Error("boom"); };
  await assert.rejects(execute(mk({}), baseDeps({ runsDir: tmp(), hubFactory: factory })), /boom/);
  assert.equal(log.closed, true);
});

test("hub environment: own state, ports in 9600-9649, memory on with rule capture, nothing under ~/.agent-hub", async () => {
  const hubDir = path.join(tmp(), "hub");
  const a = await allocatePorts(), b = await allocatePorts();
  try {
    for (const p of [a.events, a.daemon, b.events, b.daemon]) assert.ok(p >= PORT_FIRST && p <= PORT_LAST, String(p));
    assert.equal(new Set([a.events, a.daemon, b.events, b.daemon]).size, 4, "two runs never share a port");
    const env = hubEnv({ hubDir, ports: a, base: { AGENT_HUB_MEMORY: "0", AGENT_HUB_STATE_DIR: "/elsewhere", KEEP: "1" } });
    assert.equal(env.KEEP, "1");
    assert.equal(env.AGENT_HUB_MEMORY, "1");
    assert.equal(env.AGENT_HUB_MEMORY_CAPTURE, "rule");
    for (const k of ["AGENT_HUB_CONFIG", "AGENT_HUB_STATE_DIR", "AGENT_HUB_HOME", "AGENT_HUB_SESSIONS_DB", "AGENT_HUB_DAEMON_TOKEN_FILE"]) {
      assert.ok(env[k].startsWith(hubDir), `${k} is under the run folder`);
    }
    assert.ok(!Object.values(env).some((v) => String(v).includes(".agent-hub")));
    assert.deepEqual(JSON.parse(env.AGENT_HUB_CLAUDE_OPTIONS), HUB_CLAUDE_OPTIONS);
  } finally { a.release(); b.release(); }
  const c = await allocatePorts();
  assert.equal(c.events, a.events, "released ports are handed out again");
  c.release();
});

test("the hub's clean profile matches the flags of the direct calls", () => {
  const tools = "Bash,Edit,Write,Read,Glob,Grep".split(",");
  assert.deepEqual(HUB_CLAUDE_OPTIONS.tools, tools);
  assert.deepEqual(HUB_CLAUDE_OPTIONS.allowedTools, tools);
  assert.deepEqual(HUB_CLAUDE_OPTIONS.settingSources, ["project"]);
  assert.deepEqual(HUB_CLAUDE_OPTIONS.mcpServers, {});
  assert.deepEqual(HUB_CLAUDE_OPTIONS.settings, CFG.profile.settingsNoMemory);
  assert.ok("disable-slash-commands" in HUB_CLAUDE_OPTIONS.extraArgs);
  assert.deepEqual(CFG.tRule.claudeOptions, HUB_CLAUDE_OPTIONS, "recorded in the frozen config");
  assert.ok(CFG.tRule.differences.length > 0 && CFG.tRule.captureNote === CFG.armPrompts.captureNote);
  assert.equal(CFG.tRule.restartMode, "cold");
});

test("stage 1 is 6 T-rule runs on the Stage 0 tasks and seeds, all with a restart; N and M rows are reused", () => {
  const plans = stage1Plans(CFG);
  assert.equal(plans.length, 6);
  assert.ok(plans.every((p) => p.arm === "T-rule" && p.suite === "A" && p.event === "restart" && !p.control));
  assert.deepEqual([...new Set(plans.map((p) => p.seed))], [1, 2]);
  assert.equal(new Set(plans.map((p) => p.task)).size, 3);
  assert.equal(new Set(plans.map((p) => p.id)).size, 6);
  const rows = [
    { run_id: "a", status: "ok", arm: "N", suite: "A", harness: "claude" }, { run_id: "b", status: "ok", arm: "M", suite: "A", harness: "claude" },
    { run_id: "c", status: "error", arm: "M", suite: "A", harness: "claude" }, { run_id: "d", status: "ok", arm: "N", suite: "A", harness: "claude", control: true },
    { run_id: "e", status: "ok", arm: "T-rule", suite: "A", harness: "claude" },
  ];
  assert.deepEqual(reusedRows(CFG, rows).map((r) => r.run_id), ["a", "b"]);
  assert.deepEqual(reusedRows(CFG, rows, [{ run_id: "a" }]).map((r) => r.run_id), ["b"], "a second invocation copies nothing twice");
});

test("the model a hub session ran on is read from its transcript, and the pin maps to the adapter's alias", () => {
  const root = tmp();
  fs.mkdirSync(path.join(root, "proj"));
  const line = (o) => JSON.stringify(o);
  fs.writeFileSync(path.join(root, "proj", "sess-1.jsonl"), [
    line({ type: "user", message: { role: "user", content: "hi" } }),
    line({ type: "assistant", message: { model: "claude-sonnet-5-5", content: [] } }),
    line({ type: "assistant", message: { model: "<synthetic>", content: [] } }),
    line({ type: "assistant", message: { model: "claude-sonnet-5-5", content: [] } }),
  ].join("\n") + "\n{partial");
  assert.deepEqual(transcriptModels("sess-1", root), ["claude-sonnet-5-5"]);
  assert.deepEqual(transcriptModels("missing", root), []);
  fs.appendFileSync(path.join(root, "proj", "sess-1.jsonl"), "\n" + line({ type: "assistant", message: { model: "claude-opus-5-5" } }));
  assert.deepEqual(transcriptModels("sess-1", root), ["claude-sonnet-5-5", "claude-opus-5-5"], "a fallback to another model shows up and fails the pin check");
  assert.equal(HUB_MODEL_ALIAS[CFG.harnesses.claude.model], "sonnet");
});

test("tool calls from the hub become the rows the metrics read", () => {
  assert.deepEqual(toolFromCall({ kind: "execute", title: "`npm test`" }), { name: "Bash", command: "npm test" });
  assert.deepEqual(toolFromCall({ kind: "read", title: "Read src/a.js" }), { name: "Read", file: "src/a.js" });
  assert.deepEqual(toolFromCall({ kind: "edit", title: "Write src/b.js" }), { name: "Write", file: "src/b.js" });
  assert.deepEqual(toolFromCall({ kind: "search", title: "Grep x" }), { name: "Search" });
});
