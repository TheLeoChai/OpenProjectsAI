import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { AgentRegistry } from "../dist/registry.js";
import { AgentStore } from "../dist/store.js";

const fixture = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures", "fake-acp-agent.mjs");

function hubConfig(dir) {
  return {
    providers: {
      fake: { command: process.execPath, args: [fixture], env: { FAKE_ACP_STATE: path.join(dir, "fake-provider.json") } },
    },
    defaultProvider: "fake",
    permissionMode: "auto",
    stateDir: path.join(dir, "runs"),
    maxEvents: 1000,
    eventsPort: 0,
    updateCheck: false,
    autoUpdate: false,
  };
}

async function ask(run, text) {
  run.startTurn(text);
  const r = await run.wait(10_000);
  assert.ok(r, "turn did not finish");
  return r.turn;
}

test("a named agent survives a hub restart and resumes its provider session", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-hub-registry-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const first = new AgentRegistry(hubConfig(dir));
  const run = await first.spawn({ name: "worker", permissionMode: "deny", configOptions: { effort: "high" } });
  const turn0 = await ask(run, "remember alpha");
  assert.equal(turn0.index, 0);
  const { id: agentId, sessionId } = run;
  await first.shutdown(); // what a hub restart does

  const second = new AgentRegistry(hubConfig(dir));
  assert.equal(second.list().length, 0);
  assert.deepEqual(
    second.resumable().map((r) => [r.name, r.agent_id, r.session_id, r.stopped_at]),
    [["worker", agentId, sessionId, undefined]],
  );
  assert.throws(() => second.get("worker"), /Resumable with agent_resume: worker/);

  const resumed = await second.resolve("worker");
  assert.equal(resumed.id, agentId, "agent_id is stable across the restart");
  assert.equal(resumed.sessionId, sessionId);
  assert.equal(resumed.permissionMode, "deny");
  const turn1 = await ask(resumed, "and beta");
  assert.equal(turn1.index, 1, "turn numbering continues");
  assert.match(turn1.text, /heard 2: remember alpha \| and beta/, "provider-side context survived");

  const calls = JSON.parse(fs.readFileSync(path.join(dir, "fake-provider.json"), "utf8")).calls;
  assert.ok(calls.some((c) => c.method === "session/resume" && c.sessionId === sessionId));
  assert.equal(calls.filter((c) => c.method === "session/new").length, 1, "no fresh session was opened");
  await second.shutdown();
});

test("agent_stop retires an agent: it is not auto-resumed, only explicitly", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-hub-registry-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const first = new AgentRegistry(hubConfig(dir));
  const run = await first.spawn({ name: "critic" });
  await first.remove(run.id);

  const second = new AgentRegistry(hubConfig(dir));
  assert.equal(await second.findOrResume("critic"), null);
  const record = second.store.find("critic", { includeStopped: true });
  assert.ok(record?.stopped_at);
  const back = await second.resume(record);
  assert.equal(back.id, run.id);
  assert.equal(second.store.find("critic")?.stopped_at, undefined, "an explicit resume revives the record");
  await second.shutdown();
});

test("a session the provider no longer has fails the resume with a clear error", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-hub-registry-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const first = new AgentRegistry(hubConfig(dir));
  await first.spawn({ name: "ghost" });
  await first.shutdown();
  fs.rmSync(path.join(dir, "fake-provider.json"));

  const second = new AgentRegistry(hubConfig(dir));
  await assert.rejects(second.resolve("ghost"), /could not resume agent ghost .*session not found/);
  await second.shutdown();
});

test("ephemeral spawns are never recorded", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-hub-registry-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const reg = new AgentRegistry(hubConfig(dir));
  const run = await reg.spawn({ ephemeral: true });
  await reg.remove(run.id);
  assert.deepEqual(new AgentStore(path.join(dir, "runs", "agents.json")).list(), []);
});

test("a hub-started Claude worker is strict about MCP servers on session/new and on resume; other adapters get no _meta", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-hub-registry-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const config = () => {
    const c = hubConfig(dir);
    // A second Claude account the way config.json names one: its own key and CLAUDE_CONFIG_DIR.
    c.providers["claude-2"] = {
      command: process.execPath,
      args: [fixture],
      env: { FAKE_ACP_STATE: path.join(dir, "claude-2.json"), CLAUDE_CONFIG_DIR: path.join(dir, "second") },
    };
    return c;
  };
  const strict = { claudeCode: { options: { strictMcpConfig: true } } };

  const first = new AgentRegistry(config());
  await first.spawn({ name: "cb", provider: "claude-2" });
  await first.spawn({ name: "other", provider: "fake" });
  await first.shutdown();
  const second = new AgentRegistry(config());
  await second.resolve("cb");
  await second.shutdown();

  const cb = JSON.parse(fs.readFileSync(path.join(dir, "claude-2.json"), "utf8")).calls;
  assert.deepEqual(cb.find((c) => c.method === "session/new").meta, strict);
  assert.deepEqual(cb.find((c) => c.method === "session/resume").meta, strict);
  const other = JSON.parse(fs.readFileSync(path.join(dir, "fake-provider.json"), "utf8")).calls;
  assert.equal(other.find((c) => c.method === "session/new").meta, undefined);
});

// PR #9 review: a resume after the hub is gone reads the agent's posture from its session row, so the row must say both
// how the hub answered its permission requests and which tool kinds the dispatch allowed.
test("the session row records the permission mode, the tool allowlist and how far it is enforced", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-hub-registry-posture-"));
  const registry = new AgentRegistry(hubConfig(dir));
  t.after(async () => {
    await registry.shutdown();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const registered = [];
  registry.setSessionContext({ url: "http://127.0.0.1:9", authToken: "admin-token", registerSession: async (input) => (registered.push(input), input) }, "parent-session");
  await registry.spawn({ name: "reader", permissionMode: "auto", tools: ["read", "search"] });
  await registry.spawn({ name: "worker", permissionMode: "auto" });
  await registry.spawn({ name: "denied", permissionMode: "deny" });
  const ep = (name) => registered.find((r) => r.name === name)?.channel_endpoint;
  assert.equal(ep("reader").hub_permission_mode, "auto");
  assert.deepEqual(ep("reader").hub_tools, ["read", "search"]);
  assert.match(ep("reader").hub_tools_enforcement, /^(full|partial)$/);
  assert.equal(ep("worker").hub_permission_mode, "auto");
  assert.equal(ep("worker").hub_tools, undefined, "no allowlist, nothing recorded");
  assert.equal(ep("denied").hub_permission_mode, "deny");
});
