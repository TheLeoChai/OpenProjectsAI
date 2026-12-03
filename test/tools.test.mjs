import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { AgentRegistry } from "../dist/registry.js";
import { assessEnforcement, parseToolKinds } from "../dist/tool-kinds.js";

const fixture = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures", "fake-acp-agent.mjs");

function hubConfig(dir, env = {}) {
  return {
    providers: {
      fake: {
        command: process.execPath,
        args: [fixture],
        env: { FAKE_ACP_STATE: path.join(dir, "fake-provider.json"), ...env },
      },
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
  };
}

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-hub-tools-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function ask(run, text) {
  run.startTurn(text);
  const r = await run.wait(10_000);
  assert.ok(r, "turn did not finish");
  return r.turn;
}

const calls = (dir) => JSON.parse(fs.readFileSync(path.join(dir, "fake-provider.json"), "utf8")).calls;

test("tool kinds and shorthands parse; unknown kinds are named", () => {
  assert.deepEqual(parseToolKinds("read-only"), ["read", "search", "think", "fetch"]);
  assert.deepEqual(parseToolKinds(["search", "read", "read"]), ["read", "search"]);
  assert.equal(parseToolKinds("all").length, 9);
  assert.deepEqual(parseToolKinds([]), []);
  assert.throws(() => parseToolKinds(["read", "write", "bash"]), /unknown tool kind\(s\): write, bash/);
});

test("an allowlisted agent has other kinds denied, and the denials are in its transcript", async (t) => {
  const dir = tempDir(t);
  const registry = new AgentRegistry(hubConfig(dir, { FAKE_ACP_MODES: "agent,read-only" }));
  const run = await registry.spawn({ name: "reviewer", tools: ["read", "search"] });

  const turn = await ask(run, "look TOOL:read TOOL:search TOOL:edit TOOL:execute");
  assert.match(turn.text, /\[read=allow search=allow edit=cancelled execute=cancelled\]/);
  const denied = run.events.filter((e) => e.kind === "permission_denied").map((e) => e.text);
  assert.deepEqual(denied, ["fake edit (kind=edit not in allowlist)", "fake execute (kind=execute not in allowlist)"]);

  // The session was moved into the mode where the adapter asks before changes.
  assert.ok(calls(dir).some((c) => c.method === "session/set_config_option" && c.config?.mode === "read-only"));
  assert.deepEqual(run.tools, ["read", "search"]);
  assert.equal(run.toolsEnforcement.level, "partial");
  assert.ok(run.toolsEnforcement.reasons.some((r) => /read-only sandbox/.test(r)), "execute is only partly blockable");
  await registry.shutdown();
});

test("permission_mode ask puts the session in a mode where the adapter asks the client; auto and an already asking mode are left alone", async (t) => {
  // Codex's catalogue: the default `agent` has an automatic reviewer, so nothing would reach the hub to park.
  const codexDir = tempDir(t);
  const codexLike = new AgentRegistry(hubConfig(codexDir, { FAKE_ACP_MODES: "agent,read-only,workspace-write,agent-full-access" }));
  t.after(() => codexLike.shutdown());
  const cx = await codexLike.spawn({ permissionMode: "ask" });
  assert.ok(calls(codexDir).some((c) => c.method === "session/set_config_option" && c.config?.mode === "workspace-write"), "codex-like: workspace-write");
  // The request the adapter now sends is parked, and agent_permission's answer reaches it.
  cx.startTurn("write outside TOOL:edit");
  const end = Date.now() + 10_000;
  while (cx.state !== "awaiting_permission" && Date.now() < end) await new Promise((r) => setTimeout(r, 20));
  assert.equal(cx.state, "awaiting_permission");

  // Claude's catalogue: the adapter starts in `auto` (or the profile's defaultMode).
  const claudeDir = tempDir(t);
  const claudeLike = new AgentRegistry(hubConfig(claudeDir, { FAKE_ACP_MODES: "auto,default,acceptEdits,plan" }));
  t.after(() => claudeLike.shutdown());
  await claudeLike.spawn({ permissionMode: "ask" });
  assert.ok(calls(claudeDir).some((c) => c.method === "session/set_config_option" && c.config?.mode === "default"), "claude-like: default");

  const autoDir = tempDir(t);
  const autoReg = new AgentRegistry(hubConfig(autoDir, { FAKE_ACP_MODES: "auto,default" }));
  t.after(() => autoReg.shutdown());
  await autoReg.spawn({ permissionMode: "auto" });
  assert.ok(!calls(autoDir).some((c) => c.method === "session/set_config_option"), "auto keeps the adapter's own mode");

  const askingDir = tempDir(t);
  const asking = new AgentRegistry(hubConfig(askingDir, { FAKE_ACP_MODES: "default,auto" }));
  t.after(() => asking.shutdown());
  await asking.spawn({ permissionMode: "ask" });
  assert.ok(!calls(askingDir).some((c) => c.method === "session/set_config_option"), "a session already asking is left alone");
});

test("every adapter the hub spawns carries AGENT_HUB_OWNED_SESSION=1, so the vendor's hooks leave it to the hub", async (t) => {
  const dir = tempDir(t);
  const registry = new AgentRegistry(hubConfig(dir, { FAKE_ACP_ENV_OUT: path.join(dir, "env.json") }));
  t.after(() => registry.shutdown());
  await registry.spawn({});
  const env = JSON.parse(fs.readFileSync(path.join(dir, "env.json"), "utf8"));
  assert.equal(env.AGENT_HUB_OWNED_SESSION, "1");
});

test("enforcement is full only when every excluded kind is one the adapter must ask for", async (t) => {
  const dir = tempDir(t);
  const withModes = new AgentRegistry(hubConfig(dir, { FAKE_ACP_MODES: "default,acceptEdits" }));
  const noEdits = await withModes.spawn({ tools: ["read", "search", "think", "execute", "other"] });
  assert.deepEqual(noEdits.toolsEnforcement, { level: "full" });
  assert.ok(
    !calls(dir).some((c) => c.method === "session/set_config_option"),
    "an adapter already in its asking mode is left alone",
  );
  await withModes.shutdown();

  // No mode to switch into: only the calls the adapter happens to ask for can be denied.
  const bare = new AgentRegistry(hubConfig(tempDir(t)));
  const run = await bare.spawn({ tools: parseToolKinds("read-only") });
  assert.equal(run.toolsEnforcement.level, "partial");
  assert.match(run.toolsEnforcement.reasons.join(" "), /offers no session mode that asks before changes/);
  await bare.shutdown();

  assert.match(
    assessEnforcement(["edit"], "x", true).reasons.join(" "),
    /run read\/search\/think tool calls without asking/,
  );
});

test("the allowlist is persisted and re-applied on resume; no list means no change", async (t) => {
  const dir = tempDir(t);
  const env = { FAKE_ACP_MODES: "agent,read-only" };
  const first = new AgentRegistry(hubConfig(dir, env));
  await first.spawn({ name: "ro", tools: ["read"] });
  const plain = await first.spawn({ name: "plain" });
  assert.equal(plain.tools, undefined);
  assert.equal(plain.toolsEnforcement, undefined);
  const free = await ask(plain, "TOOL:edit TOOL:execute");
  assert.match(free.text, /\[edit=allow execute=allow\]/, "callers without `tools` see no change");
  await first.shutdown();

  const second = new AgentRegistry(hubConfig(dir, env));
  const resumed = await second.resolve("ro");
  assert.deepEqual(resumed.tools, ["read"]);
  const turn = await ask(resumed, "TOOL:edit");
  assert.match(turn.text, /\[edit=cancelled\]/);
  await second.shutdown();
});
