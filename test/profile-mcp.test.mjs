// Design rule 2: hub-started workers get the profile's MCP servers, minus any second agent-hub, on Claude, Codex and agy.
// Sandbox folders only: nothing here reads or writes the real ~/.claude.json, ~/.codex or ~/.gemini.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { removeDir } from "./fixtures/hub-client.mjs";
import { fileURLToPath, pathToFileURL } from "node:url";
import { AgentRegistry, vendorOfProvider } from "../dist/registry.js";
import {
  agyGeminiDir,
  claudeConfigDir,
  claudeProfileMcpServers,
  codexAgentHubNames,
  codexConfigOverride,
  codexConfigWithout,
  codexHomeMirror,
  isAgentHubServer,
  isTransientMirrorError,
  LaunchRefused,
  MirrorBusyError,
  mirrorFailureReason,
  sweepCodexMirrorAuth,
  withMirrorLock,
  workerLaunchConfig,
  workerLaunchConfigAsync,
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
  assert.ok(isAgentHubServer("hub2", { command: "node", args: ["C:\\zz-nowhere\\mcp-agent-hub\\dist\\index.js"] }));
  assert.ok(isAgentHubServer("hub3", { command: "node", args: ["/home/u/agent-hub-dev/dist/hub.js"] }));
  assert.ok(isAgentHubServer("hub4", { command: "npx", args: ["-y", "openprojects"] }));
  assert.ok(isAgentHubServer("hub4b", { command: "npx", args: ["-y", "mcp-agent-hub@1"] }), "the name before the rename still counts");
  assert.ok(isAgentHubServer("hub4c", { command: "openprojects" }) && isAgentHubServer("hub4d", { command: "npx", args: ["openprojects@latest"] }));
  assert.ok(!isAgentHubServer("other", { command: "npx", args: ["-y", "openprojects-foo"] }));
  assert.ok(isAgentHubServer("hub5", { command: "C:\\Users\\me\\AppData\\Roaming\\npm\\mcp-agent-hub.cmd" }));
  // A checkout in a folder with another name: the package.json beside dist/ says what it is.
  const dir = tmp(t, "profile-mcp-pkg-");
  fs.mkdirSync(path.join(dir, "dist"));
  fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name: "mcp-agent-hub" }));
  assert.ok(isAgentHubServer("orchestrator", { command: "node", args: [path.join(dir, "dist", "index.js")] }));
  fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name: "something-else" }));
  assert.ok(!isAgentHubServer("orchestrator", { command: "node", args: [path.join(dir, "dist", "index.js")] }));
  // Ordinary servers stay.
  assert.ok(!isAgentHubServer("mcp-db", { command: "python", args: ["C:/src/MCP-DB/server.py"] }));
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
          "agent-hub": { type: "stdio", command: "node", args: ["C:/zz-nowhere/mcp-agent-hub/dist/index.js"] },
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
  const acct = path.join(dir, "second");
  fs.mkdirSync(acct);
  fs.writeFileSync(
    path.join(acct, ".claude.json"),
    JSON.stringify({
      mcpServers: {
        probe: { type: "stdio", command: "node", args: ["probe.js"] },
        "agent-hub": { type: "stdio", command: "node", args: ["C:/zz-nowhere/mcp-agent-hub/dist/index.js"] },
      },
    }),
  );
  const reg = new AgentRegistry({
    providers: {
      "claude-2": { command: process.execPath, args: [fixture], env: { FAKE_ACP_STATE: path.join(dir, "cb.json"), CLAUDE_CONFIG_DIR: acct } },
    },
    defaultProvider: "claude-2",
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

test("Codex: the agent-hub entries of config.toml are found in every form TOML allows", () => {
  const toml = [
    'model = "gpt-6.2-sol"',
    "[mcp_servers.linear]",
    'url = "https://mcp.linear.app/mcp"',
    "",
    "[mcp_servers.agent-hub]",
    'command = "node"',
    'args = ["C:\\\\src\\\\mcp-agent-hub\\\\dist\\\\index.js"]',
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

  // A multi-line string may hold brackets and hashes without opening a table or a comment.
  const strings = ['instructions = """', "[mcp_servers.fake]", '# not a comment"""', "[mcp_servers.agent-hub]", 'command = "node"'].join("\n");
  assert.deepEqual(codexAgentHubNames(strings), ["agent-hub"]);
  assert.equal(codexConfigWithout(strings, ["agent-hub"]), ['instructions = """', "[mcp_servers.fake]", '# not a comment"""', ""].join("\n"));

  // What the mirror's config.toml keeps: every line of every other entry, as it was.
  const kept = codexConfigWithout(toml, codexAgentHubNames(toml));
  assert.equal(kept, ['model = "gpt-6.2-sol"', "[mcp_servers.linear]", 'url = "https://mcp.linear.app/mcp"', "", "[mcp_servers.db]", 'command = "python"', 'args = ["server.py"]'].join("\n"));
  const keptOther = codexConfigWithout(other, codexAgentHubNames(other));
  assert.deepEqual(codexAgentHubNames(keptOther), []);
  assert.match(keptOther, /^plain = \{ command = "python"/m);
  assert.match(keptOther, /^mcp_servers\.dotted\.command = "node"/m, "tui.mcp_servers is not a server and stays");
  assert.doesNotMatch(keptOther, /agent-hub|--flag|\[mcp_servers\.multi\]/);
  assert.equal(codexConfigWithout('a = 1\r\nmcp_servers.top.command = "node"\r\nmcp_servers.top.args = ["agent-hub-dev/dist/index.js"]\r\nb = 2\r\n', ["top"]), "a = 1\r\nb = 2\r\n");
});

function codexHome(t, toml) {
  const real = tmp(t, "profile-mcp-codex-");
  fs.writeFileSync(path.join(real, "config.toml"), toml);
  fs.writeFileSync(path.join(real, "auth.json"), '{"tokens":"sandbox"}');
  fs.mkdirSync(path.join(real, "sessions", "2026"), { recursive: true });
  fs.writeFileSync(path.join(real, "sessions", "2026", "rollout-1.jsonl"), "old");
  for (const f of ["state_5.sqlite", "state_5.sqlite-wal", "state_5.sqlite-shm"]) fs.writeFileSync(path.join(real, f), "db");
  return real;
}

const HUB_TOML = [
  'model = "gpt-6.2-sol"',
  "[mcp_servers.probe]",
  'command = "node"',
  'args = ["probe.js"]',
  "[mcp_servers.agent-hub]",
  'command = "node"',
  'args = ["C:/zz-nowhere/mcp-agent-hub/dist/index.js"]',
  "[mcp_servers.orch]",
  'command = "node"',
  'args = ["C:/x/orch/dist/hub.js"]',
].join("\n");

test("Codex: a mirror of CODEX_HOME whose config.toml has no agent-hub, sign-in and sessions linked to the real home", (t) => {
  const hubHome = tmp(t, "profile-mcp-hubhome-");
  // A checkout in a folder with another name, started by dist/hub.js: the package.json says it is an agent-hub.
  const orch = tmp(t, "profile-mcp-orch-");
  fs.mkdirSync(path.join(orch, "dist"));
  fs.writeFileSync(path.join(orch, "package.json"), JSON.stringify({ name: "mcp-agent-hub" }));
  fs.writeFileSync(path.join(orch, "dist", "hub.js"), "");
  const toml = HUB_TOML.replace("C:/x/orch/dist/hub.js", path.join(orch, "dist", "hub.js").replace(/\\/g, "/"));
  const real = codexHome(t, toml);
  assert.deepEqual(codexAgentHubNames(toml), ["agent-hub", "orch"]);

  const alt = codexHomeMirror(real, hubHome)?.dir;
  assert.ok(alt && alt.startsWith(hubHome), alt);
  const mirrored = fs.readFileSync(path.join(alt, "config.toml"), "utf8");
  assert.deepEqual(codexAgentHubNames(mirrored), []);
  assert.match(mirrored, /\[mcp_servers\.probe\]/);
  assert.match(mirrored, /^model = "gpt-6.2-sol"$/m);
  // The sign-in is the real file (a refreshed token reaches both), never a copy.
  const ino = (f) => fs.statSync(f, { bigint: true }).ino;
  assert.equal(ino(path.join(alt, "auth.json")), ino(path.join(real, "auth.json")));
  // Sessions written through the mirror land in the real home; history files the real home lacked are made there.
  fs.writeFileSync(path.join(alt, "sessions", "2026", "rollout-2.jsonl"), "new");
  assert.equal(fs.readFileSync(path.join(real, "sessions", "2026", "rollout-2.jsonl"), "utf8"), "new");
  for (const f of ["archived_sessions", "history.jsonl", "session_index.jsonl"]) assert.ok(fs.existsSync(path.join(real, f)), f);
  fs.appendFileSync(path.join(alt, "session_index.jsonl"), "{}\n");
  assert.equal(fs.readFileSync(path.join(real, "session_index.jsonl"), "utf8"), "{}\n");
  // The databases stay in the real home only (CODEX_SQLITE_HOME), so no WAL is ever split between two folders.
  assert.deepEqual(fs.readdirSync(alt).filter((f) => f.includes("sqlite")), []);
  // The next launch leaves what is right alone; the real home is untouched.
  assert.equal(codexHomeMirror(real, hubHome).dir, alt);
  assert.equal(fs.readFileSync(path.join(real, "config.toml"), "utf8"), toml);
  assert.equal(fs.readFileSync(path.join(real, "sessions", "2026", "rollout-1.jsonl"), "utf8"), "old");

  // Nothing to filter, nothing changes.
  const plain = codexHome(t, '[mcp_servers.probe]\ncommand = "node"\n');
  assert.equal(codexHomeMirror(plain, hubHome), null);
  assert.equal(codexHomeMirror(path.join(hubHome, "no-such-home"), hubHome), null);
  // A keyring sign-in is filed under the CODEX_HOME path, so no mirror for it.
  assert.throws(() => codexHomeMirror(codexHome(t, 'cli_auth_credentials_store = "keyring"\n' + HUB_TOML), hubHome), /keyring/);
});

test("Codex: a hub-started worker gets the mirror as CODEX_HOME, the real home for SQLite, and an orchestrator keeps its nested hub", (t) => {
  const hubHome = tmp(t, "profile-mcp-hubhome-");
  // Every call names the hub's profiles folder, so nothing is written under the real ~/.agent-hub.
  const launchFor = (c, log, servers = []) => workerLaunchConfig("codex", c, log, servers, hubHome);
  const real = codexHome(t, HUB_TOML);
  const cfg = { command: process.execPath, args: ["codex-acp/dist/index.js"], env: { CODEX_HOME: real } };
  const launch = launchFor(cfg);
  assert.ok(launch.env.CODEX_HOME.startsWith(path.join(hubHome, "codex")), launch.env.CODEX_HOME);
  assert.equal(launch.env.CODEX_SQLITE_HOME, process.env.CODEX_SQLITE_HOME ? undefined : real);
  assert.equal(launch.env.CODEX_CONFIG, undefined, "nothing left to turn off per session");
  assert.deepEqual(cfg.env, { CODEX_HOME: real }, "the provider config itself is not changed");
  // An orchestrator: with no agent-hub in the mirror, codex-acp adds the hub's own `agent-hub` server as passed.
  const nested = { name: "agent-hub", command: "node", args: ["hub/dist/index.js"], env: [] };
  const orch = launchFor(cfg, undefined, [nested]);
  assert.equal(orch.env.CODEX_HOME, launch.env.CODEX_HOME);
  assert.equal(orch.env.CODEX_CONFIG, undefined);
  assert.deepEqual(codexAgentHubNames(fs.readFileSync(path.join(orch.env.CODEX_HOME, "config.toml"), "utf8")), []);
  // A CODEX_SQLITE_HOME the person chose is kept.
  assert.equal(launchFor({ ...cfg, env: { ...cfg.env, CODEX_SQLITE_HOME: "/mine" } }).env.CODEX_SQLITE_HOME, "/mine");

  // No mirror possible (keyring sign-in): the entry is still turned off for the session's threads, and the log says why.
  const keyring = codexHome(t, 'cli_auth_credentials_store = "keyring"\n' + HUB_TOML);
  const logs = [];
  const fallback = launchFor({ ...cfg, env: { CODEX_HOME: keyring } }, (m) => logs.push(m), [nested]);
  assert.equal(fallback.env.CODEX_HOME, keyring);
  const override = JSON.parse(fallback.env.CODEX_CONFIG).mcp_servers;
  assert.equal(override["agent-hub"].command, "node", "the orchestrator's nested hub replaces the profile's entry");
  assert.match(logs.join("\n"), /only turned off per session: .*keyring/);

  fs.writeFileSync(path.join(real, "config.toml"), '[mcp_servers.linear]\nurl = "https://mcp.linear.app/mcp"\n');
  assert.equal(launchFor(cfg), cfg, "no agent-hub, no change");
});

test("Codex: the per-session override (the fallback) turns each agent-hub off and keeps an override the person set", (t) => {
  const home = tmp(t, "profile-mcp-codex-");
  fs.writeFileSync(path.join(home, "config.toml"), HUB_TOML);
  assert.deepEqual(JSON.parse(codexConfigOverride(home)), { mcp_servers: { "agent-hub": { enabled: false } } });
  assert.deepEqual(JSON.parse(codexConfigOverride(home, JSON.stringify({ model: "x", mcp_servers: { db: { enabled: false } } }))), {
    model: "x",
    mcp_servers: { db: { enabled: false }, "agent-hub": { enabled: false } },
  });
});

test("agy: a mirror of ~/.gemini whose mcp_config.json leaves agent-hub out, everything else linked to the real folder", (t) => {
  const real = tmp(t, "profile-mcp-gemini-");
  const hubHome = tmp(t, "profile-mcp-hubhome-");
  // Nothing to filter, still a copy: it carries the worker's own settings (review of PR #14, B2), toolPermission strict
  // over the person's own settings.
  fs.mkdirSync(path.join(real, "antigravity-cli"), { recursive: true });
  fs.writeFileSync(path.join(real, "antigravity-cli", "settings.json"), '{ // own\n "model": "m", "toolPermission": "always-proceed" }');
  const bare = agyGeminiDir(real, hubHome);
  assert.ok(bare);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(bare, "config", "mcp_config.json"), "utf8")), { mcpServers: {} });
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(bare, "agent-hub-cli", "settings.json"), "utf8")), { model: "m", toolPermission: "strict" });
  assert.equal(fs.readFileSync(path.join(real, "antigravity-cli", "settings.json"), "utf8").includes("always-proceed"), true, "the person's own file is untouched");
  assert.equal(agyGeminiDir(path.join(real, "missing"), hubHome), null, "no .gemini at all: nothing to copy");
  fs.rmSync(path.join(real, "antigravity-cli"), { recursive: true, force: true });
  fs.mkdirSync(path.join(real, "config"));
  fs.mkdirSync(path.join(real, "antigravity-cli", "conversations"), { recursive: true });
  fs.writeFileSync(path.join(real, "antigravity-cli", "conversations", "c1.db"), "conversation");
  fs.writeFileSync(path.join(real, "projects.json"), "{}");
  fs.writeFileSync(path.join(real, "config", "hooks.json"), '{"hooks":{}}');
  fs.writeFileSync(path.join(real, "config", "mcp_config.json"), "");
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(agyGeminiDir(real, hubHome), "config", "mcp_config.json"), "utf8")), { mcpServers: {} }, "an empty mcp_config.json names no agent-hub");
  // agy accepts comments and trailing commas in this file.
  fs.writeFileSync(
    path.join(real, "config", "mcp_config.json"),
    `{
  // the person's servers
  "mcpServers": {
    "probe": { "command": "node", "args": ["probe.js"], "timeoutSeconds": 60 },
    "agent-hub": { "command": "node", "args": ["C:/zz-nowhere/mcp-agent-hub/dist/index.js"], },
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
      { env: { ...Object.fromEntries(Object.entries(process.env).filter(([k]) => k !== "AGENT_HUB_STATE_DIR")), HOME: home, USERPROFILE: home }, encoding: "utf8" },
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
  assert.ok(out.agy[2].startsWith(path.join(home, ".agent-hub", "runs", "profiles", "agy")), out.agy[2]);
  assert.deepEqual(out.pinned, ["acp", "--gemini-dir", "/mine"], "a --gemini-dir the person chose is kept");
  assert.deepEqual(out.cursor, ["acp"]);
});

test("audit 15 F3: entries whose name and path do not say agent-hub are still recognised", (t) => {
  // A checkout in a folder with another name, a junction onto it, wrapper scripts beside it.
  const root = tmp(t, "profile-mcp-f3-");
  const hub = path.join(root, "dir with spaces", "tools");
  fs.mkdirSync(path.join(hub, "dist"), { recursive: true });
  fs.mkdirSync(path.join(hub, "src"));
  fs.mkdirSync(path.join(hub, "node_modules", "dep"), { recursive: true });
  fs.writeFileSync(path.join(hub, "package.json"), JSON.stringify({ name: "mcp-agent-hub" }));
  for (const f of ["dist/hub.js", "dist/index.js", "src/index.ts"]) fs.writeFileSync(path.join(hub, f), "");
  fs.writeFileSync(path.join(hub, "node_modules", "dep", "package.json"), JSON.stringify({ name: "dep" }));
  fs.writeFileSync(path.join(hub, "node_modules", "dep", "server.js"), "");
  const link = path.join(root, "orch");
  fs.symlinkSync(hub, link, "junction");
  fs.writeFileSync(path.join(root, "start-hub.cmd"), `@echo off\r\nnode "%~dp0dir with spaces\\tools\\dist\\hub.js" %*\r\n`);
  fs.writeFileSync(path.join(root, "start-hub.ps1"), `& node "$PSScriptRoot/orch/dist/index.js" @args\n`);
  fs.writeFileSync(path.join(root, "start-npx.cmd"), "npx -y openprojects@latest\r\n");
  fs.writeFileSync(path.join(root, "start-other.cmd"), `node "%~dp0dir with spaces\\tools\\node_modules\\dep\\server.js"\r\n`);

  const caught = {
    "dist/hub.js in a folder with another name": ["orch", { command: "node", args: [path.join(hub, "dist", "hub.js")] }],
    "dist/hub.js through a junction": ["orch", { command: "node", args: [path.join(link, "dist", "hub.js")] }],
    "one string: cmd /c \"npx -y openprojects\"": ["orch", { command: "cmd", args: ["/c", '"npx -y openprojects"'] }],
    "the whole command line as the command": ["orch", { command: 'cmd /c "npx -y openprojects"' }],
    "relative path with a cwd": ["orch", { command: "node", args: ["dist/index.js"], cwd: hub }],
    "relative .\\dist\\index.js with a cwd": ["orch", { command: "node", args: [".\\dist\\index.js"], cwd: link }],
    "npx tsx src/index.ts": ["orch", { command: "npx", args: ["tsx", path.join(hub, "src", "index.ts")] }],
    "a file: URL": ["orch", { command: "node", args: [pathToFileURL(path.join(link, "dist", "hub.js")).href] }],
    ".cmd wrapper": ["orch", { command: path.join(root, "start-hub.cmd") }],
    ".ps1 wrapper run by pwsh": ["orch", { command: "pwsh", args: ["-File", path.join(root, "start-hub.ps1")] }],
    "wrapper around npx": ["orch", { command: path.join(root, "start-npx.cmd") }],
    "an AGENT_HUB_* setting in env": ["orch", { command: "node", args: ["x.js"], env: { AGENT_HUB_CLIENT_CLI: "codex" } }],
    "the same, as the ACP env list": ["orch", { command: "node", args: ["x.js"], env: [{ name: "AGENT_HUB_DEPTH", value: "0" }] }],
    "name agenthub": ["agenthub", { command: "node", args: ["x.js"] }],
    "name my-agent-hub": ["my-agent-hub", { command: "node", args: ["x.js"] }],
    "name Agent Hub": ["Agent Hub", { command: "node", args: ["x.js"] }],
  };
  for (const [what, [name, spec]] of Object.entries(caught)) assert.ok(isAgentHubServer(name, spec), what);

  const kept = {
    "a dependency inside the checkout has its own package.json": ["dep", { command: "node", args: [path.join(hub, "node_modules", "dep", "server.js")] }],
    "a wrapper that starts something else": ["other", { command: path.join(root, "start-other.cmd") }],
    "a relative path without a cwd is not guessed": ["rel", { command: "node", args: ["dist/index.js"] }],
    "an ordinary server": ["mcp-db", { command: "python", args: ["C:/src/MCP-DB/server.py"], env: { DB_URL: "x" } }],
    "an http server": ["linear", { type: "http", url: "https://mcp.linear.app/mcp" }],
  };
  for (const [what, [name, spec]] of Object.entries(kept)) assert.ok(!isAgentHubServer(name, spec), what);

  // Codex hands the reader's cwd and env names on too.
  const toml = [
    "[mcp_servers.orch]",
    'command = "node"',
    'args = ["dist/hub.js"]',
    `cwd = ${JSON.stringify(link)}`,
    "[mcp_servers.marked]",
    'command = "node"',
    'args = ["x.js"]',
    "[mcp_servers.marked.env]",
    'AGENT_HUB_CLIENT_CLI = "codex"',
    "[mcp_servers]",
    `inline = { command = "node", args = ["dist/index.js"], cwd = ${JSON.stringify(hub)} }`,
    'inline_env = { command = "node", args = ["y.js"], env = { AGENT_HUB_DEPTH = "0" } }',
    'plain = { command = "node", args = ["dist/index.js"], env = { OTHER = "1" } }',
  ].join("\n");
  assert.deepEqual(codexAgentHubNames(toml), ["orch", "marked", "inline", "inline_env"]);
});

test("audit 15 F5: a registry starts Codex on a mirror in its own state dir, never the real ~/.agent-hub", async (t) => {
  const dir = tmp(t, "profile-mcp-f5-");
  const real = codexHome(t, HUB_TOML);
  const envOut = path.join(dir, "env.json");
  const reg = new AgentRegistry({
    providers: {
      codex: { command: process.execPath, args: [fixture], env: { FAKE_ACP_STATE: path.join(dir, "cx.json"), FAKE_ACP_ENV_OUT: envOut, CODEX_HOME: real } },
    },
    defaultProvider: "codex",
    permissionMode: "auto",
    stateDir: path.join(dir, "runs"),
    maxEvents: 1000,
    eventsPort: 0,
    updateCheck: false,
    autoUpdate: false,
    hubDepth: 0,
    maxNestingDepth: 2,
  });
  await reg.spawn({ name: "cx", cwd: dir });
  await reg.shutdown();
  const env = JSON.parse(fs.readFileSync(envOut, "utf8"));
  assert.ok(env.CODEX_HOME.startsWith(path.join(dir, "runs", "profiles", "codex")), env.CODEX_HOME);
  assert.deepEqual(codexAgentHubNames(fs.readFileSync(path.join(env.CODEX_HOME, "config.toml"), "utf8")), []);
  if (!process.env.CODEX_SQLITE_HOME) assert.equal(env.CODEX_SQLITE_HOME, real);
  // The default for a caller that names no hub follows AGENT_HUB_STATE_DIR.
  const r = spawnSync(
    process.execPath,
    ["--input-type=module", "-e", `const m = await import(${JSON.stringify(distProfile)}); console.log(m.defaultProfileDir());`],
    { env: { ...process.env, AGENT_HUB_STATE_DIR: dir }, encoding: "utf8" },
  );
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout.trim(), path.join(dir, "profiles"));
});

test("review: a server that only mentions the hub, or sits next to it, is not dropped", (t) => {
  const root = tmp(t, "profile-mcp-fp-");
  const hub = path.join(root, "mcp-agent-hub");
  fs.mkdirSync(path.join(hub, "docs"), { recursive: true });
  fs.mkdirSync(path.join(hub, "tools"));
  fs.writeFileSync(path.join(hub, "package.json"), JSON.stringify({ name: "mcp-agent-hub" }));
  const kept = {
    "a filesystem server rooted in a hub checkout": ["fs", { command: "npx", args: ["-y", "@modelcontextprotocol/server-filesystem", path.join(hub, "docs")] }],
    "a script elsewhere in the checkout": ["tool", { command: "node", args: [path.join(hub, "tools", "lint.mjs")] }],
    "a cwd inside the checkout": ["db", { command: "python", args: ["server.py"], cwd: path.join(hub, "tools") }],
    "a bare agent-hub word inside a longer argument": ["proxy", { command: "proxy", args: ["--exclude agent-hub"] }],
    "an env value naming the hub": ["proxy2", { command: "proxy", args: ["x"], env: { TARGET: "agent-hub" } }],
    "agent-hubspot": ["agent-hubspot", { command: "node", args: ["x.js"] }],
    "reagent-hub": ["reagent-hub", { command: "node", args: ["x.js"] }],
  };
  for (const [what, [name, spec]] of Object.entries(kept)) assert.ok(!isAgentHubServer(name, spec), what);
  // Codex: a cwd or an env value is not read as an argument.
  const toml = [
    "[mcp_servers.fs]",
    'command = "npx"',
    `args = ["-y", "@modelcontextprotocol/server-filesystem", ${JSON.stringify(path.join(hub, "docs"))}]`,
    "[mcp_servers.db]",
    'command = "python"',
    'args = ["server.py"]',
    `cwd = ${JSON.stringify(path.join(hub, "tools"))}`,
    'env = { TARGET = "agent-hub" }',
  ].join("\n");
  assert.deepEqual(codexAgentHubNames(toml), []);
});

test("review: the TOML filter keeps the next table's comments and handles a top-level mcp_servers table", () => {
  const toml = [
    "[mcp_servers.agent-hub]",
    'command = "node"',
    'args = ["C:/x/mcp-agent-hub/dist/index.js"]',
    "",
    "# the database server",
    "[mcp_servers.db]",
    'command = "python"',
  ].join("\n");
  assert.equal(codexConfigWithout(toml, ["agent-hub"]), ["# the database server", "[mcp_servers.db]", 'command = "python"'].join("\n"));
  const root = [
    'model = "x"',
    'mcp_servers = { agent-hub = { command = "node", args = ["C:/x/mcp-agent-hub/dist/index.js"] }, db = { command = "python", args = ["a, b"] } }',
    "",
  ].join("\n");
  assert.deepEqual(codexAgentHubNames(root), ["agent-hub"]);
  const out = codexConfigWithout(root, ["agent-hub"]);
  assert.equal(out, ['model = "x"', 'mcp_servers = { db = { command = "python", args = ["a, b"] } }', ""].join("\n"));
  assert.deepEqual(codexAgentHubNames(out), []);
});

test("review: the Codex mirror drops what the real home dropped, keeps what Codex wrote in it, and never overwrites a newer sign-in", (t) => {
  const hubHome = tmp(t, "profile-mcp-hubhome-");
  const real = codexHome(t, HUB_TOML);
  fs.writeFileSync(path.join(real, "AGENTS.md"), "global rules");
  const alt = codexHomeMirror(real, hubHome).dir;
  assert.equal(fs.readFileSync(path.join(alt, "AGENTS.md"), "utf8"), "global rules");
  // Codex writes a file and a folder inside the mirror that the real home lacks.
  fs.writeFileSync(path.join(alt, "mine.txt"), "worker data");
  fs.mkdirSync(path.join(alt, "rules"));
  fs.writeFileSync(path.join(alt, "rules", "default.rules"), "allow");
  // The person deletes AGENTS.md and logs out.
  fs.rmSync(path.join(real, "AGENTS.md"));
  fs.rmSync(path.join(real, "auth.json"));
  fs.mkdirSync(path.join(real, "rules"));
  codexHomeMirror(real, hubHome);
  assert.ok(!fs.existsSync(path.join(alt, "AGENTS.md")), "a deleted AGENTS.md is gone from the mirror");
  assert.ok(!fs.existsSync(path.join(alt, "auth.json")), "a logout reaches the mirror");
  assert.equal(fs.readFileSync(path.join(alt, "mine.txt"), "utf8"), "worker data", "what Codex wrote in the mirror stays");
  const aside = fs.readdirSync(alt).find((e) => e.startsWith("rules.mirror-only-"));
  assert.ok(aside, "a folder Codex made is renamed aside, not deleted, when the real home gets one");
  assert.equal(fs.readFileSync(path.join(alt, aside, "default.rules"), "utf8"), "allow");
  assert.equal(fs.readlinkSync(path.join(alt, "rules")).replace(/[\\/]+$/, "").toLowerCase(), path.join(real, "rules").toLowerCase());
  // A sign-in refreshed only in the mirror (its own, newer file) is never replaced by the older real one.
  fs.writeFileSync(path.join(real, "auth.json"), "old");
  fs.writeFileSync(path.join(alt, "auth.json"), "newer");
  const later = new Date(Date.now() + 60_000);
  fs.utimesSync(path.join(alt, "auth.json"), later, later);
  assert.throws(() => codexHomeMirror(real, hubHome), /newer/);
  assert.equal(fs.readFileSync(path.join(alt, "auth.json"), "utf8"), "newer");
  // A profile with its own sqlite_home keeps it: the launch does not set CODEX_SQLITE_HOME.
  const own = codexHome(t, 'sqlite_home = "C:/db"\n' + HUB_TOML);
  const launch = workerLaunchConfig("codex", { command: "node", args: ["codex-acp"], env: { CODEX_HOME: own } }, undefined, [], hubHome);
  assert.ok(launch.env.CODEX_HOME.startsWith(path.join(hubHome, "codex")));
  assert.equal(launch.env.CODEX_SQLITE_HOME, undefined);
});

/** A checkout of the hub in a folder whose name says nothing, as package.json `main` and `bin` point at dist/index.js. */
function hubCheckout(t, prefix = "profile-mcp-r16-") {
  const root = tmp(t, prefix);
  const hub = path.join(root, "tools", "hub2");
  for (const d of ["dist", "src", "scripts"]) fs.mkdirSync(path.join(hub, d), { recursive: true });
  fs.writeFileSync(
    path.join(hub, "package.json"),
    JSON.stringify({ name: "mcp-agent-hub", main: "dist/index.js", bin: { "mcp-agent-hub": "dist/index.js" }, scripts: { start: "node dist/index.js", dev: "tsx src/index.ts", build: "tsc -p tsconfig.json", test: "node test/run-tests.mjs" } }),
  );
  for (const f of ["dist/index.js", "dist/hub.js", "src/index.ts", "scripts/tool.js"]) fs.writeFileSync(path.join(hub, f), "");
  const other = path.join(root, "eslint-mcp");
  fs.mkdirSync(other);
  fs.writeFileSync(path.join(other, "package.json"), JSON.stringify({ name: "eslint-mcp", scripts: { start: "node index.js" } }));
  fs.writeFileSync(path.join(other, "index.js"), "");
  return { root, hub, other };
}

test("audit 16 R16-1: what other servers are handed (a hub checkout, --exclude agent-hub, a file of a checkout) is their data, and they are kept", (t) => {
  const { root, hub, other } = hubCheckout(t);
  const named = path.join(root, "mcp-agent-hub");
  fs.mkdirSync(path.join(named, "dist"), { recursive: true });
  fs.writeFileSync(path.join(named, "package.json"), JSON.stringify({ name: "mcp-agent-hub" }));
  fs.writeFileSync(path.join(root, "start-fs.cmd"), `@npx -y @modelcontextprotocol/server-filesystem "%~dp0mcp-agent-hub"\r\n`);
  const probe = path.join(root, "probe.mjs");
  fs.writeFileSync(probe, "");
  const fsServer = (dir, extra = {}) => ({ command: "npx", args: ["-y", "@modelcontextprotocol/server-filesystem", dir], ...extra });
  const kept = {
    "a filesystem server on a folder named mcp-agent-hub": fsServer(named),
    "the same with back slashes": fsServer("C:\\zz-nowhere\\mcp-agent-hub"),
    "the same with forward slashes": fsServer("C:/zz-nowhere/mcp-agent-hub"),
    "a filesystem server on a renamed checkout": fsServer(hub),
    "a filesystem server on the checkout's dist/index.js": fsServer(path.join(named, "dist", "index.js")),
    "a filesystem server on `.` with its cwd in the checkout": fsServer(".", { cwd: hub }),
    "a git server on a hub checkout": { command: "uvx", args: ["mcp-server-git", "--repository", "C:/zz-nowhere/mcp-agent-hub"] },
    "a linter given a file of the checkout's src": { command: "node", args: [path.join(other, "index.js"), path.join(hub, "src", "index.ts")] },
    "a linter given the checkout's dist/index.js": { command: "node", args: [path.join(other, "index.js"), path.join(hub, "dist", "index.js")] },
    "--exclude agent-hub as two arguments": { command: "node", args: [probe, "--exclude", "agent-hub"] },
    "--exclude agent-hub as one": { command: "proxy", args: ["--exclude agent-hub"] },
    "an npx server whose argument names the package": { command: "npx", args: ["-y", "some-proxy", "--exclude", "mcp-agent-hub"] },
    "the round 16 fs-on-hub probe": { command: "node", args: [probe, "C:/zz-nowhere/mcp-agent-hub"] },
    "a server whose cwd is in the checkout": { command: "node", args: [probe], cwd: hub },
    "a script of the checkout outside dist and src": { command: "node", args: [path.join(hub, "scripts", "tool.js")] },
    "a wrapper that hands the checkout to a filesystem server": { command: path.join(root, "start-fs.cmd") },
    "npm start of another package": { command: "npm", args: ["start"], cwd: other },
    "node -e code that reads the checkout": { command: "node", args: ["-e", "require('fs').readdirSync('C:/zz-nowhere/mcp-agent-hub')"] },
  };
  for (const [what, spec] of Object.entries(kept)) assert.ok(!isAgentHubServer("server", spec), what);
  // Claude and Codex read the same entries through their own profiles.
  const profile = tmp(t, "profile-mcp-r16-claude-");
  fs.writeFileSync(
    path.join(profile, ".claude.json"),
    JSON.stringify({ mcpServers: { "fs-on-hub": { type: "stdio", ...kept["the round 16 fs-on-hub probe"] }, excl: { type: "stdio", ...kept["--exclude agent-hub as two arguments"] } } }),
  );
  assert.deepEqual(claudeProfileMcpServers(profile, undefined).dropped, []);
  const toml = [
    "[mcp_servers.fs-on-hub]",
    'command = "node"',
    `args = [${JSON.stringify(probe)}, "C:/zz-nowhere/mcp-agent-hub"]`,
    "[mcp_servers.excl]",
    'command = "node"',
    `args = [${JSON.stringify(probe)}, "--exclude", "agent-hub"]`,
  ].join("\n");
  assert.deepEqual(codexAgentHubNames(toml), []);
});

test("audit 16 R16-2: a hub started from its folder, without an extension, by npm start, from a git ref or a tarball is dropped", (t) => {
  const { root, hub } = hubCheckout(t);
  const bs = (p) => p.replace(/\//g, "\\");
  const npx = (spec) => ({ command: "npx", args: ["-y", spec] });
  const caught = {
    "node <checkout>: package.json main": { command: "node", args: [hub] },
    "node <checkout>\\dist": { command: "node", args: [bs(path.join(hub, "dist"))] },
    "node <checkout>\\dist\\index without .js": { command: "node", args: [bs(path.join(hub, "dist", "index"))] },
    "node dist/index with cwd": { command: "node", args: ["dist/index"], cwd: hub },
    "node dist with cwd": { command: "node", args: ["dist"], cwd: hub },
    "node . with cwd": { command: "node", args: ["."], cwd: hub },
    "node ..\\hub2 from a sibling cwd": { command: "node", args: ["..\\hub2"], cwd: path.join(root, "tools", "x") },
    "npm start --prefix <checkout>": { command: "npm", args: ["start", "--prefix", hub] },
    "npm --prefix=<checkout> run dev": { command: "npm", args: [`--prefix=${hub}`, "run", "dev"] },
    "npm start with cwd": { command: "npm", args: ["start"], cwd: hub },
    "npm run start with cwd under the checkout": { command: "npm", args: ["run", "start"], cwd: path.join(hub, "scripts") },
    "pnpm start with cwd": { command: "pnpm", args: ["start"], cwd: hub },
    "npm.cmd start through cmd /c": { command: "cmd", args: ["/c", "npm.cmd start"], cwd: hub },
    "cd into the checkout then node": { command: "cmd", args: ["/c", `cd /d "${hub}" && node dist\\index.js`] },
    "npx github:owner/mcp-agent-hub#branch": npx("github:owner/mcp-agent-hub#feat/x"),
    "npx github:owner/mcp-agent-hub#main": npx("github:owner/mcp-agent-hub#main"),
    "npx owner/mcp-agent-hub#main": npx("owner/mcp-agent-hub#main"),
    "npx git+https URL": npx("git+https://github.com/owner/mcp-agent-hub.git"),
    "npx git+ssh URL with a ref": npx("git+ssh://git@github.com:owner/mcp-agent-hub.git#main"),
    "npx codeload tarball": npx("https://codeload.github.com/owner/mcp-agent-hub/tar.gz/main"),
    "npx registry tarball": npx("https://registry.npmjs.org/mcp-agent-hub/-/mcp-agent-hub-0.2.0.tgz"),
    "npx a local checkout": npx(hub),
    "npm exec --package <git url>": { command: "npm", args: ["exec", "--package=github:owner/mcp-agent-hub#main", "--", "mcp-agent-hub"] },
    "cross-env then node": { command: "cross-env", args: ["FOO=1", "node", path.join(hub, "dist", "index.js")] },
    "node npx-cli.js -y mcp-agent-hub": { command: "node", args: ["C:/Program Files/nodejs/node_modules/npm/bin/npx-cli.js", "-y", "openprojects"] },
    "node --import <checkout file>": { command: "node", args: ["--import", pathToFileURL(path.join(hub, "dist", "index.js")).href, "-e", "0"] },
    "bun run <checkout file>": { command: "bun", args: ["run", path.join(hub, "dist", "index.js")] },
    "bunx mcp-agent-hub": { command: "bunx", args: ["mcp-agent-hub"] },
  };
  for (const [what, spec] of Object.entries(caught)) assert.ok(isAgentHubServer("server", spec), what);
  // A relative path without a cwd is still not guessed, and a package that is not the hub is not one.
  assert.ok(!isAgentHubServer("server", { command: "node", args: ["."] }));
  assert.ok(!isAgentHubServer("server", npx("github:someone/other-hub#main")));
  assert.ok(!isAgentHubServer("server", npx("https://codeload.github.com/someone/mcp-agent-hubspot/tar.gz/main")));
});

test("audit 16: Codex config.toml is read for what each entry launches, whatever the order of its keys and the form of its strings", (t) => {
  const { hub } = hubCheckout(t);
  const forms = {
    "args before command": `[mcp_servers.orch]\nargs = ["-y", "openprojects"]\ncommand = "npx"\n`,
    "a multi-line literal string": `[mcp_servers.orch]\ncommand = "node"\nargs = ['''\n${hub}\\dist\\hub.js''']\n`,
    "a unicode escape": `[mcp_servers.orch]\ncommand = "npx"\nargs = ["-y", "mcp-agent-\\u0068ub"]\n`,
    "a folder run with cwd": `[mcp_servers.orch]\ncommand = "node"\nargs = ["."]\ncwd = ${JSON.stringify(hub)}\n`,
  };
  for (const [what, toml] of Object.entries(forms)) assert.deepEqual(codexAgentHubNames(toml), ["orch"], what);
});

test("audit 16 R16-5: Codex's skills and plugins folders are made in the real home and linked, so what a worker installs reaches the person", (t) => {
  const hubHome = tmp(t, "profile-mcp-hubhome-");
  const real = codexHome(t, HUB_TOML);
  const mirror = codexHomeMirror(real, hubHome);
  t.after(() => mirror.release());
  for (const d of ["skills", "plugins"]) {
    assert.ok(fs.statSync(path.join(real, d)).isDirectory(), d);
    assert.equal(fs.readlinkSync(path.join(mirror.dir, d)).replace(/[\\/]+$/, "").toLowerCase(), path.join(real, d).toLowerCase(), d);
  }
  fs.mkdirSync(path.join(mirror.dir, "skills", "my-skill"));
  assert.ok(fs.existsSync(path.join(real, "skills", "my-skill")));
  // Per-install state is not made in the real home.
  for (const f of [".sandbox", "installation_id"]) assert.ok(!fs.existsSync(path.join(real, f)), f);
});

test("audit 16 R16-6: a mirror keeps its auth.json link only while a Codex worker runs on it", (t) => {
  const hubHome = tmp(t, "profile-mcp-hubhome-");
  const real = codexHome(t, HUB_TOML);
  const realAuth = path.join(real, "auth.json");
  const nlink = () => fs.statSync(realAuth).nlink;
  assert.equal(nlink(), 1);
  const a = codexHomeMirror(real, hubHome);
  const b = codexHomeMirror(real, hubHome);
  const altAuth = path.join(a.dir, "auth.json");
  assert.equal(nlink(), 2);
  a.release();
  assert.ok(fs.existsSync(altAuth), "another worker still runs on this mirror");
  a.release(); // twice is once
  b.release();
  assert.ok(!fs.existsSync(altAuth), "the last worker out takes the link with it");
  assert.equal(nlink(), 1);
  assert.equal(fs.readFileSync(realAuth, "utf8"), '{"tokens":"sandbox"}', "the real sign-in is untouched");

  // Through workerLaunchConfig, as the hub starts a worker.
  let release;
  const launch = workerLaunchConfig("codex", { command: "node", args: ["codex-acp"], env: { CODEX_HOME: real } }, undefined, [], hubHome, (r) => (release = r));
  assert.equal(launch.env.CODEX_HOME, a.dir);
  assert.equal(nlink(), 2);
  release();
  assert.equal(nlink(), 1);

  // A hub killed outright leaves its lease and link; the next hub's start sweeps them. A lease of a live hub is respected.
  const c = codexHomeMirror(real, hubHome);
  const leases = path.join(c.dir, ".agent-hub-leases");
  const own = fs.readdirSync(leases);
  for (const f of own) fs.renameSync(path.join(leases, f), path.join(leases, `${process.ppid}-1`));
  assert.deepEqual(sweepCodexMirrorAuth(hubHome), [], "the parent process is alive: its worker keeps the link");
  assert.equal(nlink(), 2);
  fs.renameSync(path.join(leases, `${process.ppid}-1`), path.join(leases, "999999999-1"));
  assert.deepEqual(sweepCodexMirrorAuth(hubHome), [c.dir]);
  assert.equal(nlink(), 1);
  assert.deepEqual(fs.readdirSync(leases), [], "the stale lease goes too");
  c.release();
  assert.equal(nlink(), 1);

  // A sign-in refreshed only in the mirror (its own, newer file) is never removed; one Codex wrote itself is not ours.
  const d = codexHomeMirror(real, hubHome);
  fs.rmSync(altAuth);
  fs.writeFileSync(altAuth, "newer");
  const later = new Date(Date.now() + 60_000);
  fs.utimesSync(altAuth, later, later);
  d.release();
  assert.equal(fs.readFileSync(altAuth, "utf8"), "newer");
  assert.deepEqual(sweepCodexMirrorAuth(hubHome), []);
  assert.equal(fs.readFileSync(altAuth, "utf8"), "newer");
});

test("audit 16 R16-6: a registry's Codex worker leaves no auth.json link once it is stopped", async (t) => {
  const dir = tmp(t, "profile-mcp-r16-reg-");
  const real = codexHome(t, HUB_TOML);
  const reg = new AgentRegistry({
    providers: { codex: { command: process.execPath, args: [fixture], env: { FAKE_ACP_STATE: path.join(dir, "cx.json"), CODEX_HOME: real } } },
    defaultProvider: "codex",
    permissionMode: "auto",
    stateDir: path.join(dir, "runs"),
    maxEvents: 1000,
    eventsPort: 0,
    updateCheck: false,
    autoUpdate: false,
    hubDepth: 0,
    maxNestingDepth: 2,
  });
  const realAuth = path.join(real, "auth.json");
  await reg.spawn({ name: "cx", cwd: dir });
  assert.equal(fs.statSync(realAuth).nlink, 2, "linked while the worker runs");
  await reg.shutdown();
  const end = Date.now() + 10_000;
  while (fs.statSync(realAuth).nlink !== 1 && Date.now() < end) await new Promise((r) => setTimeout(r, 50));
  assert.equal(fs.statSync(realAuth).nlink, 1, "the link went with the worker");
});

test("PR #8 review 1: a program found on PATH is never read as a file of the cwd, even a cwd in a hub's src or dist", (t) => {
  const { hub } = hubCheckout(t);
  for (const cwd of [path.join(hub, "src"), path.join(hub, "dist")]) {
    const kept = {
      "uvx mcp-server-git": { command: "uvx", args: ["mcp-server-git", "--repository", "."], cwd },
      "python -m my_server": { command: "python", args: ["-m", "my_server"], cwd },
      "npx server-filesystem .": { command: "npx", args: ["-y", "@modelcontextprotocol/server-filesystem", "."], cwd },
      "npx some-server": { command: "npx", args: ["-y", "some-server"], cwd },
    };
    for (const [what, spec] of Object.entries(kept)) assert.ok(!isAgentHubServer("server", spec), `${what} in ${cwd}`);
  }
  // A command that reads as a path is still a file: the hub's own script run directly, relative to the cwd.
  assert.ok(isAgentHubServer("server", { command: "./index.js", cwd: path.join(hub, "dist") }));
});

test("PR #8 review 2: node options with values, env options, cmd's if, and a spaced program path still reach the hub's script", (t) => {
  const { root, hub } = hubCheckout(t);
  const entry = path.join(hub, "dist", "index.js");
  const caught = {
    "node --disable-warning X": { command: "node", args: ["--disable-warning", "ExperimentalWarning", entry] },
    "node --unhandled-rejections strict": { command: "node", args: ["--unhandled-rejections", "strict", entry] },
    "node --max-old-space-size 4096": { command: "node", args: ["--max-old-space-size", "4096", entry] },
    "an option this reader does not know, with a value": { command: "node", args: ["--some-future-opt", "value", entry] },
    "a boolean option": { command: "node", args: ["--no-warnings", entry] },
    "env -u FOO": { command: "env", args: ["-u", "FOO", "node", entry] },
    "env -uFOO": { command: "env", args: ["-uFOO", "node", entry] },
    "env -S one string": { command: "env", args: ["-S", `node ${entry}`] },
    "env -C <hub> with a relative script": { command: "env", args: ["-C", hub, "node", "dist/index.js"] },
    "cmd /c if exist X node <hub>": { command: "cmd", args: ["/c", `if exist "${hub}" node "${entry}"`] },
    "cmd /c if not exist X, separate words": { command: "cmd", args: ["/c", "if", "not", "exist", "C:\\nope", "node", entry] },
    "cmd /c if a==b": { command: "cmd", args: ["/c", `if 1==1 node "${entry}"`] },
    "C:\\Program Files\\nodejs\\node, no .exe": { command: "C:\\Program Files\\nodejs\\node", args: [entry] },
  };
  for (const [what, spec] of Object.entries(caught)) assert.ok(isAgentHubServer("server", spec), what);
  // The value of an option and the data after the script are still not the script.
  const probe = path.join(root, "probe.js");
  fs.writeFileSync(probe, "");
  assert.ok(!isAgentHubServer("server", { command: "node", args: ["--disable-warning", "X", probe, "C:/zz-nowhere/mcp-agent-hub"] }));
  assert.ok(!isAgentHubServer("server", { command: "node", args: ["--title", "C:/zz-nowhere/mcp-agent-hub", probe] }));
});

test("PR #8 review 6: after a launcher's --, only a program this reader follows is a launch; other words are data", (t) => {
  const { hub } = hubCheckout(t);
  const kept = {
    "grep -- agent-hub": { command: "grep", args: ["--", "agent-hub"] },
    "proxy -- a folder named mcp-agent-hub that is not here": { command: "proxy", args: ["--", "C:/nowhere/mcp-agent-hub"] },
  };
  for (const [what, spec] of Object.entries(kept)) assert.ok(!isAgentHubServer("server", spec), what);
  assert.ok(isAgentHubServer("server", { command: "mcp-proxy", args: ["--", "node", path.join(hub, "dist", "index.js")] }));
  assert.ok(isAgentHubServer("server", { command: "dotenv", args: ["-e", ".env", "--", "npx", "-y", "openprojects"] }));
});

test("PR #8 review 3: the start-up sweep never removes a mirror's own auth.json when the mirror does not name its real home", (t) => {
  const hubHome = tmp(t, "profile-mcp-hubhome-");
  const real = codexHome(t, HUB_TOML);
  const m = codexHomeMirror(real, hubHome);
  m.release();
  const altAuth = path.join(m.dir, "auth.json");
  // A mirror from before .agent-hub-home, whose auth.json Codex refreshed in the mirror alone (its own file).
  fs.rmSync(path.join(m.dir, ".agent-hub-home"));
  fs.writeFileSync(altAuth, "refreshed in the mirror");
  assert.deepEqual(sweepCodexMirrorAuth(hubHome), []);
  assert.equal(fs.readFileSync(altAuth, "utf8"), "refreshed in the mirror");
  // The same mirror with auth.json still a hard link to the real one: that is the hub's link, and it goes.
  fs.rmSync(altAuth);
  fs.linkSync(path.join(real, "auth.json"), altAuth);
  assert.deepEqual(sweepCodexMirrorAuth(hubHome), [m.dir]);
  assert.ok(!fs.existsSync(altAuth));
  assert.equal(fs.statSync(path.join(real, "auth.json")).nlink, 1);
});

test("PR #8 review 5: a Codex worker whose spawn throws gives its mirror lease back", async (t) => {
  const dir = tmp(t, "profile-mcp-r16-spawn-");
  const real = codexHome(t, HUB_TOML);
  const reg = new AgentRegistry({
    // A NUL in the command makes child_process.spawn throw at once, after the mirror was made.
    providers: { codex: { command: process.execPath + "\0", args: [fixture], env: { CODEX_HOME: real } } },
    defaultProvider: "codex",
    permissionMode: "auto",
    stateDir: path.join(dir, "runs"),
    maxEvents: 1000,
    eventsPort: 0,
    updateCheck: false,
    autoUpdate: false,
    hubDepth: 0,
    maxNestingDepth: 2,
  });
  await assert.rejects(reg.spawn({ name: "cx", cwd: dir }));
  await reg.shutdown();
  assert.equal(fs.statSync(path.join(real, "auth.json")).nlink, 1, "the link went with the lease");
  const mirrors = path.join(dir, "runs", "profiles", "codex");
  for (const id of fs.readdirSync(mirrors)) assert.deepEqual(fs.readdirSync(path.join(mirrors, id, ".agent-hub-leases")), []);
});

test("PR #8 re-review 1: after an option that takes no value, a word that reads as a script is the script, and the data after it stays data", (t) => {
  const { root, hub } = hubCheckout(t);
  const kept = {
    "relative script, no cwd": { command: "node", args: ["--no-warnings", "build/server.js", "C:\\zz-nowhere\\mcp-agent-hub"] },
    "relative script, cwd elsewhere": { command: "node", args: ["--no-warnings", "server.js", hub], cwd: root },
    "absolute script not built yet": { command: "node", args: ["--enable-source-maps", path.join(root, "srv", "build", "server.js"), hub] },
    "an experimental flag before a script with an extension": { command: "node", args: ["--experimental-vm-modules", "server.mjs", hub] },
  };
  for (const [what, spec] of Object.entries(kept)) assert.ok(!isAgentHubServer("server", spec), what);
  // The hub after such an option is still the hub, here or not.
  assert.ok(isAgentHubServer("server", { command: "node", args: ["--enable-source-maps", path.join(hub, "dist", "index.js")] }));
  assert.ok(isAgentHubServer("server", { command: "node", args: ["--no-warnings", "C:/nowhere/agent-hub-dev/dist/index.js"] }));
  // A word that is neither a path nor a file is still the unknown option's value.
  assert.ok(isAgentHubServer("server", { command: "node", args: ["--some-future-opt", "value", path.join(hub, "dist", "index.js")] }));
});

test("PR #8 re-review 2: after a launcher's --, the hub's bin and its dist entry file are a launch; folders and other checkout files are data", (t) => {
  const { root, hub } = hubCheckout(t);
  const shim = path.join(root, "bin", "mcp-agent-hub");
  fs.mkdirSync(path.dirname(shim));
  fs.writeFileSync(shim, "#!/bin/sh\n");
  const dropped = {
    "the bin by name": ["--", "mcp-agent-hub"],
    "the .cmd shim": ["--", "mcp-agent-hub.cmd"],
    "the .ps1 shim by path": ["--", "C:/Users/x/AppData/Roaming/npm/mcp-agent-hub.ps1"],
    "an extensionless shim file": ["--", shim],
    "the dist entry": ["--", path.join(hub, "dist", "index.js")],
    "a relative dist entry with a cwd": ["--", "dist/index.js"],
  };
  for (const [what, args] of Object.entries(dropped)) assert.ok(isAgentHubServer("server", { command: "mcp-proxy", args, cwd: hub }), what);
  const kept = {
    "a linter given a src file": ["--", path.join(hub, "src", "index.ts")],
    "a word agent-hub": ["--", "agent-hub"],
    "a folder named mcp-agent-hub that is not here": ["--", "C:/nowhere/mcp-agent-hub"],
    "another package's name": ["--", "mcp-agent-hub-extras"],
    "a script outside dist": ["--", path.join(hub, "scripts", "tool.js")],
    "the checkout folder (round 3: a proxy cannot run a folder)": ["--", hub],
    "the checkout's dist folder": ["--", path.join(hub, "dist")],
  };
  for (const [what, args] of Object.entries(kept)) assert.ok(!isAgentHubServer("server", { command: "probe", args }), what);
});

test("PR #8 round 3, 1: a folder after a launcher's -- is data; the bin and a dist entry file are still a launch", (t) => {
  const { hub } = hubCheckout(t);
  for (const dir of [hub, path.join(hub, "dist")]) assert.ok(!isAgentHubServer("server", { command: "mcp-proxy", args: ["--", dir] }), dir);
  assert.ok(isAgentHubServer("server", { command: "mcp-proxy", args: ["--", "mcp-agent-hub"] }));
  assert.ok(isAgentHubServer("server", { command: "mcp-proxy", args: ["--", path.join(hub, "dist", "index.js")] }));
  assert.ok(isAgentHubServer("server", { command: "mcp-proxy", args: ["--", path.join(hub, "dist", "index")] }), "node's extensions");
});

test("PR #8 round 3, 3: a launcher that runs its remaining words, without --, is read from the runtime it names", (t) => {
  const { root, hub } = hubCheckout(t);
  const entry = path.join(hub, "dist", "index.js");
  const caught = {
    "dotenv node <hub>": { command: "dotenv", args: ["node", entry] },
    "dotenv -e .env node <hub>": { command: "dotenv", args: ["-e", ".env", "node", entry] },
    "mcp-proxy node <hub>": { command: "mcp-proxy", args: ["node", entry] },
    "uvx mcp-proxy node <hub>": { command: "uvx", args: ["mcp-proxy", "node", entry] },
    "mcp-proxy npx -y openprojects": { command: "mcp-proxy", args: ["npx", "-y", "openprojects"] },
    "npx some-proxy node <hub>": { command: "npx", args: ["-y", "some-proxy", "node", entry] },
    "supergateway --stdio \"node <hub>\"": { command: "npx", args: ["-y", "supergateway", "--stdio", `node "${entry}"`] },
    "a wrapper exec'ing cmd /c": { command: "launcher", args: ["cmd", "/c", `node "${entry}"`] },
  };
  for (const [what, spec] of Object.entries(caught)) assert.ok(isAgentHubServer("server", spec), what);
  // R16-1 still holds: no runtime among the words, or a runtime whose script is not the hub.
  const probe = path.join(root, "probe.js");
  fs.writeFileSync(probe, "");
  fs.mkdirSync(path.join(root, "repos", "node"), { recursive: true });
  const kept = {
    "uvx mcp-server-git on a checkout": { command: "uvx", args: ["mcp-server-git", "--repository", hub] },
    "a filesystem server on a checkout": { command: "npx", args: ["-y", "@modelcontextprotocol/server-filesystem", hub] },
    "--exclude agent-hub": { command: "proxy", args: ["--exclude", "agent-hub"] },
    "a linter given a checkout file": { command: "eslint-mcp", args: [path.join(hub, "src", "index.ts")] },
    "dotenv node <other script> <checkout as data>": { command: "dotenv", args: ["node", probe, hub] },
    "a folder whose name is a runtime": { command: "tool", args: ["--repository", path.join(root, "repos", "node"), path.join(hub, "dist", "index.js")] },
    "a runtime word with no hub after it": { command: "tool", args: ["--lang", "node", "--exclude", "agent-hub"] },
  };
  for (const [what, spec] of Object.entries(kept)) assert.ok(!isAgentHubServer("server", spec), what);
});

test("PR #8 round 3, 4: a path after an unlisted node option that node could not run is that option's value when the hub follows", (t) => {
  const { root, hub } = hubCheckout(t);
  const entry = path.join(hub, "dist", "index.js");
  const emptyDir = path.join(root, "cache");
  fs.mkdirSync(emptyDir);
  const caught = {
    "a path that is not here": { command: "node", args: ["--unknown-dir", "C:\\x", entry] },
    "a folder with nothing to run": { command: "node", args: ["--unknown-dir", emptyDir, entry] },
    "the hub's checkout folder after it": { command: "node", args: ["--unknown-dir", "C:\\x", hub] },
  };
  for (const [what, spec] of Object.entries(caught)) assert.ok(isAgentHubServer("server", spec), what);
  // A path with a script extension, or a folder node can run, stays the script (round 2).
  const runnable = path.join(root, "srv");
  fs.mkdirSync(runnable);
  fs.writeFileSync(path.join(runnable, "index.js"), "");
  const kept = {
    "build/server.js, no cwd": { command: "node", args: ["--no-warnings", "build/server.js", "C:\\zz-nowhere\\mcp-agent-hub"] },
    "an absolute script not built yet": { command: "node", args: ["--no-warnings", path.join(root, "out", "server.mjs"), hub] },
    "a folder with an index.js": { command: "node", args: ["--no-warnings", runnable, hub] },
  };
  for (const [what, spec] of Object.entries(kept)) assert.ok(!isAgentHubServer("server", spec), what);
});

/** A Git Bash path for a Windows path: `C:\x\y` → `/c/x/y`. */
const msys = (p) => p.replace(/^([A-Za-z]):/, (_, d) => "/" + d.toLowerCase()).replace(/\\/g, "/");

test("audit 17 R17-1: hubs building one Codex mirror at the same moment all get it, and the manifest stays whole", { timeout: 120_000 }, async (t) => {
  const hubHome = tmp(t, "profile-mcp-r17-race-");
  const real = codexHome(t, HUB_TOML);
  const script = path.join(hubHome, "build.mjs");
  fs.writeFileSync(
    script,
    [
      `const m = await import(${JSON.stringify(distProfile)});`,
      "const start = Number(process.argv[2]);",
      "while (Date.now() < start) {}",
      "try {",
      `  const r = m.codexHomeMirror(${JSON.stringify(real)}, ${JSON.stringify(hubHome)});`,
      "  console.log('OK ' + r.dir);",
      "} catch (e) {",
      "  console.log('FAIL ' + (e.code ?? '') + ' ' + e.message);",
      "}",
    ].join("\n"),
  );
  const { spawn } = await import("node:child_process");
  const runOne = (start) =>
    new Promise((resolve) => {
      const child = spawn(process.execPath, [script, String(start)], { stdio: ["ignore", "pipe", "pipe"] });
      let out = "";
      child.stdout.on("data", (d) => (out += d));
      child.stderr.on("data", (d) => (out += d));
      child.on("close", () => resolve(out.trim()));
    });
  const results = [];
  for (let round = 0; round < 5; round++) {
    const start = Date.now() + 1500;
    results.push(...(await Promise.all(Array.from({ length: 6 }, () => runOne(start)))));
  }
  const failed = results.filter((r) => !r.startsWith("OK "));
  assert.deepEqual(failed, [], `${failed.length} of ${results.length} builds failed`);
  const alt = results[0].slice(3);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(alt, ".agent-hub-mirror.json"), "utf8")).linked.includes("auth.json"), true);
  assert.deepEqual(codexAgentHubNames(fs.readFileSync(path.join(alt, "config.toml"), "utf8")), []);
  assert.ok(!fs.existsSync(alt + ".lock"), "no lock left behind");
  assert.deepEqual(fs.readdirSync(alt).filter((f) => f.endsWith(".tmp")), [], "no temp file left behind");
  // Every builder has exited: the last one out took the sign-in link with it.
  assert.equal(fs.statSync(path.join(real, "auth.json")).nlink, 1);
});

test("audit 17 R17-1: a lock of a dead hub is taken over; a mirror busy past the wait refuses the launch instead of starting the plain profile", (t) => {
  const hubHome = tmp(t, "profile-mcp-r17-lock-");
  const real = codexHome(t, HUB_TOML);
  const first = codexHomeMirror(real, hubHome);
  first.release();
  const lock = first.dir + ".lock";
  // A hub that died holding the lock.
  fs.mkdirSync(lock);
  fs.writeFileSync(path.join(lock, "owner"), "999999999");
  const again = codexHomeMirror(real, hubHome);
  assert.equal(again.dir, first.dir);
  assert.ok(!fs.existsSync(lock));
  again.release();
  // A live hub (the test runner) holds it past the wait.
  fs.mkdirSync(lock);
  fs.writeFileSync(path.join(lock, "owner"), String(process.ppid));
  const saved = process.env.AGENT_HUB_MIRROR_LOCK_MS;
  process.env.AGENT_HUB_MIRROR_LOCK_MS = "200";
  t.after(() => {
    if (saved === undefined) delete process.env.AGENT_HUB_MIRROR_LOCK_MS;
    else process.env.AGENT_HUB_MIRROR_LOCK_MS = saved;
    fs.rmSync(lock, { recursive: true, force: true });
  });
  const logs = [];
  assert.throws(
    () => workerLaunchConfig("codex", { command: "node", args: ["codex-acp"], env: { CODEX_HOME: real } }, (m) => logs.push(m), [], hubHome),
    (e) => e instanceof LaunchRefused && /not started/.test(e.message) && /try again/.test(e.message),
  );
  assert.ok(!logs.some((m) => /only turned off per session/.test(m)), "no fallback to the per-session override");
  assert.equal(fs.statSync(path.join(real, "auth.json")).nlink, 1, "the refused launch left no lease or link");
  assert.ok(isTransientMirrorError(Object.assign(new Error("x"), { code: "EPERM" })));
  assert.ok(!isTransientMirrorError(Object.assign(new Error("x"), { code: "EXDEV" })));
  // A lasting cause still takes the documented fallback.
  const keyring = codexHome(t, 'cli_auth_credentials_store = "keyring"\n' + HUB_TOML);
  const launch = workerLaunchConfig("codex", { command: "node", args: ["codex-acp"], env: { CODEX_HOME: keyring } }, undefined, [], hubHome);
  assert.ok(launch.env.CODEX_CONFIG, "keyring falls back to the override, as before");
});

test("audit 17 R17-2: pwsh short options, multi-line wrappers, -pe, Git Bash paths, deno npm:, aliases, cmd escapes and NODE_OPTIONS are launches", (t) => {
  const { root, hub } = hubCheckout(t);
  const entry = path.join(hub, "dist", "index.js");
  const url = pathToFileURL(entry).href;
  const ps1 = path.join(root, "start-hub.ps1");
  fs.writeFileSync(ps1, `& node "${entry}"\n`);
  const w = (name, text) => {
    const f = path.join(root, name);
    fs.writeFileSync(f, text);
    return f;
  };
  const cdCmd = w("cd.cmd", `@echo off\r\ncd /d "${hub}"\r\nnode dist\\index.js %*\r\n`);
  const pushdCmd = w("pushd.cmd", `@echo off\r\npushd "${hub}"\r\nnode dist\\index.js\r\npopd\r\n`);
  const cdSh = w("cd.sh", `#!/bin/sh\ncd "${msys(hub)}"\nexec node dist/index.js "$@"\n`);
  const slPs1 = w("sl.ps1", `Set-Location "${hub}"\n& node dist/index.js\n`);
  const launcher = path.join(root, "launcher");
  fs.mkdirSync(launcher);
  fs.writeFileSync(path.join(launcher, "package.json"), JSON.stringify({ name: "launcher", scripts: { start: `node "${entry}"` } }));
  const encoded = Buffer.from(`node "${entry}"`, "utf16le").toString("base64");
  const probe = path.join(root, "probe.js");
  fs.writeFileSync(probe, "");
  const caught = {
    "pwsh -ex Bypass -File": { command: "pwsh", args: ["-NoProfile", "-ex", "Bypass", "-File", ps1] },
    "powershell -exec bypass -file": { command: "powershell", args: ["-NoProfile", "-exec", "bypass", "-file", ps1] },
    "pwsh -w hidden -File": { command: "pwsh", args: ["-w", "hidden", "-File", ps1] },
    "pwsh -ExecutionP Bypass -Fi (prefixes)": { command: "pwsh", args: ["-ExecutionP", "Bypass", "-Fi", ps1] },
    "powershell /ExecutionPolicy Bypass /File": { command: "powershell", args: ["/ExecutionPolicy", "Bypass", "/File", ps1] },
    "pwsh -EncodedCommand": { command: "pwsh", args: ["-NoProfile", "-EncodedCommand", encoded] },
    "pwsh -wd <hub> -c relative": { command: "pwsh", args: ["-wd", hub, "-c", "node dist/index.js"] },
    ".cmd: cd /d, then node": { command: cdCmd },
    ".cmd: pushd, then node": { command: pushdCmd },
    ".sh: cd, then exec node": { command: "bash", args: [cdSh] },
    ".ps1: Set-Location, then node": { command: "pwsh", args: ["-File", slPs1] },
    "node -pe import()": { command: "node", args: ["-pe", `import('${url}')`] },
    "bash -c with a Git Bash path": { command: "bash", args: ["-c", `node ${msys(entry)}`] },
    "node with a Git Bash path": { command: "node", args: [msys(entry)] },
    "deno run -A npm:mcp-agent-hub": { command: "deno", args: ["run", "-A", "npm:mcp-agent-hub"] },
    "deno run npm:mcp-agent-hub@1": { command: "deno", args: ["run", "npm:mcp-agent-hub@1"] },
    "npx -y hub@npm:mcp-agent-hub": { command: "npx", args: ["-y", "hub@npm:mcp-agent-hub"] },
    "cmd /c n^ode": { command: "cmd", args: ["/c", `n^ode "${entry}"`] },
    "cmd /c start /b node": { command: "cmd", args: ["/c", `start /b node "${entry}"`] },
    "cmd /c start /d <hub> node dist\\index.js": { command: "cmd", args: ["/c", `start "" /d "${hub}" node dist\\index.js`] },
    "NODE_OPTIONS=--import=<hub>": { command: "node", args: [probe], env: { NODE_OPTIONS: `--import=${url}` } },
    "NODE_OPTIONS -r <hub>, ACP env list": { command: "node", args: [probe], env: [{ name: "NODE_OPTIONS", value: `--no-warnings -r "${entry}"` }] },
    "npm start --prefix <launcher> whose start runs the hub": { command: "npm", args: ["start", "--prefix", launcher] },
    "npm --package mcp-agent-hub exec mcp-agent-hub": { command: "npm", args: ["--package", "mcp-agent-hub", "exec", "mcp-agent-hub"] },
  };
  for (const [what, spec] of Object.entries(caught)) assert.ok(isAgentHubServer("server", spec), what);
  // Codex's reader sees the same NODE_OPTIONS value.
  const toml = `[mcp_servers.orch]\ncommand = "node"\nargs = [${JSON.stringify(probe)}]\nenv = { NODE_OPTIONS = ${JSON.stringify(`--import=${url}`)} }\n`;
  assert.deepEqual(codexAgentHubNames(toml), ["orch"]);
  // Still data: an option value that only looks like pwsh's, a NODE_OPTIONS without a preload of the hub.
  assert.ok(!isAgentHubServer("server", { command: "node", args: [probe], env: { NODE_OPTIONS: "--max-old-space-size=4096" } }));
  assert.ok(!isAgentHubServer("server", { command: "pwsh", args: ["-ex", "Bypass", "-File", path.join(root, "other.ps1")] }));
});

test("audit 17 R17-3: a second Codex or agy provider maps to its vendor by what it runs, so its channels (resume) are found", async () => {
  const { channels } = await import("../dist/channels/index.js");
  const keys = new Set(channels.map((c) => c.key));
  const codexAcp = { command: process.execPath, args: ["C:/x/node_modules/@agentclientprotocol/codex-acp/dist/index.js"] };
  const cases = [
    ["codex-b", undefined, codexAcp, "codex"],
    ["work-codex", undefined, codexAcp, "codex"],
    ["codex", undefined, undefined, "codex"],
    ["agy-b", undefined, { command: "C:/Users/x/AppData/Local/agy/bin/agy.exe", args: ["acp"] }, "antigravity"],
    ["gemini-pro", undefined, { command: "C:/Users/x/AppData/Local/agy/bin/agy.exe", args: ["acp"] }, "antigravity"],
    ["antigravity", undefined, undefined, "antigravity"],
    ["writer", undefined, { command: "node", args: ["x/claude-agent-acp/dist/index.js"] }, "claude"],
  ];
  for (const [key, env, launch, vendor] of cases) {
    assert.equal(vendorOfProvider(key, env, launch).vendor, vendor, key);
    assert.ok(keys.has(vendor), `${key}: the daemon has ${vendor} channels`);
  }
  assert.deepEqual(vendorOfProvider("cursor", undefined, { command: "cursor-agent", args: ["acp"] }), { vendor: "cursor" });
});

test("audit 17 R17-4: other scripts run in a checkout, bare programs after --, and other products named agent-hub are kept", (t) => {
  const { root, hub } = hubCheckout(t);
  const bridge = path.join(root, "agent-hub-bridge");
  fs.mkdirSync(path.join(bridge, "dist"), { recursive: true });
  fs.writeFileSync(path.join(bridge, "package.json"), JSON.stringify({ name: "agent-hub-bridge" }));
  fs.writeFileSync(path.join(bridge, "dist", "index.js"), "");
  const other = path.join(root, "other.ts");
  fs.writeFileSync(other, "");
  const src = path.join(hub, "src");
  const dist = path.join(hub, "dist");
  const kept = {
    "bun <other file>, cwd in a checkout": { command: "bun", args: [other], cwd: hub },
    "bun run <other file>, cwd in its dist": { command: "bun", args: ["run", other], cwd: dist },
    "pnpm <bin> --repository .": { command: "pnpm", args: ["mcp-server-git", "--repository", "."], cwd: hub },
    "yarn <bin>, cwd in src": { command: "yarn", args: ["mcp-server-git"], cwd: src },
    "pnpm run build of the hub (not a launch)": { command: "pnpm", args: ["run", "build"], cwd: hub },
    "npm test of the hub (not a launch)": { command: "npm", args: ["test"], cwd: hub },
    "dotenv -- uvx, cwd in dist": { command: "dotenv", args: ["--", "uvx", "mcp-server-git"], cwd: dist },
    "mcp-proxy -- python, cwd in dist": { command: "mcp-proxy", args: ["--", "python", "server.py"], cwd: dist },
    "npx -y agent-hub (another product)": { command: "npx", args: ["-y", "agent-hub"] },
    "npx -y @acme/agent-hub": { command: "npx", args: ["-y", "@acme/agent-hub"] },
    "an agent-hub command (another product)": { command: "agent-hub", args: ["serve"] },
    "agent-hub-bridge with its own package.json": { command: "node", args: [path.join(bridge, "dist", "index.js")] },
    "node -e code that only looks at a dist file": { command: "node", args: ["-e", `require('fs').statSync('${path.join(dist, "index.js").replace(/\\/g, "/")}')`] },
  };
  for (const [what, spec] of Object.entries(kept)) assert.ok(!isAgentHubServer("server", spec), what);
  // What the hub's own scripts launch is still the hub.
  const dropped = {
    "pnpm dev (tsx src/index.ts)": { command: "pnpm", args: ["dev"], cwd: hub },
    "npm start (node dist/index.js)": { command: "npm", args: ["start"], cwd: hub },
    "bun run dev": { command: "bun", args: ["run", "dev"], cwd: hub },
    "yarn mcp-agent-hub (its bin)": { command: "yarn", args: ["mcp-agent-hub"], cwd: root },
    "npx -y @someone/mcp-agent-hub (a fork)": { command: "npx", args: ["-y", "@someone/mcp-agent-hub"] },
    "a hub path that is not on this machine": { command: "node", args: ["C:/zz-nowhere/agent-hub-dev/dist/index.js"] },
  };
  for (const [what, spec] of Object.entries(dropped)) assert.ok(isAgentHubServer("server", spec), what);
});

test("audit 17 R17-2: cmd's start with a title, for loops and parenthesised blocks reach the command they run", (t) => {
  const { hub } = hubCheckout(t);
  const entry = path.join(hub, "dist", "index.js");
  const url = pathToFileURL(entry).href;
  const caught = {
    "start \"title\" node": `start "My hub" node "${entry}"`,
    "for ... do node": `for %%i in (1) do node "${entry}"`,
    "(node)": `(node "${entry}")`,
    "if exist x (node) else (echo)": `if exist x (node "${entry}") else (echo no)`,
    "node -e import() inside cmd": `node -e "import('${url}')"`,
  };
  for (const [what, line] of Object.entries(caught)) assert.ok(isAgentHubServer("server", { command: "cmd", args: ["/c", line] }), what);
  assert.ok(!isAgentHubServer("server", { command: "cmd", args: ["/c", "echo (C:/zz-nowhere/mcp-agent-hub)"] }));
});

test("PR #8 round 5, 1: a stale lock goes to the one hub that renames it aside; a lock taken over while held is never removed by its first owner", { timeout: 120_000 }, async (t) => {
  const root = tmp(t, "profile-mcp-r5-lock-");
  const alt = path.join(root, "codex", "m1");
  const lock = alt + ".lock";
  // Several processes find the same stale lock (a dead pid) at once: their builds never overlap.
  fs.mkdirSync(lock, { recursive: true });
  fs.writeFileSync(path.join(lock, "owner"), "999999999 dead 0");
  const log = path.join(root, "builds.log");
  const script = path.join(root, "take.mjs");
  fs.writeFileSync(
    script,
    [
      `const m = await import(${JSON.stringify(distProfile)});`,
      'const fs = await import("node:fs");',
      "const start = Number(process.argv[2]);",
      "while (Date.now() < start) {}",
      "try {",
      `  m.withMirrorLock(${JSON.stringify(alt)}, () => {`,
      `    fs.appendFileSync(${JSON.stringify(log)}, "in " + Date.now() + "\\n");`,
      "    const until = Date.now() + 60; while (Date.now() < until) {}",
      `    fs.appendFileSync(${JSON.stringify(log)}, "out " + Date.now() + "\\n");`,
      "  }, 5000);",
      "  console.log('OK');",
      "} catch (e) { console.log('FAIL ' + e.message); }",
    ].join("\n"),
  );
  const { spawn } = await import("node:child_process");
  const start = Date.now() + 1500;
  const outs = await Promise.all(
    Array.from({ length: 6 }, () => new Promise((resolve) => {
      const c = spawn(process.execPath, [script, String(start)]);
      let o = "";
      c.stdout.on("data", (d) => (o += d));
      c.on("close", () => resolve(o.trim()));
    })),
  );
  assert.deepEqual(outs, Array(6).fill("OK"));
  const events = fs.readFileSync(log, "utf8").trim().split("\n").map((l) => l.split(" ")[0]);
  // Strictly alternating in/out: no two builds ran at once.
  assert.deepEqual(events, Array.from({ length: 12 }, (_, i) => (i % 2 ? "out" : "in")));
  assert.ok(!fs.existsSync(lock));
  assert.deepEqual(fs.readdirSync(path.dirname(alt)).filter((f) => f.includes(".lock")), [], "no stale, new or done folders left");
  // While this hub holds the lock another try is refused, and a hub that took it over keeps it after our release.
  withMirrorLock(alt, () => {
    assert.throws(() => withMirrorLock(alt, () => undefined, 0), MirrorBusyError);
    fs.renameSync(lock, lock + ".x");
    fs.rmSync(lock + ".x", { recursive: true });
    fs.mkdirSync(lock);
    fs.writeFileSync(path.join(lock, "owner"), `${process.ppid} other-hub ${Date.now()}`);
  });
  assert.equal(fs.readFileSync(path.join(lock, "owner"), "utf8").split(" ")[1], "other-hub", "our release left the other hub's lock alone");
  fs.rmSync(lock, { recursive: true });
});

test("PR #8 round 5, 2: the hub waits for a busy mirror without blocking its event loop; a lock without owner or too old is stale", async (t) => {
  const hubHome = tmp(t, "profile-mcp-r5-async-");
  const real = codexHome(t, HUB_TOML);
  const first = codexHomeMirror(real, hubHome);
  first.release();
  const lock = first.dir + ".lock";
  const cfg = { command: "node", args: ["codex-acp"], env: { CODEX_HOME: real } };
  const saved = process.env.AGENT_HUB_MIRROR_LOCK_MS;
  t.after(() => (saved === undefined ? delete process.env.AGENT_HUB_MIRROR_LOCK_MS : (process.env.AGENT_HUB_MIRROR_LOCK_MS = saved)));
  // A live hub's fresh lock: the launch waits, the loop keeps turning, and the launch goes on once the lock is free.
  fs.mkdirSync(lock);
  fs.writeFileSync(path.join(lock, "owner"), `${process.ppid} live ${Date.now()}`);
  process.env.AGENT_HUB_MIRROR_LOCK_MS = "5000";
  let ticks = 0;
  const timer = setInterval(() => ticks++, 10);
  setTimeout(() => fs.rmSync(lock, { recursive: true, force: true }), 300);
  let release;
  const t0 = Date.now();
  const launch = await workerLaunchConfigAsync("codex", cfg, undefined, [], hubHome, (r) => (release = r));
  clearInterval(timer);
  assert.equal(launch.env.CODEX_HOME, first.dir);
  assert.ok(Date.now() - t0 >= 250, "it waited for the lock");
  assert.ok(ticks >= 10, `the event loop ran while it waited (${ticks} ticks)`);
  release();
  // Still held past the wait: refused, naming the busy lock, with no per-session fallback.
  fs.mkdirSync(lock);
  fs.writeFileSync(path.join(lock, "owner"), `${process.ppid} live ${Date.now()}`);
  process.env.AGENT_HUB_MIRROR_LOCK_MS = "300";
  await assert.rejects(workerLaunchConfigAsync("codex", cfg, undefined, [], hubHome), (e) => e instanceof LaunchRefused && /is held/.test(e.message));
  // The same lock, 25 s old: a live pid that has held it that long is not a build (pid reuse); it is taken over.
  const old = new Date(Date.now() - 25_000);
  fs.utimesSync(lock, old, old);
  const taken = await workerLaunchConfigAsync("codex", cfg, undefined, [], hubHome, (r) => (release = r));
  assert.equal(taken.env.CODEX_HOME, first.dir);
  release();
  // A lock with no owner file: new for 5 s, then stale.
  fs.mkdirSync(lock);
  assert.throws(() => withMirrorLock(first.dir, () => undefined, 0), MirrorBusyError);
  const six = new Date(Date.now() - 6_000);
  fs.utimesSync(lock, six, six);
  assert.equal(withMirrorLock(first.dir, () => "built", 0), "built");
  assert.ok(!fs.existsSync(lock));
});

test("PR #8 round 5, 3: a folder this user cannot write is retried, then refused with the real cause, not 'try again'", (t) => {
  const hubHome = tmp(t, "profile-mcp-r5-acl-");
  const real = codexHome(t, HUB_TOML);
  const writeFileSync = fs.writeFileSync;
  let denied = 0;
  fs.writeFileSync = function (file, ...rest) {
    if (String(file).startsWith(path.join(hubHome, "codex")) && String(file).includes(".agent-hub-mirror.json")) {
      denied++;
      throw Object.assign(new Error(`EACCES: permission denied, open '${file}'`), { code: "EACCES", path: String(file) });
    }
    return writeFileSync.call(this, file, ...rest);
  };
  t.after(() => (fs.writeFileSync = writeFileSync));
  const logs = [];
  assert.throws(
    () => workerLaunchConfig("codex", { command: "node", args: ["codex-acp"], env: { CODEX_HOME: real } }, (m) => logs.push(m), [], hubHome),
    (e) => e instanceof LaunchRefused && /permission denied on .*\.agent-hub-mirror\.json/.test(e.message) && /permissions or ACL/.test(e.message) && !/try again/.test(e.message),
  );
  assert.equal(denied, 3, "tried three times before refusing");
  assert.ok(!logs.some((m) => /only turned off per session/.test(m)), "no fallback that would start the profile's agent-hub");
  assert.match(mirrorFailureReason(Object.assign(new Error("x"), { code: "EBUSY", path: "C:/x/auth.json" })), /held open by another process/);
  assert.match(mirrorFailureReason(new MirrorBusyError("another hub is building it")), /try again in a moment/);
});

test("PR #8 round 5, 5 and 6: a runtime word read as another option's value, a subshell's cd, pwsh -File:, and node_options in any case", (t) => {
  const { root, hub } = hubCheckout(t);
  const entry = path.join(hub, "dist", "index.js");
  const url = pathToFileURL(entry).href;
  const probe = path.join(root, "probe.js");
  fs.writeFileSync(probe, "");
  const msysHub = hub.replace(/^([A-Za-z]):/, (_, d) => "/" + d.toLowerCase()).replace(/\\/g, "/");
  const sub = path.join(root, "sub.sh");
  fs.writeFileSync(sub, `#!/bin/sh\n(cd "${msysHub}"; echo built)\nnode dist/index.js\n`);
  const inSub = path.join(root, "insub.sh");
  fs.writeFileSync(inSub, `#!/bin/sh\n(cd "${msysHub}"; node dist/index.js)\n`);
  const ps1 = path.join(root, "start-hub.ps1");
  fs.writeFileSync(ps1, `& node "${entry}"\n`);
  const kept = {
    "--allow node npm start, cwd in a checkout": { command: "tool", args: ["--allow", "node", "npm", "start"], cwd: hub },
    "a subshell's cd does not reach the next line": { command: "bash", args: [sub] },
    "sh -c with a subshell cd": { command: "sh", args: ["-c", `(cd "${msysHub}"; true); node dist/index.js`] },
  };
  for (const [what, spec] of Object.entries(kept)) assert.ok(!isAgentHubServer("server", spec), what);
  const dropped = {
    "node inside the subshell, after its cd": { command: "bash", args: [inSub] },
    "pwsh -File:<script>": { command: "pwsh", args: ["-NoProfile", `-File:${ps1}`] },
    "powershell -ExecutionPolicy:Bypass -File <script>": { command: "powershell", args: ["-ExecutionPolicy:Bypass", "-File", ps1] },
    "pwsh -Command:\"node <hub>\"": { command: "pwsh", args: [`-Command:node "${entry}"`] },
  };
  for (const [what, spec] of Object.entries(dropped)) assert.ok(isAgentHubServer("server", spec), what);
  if (process.platform === "win32") {
    assert.ok(isAgentHubServer("server", { command: "node", args: [probe], env: { node_options: `--import=${url}` } }), "node_options");
    assert.ok(isAgentHubServer("server", { command: "node", args: [probe], env: [{ name: "Node_Options", value: `-r "${entry}"` }] }), "Node_Options, ACP list");
  }
});

test("PR #8 round 6, 2: a hub shut down while a worker waits for the mirror lock starts no adapter for it", { timeout: 60_000 }, async (t) => {
  const dir = tmp(t, "profile-mcp-r6-shut-");
  const real = codexHome(t, HUB_TOML);
  const profiles = path.join(dir, "runs", "profiles");
  const first = codexHomeMirror(real, profiles);
  first.release();
  const lock = first.dir + ".lock";
  fs.mkdirSync(lock);
  fs.writeFileSync(path.join(lock, "owner"), `${process.ppid} other-hub ${Date.now()}`);
  const saved = process.env.AGENT_HUB_MIRROR_LOCK_MS;
  process.env.AGENT_HUB_MIRROR_LOCK_MS = "10000";
  t.after(() => (saved === undefined ? delete process.env.AGENT_HUB_MIRROR_LOCK_MS : (process.env.AGENT_HUB_MIRROR_LOCK_MS = saved)));
  const envOut = path.join(dir, "env.json");
  const reg = new AgentRegistry({
    providers: { codex: { command: process.execPath, args: [fixture], env: { FAKE_ACP_STATE: path.join(dir, "cx.json"), FAKE_ACP_ENV_OUT: envOut, CODEX_HOME: real } } },
    defaultProvider: "codex",
    permissionMode: "auto",
    stateDir: path.join(dir, "runs"),
    maxEvents: 1000,
    eventsPort: 0,
    updateCheck: false,
    autoUpdate: false,
    hubDepth: 0,
    maxNestingDepth: 2,
  });
  const spawning = reg.spawn({ name: "cx", cwd: dir });
  const outcome = spawning.then(() => "started", (e) => String(e?.message ?? e));
  await new Promise((r) => setTimeout(r, 300));
  await reg.shutdown();
  // The other hub finishes; the waiting launch now gets the lock, sees the stop, and spawns nothing.
  fs.rmSync(lock, { recursive: true, force: true });
  assert.match(await outcome, /stopped before its adapter started|shutting down/);
  await new Promise((r) => setTimeout(r, 1000));
  assert.ok(!fs.existsSync(envOut), "no adapter was started");
  assert.equal(reg.list().length, 0);
  assert.equal(fs.statSync(path.join(real, "auth.json")).nlink, 1, "its mirror lease was given back");
});

test("PR #8 round 6, 4: a stale lock replaced by a fresh one between the look and the rename is put back, not removed", (t) => {
  const root = tmp(t, "profile-mcp-r6-swap-");
  const alt = path.join(root, "codex", "m1");
  const lock = alt + ".lock";
  fs.mkdirSync(lock, { recursive: true });
  fs.writeFileSync(path.join(lock, "owner"), "999999999 dead-hub 0");
  // Another hub takes the stale lock over and makes a fresh one just as this hub renames it aside.
  const renameSync = fs.renameSync;
  let swapped = false;
  fs.renameSync = function (from, to, ...rest) {
    if (!swapped && String(from) === lock && String(to).includes(".stale-")) {
      swapped = true;
      fs.writeFileSync(path.join(lock, "owner"), `${process.ppid} fresh-hub ${Date.now()}`);
    }
    return renameSync.call(this, from, to, ...rest);
  };
  t.after(() => (fs.renameSync = renameSync));
  assert.throws(() => withMirrorLock(alt, () => "built", 0), MirrorBusyError);
  assert.ok(swapped);
  assert.equal(fs.readFileSync(path.join(lock, "owner"), "utf8").split(" ")[1], "fresh-hub", "the fresh lock is back in place");
  assert.deepEqual(fs.readdirSync(path.dirname(alt)).filter((f) => f.includes(".stale-")), [], "nothing left aside");
  fs.renameSync = renameSync;
  fs.rmSync(lock, { recursive: true });
});

test("PR #8 round 6, 5: a runtime word inside a container's command or in another option's text is not a launch", (t) => {
  const { hub } = hubCheckout(t);
  const kept = {
    "docker run img node dist/index.js, cwd in a checkout": { command: "docker", args: ["run", "--rm", "-i", "img", "node", "dist/index.js"], cwd: hub },
    "podman run img node dist/index.js": { command: "podman", args: ["run", "img", "node", "dist/index.js"], cwd: hub },
    "python srv.py --desc \"node dist/index.js\"": { command: "python", args: ["srv.py", "--desc", "node dist/index.js"], cwd: hub },
    "uvx tool --help-text \"npm start\"": { command: "uvx", args: ["tool", "--help-text", "npm start"], cwd: hub },
  };
  for (const [what, spec] of Object.entries(kept)) assert.ok(!isAgentHubServer("server", spec), what);
  const dropped = {
    "supergateway --stdio \"node dist/index.js\"": { command: "npx", args: ["-y", "supergateway", "--stdio", "node dist/index.js"], cwd: hub },
    "launcher \"node dist/index.js\" (positional)": { command: "launcher", args: ["node dist/index.js"], cwd: hub },
    "mcp-proxy --command \"node dist/index.js\"": { command: "mcp-proxy", args: ["--command", "node dist/index.js"], cwd: hub },
  };
  for (const [what, spec] of Object.entries(dropped)) assert.ok(isAgentHubServer("server", spec), what);
});

// ---------------------------------------------------------------------------------------------- audit round 18

/** A scratch with a renamed hub checkout, a monorepo holding the hub, wrappers and a project with the hub installed. */
function r18Scratch(t) {
  const S = fs.realpathSync(tmp(t, "profile-mcp-r18-"));
  const put = (f, text = "") => {
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, text);
  };
  const hub = path.join(S, "tools", "hub2");
  put(path.join(hub, "package.json"), JSON.stringify({ name: "mcp-agent-hub", main: "dist/index.js", scripts: { dev: "tsx src/index.ts", build: "tsc -p tsconfig.json" } }));
  for (const f of ["dist/index.js", "src/index.ts"]) put(path.join(hub, f));
  const entry = path.join(hub, "dist", "index.js");
  const url = pathToFileURL(entry).href;
  const msys = (p) => p.replace(/^([A-Za-z]):/, (_, d) => "/" + d.toLowerCase()).replace(/\\/g, "/");
  const mono = path.join(S, "mono");
  put(path.join(mono, "package.json"), JSON.stringify({ name: "mono", private: true, workspaces: ["packages/*"] }));
  put(path.join(mono, "packages", "hub", "package.json"), JSON.stringify({ name: "mcp-agent-hub", scripts: { dev: "tsx src/index.ts", build: "tsc" } }));
  put(path.join(mono, "packages", "hub", "src", "index.ts"));
  put(path.join(S, "devhub.cmd"), `@echo off\r\ncd /d ${hub}\r\nnpm run dev\r\n`);
  put(path.join(S, "devhub.ps1"), `Set-Location ${hub}\r\nnpm run dev\r\n`);
  put(path.join(S, "join.ps1"), `& node (Join-Path $PSScriptRoot 'tools\\hub2\\dist\\index.js')\r\n`);
  put(path.join(S, "starthub.cmd"), `@echo off\r\nnode ${entry}\r\n`);
  put(path.join(S, "runhub.sh"), `#!/bin/sh\nnode '${msys(hub)}/dist/index.js'\n`);
  const proj = path.join(S, "proj");
  put(path.join(proj, "package.json"), JSON.stringify({ name: "proj" }));
  put(path.join(proj, "probe.js"));
  put(path.join(proj, "node_modules", "mcp-agent-hub", "package.json"), JSON.stringify({ name: "mcp-agent-hub", main: "dist/index.js" }));
  put(path.join(proj, "node_modules", "mcp-agent-hub", "dist", "index.js"));
  const spaced = path.join(S, "my tools", "hub3");
  put(path.join(spaced, "package.json"), JSON.stringify({ name: "mcp-agent-hub" }));
  put(path.join(spaced, "dist", "index.js"));
  // A junction to the checkout's dist in a folder that has no package.json above it.
  const lnkDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "profile-mcp-r18lnk-")));
  fs.symlinkSync(path.join(hub, "dist"), path.join(lnkDir, "lnk"), "junction");
  t.after(() => {
    fs.unlinkSync(path.join(lnkDir, "lnk"));
    fs.rmSync(lnkDir, { recursive: true, force: true });
  });
  return { S, hub, entry, url, msys, mono, proj, spaced, lnkDir };
}

test("audit 18 R18-3: newlines, unspaced &, a wrapper's npm script, Join-Path, node --run and workspaces are launches", (t) => {
  const { S, hub, entry, url, msys, mono } = r18Scratch(t);
  const win = process.platform === "win32";
  const drop = [
    ["pwsh -EncodedCommand with a newline", { command: "pwsh", args: ["-NoProfile", "-EncodedCommand", Buffer.from(`Set-Location '${hub}'\nnode dist\\index.js`, "utf16le").toString("base64")] }],
    ["pwsh -Command with a newline", { command: "pwsh", args: ["-NoProfile", "-Command", `Set-Location '${hub}'\r\nnode dist\\index.js`] }],
    ["sh -c with a newline", { command: "bash", args: ["-c", `cd '${msys(hub)}'\nnode dist/index.js`] }],
    [".cmd: cd /d, then npm run dev", { command: path.join(S, "devhub.cmd") }],
    [".ps1: Set-Location, then npm run dev", { command: "pwsh", args: ["-NoProfile", "-File", path.join(S, "devhub.ps1")] }],
    [".ps1: & node (Join-Path $PSScriptRoot …)", { command: "pwsh", args: ["-NoProfile", "-File", path.join(S, "join.ps1")] }],
    ["cmd /c cd /d X&node", { command: "cmd", args: ["/c", `cd /d ${hub}&node dist\\index.js`] }],
    ["node --run dev", { command: "node", args: ["--run", "dev"], cwd: hub }],
    ["pnpm mcp-agent-hub, no cwd", { command: "pnpm", args: ["mcp-agent-hub"] }],
    ["yarn mcp-agent-hub, no cwd", { command: "yarn", args: ["mcp-agent-hub"] }],
    ["bun mcp-agent-hub, no cwd", { command: "bun", args: ["mcp-agent-hub"] }],
    ["yarn node <hub>", { command: "yarn", args: ["node", entry] }],
    ["npm run dev -w packages/hub", { command: "npm", args: ["run", "dev", "-w", "packages/hub"], cwd: mono }],
    ["npm run dev --workspace=mcp-agent-hub", { command: "npm", args: ["run", "dev", "--workspace=mcp-agent-hub"], cwd: mono }],
    ["pnpm --filter=mcp-agent-hub dev", { command: "pnpm", args: ["--filter=mcp-agent-hub", "dev"], cwd: mono }],
    ["pnpm --filter mcp-agent-hub dev", { command: "pnpm", args: ["--filter", "mcp-agent-hub", "dev"], cwd: mono }],
    ["pnpm --filter ./packages/hub dev", { command: "pnpm", args: ["--filter", "./packages/hub", "dev"], cwd: mono }],
    ["pnpm -r dev", { command: "pnpm", args: ["-r", "dev"], cwd: mono }],
    ["yarn workspace mcp-agent-hub dev", { command: "yarn", args: ["workspace", "mcp-agent-hub", "dev"], cwd: mono }],
    ["deno task dev", { command: "deno", args: ["task", "dev"], cwd: hub }],
    ...["nodemon", "ts-node-dev", "node-dev", "babel-node", "vite-node", "jiti", "esno"].map((r) => [`npx -y ${r} <hub>`, { command: "npx", args: ["-y", r, entry] }]),
    ["npx -y pm2-runtime start <hub>", { command: "npx", args: ["-y", "pm2-runtime", "start", entry] }],
    ["pwsh & { cd; node }", { command: "pwsh", args: ["-NoProfile", "-Command", `& { cd ${hub}; node dist\\index.js }`] }],
    ["bash -o errexit <wrapper>", { command: "bash", args: ["-o", "errexit", path.join(S, "runhub.sh")] }],
    ["extensionless path with a .cmd beside it", { command: path.join(S, "starthub") }],
    ["supergateway --stdio=<command>", { command: "npx", args: ["-y", "supergateway", `--stdio=node ${entry}`] }],
    ["Claude's ${VAR:-default}", { command: "node", args: [`\${R18_SURELY_UNSET:-${entry}}`] }],
  ];
  if (win) {
    drop.push(
      ["node <hub>\\Dist\\index.js", { command: "node", args: [path.join(hub, "Dist", "index.js")] }],
      ["node DIST/index.js, cwd <hub>", { command: "node", args: ["DIST/index.js"], cwd: hub }],
      ["npx tsx <hub>\\SRC\\index.ts", { command: "npx", args: ["tsx", path.join(hub, "SRC", "index.ts")] }],
      ["wsl node /mnt/c/…", { command: "wsl", args: ["node", "/mnt/" + entry[0].toLowerCase() + entry.slice(2).replace(/\\/g, "/")] }],
    );
  }
  for (const [n, spec] of drop) assert.equal(isAgentHubServer("srv", spec), true, n);
  const keep = [
    ["npm run build -w packages/hub", { command: "npm", args: ["run", "build", "-w", "packages/hub"], cwd: mono }],
    ["cmd /c node x 2>&1", { command: "cmd", args: ["/c", `node ${path.join(S, "proj", "probe.js")} 2>&1`] }],
    ["sh -c with a newline, no hub", { command: "bash", args: ["-c", `cd '${msys(hub)}'\nnode other.js`] }],
    ["pnpm --repo mcp-agent-hub (a value, nothing run)", { command: "npx", args: ["-y", "github-mcp", "--allow", "pnpm", "--repo", "mcp-agent-hub"] }],
  ];
  for (const [n, spec] of keep) assert.equal(isAgentHubServer("srv", spec), false, n);
  void url;
});

test("audit 18 R18-3: NODE_OPTIONS on the command line, a bare package or data: URL import, NODE_REPL_EXTERNAL_MODULE, junctions, ~ and escaped spaces", (t) => {
  const { hub, entry, url, msys, proj, spaced, lnkDir } = r18Scratch(t);
  const probe = path.join(proj, "probe.js");
  const drop = [
    ["env NODE_OPTIONS=…", { command: "env", args: [`NODE_OPTIONS=--import=${url}`, "node", probe] }],
    ["npx cross-env NODE_OPTIONS=…", { command: "npx", args: ["cross-env", `NODE_OPTIONS=--import=${url}`, "node", probe] }],
    ["sh -c NODE_OPTIONS=… node", { command: "bash", args: ["-c", `NODE_OPTIONS=--import=${url} node probe.js`] }],
    ["cmd set NODE_OPTIONS=…&& node", { command: "cmd", args: ["/c", `set NODE_OPTIONS=--import=${url}&& node ${probe}`] }],
    ["pwsh $env:NODE_OPTIONS=…; node", { command: "pwsh", args: ["-NoProfile", "-Command", `$env:NODE_OPTIONS='--import=${url}'; node ${probe}`] }],
    ["node --import mcp-agent-hub", { command: "node", args: ["--import", "mcp-agent-hub", "probe.js"], cwd: proj }],
    ["NODE_OPTIONS=--import=mcp-agent-hub", { command: "node", args: ["probe.js"], cwd: proj, env: { NODE_OPTIONS: "--import=mcp-agent-hub" } }],
    ["--import data: URL", { command: "node", args: ["--import", `data:text/javascript,import '${url}'`, probe] }],
    ["NODE_REPL_EXTERNAL_MODULE", { command: "node", args: ["-i"], env: { NODE_REPL_EXTERNAL_MODULE: entry } }],
    ["junction to dist, no package.json above", { command: "node", args: [path.join(lnkDir, "lnk", "index.js")] }],
    ["sh escaped space", { command: "bash", args: ["-c", `node ${msys(spaced).replace(/ /g, "\\ ")}/dist/index.js`] }],
  ];
  if (process.platform === "win32") drop.push(["node_options and NODE_OPTIONS both set", { command: "node", args: [probe], env: { node_options: "", NODE_OPTIONS: `--import=${url}` } }]);
  const rel = path.relative(os.homedir(), hub);
  if (!rel.startsWith("..") && !path.isAbsolute(rel)) drop.push(["sh ~", { command: "bash", args: ["-c", `node ~/${rel.replace(/\\/g, "/")}/dist/index.js`] }]);
  for (const [n, spec] of drop) assert.equal(isAgentHubServer("srv", spec), true, n);
  assert.equal(isAgentHubServer("srv", { command: "env", args: ["NODE_OPTIONS=--max-old-space-size=4096", "node", probe] }), false, "another NODE_OPTIONS");
});

test("audit 18 R18-5: a pwsh shell server rooted in a checkout, words after a search tool's -- and a container's or remote's words are kept", (t) => {
  const { hub, entry } = r18Scratch(t);
  const keep = [
    ["mcp-shell-server --shell pwsh --root <checkout>", { command: "npx", args: ["-y", "mcp-shell-server", "--shell", "pwsh", "--root", hub] }],
    ["--shell powershell --allowed-dir <checkout>", { command: "npx", args: ["-y", "some-shell-mcp", "--shell", "powershell", "--allowed-dir", hub] }],
    ["uvx mcp-ripgrep -- mcp-agent-hub", { command: "uvx", args: ["mcp-ripgrep", "--", "mcp-agent-hub"] }],
    ["grep -- mcp-agent-hub", { command: "grep", args: ["--", "mcp-agent-hub"] }],
    ["kubectl exec -i pod -- mcp-agent-hub", { command: "kubectl", args: ["exec", "-i", "pod", "--", "mcp-agent-hub"] }],
    ["ssh host -- /opt/mcp-agent-hub/dist/index.js", { command: "ssh", args: ["host", "--", "/opt/mcp-agent-hub/dist/index.js"] }],
    ["wsl node /home/u/agent-hub-bridge/dist/index.js", { command: "wsl", args: ["node", "/home/u/agent-hub-bridge/dist/index.js"] }],
  ];
  for (const [n, spec] of keep) assert.equal(isAgentHubServer("srv", spec), false, n);
  // The controls still drop.
  assert.equal(isAgentHubServer("srv", { command: "mcp-proxy", args: ["--", "mcp-agent-hub"] }), true);
  assert.equal(isAgentHubServer("srv", { command: "uvx", args: ["mcp-proxy", "--", "node", entry] }), true);
  assert.equal(isAgentHubServer("srv", { command: "pwsh", args: ["-NoProfile", "-File", entry.replace(/\.js$/, ".ps1")] }), false, "a .ps1 that is not there");
});

test("audit 18 R18-3: a TOML key written two ways is one key, as TOML compares keys after unescaping", (t) => {
  const { entry } = r18Scratch(t);
  const toml = `[mcp_servers]\nx.command = "node"\n"\\u0078".args = ['${entry}']\n`;
  assert.deepEqual(codexAgentHubNames(toml), ["x"]);
});

test("audit 18 R18-1: agy's mirror is built from the provider's own home, never the hub's", (t) => {
  const decoy = tmp(t, "profile-mcp-agydecoy-");
  const own = tmp(t, "profile-mcp-agyb-");
  const state = tmp(t, "profile-mcp-agystate-");
  const write = (home, probe, withHub = true) => {
    fs.mkdirSync(path.join(home, ".gemini", "config"), { recursive: true });
    const servers = { [probe]: { command: "node", args: ["probe.js"] }, ...(withHub ? { "agent-hub": { command: "node", args: ["a/dist/index.js"] } } : {}) };
    fs.writeFileSync(path.join(home, ".gemini", "config", "mcp_config.json"), JSON.stringify({ mcpServers: servers }));
    fs.writeFileSync(path.join(home, ".gemini", `${probe}.txt`), probe);
  };
  write(decoy, "decoy-probe");
  write(own, "own-probe");
  // The hub runs with the decoy as its home (a child, so os.homedir() is the decoy); agy-b names its own home.
  const run = (env) => {
    const r = spawnSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `const m = await import(${JSON.stringify(distProfile)});
         console.log(JSON.stringify(m.workerLaunchConfig("agy-b", { command: "agy", args: ["acp"], env: ${JSON.stringify(env)} }, undefined, [], ${JSON.stringify(path.join(state, "profiles"))}).args));`,
      ],
      { env: { ...process.env, HOME: decoy, USERPROFILE: decoy }, encoding: "utf8" },
    );
    assert.equal(r.status, 0, r.stderr);
    return JSON.parse(r.stdout);
  };
  const args = run({ USERPROFILE: own, HOME: own });
  assert.equal(args[1], "--gemini-dir");
  const cfg = JSON.parse(fs.readFileSync(path.join(args[2], "config", "mcp_config.json"), "utf8"));
  assert.deepEqual(Object.keys(cfg.mcpServers), ["own-probe"], "the provider's own servers, without its agent-hub");
  assert.equal(fs.readFileSync(path.join(args[2], "own-probe.txt"), "utf8"), "own-probe", "linked to the provider's own .gemini");
  assert.equal(fs.existsSync(path.join(args[2], "decoy-probe.txt")), false, "nothing of the hub's home");
  assert.deepEqual(args.slice(3), ["--cli_dir_name", path.join("..", "agent-hub-cli")], "the worker's own settings beside the copy");
  // A provider home whose profile names no agent-hub still starts on its own copy (for the worker's settings), with
  // every server of its own and nothing of the hub's home.
  write(own, "own-probe", false);
  const noHub = run({ USERPROFILE: own, HOME: own });
  assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(path.join(noHub[2], "config", "mcp_config.json"), "utf8")).mcpServers), ["own-probe"]);
  // No env: the hub's own home, as before.
  const plain = run(undefined);
  assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(path.join(plain[2], "config", "mcp_config.json"), "utf8")).mcpServers), ["decoy-probe"]);
});

test("audit 18 R18-6: agy's mirror build retries a passing Windows file error three times, like Codex's", (t) => {
  const real = tmp(t, "profile-mcp-agyretry-");
  const state = tmp(t, "profile-mcp-agyretry-state-");
  fs.mkdirSync(path.join(real, "config"), { recursive: true });
  fs.writeFileSync(path.join(real, "config", "mcp_config.json"), JSON.stringify({ mcpServers: { "agent-hub": { command: "node", args: ["a/dist/index.js"] }, p: { command: "x" } } }));
  const rename = fs.renameSync;
  // Every rename of the mcp_config.json fails with EPERM for 400 ms: longer than one try's own rename retry.
  const until = Date.now() + 400;
  let refused = 0;
  fs.renameSync = (from, to) => {
    if (String(to).endsWith("mcp_config.json") && Date.now() < until) {
      refused++;
      throw Object.assign(new Error("EPERM: operation not permitted, rename"), { code: "EPERM" });
    }
    return rename(from, to);
  };
  t.after(() => (fs.renameSync = rename));
  const alt = agyGeminiDir(real, state);
  fs.renameSync = rename;
  assert.ok(refused > 0, "the error was met");
  assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(path.join(alt, "config", "mcp_config.json"), "utf8")).mcpServers), ["p"]);
});

test("audit 18 R18-2: a Claude worker is recorded with the config dir it inherits from the hub", (t) => {
  const second = path.join(os.homedir(), ".claude-second");
  const saved = process.env.CLAUDE_CONFIG_DIR;
  t.after(() => (saved === undefined ? delete process.env.CLAUDE_CONFIG_DIR : (process.env.CLAUDE_CONFIG_DIR = saved)));
  process.env.CLAUDE_CONFIG_DIR = second;
  const plain = { command: "node", args: ["x/claude-agent-acp/dist/index.js"] };
  assert.equal(claudeConfigDir(plain), second, "the plain claude provider inherits the hub's dir");
  assert.deepEqual(vendorOfProvider("claude", undefined, plain, claudeConfigDir(plain)), { vendor: "claude", account: "second" });
  assert.equal(claudeConfigDir({ ...plain, unsetEnv: ["CLAUDE_CONFIG_DIR"] }), undefined, "unless the provider unsets it");
  delete process.env.CLAUDE_CONFIG_DIR;
  assert.deepEqual(vendorOfProvider("claude", undefined, plain, claudeConfigDir(plain)), { vendor: "claude" });
});

test("review of fa48646, 2: an npm or pnpm switch the reader does not list never hides the script after it; only value options skip a word", (t) => {
  const { hub } = r18Scratch(t);
  const drop = ["--prefer-online", "--audit", "--progress", "--timing", "--foreground-scripts", "--no-audit"].map((sw) => [`npm ${sw} run dev`, { command: "npm", args: [sw, "run", "dev"], cwd: hub }]);
  drop.push(
    ["pnpm --prefer-online dev", { command: "pnpm", args: ["--prefer-online", "dev"], cwd: hub }],
    ["npm --loglevel warn run dev (a value option)", { command: "npm", args: ["--loglevel", "warn", "run", "dev"], cwd: hub }],
    ["npm --registry <url> run dev", { command: "npm", args: ["--registry", "https://registry.example/", "run", "dev"], cwd: hub }],
    ["pnpm --reporter silent dev", { command: "pnpm", args: ["--reporter", "silent", "dev"], cwd: hub }],
  );
  for (const [n, spec] of drop) assert.equal(isAgentHubServer("srv", spec), true, n);
  // `--allow` and `--repo` are github-mcp's options: the pnpm it names runs nothing.
  assert.equal(isAgentHubServer("srv", { command: "npx", args: ["-y", "github-mcp", "--allow", "pnpm", "--repo", "mcp-agent-hub"] }), false);
  assert.equal(isAgentHubServer("srv", { command: "npx", args: ["-y", "tool", "--package-manager", "npm", "run", "dev"], cwd: hub }), false);
  // A runtime word in that place is still read as before.
  assert.equal(isAgentHubServer("srv", { command: "uvx", args: ["mcp-proxy", "--pass-environment", "node", path.join(hub, "dist", "index.js")] }), true);
});

test("review of fa48646, 3: uvx and uv run skip their options' values to find the program", (t) => {
  const { hub } = r18Scratch(t);
  const keep = [
    ["uvx --from git+https://…/agent-hub-tools agent-tools", { command: "uvx", args: ["--from", "git+https://github.com/acme/agent-hub-tools", "agent-tools"] }],
    ["uvx --from=… agent-tools", { command: "uvx", args: ["--from=git+https://github.com/acme/agent-hub-tools", "agent-tools"] }],
    ["uvx --with x -p 3.12 mcp-server-git --repository <checkout>", { command: "uvx", args: ["--with", "agent-hub-extras", "-p", "3.12", "mcp-server-git", "--repository", hub] }],
    ["uv tool run --python 3.12 --from ./agent-hub agent-tools", { command: "uv", args: ["tool", "run", "--python", "3.12", "--from", "./mcp-agent-hub", "agent-tools"] }],
    ["pipx run --spec ./mcp-agent-hub tool", { command: "pipx", args: ["run", "--spec", "./mcp-agent-hub", "tool"] }],
  ];
  for (const [n, spec] of keep) assert.equal(isAgentHubServer("srv", spec), false, n);
  assert.equal(isAgentHubServer("srv", { command: "uvx", args: ["--from", "mcp-proxy", "mcp-proxy", "node", path.join(hub, "dist", "index.js")] }), true, "the program's own words are still read");
});

test("review of fa48646, 4: a pnpm filter narrows a recursive run, and ! takes a workspace out", (t) => {
  const { mono } = r18Scratch(t);
  fs.mkdirSync(path.join(mono, "packages", "web"), { recursive: true });
  fs.writeFileSync(path.join(mono, "packages", "web", "package.json"), JSON.stringify({ name: "web", scripts: { dev: "vite" } }));
  const run = (args) => isAgentHubServer("srv", { command: "pnpm", args, cwd: mono });
  for (const args of [["-r", "--filter", "web", "run", "dev"], ["--filter", "web", "-r", "dev"], ["-r", "--filter", "!mcp-agent-hub", "dev"], ["--filter", "!mcp-agent-hub", "dev"], ["--filter=web", "--recursive", "dev"]]) {
    assert.equal(run(args), false, args.join(" "));
  }
  for (const args of [["-r", "dev"], ["-r", "--filter", "mcp-agent-hub", "dev"], ["--filter", "!web", "dev"], ["-r", "--filter", "web", "--filter", "mcp-agent-hub", "dev"], ["-r", "--filter", "./packages/*", "--filter", "!web", "dev"]]) {
    assert.equal(run(args), true, args.join(" "));
  }
  assert.equal(isAgentHubServer("srv", { command: "npm", args: ["run", "dev", "--workspaces"], cwd: mono }), true);
});

test("review of fa48646, 5: nodemon's own options and their values are not its script; --exec and --cwd are followed", (t) => {
  const { S, hub, entry } = r18Scratch(t);
  const probe = path.join(S, "proj", "probe.js");
  const keep = [
    ["nodemon --watch <checkout> probe.js", { command: "npx", args: ["-y", "nodemon", "--watch", hub, probe] }],
    ["nodemon -w <checkout>/src -e ts,js -i dist probe.js", { command: "nodemon", args: ["-w", path.join(hub, "src"), "-e", "ts,js", "-i", "dist", probe] }],
    ["nodemon --delay 2 --signal SIGTERM --config <checkout>/nodemon.json probe.js", { command: "nodemon", args: ["--delay", "2", "--signal", "SIGTERM", "--config", path.join(hub, "nodemon.json"), probe] }],
    ["nodemon --exec python srv.py, cwd <hub>", { command: "nodemon", args: ["--exec", "python", "srv.py"], cwd: hub }],
  ];
  for (const [n, spec] of keep) assert.equal(isAgentHubServer("srv", spec), false, n);
  const drop = [
    ["nodemon --watch src <hub entry>", { command: "nodemon", args: ["--watch", "src", entry], cwd: hub }],
    ["nodemon --exec tsx <hub>/src/index.ts", { command: "nodemon", args: ["--exec", "tsx", path.join(hub, "src", "index.ts")] }],
    ["nodemon -x \"node --inspect\" <hub entry>", { command: "nodemon", args: ["-x", "node --inspect", entry] }],
    ["nodemon --cwd <hub> dist/index.js", { command: "nodemon", args: ["--cwd", hub, "dist/index.js"] }],
    ["nodemon --inspect <hub entry> (a node option passed on)", { command: "nodemon", args: ["--inspect", entry] }],
    ["nodemon -- <hub entry>", { command: "nodemon", args: ["--", entry] }],
  ];
  for (const [n, spec] of drop) assert.equal(isAgentHubServer("srv", spec), true, n);
});

test("a hub-started dsh worker boots with an overlay that disables the profile's agent-hub MCP entry only (round 21, B1)", async (t) => {
  const { workerLaunchConfig } = await import(distProfile);
  const dir = tmp(t, "profile-mcp-dsh-");
  const cfg = workerLaunchConfig("dsh", { command: "dsh", args: ["acp"] }, () => undefined, [], dir);
  const at = cfg.args.indexOf("--patch");
  assert.deepEqual(cfg.args.slice(0, at), ["acp"]);
  const body = fs.readFileSync(cfg.args[at + 1], "utf8");
  assert.match(body, /- id: agent-hub-mcp\n  disabled: true/);
  assert.doesNotMatch(body, /id: agent-hub\n/, "the gate plugin (id agent-hub) stays on");
  // Idempotent, and another provider's launch is untouched.
  assert.deepEqual(workerLaunchConfig("dsh", { command: "dsh", args: ["acp"] }, () => undefined, [], dir).args, cfg.args);
  assert.deepEqual(workerLaunchConfig("cursor", { command: "cursor-agent", args: ["acp"] }, () => undefined, [], dir).args, ["acp"]);
});

test("dsh worker: a profile entry that starts the hub under any id is disabled, the gate plugin and other servers are not", async () => {
  const { dshHubEntryIds } = await import("../dist/profile-mcp.js");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-hub-dshids-"));
  try {
    fs.writeFileSync(path.join(dir, "cordis.patch.yml"), [
      "- insert:",
      "    - id: agent-hub",
      "      name: dsh-agent-hub",
      "    - id: my-tools",
      "      name: '@deepseek-ai/dsh-mcp-client'",
      "      config:",
      "        serverName: tools",
      "        command: node",
      "        args:",
      "          - C:/x/mcp-agent-hub/dist/index.js",
      "    - id: echo",
      "      name: '@deepseek-ai/dsh-mcp-client'",
      "      config:",
      "        serverName: echo",
      "        command: node",
      "        args: ['C:/x/echo.mjs']",
      "",
    ].join("\n"));
    assert.deepEqual(dshHubEntryIds(dir), ["my-tools"]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
