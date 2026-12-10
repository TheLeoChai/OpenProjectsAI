import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { execFileSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { AgentRegistry } from "../dist/registry.js";
import { hubMcpServer, nestedStateDir, orchestrationRefusal } from "../dist/nesting.js";

const repoRoot = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const fixture = path.join(repoRoot, "test", "fixtures", "fake-acp-agent.mjs");

function hubConfig(dir, overrides = {}) {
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
    hubDepth: 0,
    maxNestingDepth: 1,
    ...overrides,
  };
}

const sessionCalls = (dir) => {
  const file = path.join(dir, "fake-provider.json");
  if (!fs.existsSync(file)) return []; // the adapter was never even spawned
  return JSON.parse(fs.readFileSync(file, "utf8")).calls.filter((c) =>
    ["session/new", "session/resume", "session/load"].includes(c.method),
  );
};

const hubServers = (call) => (call.mcpServers ?? []).filter((s) => s.name === "openprojects");

test("a dispatched agent only sees the hub's tools when orchestration was asked for", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-hub-nesting-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const registry = new AgentRegistry(hubConfig(dir));
  const worker = await registry.spawn({ name: "worker" });
  assert.equal(worker.orchestration, false);
  assert.deepEqual(hubServers(sessionCalls(dir)[0]), [], "a plain worker gets no hub tools");

  const lead = await registry.spawn({ name: "lead", orchestration: true });
  assert.equal(lead.orchestration, true);
  const [injected] = hubServers(sessionCalls(dir)[1]);
  assert.ok(injected, "orchestration: true exposes agent-hub to the child");
  assert.equal(injected.command, process.execPath);
  assert.ok(
    fs.existsSync(injected.args[injected.args.length - 1]),
    `child hub entry point should exist: ${injected.args.join(" ")}`,
  );
  // The Claude adapter treats any `type` field as non-stdio and drops the server, which
  // is exactly how a child ends up without agent_dispatch/agent_ask.
  assert.ok(!("type" in injected), "stdio entries must carry no type field");

  const env = Object.fromEntries(injected.env.map((e) => [e.name, e.value]));
  assert.equal(env.AGENT_HUB_DEPTH, "1");
  assert.equal(env.AGENT_HUB_MAX_NESTING_DEPTH, "1");
  assert.equal(env.AGENT_HUB_STATE_DIR, nestedStateDir(hubConfig(dir), lead.id), "child state is isolated");
  assert.equal(env.AGENT_HUB_EVENTS_PORT, "0", "the bus belongs to the top-level hub");
  assert.equal(env.AGENT_HUB_UPDATE_CHECK, "0");

  await registry.shutdown();
});

test("orchestration survives a hub restart: a resumed sub-orchestrator keeps its tools", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-hub-nesting-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const first = new AgentRegistry(hubConfig(dir));
  const lead = await first.spawn({ name: "lead", orchestration: true });
  lead.startTurn("go");
  assert.ok(await lead.wait(10_000), "turn did not finish");
  await first.shutdown();

  const second = new AgentRegistry(hubConfig(dir));
  assert.equal(second.resumable()[0].orchestration, true, "the flag is persisted, not inferred");
  const resumed = await second.resolve("lead");
  assert.equal(resumed.orchestration, true);
  const reattach = sessionCalls(dir).at(-1);
  assert.match(reattach.method, /session\/(resume|load)/);
  assert.equal(hubServers(reattach).length, 1, "a resumed sub-orchestrator is re-given the hub");

  await second.shutdown();
});

test("orchestration is refused, with a reason, where it would not work", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-hub-nesting-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  // A tool-denied agent would see the tools and have every call refused.
  assert.match(orchestrationRefusal(hubConfig(dir), "deny"), /permission_mode "auto" or "ask"/);
  assert.equal(orchestrationRefusal(hubConfig(dir), "auto"), null);
  assert.equal(orchestrationRefusal(hubConfig(dir), "ask"), null);

  // A hub that is itself nested at the cap does not hand out another level.
  const nested = hubConfig(dir, { hubDepth: 1 });
  assert.match(orchestrationRefusal(nested, "auto"), /nested at depth 1.*maxNestingDepth is 1/s);
  assert.equal(orchestrationRefusal(hubConfig(dir, { hubDepth: 1, maxNestingDepth: 2 }), "auto"), null);
  assert.match(orchestrationRefusal(hubConfig(dir, { maxNestingDepth: 0 }), "auto"), /cannot orchestrate in turn/);

  const registry = new AgentRegistry(nested);
  await assert.rejects(
    () => registry.spawn({ name: "grandchild", orchestration: true }),
    /orchestration not available: this agent-hub is itself nested/,
  );
  await assert.rejects(
    () => new AgentRegistry(hubConfig(dir)).spawn({ name: "mute", orchestration: true, permissionMode: "deny" }),
    /orchestration not available: orchestration needs permission_mode/,
  );
  assert.deepEqual(sessionCalls(dir), [], "a refused dispatch never starts a session");
  await registry.shutdown();
});

test("a nested hub keeps the state dir its parent gave it, whatever the config file says", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-hub-nesting-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const configFile = path.join(dir, "config.json");
  fs.writeFileSync(configFile, JSON.stringify({ stateDir: path.join(dir, "shared"), eventsPort: 8787 }));

  // loadConfig reads the environment at import time, so each case needs its own process.
  const configWith = (env) => {
    const module = pathToFileURL(path.join(repoRoot, "dist", "config.js")).href;
    const out = execFileSync(
      process.execPath,
      ["--input-type=module", "-e", `import { loadConfig } from ${JSON.stringify(module)};
        process.stdout.write(JSON.stringify(loadConfig()));`],
      { env: { ...process.env, AGENT_HUB_CONFIG: configFile, ...env }, encoding: "utf8" },
    );
    return JSON.parse(out);
  };

  const top = configWith({ AGENT_HUB_DEPTH: "0" });
  assert.equal(top.hubDepth, 0);
  assert.equal(top.stateDir, path.join(dir, "shared"), "the config file still wins for a top-level hub");
  assert.equal(top.eventsPort, 8787);

  const child = configWith({
    AGENT_HUB_DEPTH: "1",
    AGENT_HUB_STATE_DIR: path.join(dir, "child"),
    AGENT_HUB_MAX_NESTING_DEPTH: "2",
  });
  assert.equal(child.hubDepth, 1);
  assert.equal(child.stateDir, path.join(dir, "child"), "a nested hub stays where its parent put it");
  assert.equal(child.eventsPort, 0, "a nested hub must not take the bus port");
  assert.equal(child.updateCheck, false);
  assert.equal(child.maxNestingDepth, 2, "the cap comes from the parent, not from this hub's default");
});

test("the hub entry handed to a child is this hub, not a stale path", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-hub-nesting-"));
  try {
    const server = hubMcpServer(hubConfig(dir), "agent-1");
    assert.equal(server.name, "openprojects");
    assert.equal(path.basename(server.args.at(-1)), "index.js");
    assert.ok(fs.existsSync(server.args.at(-1)));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
