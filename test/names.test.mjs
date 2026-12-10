// The rename keeps the old names working: OPENPROJECTS_* env vars beat AGENT_HUB_*, the state folder moves from
// ~/.agent-hub to ~/.openprojects once, and the old MCP server id is still the same hub.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { after, describe } from "node:test";
import { execFileSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { envGet, hubDirIn, migrateHubDir, normalizeEnv, withBothNames } from "../dist/names.js";
import { hubDirIn as hookHubDirIn, normalizeEnv as hookNormalizeEnv } from "../hooks/hub-names.mjs";
import { isAgentHubServer } from "../dist/profile-mcp.js";
import { hubMcpServer, ORCHESTRATION_SERVER_NAME, UPLINK_SERVER_NAME } from "../dist/nesting.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const made = [];
const tmpHome = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "op-names-"));
  made.push(dir);
  return dir;
};
after(() => {
  for (const dir of made) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

describe("environment variables: OPENPROJECTS_* first, AGENT_HUB_* as the fallback", () => {
  test("the new name wins when both are set", () => {
    const env = { OPENPROJECTS_STATE_DIR: "/new", AGENT_HUB_STATE_DIR: "/old" };
    assert.equal(envGet("STATE_DIR", env), "/new");
  });
  test("the old name still works alone", () => {
    assert.equal(envGet("STATE_DIR", { AGENT_HUB_STATE_DIR: "/old" }), "/old");
  });
  test("an empty new value falls through to the old one", () => {
    assert.equal(envGet("STATE_DIR", { OPENPROJECTS_STATE_DIR: "", AGENT_HUB_STATE_DIR: "/old" }), "/old");
  });
  test("neither set reads as unset", () => {
    assert.equal(envGet("STATE_DIR", {}), undefined);
  });
  test("normalizeEnv makes the old names mirror the new ones, and leaves unrelated variables alone", () => {
    const env = { OPENPROJECTS_COMMS: "1", AGENT_HUB_COMMS: "0", AGENT_HUB_ONLY_OLD: "x", PATH: "p" };
    normalizeEnv(env);
    assert.equal(env.AGENT_HUB_COMMS, "1");
    assert.equal(env.AGENT_HUB_ONLY_OLD, "x");
    assert.equal(env.OPENPROJECTS_ONLY_OLD, undefined);
    assert.equal(env.PATH, "p");
  });
  test("the hooks' copy follows the same rule", () => {
    const env = { OPENPROJECTS_DAEMON_PORT: "9701", AGENT_HUB_DAEMON_PORT: "8786" };
    hookNormalizeEnv(env);
    assert.equal(env.AGENT_HUB_DAEMON_PORT, "9701");
  });
  test("a child hub's env carries both names, so a parent's OPENPROJECTS_* cannot override what the parent chose for it", () => {
    assert.deepEqual(withBothNames({ AGENT_HUB_DEPTH: "1", OTHER: "x" }), { AGENT_HUB_DEPTH: "1", OPENPROJECTS_DEPTH: "1", OTHER: "x" });
    const server = hubMcpServer({ hubDepth: 0, maxNestingDepth: 1, stateDir: path.join(os.tmpdir(), "op-state"), defaultProvider: "codex" }, "agent_x");
    const names = server.env.map((e) => e.name);
    assert.ok(names.includes("AGENT_HUB_STATE_DIR") && names.includes("OPENPROJECTS_STATE_DIR"));
  });
  test("a hub loaded with only OPENPROJECTS_STATE_DIR uses it, and it beats AGENT_HUB_STATE_DIR", () => {
    const home = tmpHome();
    const wanted = path.join(home, "wanted");
    const other = path.join(home, "other");
    const url = pathToFileURL(path.join(here, "..", "dist", "config.js")).href;
    const out = execFileSync(process.execPath, ["--input-type=module", "-e", `import { loadConfig } from ${JSON.stringify(url)}; process.stdout.write(loadConfig().stateDir)`], {
      env: { ...process.env, HOME: home, USERPROFILE: home, OPENPROJECTS_STATE_DIR: wanted, AGENT_HUB_STATE_DIR: other },
      encoding: "utf8",
    });
    assert.equal(path.resolve(out), path.resolve(wanted));
    assert.ok(fs.existsSync(wanted));
    assert.ok(!fs.existsSync(other));
  });
});

describe("state folder: ~/.openprojects, moved once from ~/.agent-hub", () => {
  test("a fresh install uses ~/.openprojects and creates no ~/.agent-hub", () => {
    const home = tmpHome();
    const log = [];
    assert.equal(migrateHubDir(home, { log: (l) => log.push(l) }), path.join(home, ".openprojects"));
    assert.ok(!fs.existsSync(path.join(home, ".agent-hub")));
    assert.deepEqual(log, []);
  });

  test("an existing ~/.agent-hub is renamed once, with its files", () => {
    const home = tmpHome();
    fs.mkdirSync(path.join(home, ".agent-hub", "runs"), { recursive: true });
    fs.writeFileSync(path.join(home, ".agent-hub", "config.json"), '{"daemonPort": 8786}');
    const log = [];
    const dir = migrateHubDir(home, { log: (l) => log.push(l) });
    assert.equal(dir, path.join(home, ".openprojects"));
    assert.ok(!fs.existsSync(path.join(home, ".agent-hub")));
    assert.equal(fs.readFileSync(path.join(dir, "config.json"), "utf8"), '{"daemonPort": 8786}');
    assert.ok(fs.existsSync(path.join(dir, "runs")));
    assert.equal(log.length, 1);
    // A second call finds the new folder and does nothing.
    assert.equal(migrateHubDir(home, { log: (l) => log.push(l) }), dir);
    assert.equal(log.length, 1);
  });

  test("a rename that fails keeps ~/.agent-hub in use and logs one line", () => {
    const home = tmpHome();
    fs.mkdirSync(path.join(home, ".agent-hub"), { recursive: true });
    fs.writeFileSync(path.join(home, ".agent-hub", "daemon.token"), "t");
    const log = [];
    const failing = () => {
      throw Object.assign(new Error("EBUSY: resource busy or locked"), { code: "EBUSY" });
    };
    const opts = { rename: failing, log: (l) => log.push(l) };
    assert.equal(migrateHubDir(home, opts), path.join(home, ".agent-hub"));
    assert.equal(migrateHubDir(home, opts), path.join(home, ".agent-hub"));
    assert.equal(log.length, 1, "one line, however many times it is asked");
    assert.match(log[0], /still using .*\.agent-hub/);
    assert.ok(!fs.existsSync(path.join(home, ".openprojects")));
    assert.equal(fs.readFileSync(path.join(home, ".agent-hub", "daemon.token"), "utf8"), "t");
  });

  test("with both folders, the new one wins and the old one is left untouched", () => {
    const home = tmpHome();
    fs.mkdirSync(path.join(home, ".agent-hub"), { recursive: true });
    fs.writeFileSync(path.join(home, ".agent-hub", "marker"), "old");
    fs.mkdirSync(path.join(home, ".openprojects"), { recursive: true });
    fs.writeFileSync(path.join(home, ".openprojects", "marker"), "new");
    let renamed = false;
    const dir = migrateHubDir(home, { rename: () => (renamed = true), log: () => assert.fail("nothing to say") });
    assert.equal(dir, path.join(home, ".openprojects"));
    assert.equal(renamed, false);
    assert.equal(fs.readFileSync(path.join(home, ".agent-hub", "marker"), "utf8"), "old");
    assert.equal(fs.readFileSync(path.join(home, ".openprojects", "marker"), "utf8"), "new");
  });

  test("hubDirIn only reads: with only ~/.agent-hub it names that folder and moves nothing", () => {
    const home = tmpHome();
    fs.mkdirSync(path.join(home, ".agent-hub"));
    assert.equal(hubDirIn(home), path.join(home, ".agent-hub"));
    assert.ok(fs.existsSync(path.join(home, ".agent-hub")));
    assert.ok(!fs.existsSync(path.join(home, ".openprojects")));
  });

  test("the hooks' lookup reads whichever folder exists, and never moves one", () => {
    const home = tmpHome();
    assert.equal(hookHubDirIn(home), path.join(home, ".openprojects"));
    fs.mkdirSync(path.join(home, ".agent-hub"));
    assert.equal(hookHubDirIn(home), path.join(home, ".agent-hub"));
    assert.ok(fs.existsSync(path.join(home, ".agent-hub")));
    fs.mkdirSync(path.join(home, ".openprojects"));
    assert.equal(hookHubDirIn(home), path.join(home, ".openprojects"));
  });

  test("a hub started on a scratch home migrates it, and OPENPROJECTS_STATE_DIR still wins over the home", () => {
    const home = tmpHome();
    fs.mkdirSync(path.join(home, ".agent-hub", "runs"), { recursive: true });
    const url = pathToFileURL(path.join(here, "..", "dist", "config.js")).href;
    const namesUrl = pathToFileURL(path.join(here, "..", "dist", "names.js")).href;
    const code = `import { migrateHubDir } from ${JSON.stringify(namesUrl)}; migrateHubDir(); const { loadConfig } = await import(${JSON.stringify(url)}); const c = loadConfig(); process.stdout.write(JSON.stringify([c.stateDir, c.sessionsDbPath]))`;
    const [stateDir, db] = JSON.parse(
      execFileSync(process.execPath, ["--input-type=module", "-e", code], { env: { ...process.env, HOME: home, USERPROFILE: home, AGENT_HUB_STATE_DIR: undefined, OPENPROJECTS_STATE_DIR: undefined }, encoding: "utf8" }),
    );
    // An empty STATE_DIR is no override: the default under the migrated folder applies.
    assert.equal(path.resolve(db), path.resolve(home, ".openprojects", "sessions.db"));
    assert.ok(fs.existsSync(path.join(home, ".openprojects")));
    assert.ok(!fs.existsSync(path.join(home, ".agent-hub")));
    assert.ok(stateDir.length > 0);
  });
});

describe("the MCP server id", () => {
  test("the hub reports itself as openprojects, with an openprojects-uplink", () => {
    assert.equal(ORCHESTRATION_SERVER_NAME, "openprojects");
    assert.equal(UPLINK_SERVER_NAME, "openprojects-uplink");
  });
  test("an existing agent-hub entry and the new openprojects entry are both the hub, so neither makes a second one", () => {
    const spec = { command: "node", args: ["/somewhere/else/server.js"] };
    assert.equal(isAgentHubServer("agent-hub", spec), true);
    assert.equal(isAgentHubServer("openprojects", spec), true);
    assert.equal(isAgentHubServer("openprojects-uplink", spec), true);
    assert.equal(isAgentHubServer("other", { command: "node", args: ["x.js"], env: { OPENPROJECTS_CLIENT_CLI: "codex" } }), true);
    assert.equal(isAgentHubServer("other", { command: "node", args: ["x.js"], env: { AGENT_HUB_CLIENT_CLI: "codex" } }), true);
    assert.equal(isAgentHubServer("linear", { command: "node", args: ["x.js"] }), false);
  });
});
