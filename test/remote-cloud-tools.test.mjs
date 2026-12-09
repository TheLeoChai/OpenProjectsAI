// Design rules 10 and 11 on the remote MCP endpoint: a cloud lane sees the read-only mcp-db tools and nothing else, and the
// cloud manager starts Routines, with no cap by default and a clear refusal once an optional daily cap is reached.
// A real daemon on loopback, a real MCP client over Streamable HTTP, a stand-in mcp-db and a fake triggers API.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { SessionDaemon } from "../dist/session-daemon.js";
import { SessionClient } from "../dist/session-client.js";
import { createGateway } from "../dist/remote/gateway.js";
import { stampSetup } from "../dist/setup-stamp.js";
import { hashToken, validateCaller } from "../dist/remote/callers.js";
import { DbProxy, notReadOnlySql, resolveDbServer } from "../dist/remote/db-proxy.js";
import { RoutineService, readRoutineSettings } from "../dist/cloud/routines.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const DAEMON_TOKEN = "daemon-token-for-cloud-tools-123456";
const PROJ = "github.com/acme/proj-a";
const LANE = "aaaa1111.testkey";
const TOKEN = "ahr_cloudtools";

async function startRemote(t, { tools, db = null, routines } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-hub-cloudtools-"));
  const configPath = path.join(dir, "config.json");
  const row = validateCaller({ id: "manager", token_sha256: hashToken(TOKEN), tools, projects: [PROJ], rate_limit_per_min: 1000, expires_at: new Date(Date.now() + 86_400_000).toISOString() });
  fs.writeFileSync(configPath, JSON.stringify(stampSetup({ remoteMcp: { enabled: true }, remote_callers: [row] })));
  const daemon = new SessionDaemon({
    port: 0,
    dbPath: path.join(dir, "sessions.db"),
    token: DAEMON_TOKEN,
    stateDir: dir,
    extension: createGateway({ configPath, auditFile: path.join(dir, "audit.jsonl"), killSwitchFile: path.join(dir, "remote.off"), env: {}, db, ...(routines ? { routines: routines(dir) } : {}) }),
  });
  await daemon.start();
  const local = new SessionClient(daemon.address, DAEMON_TOKEN);
  await local.registerSession({ session_id: "parent-1", cli_type: "claude", provider: "claude", name: "alex", status: "idle" });
  await local.registerSession({
    session_id: "cloud-aaaa1111",
    parent_session_id: "parent-1",
    cli_type: "claude",
    provider: "claude",
    name: "manager-lane",
    agent_id: "aaaa1111",
    status: "cloud",
    channel_endpoint: { cloud: true, lane_key_sha256: hashToken("testkey"), project: PROJ },
  });
  const client = new Client({ name: "cloud-lane", version: "1" });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${daemon.address}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${TOKEN}` } } }));
  t.after(async () => {
    await client.close().catch(() => {});
    await daemon.stop();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  return { client, dir };
}

const fakeDb = (t) => {
  const db = new DbProxy({ command: process.execPath, args: [path.join(here, "fixtures", "fake-mcp-db.mjs")] });
  t.after(() => db.close());
  return db;
};
const body = (r) => r.content.map((c) => c.text).join("");

// ------------------------------------------------------------------ design rule 10

test("cloud lane with db_read sees only the read-only mcp-db tools; write and schema tools do not exist for it", async (t) => {
  const { client } = await startRemote(t, { tools: ["session_whoami", "db_read"], db: fakeDb(t) });
  const names = (await client.listTools()).tools.map((x) => x.name).sort();
  assert.deepEqual(names, ["db_list_engines", "db_list_tables", "db_query", "db_query_postgres", "session_whoami"]);
  for (const hidden of ["db_execute", "db_create_table", "db_insert_rows", "db_list_databases", "execute", "create_table"]) {
    const r = await client.callTool({ name: hidden, arguments: { lane: LANE, engine: "dev", sql: "drop table x", ddl: "x", rows: [] } });
    assert.equal(r.isError, true, hidden);
    assert.match(body(r), /not found|unknown tool/i, hidden);
  }
  const ok = await client.callTool({ name: "db_query_postgres", arguments: { lane: LANE, engine: "dev", sql: "select 1" } });
  assert.deepEqual(JSON.parse(body(ok)), { tool: "query_postgres", args: { engine: "dev", sql: "select 1" } }, "the lane id is not passed to mcp-db");
  const write = await client.callTool({ name: "db_query", arguments: { lane: LANE, engine: "dev", database: "app", sql: "UPDATE users SET admin = 1" } });
  assert.equal(write.isError, true);
  assert.match(body(write), /only a SELECT/);
  const noLane = await client.callTool({ name: "db_list_engines", arguments: { lane: "bbbb.wrong" } });
  assert.equal(noLane.isError, true, "a db tool still needs the caller's own lane");
});

test("cloud lane without db_read gets no db tools, and no mcp-db at all means none either", async (t) => {
  const a = await startRemote(t, { tools: ["session_whoami"], db: fakeDb(t) });
  assert.deepEqual((await a.client.listTools()).tools.map((x) => x.name), ["session_whoami"]);
  const b = await startRemote(t, { tools: ["session_whoami", "db_read"], db: null });
  assert.deepEqual((await b.client.listTools()).tools.map((x) => x.name), ["session_whoami"]);
});

test("the SQL Server query check lets one SELECT through and nothing that writes", () => {
  for (const sql of ["SELECT TOP 5 * FROM dbo.Users", "with x as (select 1 a) select * from x;", "select [update] from t -- delete", "select 'drop table' as s"]) assert.equal(notReadOnlySql(sql), null, sql);
  for (const sql of ["select * into copy from t", "select 1; drop table t", "update t set a=1", "exec sp_who", "select * from openquery(s, 'x')", "select 1 /* x */ ; delete from t", "WITH x AS (DELETE FROM t RETURNING *) SELECT 1"]) assert.notEqual(notReadOnlySql(sql), null, sql);
});

test("the SQL guard reads strings, identifiers and comments in order (audit round 21, B2)", () => {
  const refused = [
    "select '--'; delete from users",
    "select 1 as [--]; update users set admin = 1",
    'select 1 as "--"; delete from users',
    "select '/*' ; drop table t; select '*/'",
    "select * from OPENQUERY(linked, 'delete from t')",
    "select * from openrowset('x','y','z')",
    "select * from opendatasource('a','b').db.dbo.t",
    "select 1; exec sp_who",
    "select 1; execute sp_who",
    "select 1 /* open",
    "select 'open",
    "select [open",
    "select 1; select 2",
    "select 1 --x\n; delete from t",
    "select /* a /* nested */ ; delete from t */ 1; delete from t",
  ];
  for (const sql of refused) assert.notEqual(notReadOnlySql(sql), null, sql);
  const allowed = ["select '--' as a", "select 1 as [--]", "select 'a;b'", "select 'it''s; fine'", "select 1 /* ; */", "select * from [t;x]", "select 1;", "select 1 -- ; delete"];
  for (const sql of allowed) assert.equal(notReadOnlySql(sql), null, sql);
});

test("the Postgres query gets the same guard, with dollar quotes and E strings read as strings", () => {
  for (const sql of ["select '--'; delete from users", "select 1; select 2", "select $$a;b$$", "select E'it\\'s; x'"]) {
    assert.equal(notReadOnlySql(sql, true) === null, sql === "select $$a;b$$" || sql.startsWith("select E"), sql);
  }
  assert.notEqual(notReadOnlySql("select $$ open", true), null);
  assert.notEqual(notReadOnlySql("copy t to program 'x'", true), null);
});

test("query_postgres through the proxy is refused when it is not one read", async (t) => {
  const db = new DbProxy({ command: process.execPath, args: [path.join(here, "fixtures", "fake-mcp-db.mjs")] });
  t.after(() => db.close());
  const bad = await db.call("query_postgres", { engine: "pg", sql: "select '--'; delete from users" });
  assert.equal(bad.isError, true);
  const good = await db.call("query_postgres", { engine: "pg", sql: "select 1" });
  assert.notEqual(good.isError, true);
});

test("the mcp-db server comes from config, else from the Claude profile's mcp-db entry", () => {
  assert.deepEqual(resolveDbServer({ command: "uv", args: ["run", "db"] }), { command: "uv", args: ["run", "db"] });
  assert.deepEqual(resolveDbServer(undefined, () => ({ "mcp-db": { type: "stdio", command: "python", args: ["-m", "mcp_db"] } })), { command: "python", args: ["-m", "mcp_db"] });
  assert.equal(resolveDbServer(undefined, () => ({ "mcp-db": { type: "http", url: "http://x" } })), null);
  assert.equal(resolveDbServer(undefined, () => ({})), null);
});

// ------------------------------------------------------------------ design rule 11

function fakeTriggers() {
  const calls = [];
  let n = 0;
  const fetchFn = async (url, init = {}) => {
    const u = new URL(url);
    calls.push({ method: init.method ?? "GET", path: u.pathname, body: init.body ? JSON.parse(init.body) : undefined, auth: init.headers?.Authorization });
    const json = (status, b) => new Response(JSON.stringify(b), { status, headers: { "content-type": "application/json" } });
    if (init.method === "POST" && u.pathname === "/v1/code/triggers") return json(200, { trigger: { id: `trig_${++n}`, name: JSON.parse(init.body).name, enabled: false, cron_expression: "" } }); // wrapped, as the live API answered
    if (init.method === "POST" && u.pathname.endsWith("/run")) return json(200, { session_id: `cse_${n}` });
    if ((init.method ?? "GET") === "GET") return json(200, { id: u.pathname.split("/").pop(), name: "r", enabled: false, last_run: { status: "ROUTINE_RUN_STATUS_RUNNING", session_id: "cse_1" } });
    return json(404, {});
  };
  return { fetchFn, calls };
}

const routineService = (cap, fake) => (dir) =>
  new RoutineService({ stateDir: dir, settings: () => ({ dailyCap: cap, account: "main", environmentId: "env_test" }), credentials: () => ({ token: "tok", org: null }), fetchFn: fake.fetchFn, base: "http://triggers.test" });

test("cloud manager starts Routines with no cap by default, and lists only the ones the hub started", async (t) => {
  const fake = fakeTriggers();
  const { client } = await startRemote(t, { tools: ["routine_start", "routine_list"], routines: routineService(null, fake) });
  for (let i = 0; i < 5; i++) {
    const r = await client.callTool({ name: "routine_start", arguments: { lane: LANE, name: `nightly ${i}`, prompt: "Run the checks." } });
    assert.equal(r.isError, undefined, body(r));
    assert.equal(JSON.parse(body(r)).ran_now, true);
  }
  const create = fake.calls.find((c) => c.method === "POST" && c.path === "/v1/code/triggers");
  assert.equal(create.body.job_config.ccr.environment_id, "env_test");
  assert.deepEqual(create.body.job_config.ccr.session_context.sources, [{ git_repository: { url: "https://github.com/acme/proj-a" } }], "default: the lane's own repository");
  assert.equal(create.body.job_config.ccr.events[0].data.message.content, "Run the checks.");
  assert.equal(create.body.clear_mcp_connections, true);
  const listed = JSON.parse(body(await client.callTool({ name: "routine_list", arguments: { lane: LANE } })));
  assert.equal(listed.routines.length, 5);
  assert.deepEqual([listed.starts_today, listed.daily_cap], [5, null]);
  const outside = await client.callTool({ name: "routine_start", arguments: { lane: LANE, name: "x", prompt: "y", repos: ["https://github.com/other/repo"] } });
  assert.equal(outside.isError, true);
  assert.match(body(outside), /not among this token's repositories/);
});

test("with a daily cap, the start past it is refused with a clear message and nothing is created", async (t) => {
  const fake = fakeTriggers();
  const { client } = await startRemote(t, { tools: ["routine_start", "routine_list"], routines: routineService(2, fake) });
  for (let i = 0; i < 2; i++) assert.equal((await client.callTool({ name: "routine_start", arguments: { lane: LANE, name: `r${i}`, prompt: "p", cron: "0 3 * * *" } })).isError, undefined);
  const creates = () => fake.calls.filter((c) => c.method === "POST" && c.path === "/v1/code/triggers").length;
  assert.equal(creates(), 2);
  const refused = await client.callTool({ name: "routine_start", arguments: { lane: LANE, name: "r3", prompt: "p" } });
  assert.equal(refused.isError, true);
  assert.match(body(refused), /daily Routine cap reached: 2 of 2 Routine starts used today/);
  assert.match(body(refused), /cloud\.routines\.daily_cap/);
  assert.equal(creates(), 2, "nothing created past the cap");
  const again = await client.callTool({ name: "routine_start", arguments: { lane: LANE, routine_id: "trig_1" } });
  assert.match(body(again), /daily Routine cap reached/, "running one again counts too");
  assert.equal(fake.calls.filter((c) => c.path.endsWith("/run")).length, 0, "a cron Routine is not run at once");
});

test("routine settings: no cap unless set; a bad cap is an error; the env var wins", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-hub-routine-cfg-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "config.json");
  assert.equal(readRoutineSettings(file, {}).dailyCap, null, "no file");
  fs.writeFileSync(file, JSON.stringify({ cloud: { claude: { environment_id: "env_c" }, routines: {} } }));
  assert.deepEqual([readRoutineSettings(file, {}).dailyCap, readRoutineSettings(file, {}).environmentId], [null, "env_c"]);
  fs.writeFileSync(file, JSON.stringify({ cloud: { routines: { daily_cap: 3 } } }));
  assert.equal(readRoutineSettings(file, {}).dailyCap, 3);
  assert.equal(readRoutineSettings(file, { AGENT_HUB_ROUTINE_DAILY_CAP: "7" }).dailyCap, 7);
  assert.equal(readRoutineSettings(file, { AGENT_HUB_ROUTINE_DAILY_CAP: "0" }).dailyCap, null, "0 turns the cap off");
  fs.writeFileSync(file, JSON.stringify({ cloud: { routines: { daily_cap: -1 } } }));
  assert.throws(() => readRoutineSettings(file, {}), /daily_cap/);
});

test("the Postgres guard: a keyword ending in e is not an E string, a$b$ is not a dollar quote, and side-effect functions are refused", () => {
  for (const sql of [
    "select case when 1=1 then 1 else'\\' end; delete from t; select 'x' -- '",
    "select 1 as a$b$; delete from t; select '$b$' -- '",
    "select pg_terminate_backend(pid) from pg_stat_activity",
    'select "pg_terminate_backend"(1)',
    "select setval('s', 1)",
    "select lo_import('/etc/passwd')",
    "select dblink_exec('x', 'delete from t')",
  ]) assert.notEqual(notReadOnlySql(sql, true), null, sql);
  assert.equal(notReadOnlySql("select * from pg_stat_activity", true), null);
  assert.notEqual(notReadOnlySql("select next value for s"), null);
});
