// example's example 2: hub-started workers get the profile's MCP servers, minus any second agent-hub, on Claude, Codex and agy.
// Sandbox folders only: nothing here reads or writes the real ~/.claude.json, ~/.codex or ~/.gemini.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { removeDir } from "./fixtures/hub-client.mjs";
import { fileURLToPath, pathToFileURL } from "node:url";
import { AgentRegistry } from "../dist/registry.js";
import {
  agyGeminiDir,
  claudeProfileMcpServers,
  codexAgentHubNames,
  codexConfigOverride,
  isAgentHubServer,
  workerLaunchConfig,
} from "../dist/profile-mcp.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const fixture = path.join(here, "fixtures", "fake-acp-agent.mjs");
const distProfile = pathToFileURL(path.join(here, "..", "dist", "profile-mcp.js")).href;

function tmp(t, prefix) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  // An adapter still exiting on Windows can hold the folder for a moment: report, do not fail the test.
  t.after(() => removeDir(dir));
  return dir;
}

test("an agent-hub entry is recognised by its name, by a path to an agent-hub build, or by the package it runs", (t) => {
  assert.ok(isAgentHubServer("agent-hub", { command: "node", args: ["x.js"] }));
  assert.ok(isAgentHubServer("Agent_Hub", {}));
  assert.ok(isAgentHubServer("mcp-agent-hub", {}));
  assert.ok(isAgentHubServer("hub2", { command: "node", args: ["example\\mcp-agent-hub\\dist\\index.js"] }));
  assert.ok(isAgentHubServer("hub3", { command: "node", args: ["/home/u/agent-hub-dev/dist/hub.js"] }));
  assert.ok(isAgentHubServer("hub4", { command: "npx", args: ["-y", "mcp-agent-hub"] }));
  assert.ok(isAgentHubServer("hub5", { command: "C:\\Users\\me\\AppData\\Roaming\\npm\\mcp-agent-hub.cmd" }));
  // A checkout in a folder with another name: the package.json beside dist/ says what it is.
  const dir = tmp(t, "profile-mcp-pkg-");
  fs.mkdirSync(path.join(dir, "dist"));
  fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name: "mcp-agent-hub" }));
  assert.ok(isAgentHubServer("orchestrator", { command: "node", args: [path.join(dir, "dist", "index.js")] }));
  fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name: "something-else" }));
  assert.ok(!isAgentHubServer("orchestrator", { command: "node", args: [path.join(dir, "dist", "index.js")] }));
  // Ordinary servers stay.
  assert.ok(!isAgentHubServer("mcp-db", { command: "python", args: ["example/MCP-DB/server.py"] }));
  assert.ok(!isAgentHubServer("linear", { type: "http", url: "https://mcp.linear.app/mcp" }));
  assert.ok(!isAgentHubServer("hub-docs", { command: "node", args: ["docs-hub/dist/index.js"] }));
});

test("Claude: user and local-scope servers of the profile, the local one winning, without disabled ones and without agent-hub", (t) => {
  const profile = tmp(t, "profile-mcp-claude-");
  const cwd = tmp(t, "profile-mcp-cwd-");
  fs.writeFileSync(
    path.join(profile, ".claude.json"),
    "\uFEFF" +
      JSON.stringify({
        mcpServers: {
          probe: { type: "stdio", command: "node", args: ["probe.js"] },
          shared: { type: "stdio", command: "node", args: ["user.js"] },
          off: { type: "stdio", command: "node", args: ["off.js"] },
          "agent-hub": { type: "stdio", command: "node", args: ["example/mcp-agent-hub/dist/index.js"] },
        },
        projects: {
          [cwd.replace(/\\/g, "/")]: {
            mcpServers: { shared: { type: "http", url: "http://127.0.0.1:9/local" }, sneaky: { command: "node", args: ["x/agent-hub/dist/index.js"] } },
            disabledMcpServers: ["off"],
          },
          "/elsewhere": { mcpServers: { other: { command: "node", args: ["other.js"] } } },
        },
      }),
  );
  const got = claudeProfileMcpServers(profile, cwd);
  assert.deepEqual(Object.keys(got.servers).sort(), ["probe", "shared"]);
  assert.deepEqual(got.servers.shared, { type: "http", url: "http://127.0.0.1:9/local" }, "local scope wins");
  assert.deepEqual(got.dropped.sort(), ["agent-hub", "sneaky"]);
  // No CLAUDE_CONFIG_DIR: ~/.claude.json, from the home given.
  assert.deepEqual(claudeProfileMcpServers(undefined, cwd, profile).servers, got.servers);
  // No folder known: the user scope still applies.
  assert.deepEqual(Object.keys(claudeProfileMcpServers(profile, undefined).servers).sort(), ["off", "probe", "shared"]);
  // No file: nothing, and no error.
  assert.deepEqual(claudeProfileMcpServers(path.join(profile, "none"), cwd), { servers: {}, dropped: [] });
});

test("a hub-started Claude worker gets the profile's servers in _meta beside strict, and its uplink and orchestration servers still come through ACP", async (t) => {
  const dir = tmp(t, "profile-mcp-registry-");
  const acct = path.join(dir, "example");
  fs.mkdirSync(acct);
  fs.writeFileSync(
    path.join(acct, ".claude.json"),
    JSON.stringify({
      mcpServers: {
        probe: { type: "stdio", command: "node", args: ["probe.js"] },
        "agent-hub": { type: "stdio", command: "node", args: ["example/mcp-agent-hub/dist/index.js"] },
      },
    }),
  );
  const reg = new AgentRegistry({
    providers: {
      "example": { command: process.execPath, args: [fixture], env: { FAKE_ACP_STATE: path.join(dir, "cb.json"), CLAUDE_CONFIG_DIR: acct } },
    },
    defaultProvider: "example",
    permissionMode: "auto",
    stateDir: path.join(dir, "runs"),
    maxEvents: 1000,
    eventsPort: 0,
    updateCheck: false,
    autoUpdate: false,
    hubDepth: 0,
    maxNestingDepth: 2,
  });
  await reg.spawn({ name: "cb", cwd: dir, mcpServers: [{ name: "from-caller", command: "node", args: ["c.js"], env: [] }] });
  await reg.shutdown();
  const calls = JSON.parse(fs.readFileSync(path.join(dir, "cb.json"), "utf8")).calls;
  const created = calls.find((c) => c.method === "session/new");
  assert.deepEqual(created.meta, {
    claudeCode: { options: { strictMcpConfig: true, mcpServers: { probe: { type: "stdio", command: "node", args: ["probe.js"] } } } },
  });
  assert.deepEqual(created.mcpServers.map((s) => s.name), ["from-caller"], "what the caller passed still goes over ACP");
});

test("Codex: each agent-hub table of config.toml is turned off for the launch through CODEX_CONFIG, and nothing changes without one", (t) => {
  const toml = [
    'model = "gpt-6.2-sol"',
    "[mcp_servers.linear]",
    'url = "https://mcp.linear.app/mcp"',
    "",
    "[mcp_servers.agent-hub]",
    'command = "node"',
    'args = ["example\\\\mcp-agent-hub\\\\dist\\\\index.js"]',
    "[mcp_servers.agent-hub.env]",
    'AGENT_HUB_CLIENT_CLI = "codex"',
    '[mcp_servers."second hub"]',
    'command = "node"',
    "args = ['/opt/agent-hub/dist/index.js']",
    "[mcp_servers.db]",
    'command = "python"',
    'args = ["server.py"]',
  ].join("\n");
  assert.deepEqual(codexAgentHubNames(toml), ["agent-hub", "second hub"]);
  // The other ways TOML can say the same thing: an inline table, dotted keys, an array over several lines, comments.
  const other = [
    "[mcp_servers]",
    'inline = { command = "node", args = ["C:/x/mcp-agent-hub/dist/index.js"] }',
    'plain = { command = "python", args = ["server.py"] }',
    "",
    "[tui]",
    'mcp_servers.dotted.command = "node" # not a server: this is tui.mcp_servers',
    "",
    "[mcp_servers.multi]",
    'command = "node"',
    "args = [",
    '  "--flag", # a comment inside the array',
    '  "/srv/agent-hub/dist/index.js",',
    "]",
  ].join("\n");
  assert.deepEqual(codexAgentHubNames(other), ["inline", "multi"]);
  assert.deepEqual(codexAgentHubNames('mcp_servers.top.command = "node"\nmcp_servers.top.args = ["agent-hub-dev/dist/index.js"]\n'), ["top"]);

  const home = tmp(t, "profile-mcp-codex-");
  fs.writeFileSync(path.join(home, "config.toml"), toml);
  assert.deepEqual(JSON.parse(codexConfigOverride(home)), { mcp_servers: { "agent-hub": { enabled: false }, "second hub": { enabled: false } } });
  // An override the person set is kept and added to.
  assert.deepEqual(JSON.parse(codexConfigOverride(home, JSON.stringify({ model: "x", mcp_servers: { db: { enabled: false } } }))), {
    model: "x",
    mcp_servers: { db: { enabled: false }, "agent-hub": { enabled: false }, "second hub": { enabled: false } },
  });
  const cfg = { command: process.execPath, args: ["codex-acp/dist/index.js"], env: { CODEX_HOME: home } };
  const launch = workerLaunchConfig("codex", cfg);
  assert.equal(launch.env.CODEX_HOME, home);
  assert.deepEqual(JSON.parse(launch.env.CODEX_CONFIG).mcp_servers["agent-hub"], { enabled: false });
  assert.deepEqual(cfg.env, { CODEX_HOME: home }, "the provider config itself is not changed");

  // An orchestrator worker: the hub passes its own `agent-hub` server, which codex-acp would drop as a duplicate of the
  // profile's entry. That entry becomes the hub's server instead of being turned off.
  const nested = { name: "agent-hub", command: "node", args: ["hub/dist/index.js"], env: [{ name: "AGENT_HUB_DEPTH", value: "1" }] };
  const orch = JSON.parse(workerLaunchConfig("codex", cfg, undefined, [nested, { name: "agent-hub-uplink", command: "node", args: [] }]).env.CODEX_CONFIG);
  assert.deepEqual(orch.mcp_servers["agent-hub"], { enabled: true, command: "node", args: ["hub/dist/index.js"], env: { AGENT_HUB_DEPTH: "1" } });
  assert.deepEqual(orch.mcp_servers["second hub"], { enabled: false });

  fs.writeFileSync(path.join(home, "config.toml"), '[mcp_servers.linear]\nurl = "https://mcp.linear.app/mcp"\n');
  assert.equal(workerLaunchConfig("codex", cfg), cfg, "no agent-hub, no override");
});

test("agy: a mirror of ~/.gemini whose mcp_config.json leaves agent-hub out, everything else linked to the real folder", (t) => {
  const real = tmp(t, "profile-mcp-gemini-");
  const hubHome = tmp(t, "profile-mcp-hubhome-");
  // Nothing to filter: agy starts exactly as before.
  assert.equal(agyGeminiDir(real, hubHome), null);
  fs.mkdirSync(path.join(real, "config"));
  fs.mkdirSync(path.join(real, "antigravity-cli", "conversations"), { recursive: true });
  fs.writeFileSync(path.join(real, "antigravity-cli", "conversations", "c1.db"), "conversation");
  fs.writeFileSync(path.join(real, "projects.json"), "{}");
  fs.writeFileSync(path.join(real, "config", "hooks.json"), '{"hooks":{}}');
  fs.writeFileSync(path.join(real, "config", "mcp_config.json"), "");
  assert.equal(agyGeminiDir(real, hubHome), null, "an empty mcp_config.json names no agent-hub");
  // agy accepts comments and trailing commas in this file.
  fs.writeFileSync(
    path.join(real, "config", "mcp_config.json"),
    `{
  // the person's servers
  "mcpServers": {
    "probe": { "command": "node", "args": ["probe.js"], "timeoutSeconds": 60 },
    "agent-hub": { "command": "node", "args": ["example/mcp-agent-hub/dist/index.js"], },
  },
}`,
  );
  const alt = agyGeminiDir(real, hubHome);
  assert.ok(alt && alt.startsWith(hubHome));
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(alt, "config", "mcp_config.json"), "utf8")), {
    mcpServers: { probe: { command: "node", args: ["probe.js"], timeoutSeconds: 60 } },
  });
  // Conversations stay in the real folder: what agy writes through the mirror lands there, and the reverse.
  fs.writeFileSync(path.join(alt, "antigravity-cli", "conversations", "c2.db"), "new");
  assert.equal(fs.readFileSync(path.join(real, "antigravity-cli", "conversations", "c2.db"), "utf8"), "new");
  assert.equal(fs.readFileSync(path.join(alt, "antigravity-cli", "conversations", "c1.db"), "utf8"), "conversation");
  assert.equal(fs.readFileSync(path.join(alt, "config", "hooks.json"), "utf8"), '{"hooks":{}}');
  assert.equal(fs.readFileSync(path.join(alt, "projects.json"), "utf8"), "{}");
  // A launch while the mirror is in use leaves the entries that are already right alone (same file, same link).
  const ino = (f) => fs.statSync(f, { bigint: true }).ino;
  const before = [ino(path.join(alt, "projects.json")), fs.readlinkSync(path.join(alt, "antigravity-cli"))];
  assert.equal(agyGeminiDir(real, hubHome), alt);
  assert.deepEqual([ino(path.join(alt, "projects.json")), fs.readlinkSync(path.join(alt, "antigravity-cli"))], before);
  assert.equal(ino(path.join(alt, "projects.json")), ino(path.join(real, "projects.json")), "a hard link to the real file");
  // Rebuilt at the next launch without touching the real folder.
  fs.writeFileSync(path.join(real, "config", "hooks.json"), '{"hooks":{"Stop":[]}}');
  assert.equal(agyGeminiDir(real, hubHome), alt);
  assert.equal(fs.readFileSync(path.join(alt, "config", "hooks.json"), "utf8"), '{"hooks":{"Stop":[]}}');
  assert.equal(fs.readFileSync(path.join(real, "antigravity-cli", "conversations", "c1.db"), "utf8"), "conversation", "the real conversations are intact");
  assert.ok(fs.existsSync(path.join(real, "config", "mcp_config.json")), "the real mcp_config.json is untouched");
  assert.match(fs.readFileSync(path.join(real, "config", "mcp_config.json"), "utf8"), /agent-hub/);
});

test("agy: a hub-started `agy acp` gets --gemini-dir only when its profile names an agent-hub, and other providers are left alone", (t) => {
  const home = tmp(t, "profile-mcp-agyhome-");
  const run = () => {
    // os.homedir() is read in a child, so the sandbox home stands in for the real one.
    const r = spawnSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `const m = await import(${JSON.stringify(distProfile)});
         const out = {
           agy: m.workerLaunchConfig("antigravity", { command: "C:/x/agy.exe", args: ["acp"] }).args,
           pinned: m.workerLaunchConfig("antigravity", { command: "agy", args: ["acp", "--gemini-dir", "/mine"] }).args,
           cursor: m.workerLaunchConfig("cursor", { command: "cursor-agent", args: ["acp"] }).args,
         };
         console.log(JSON.stringify(out));`,
      ],
      { env: { ...process.env, HOME: home, USERPROFILE: home }, encoding: "utf8" },
    );
    assert.equal(r.status, 0, r.stderr);
    return JSON.parse(r.stdout);
  };
  assert.deepEqual(run().agy, ["acp"], "no ~/.gemini: unchanged");
  fs.mkdirSync(path.join(home, ".gemini", "config"), { recursive: true });
  fs.writeFileSync(path.join(home, ".gemini", "config", "mcp_config.json"), JSON.stringify({ mcpServers: { "agent-hub": { command: "node", args: ["a/dist/index.js"] } } }));
  const out = run();
  assert.equal(out.agy[0], "acp");
  assert.equal(out.agy[1], "--gemini-dir");
  assert.ok(out.agy[2].startsWith(path.join(home, ".agent-hub", "agy-profile")), out.agy[2]);
  assert.deepEqual(out.pinned, ["acp", "--gemini-dir", "/mine"], "a --gemini-dir the person chose is kept");
  assert.deepEqual(out.cursor, ["acp"]);
});
