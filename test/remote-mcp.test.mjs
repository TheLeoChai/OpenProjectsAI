// WP5: the remote MCP endpoint (comms-contract.md 4.1). A real daemon on loopback with the gateway
// mounted, a real MCP client over Streamable HTTP, and raw requests for the failures. Nothing here
// touches Cloudflare, a cloud provider, the live hub's state or its ports.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { SessionDaemon } from "../dist/session-daemon.js";
import { SessionClient } from "../dist/session-client.js";
import { createGateway } from "../dist/remote/gateway.js";
import { stampSetup } from "../dist/setup-stamp.js";
import {
  RateLimiter,
  generateToken,
  hashToken,
  loadRemoteConfig,
  validateCaller,
  verifyBearer,
} from "../dist/remote/callers.js";

const DAEMON_TOKEN = "daemon-token-for-remote-tests-123456";
// A project is a repository identity (remote URL or full path), never a directory name.
const PROJ_A = "github.com/acme/proj-a";
const PROJ_B = "github.com/acme/proj-b";
// Every lane here shares one key; the isolation test in pr34-regression.test.mjs uses different ones.
const KEYHASH = hashToken("testkey");
const here = path.dirname(fileURLToPath(import.meta.url));

const caller = (id, token, over = {}) =>
  validateCaller({
    id,
    label: `${id} label`,
    token_sha256: hashToken(token),
    tools: ["parent_message", "parent_inbox", "session_whoami", "agent_send", "agent_status"],
    projects: [PROJ_A],
    rate_limit_per_min: 1000,
    expires_at: new Date(Date.now() + 86_400_000).toISOString(),
    ...over,
  });

/** A daemon with remote access on. `rows` are the remote_callers written to its config file. */
async function startRemote(t, { rows = [], extra = {}, gateway = {} } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-hub-remote-"));
  const configPath = path.join(dir, "config.json");
  fs.writeFileSync(configPath, JSON.stringify(stampSetup({ remoteMcp: { enabled: true }, remote_callers: rows })));
  const auditFile = path.join(dir, "audit.jsonl");
  const killSwitchFile = path.join(dir, "remote.off");
  const daemon = new SessionDaemon({
    port: 0,
    dbPath: path.join(dir, "sessions.db"),
    token: DAEMON_TOKEN,
    stateDir: dir,
    extension: createGateway({ configPath, auditFile, killSwitchFile, env: {}, ...gateway }),
    ...extra,
  });
  await daemon.start();
  const local = new SessionClient(daemon.address, DAEMON_TOKEN);
  t.after(async () => {
    await daemon.stop();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  return { daemon, local, dir, configPath, auditFile, killSwitchFile, url: `${daemon.address}/mcp` };
}

/** parent (example's session, project projA), a cloud lane under it, plus a sibling in projA and a stranger in projB. */
async function seed(local) {
  await local.registerSession({ session_id: "parent-1", cli_type: "claude", provider: "claude", name: "example", cwd: path.join(os.tmpdir(), "projA"), status: "idle" });
  await local.registerSession({
    session_id: "cloud-aaaa1111",
    parent_session_id: "parent-1",
    cli_type: "claude",
    provider: "claude",
    name: "lane-a",
    agent_id: "aaaa1111",
    status: "cloud",
    channel_type: "mcp_poll",
    channel_endpoint: { cloud: true, lane_key_sha256: KEYHASH, project: PROJ_A },
  });
  await local.registerSession({ session_id: "sibling-1", parent_session_id: "parent-1", cli_type: "codex", provider: "codex", name: "sib", agent_id: "cccc3333", status: "cloud", channel_type: "mcp_poll", channel_endpoint: { cloud: true, lane_key_sha256: KEYHASH, project: PROJ_A } });
  await local.registerSession({ session_id: "stranger-1", cli_type: "codex", provider: "codex", name: "stranger", cwd: path.join(os.tmpdir(), "projB") });
  await local.registerSession({
    session_id: "cloud-bbbb2222",
    parent_session_id: "stranger-1",
    cli_type: "claude",
    provider: "claude",
    name: "lane-b",
    agent_id: "bbbb2222",
    status: "cloud",
    channel_endpoint: { cloud: true, lane_key_sha256: KEYHASH, project: PROJ_B },
  });
}

async function mcp(url, token) {
  const client = new Client({ name: "remote-test", version: "1" });
  await client.connect(new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }));
  return client;
}
const payload = (r) => JSON.parse(r.content[0].text);
const initBody = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "raw", version: "1" } } });
const post = (url, headers = {}, body = initBody) =>
  fetch(url, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...headers }, body });
const auditLines = (file) => (fs.existsSync(file) ? fs.readFileSync(file, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []);

test("remote access is off by default: a daemon without the gateway serves no /mcp and no webhook", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-hub-remote-off-"));
  const daemon = new SessionDaemon({ port: 0, dbPath: path.join(dir, "s.db"), token: DAEMON_TOKEN });
  await daemon.start();
  t.after(async () => {
    await daemon.stop();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  assert.equal((await post(`${daemon.address}/mcp`, { authorization: `Bearer ${DAEMON_TOKEN}` })).status, 404);
  assert.equal((await post(`${daemon.address}/v1/webhooks/github`)).status, 401, "with no extension the path is just an unknown authenticated route");
  const switchCfg = path.join(dir, "config.json");
  assert.equal(loadRemoteConfig(switchCfg, {}).enabled, false, "no file: off");
  fs.writeFileSync(switchCfg, JSON.stringify(stampSetup({ remoteMcp: { enabled: true } })));
  assert.equal(loadRemoteConfig(switchCfg, {}).enabled, true);
  assert.equal(loadRemoteConfig(switchCfg, { AGENT_HUB_REMOTE: "0" }).enabled, false, "the environment can force it off");
  fs.writeFileSync(switchCfg, "{}");
  assert.equal(loadRemoteConfig(switchCfg, { AGENT_HUB_REMOTE: "1" }).enabled, true);
});

test("authentication: no token, a wrong token, the daemon's own token and an expired token are all 401", async (t) => {
  const good = generateToken();
  const expired = generateToken();
  const r = await startRemote(t, { rows: [caller("lane", good), caller("old", expired, { expires_at: new Date(Date.now() - 1000).toISOString() })] });
  assert.equal((await post(r.url)).status, 401, "no Authorization header");
  assert.equal((await post(r.url, { authorization: "Bearer nope" })).status, 401);
  assert.equal((await post(r.url, { authorization: `Bearer ${good.slice(0, -1)}${good.endsWith("0") ? "1" : "0"}` })).status, 401, "one character off");
  assert.equal((await post(r.url, { authorization: `Basic ${good}` })).status, 401, "wrong scheme");
  assert.equal((await post(r.url, { authorization: `Bearer ${DAEMON_TOKEN}` })).status, 401, "the daemon token is not a remote token");
  const exp = await post(r.url, { authorization: `Bearer ${expired}` });
  assert.equal(exp.status, 401);
  assert.match((await exp.json()).error, /expired/);
  assert.equal((await post(r.url, { authorization: `Bearer ${good}` })).status, 200);
  const res = await fetch(r.url, { method: "GET" });
  assert.equal(res.status, 401, "an unauthenticated GET gets 401, not 405: the route reveals nothing without a token");
  assert.equal(res.headers.get("www-authenticate"), 'Bearer realm="agent-hub"');
});

test("verifyBearer compares digests in constant time and handles odd input without throwing", () => {
  const token = generateToken();
  const rows = [caller("a", token), caller("b", generateToken())];
  assert.equal(verifyBearer(token, rows).caller.id, "a");
  for (const bad of ["", "x", token + "x", token.slice(1), "\u0000", "a".repeat(10_000)]) {
    assert.deepEqual(verifyBearer(bad, rows), { error: "invalid" });
  }
  assert.deepEqual(verifyBearer(token, [caller("a", token, { expires_at: "2000-01-01T00:00:00Z" })]), { error: "expired" });
  const src = fs.readFileSync(path.join(here, "..", "src", "remote", "callers.ts"), "utf8");
  assert.match(src, /timingSafeEqual/, "the comparison must stay constant-time");
});

test("repeated bad tokens from one address are throttled with 429, and a good token is not locked out by someone else's failures", async (t) => {
  const good = generateToken();
  const r = await startRemote(t, { rows: [caller("lane", good)] });
  const statuses = [];
  for (let i = 0; i < 25; i++) statuses.push((await post(r.url, { authorization: "Bearer wrong", "cf-connecting-ip": "203.0.113.9" })).status);
  assert.equal(statuses.slice(0, 20).every((s) => s === 401), true);
  assert.equal(statuses[24], 429);
  assert.ok((await post(r.url, { authorization: "Bearer wrong", "cf-connecting-ip": "203.0.113.9" })).headers.get("retry-after"));
  assert.equal((await post(r.url, { authorization: `Bearer ${good}`, "cf-connecting-ip": "198.51.100.7" })).status, 200, "a different address is unaffected");
});

test("a valid caller lists only its granted tools and session_whoami returns its lane", async (t) => {
  const token = generateToken();
  const r = await startRemote(t, { rows: [caller("lane", token, { tools: ["session_whoami", "parent_message"] })] });
  await seed(r.local);
  const client = await mcp(r.url, token);
  t.after(() => client.close());
  const tools = (await client.listTools()).tools.map((x) => x.name).sort();
  assert.deepEqual(tools, ["parent_message", "session_whoami"], "agent_send, parent_inbox and agent_status do not exist for this caller");

  const who = payload(await client.callTool({ name: "session_whoami", arguments: { lane: "aaaa1111.testkey" } }));
  assert.equal(who.connected, true);
  assert.equal(who.caller.id, "lane");
  assert.equal(who.lane.parent_session_id, "parent-1");
  assert.equal(who.lane.project, PROJ_A);
  assert.equal(JSON.stringify(who).includes(token), false);
  assert.equal(JSON.stringify(who).includes("token_sha256"), false);

  let denied;
  try {
    denied = await client.callTool({ name: "agent_send", arguments: { lane: "aaaa1111.testkey", to: "sib", message: "hi" } });
  } catch {
    denied = { isError: true };
  }
  assert.equal(denied.isError, true, "calling a tool the token was not granted fails");
  assert.equal((await r.local.getInbox("sibling-1")).messages.length, 0);
});

test("project allowlist: a lane outside the caller's repositories is invisible, and so is a target outside parent and siblings", async (t) => {
  const token = generateToken();
  const r = await startRemote(t, { rows: [caller("lane", token)] });
  await seed(r.local);
  const client = await mcp(r.url, token);
  t.after(() => client.close());

  const lane = await client.callTool({ name: "session_whoami", arguments: { lane: "bbbb2222.testkey" } });
  assert.equal(lane.isError, true, "a projB lane cannot be claimed with a projA token");
  const missing = await client.callTool({ name: "session_whoami", arguments: { lane: "doesnotexist.testkey" } });
  assert.equal(missing.content[0].text, lane.content[0].text, "unknown and not-yours read the same: no existence oracle");
  const notCloud = await client.callTool({ name: "parent_message", arguments: { lane: "parent-1", message: "x" } });
  assert.equal(notCloud.isError, true, "an ordinary local session is not a lane");

  const outside = await client.callTool({ name: "agent_send", arguments: { lane: "aaaa1111.testkey", to: "stranger", message: "hello" } });
  assert.equal(outside.isError, true);
  assert.equal(outside.content[0].text.includes("sibling lane"), true);
  assert.equal((await r.local.getInbox("stranger-1")).messages.length, 0, "nothing was sent to projB");

  const inside = payload(await client.callTool({ name: "agent_send", arguments: { lane: "aaaa1111.testkey", to: "sib", message: "hello sibling" } }));
  assert.equal(inside.ok, true);
  const got = (await r.local.getInbox("sibling-1")).messages;
  assert.equal(got.length, 1);
  assert.equal(got[0].from_session_id, "cloud-aaaa1111");
  assert.equal(got[0].body, "| hello sibling", "remote text is fenced when it is stored");
});

test("callbacks reach the parent and never subscribe the lane to notices (no ping-pong)", async (t) => {
  const token = generateToken();
  const r = await startRemote(t, { rows: [caller("lane", token)], extra: { comms: true } });
  await seed(r.local);
  const client = await mcp(r.url, token);
  t.after(() => client.close());

  const sent = payload(await client.callTool({ name: "parent_message", arguments: { lane: "aaaa1111.testkey", kind: "result", message: "done" } }));
  assert.equal(sent.ok, true);
  const parent = (await r.local.getInbox("parent-1")).messages;
  assert.equal(parent.length, 1);
  assert.equal(parent[0].from_session_id, "cloud-aaaa1111");
  assert.equal(parent[0].kind, "result");
  assert.equal(parent[0].metadata.remote_caller, "lane");
  assert.deepEqual(parent[0].notify, [], "the callback asked for no notices");
  const subs = (await fetch(`${r.daemon.address}/v1/subscriptions`, { headers: { authorization: `Bearer ${DAEMON_TOKEN}` } }).then((x) => x.json())).subscriptions;
  assert.equal(subs.length, 0, "no subscription was created for the lane");

  // Reply from the parent side, read by the lane through parent_inbox and acked.
  await r.local.sendMessage({ from_session_id: "parent-1", to_session_id: "cloud-aaaa1111", kind: "reply", body: "thanks", notify: [] });
  const inbox = payload(await client.callTool({ name: "parent_inbox", arguments: { lane: "aaaa1111.testkey", ack: true } }));
  assert.equal(inbox.messages.length, 1);
  assert.equal(inbox.messages[0].body, "thanks");
  assert.equal(payload(await client.callTool({ name: "parent_inbox", arguments: { lane: "aaaa1111.testkey" } })).messages.length, 0, "acked, so no longer unread");

  const status = payload(await client.callTool({ name: "agent_status", arguments: { lane: "aaaa1111.testkey" } }));
  assert.equal(status.status, "cloud");
});

test("rate limit: the per-caller budget is enforced with 429 and Retry-After, per caller", async (t) => {
  const a = generateToken();
  const b = generateToken();
  const r = await startRemote(t, { rows: [caller("slow", a, { rate_limit_per_min: 3 }), caller("other", b, { rate_limit_per_min: 3 })] });
  const codes = [];
  for (let i = 0; i < 5; i++) codes.push((await post(r.url, { authorization: `Bearer ${a}` })).status);
  assert.deepEqual(codes, [200, 200, 200, 429, 429]);
  const limited = await post(r.url, { authorization: `Bearer ${a}` });
  assert.ok(Number(limited.headers.get("retry-after")) >= 1);
  assert.equal((await post(r.url, { authorization: `Bearer ${b}` })).status, 200, "another caller has its own budget");

  const rl = new RateLimiter(1000);
  assert.equal(rl.take("k", 2, 0).ok, true);
  assert.equal(rl.take("k", 2, 10).ok, true);
  assert.equal(rl.take("k", 2, 20).ok, false);
  assert.equal(rl.take("k", 2, 1500).ok, true, "the window slides: no timer is involved");
});

test("kill switch: while remote.off exists every remote request is 503, even with a valid token", async (t) => {
  const token = generateToken();
  const r = await startRemote(t, { rows: [caller("lane", token)] });
  assert.equal((await post(r.url, { authorization: `Bearer ${token}` })).status, 200);
  fs.writeFileSync(r.killSwitchFile, "");
  assert.equal((await post(r.url, { authorization: `Bearer ${token}` })).status, 503);
  assert.equal((await post(r.url)).status, 503, "an unauthenticated request is refused the same way");
  assert.equal((await post(`${r.daemon.address}/v1/webhooks/github`)).status, 503, "the relay path is covered too");
  assert.equal((await fetch(`${r.daemon.address}/v1/cloud/start`, { method: "POST", headers: { authorization: `Bearer ${DAEMON_TOKEN}` }, body: "{}" })).status, 503, "and so is summoning");
  fs.rmSync(r.killSwitchFile);
  assert.equal((await post(r.url, { authorization: `Bearer ${token}` })).status, 200);
});

test("revoking a caller takes effect on the next request without a restart", async (t) => {
  const token = generateToken();
  const r = await startRemote(t, { rows: [caller("lane", token)] });
  assert.equal((await post(r.url, { authorization: `Bearer ${token}` })).status, 200);
  fs.writeFileSync(r.configPath, JSON.stringify(stampSetup({ remoteMcp: { enabled: true }, remote_callers: [] })));
  const later = new Date(Date.now() + 5000);
  fs.utimesSync(r.configPath, later, later);
  assert.equal((await post(r.url, { authorization: `Bearer ${token}` })).status, 401);
  fs.writeFileSync(r.configPath, "{ not json");
  const later2 = new Date(Date.now() + 10_000);
  fs.utimesSync(r.configPath, later2, later2);
  assert.equal((await post(r.url, { authorization: `Bearer ${token}` })).status, 401, "an unreadable config fails closed");
});

test("the tunnel serves only /mcp, the webhook and health: registry and message routes are 403 behind Cloudflare headers", async (t) => {
  const token = generateToken();
  const r = await startRemote(t, { rows: [caller("lane", token)] });
  const viaCf = { "cf-ray": "abc123-LHR", "cf-connecting-ip": "203.0.113.5" };
  const asDaemon = { authorization: `Bearer ${DAEMON_TOKEN}` };
  assert.equal((await fetch(`${r.daemon.address}/v1/sessions`, { headers: { ...asDaemon } })).status, 200, "locally, the daemon token works as before");
  assert.equal((await fetch(`${r.daemon.address}/v1/sessions`, { headers: { ...asDaemon, ...viaCf } })).status, 403);
  assert.equal((await post(`${r.daemon.address}/v1/sessions/register`, { ...asDaemon, ...viaCf }, "{}")).status, 403);
  assert.equal((await post(`${r.daemon.address}/v1/cloud/start`, { ...asDaemon, ...viaCf }, "{}")).status, 403);
  assert.equal((await fetch(`${r.daemon.address}/v1/health`, { headers: viaCf })).status, 200);
  assert.equal((await post(r.url, { authorization: `Bearer ${token}`, ...viaCf })).status, 200);
});

test("limits: an oversized or malformed body is refused after authentication", async (t) => {
  const token = generateToken();
  const r = await startRemote(t, { rows: [caller("lane", token)] });
  const auth = { authorization: `Bearer ${token}` };
  assert.equal((await post(r.url, auth, "{ not json")).status, 400);
  assert.equal((await post(r.url, auth, JSON.stringify({ pad: "x".repeat(1_100_000) }))).status, 413);
  assert.equal((await fetch(r.url, { method: "GET", headers: auth })).status, 405);
  assert.equal((await fetch(r.url, { method: "DELETE", headers: auth })).status, 405);
});

test("every remote call is audited with caller, tool and project, and the log holds no token and no message body", async (t) => {
  const token = generateToken();
  const r = await startRemote(t, { rows: [caller("lane", token)] });
  await seed(r.local);
  const client = await mcp(r.url, token);
  t.after(() => client.close());
  await client.callTool({ name: "parent_message", arguments: { lane: "aaaa1111.testkey", message: "TOPSECRET-BODY-TEXT" } });
  await client.callTool({ name: "session_whoami", arguments: { lane: "bbbb2222.testkey" } });
  await post(r.url, { authorization: "Bearer wrong-token-value" });

  const lines = auditLines(r.auditFile);
  const sendLine = lines.find((l) => l.tool === "parent_message");
  assert.equal(sendLine.caller, "lane");
  assert.equal(sendLine.project, PROJ_A);
  assert.equal(sendLine.outcome, "ok");
  assert.equal(lines.find((l) => l.tool === "session_whoami").outcome, "denied");
  assert.equal(lines.find((l) => l.caller === "unauthenticated").outcome, "denied");
  const raw = fs.readFileSync(r.auditFile, "utf8");
  assert.equal(raw.includes("TOPSECRET-BODY-TEXT"), false);
  assert.equal(raw.includes(token), false);
  assert.equal(raw.includes("wrong-token-value"), false);
});

test("config validation refuses a wildcard project, an unknown tool, a tool not built remotely, and a bad hash", () => {
  const base = { id: "x", token_sha256: hashToken("t"), tools: ["session_whoami"], projects: ["github.com/acme/p"] };
  assert.doesNotThrow(() => validateCaller(base));
  assert.throws(() => validateCaller({ ...base, projects: ["*"] }), /wildcard/);
  assert.throws(() => validateCaller({ ...base, projects: ["projA"] }), /never a bare name/, "a directory name is not a project");
  assert.deepEqual(validateCaller({ ...base, projects: ["https://github.com/Acme/P.git", "git@github.com:acme/p"] }).projects, ["github.com/acme/p"], "URL forms of one repository are one identity");
  assert.throws(() => validateCaller({ ...base, tools: ["agent_dispatch"] }), /not available remotely/);
  assert.throws(() => validateCaller({ ...base, tools: ["rm_rf"] }), /unknown tool/);
  assert.throws(() => validateCaller({ ...base, token_sha256: "plaintext-token" }), /64 lowercase hex/);
  assert.throws(() => validateCaller({ ...base, tools: [] }), /non-empty/);
  assert.throws(() => validateCaller({ ...base, rate_limit_per_min: 0 }), /rate_limit/);
});

test("remote-caller.mjs add/list/revoke: the token is printed once and only its hash is stored", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-hub-rc-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const configPath = path.join(dir, "config.json");
  fs.writeFileSync(configPath, JSON.stringify({ defaultProvider: "codex", providers: { x: { command: "y", args: [] } } }));
  const script = path.join(here, "..", "scripts", "remote-caller.mjs");
  const run = (...args) => spawnSync(process.execPath, [script, ...args], { env: { ...process.env, AGENT_HUB_CONFIG: configPath }, encoding: "utf8" });

  const added = run("add", "claude-cloud", "--tools", "parent_message,session_whoami", "--projects", "github.com/acme/proj-a,https://github.com/acme/proj-b.git", "--expires", "30d");
  assert.equal(added.status, 0, added.stderr);
  const token = added.stdout.trim();
  assert.match(token, /^ahr_[0-9a-f]{64}$/);
  const file = fs.readFileSync(configPath, "utf8");
  assert.equal(file.includes(token), false, "the token is not in the file");
  const cfg = JSON.parse(file);
  assert.equal(cfg.defaultProvider, "codex", "other keys survive");
  assert.equal(cfg.remote_callers[0].token_sha256, hashToken(token));
  assert.ok(Date.parse(cfg.remote_callers[0].expires_at) > Date.now());
  assert.equal(verifyBearer(token, loadRemoteConfig(configPath, {}).callers).caller.id, "claude-cloud");

  assert.notEqual(run("add", "claude-cloud", "--tools", "session_whoami", "--projects", "github.com/acme/p").status, 0, "a duplicate id is refused");
  assert.notEqual(run("add", "bad", "--tools", "agent_dispatch", "--projects", "github.com/acme/p").status, 0);
  const listed = run("list");
  assert.match(listed.stdout, /claude-cloud/);
  assert.equal(listed.stdout.includes(hashToken(token)), false, "list does not print hashes");
  assert.equal(run("revoke", "claude-cloud").status, 0);
  assert.equal(JSON.parse(fs.readFileSync(configPath, "utf8")).remote_callers.length, 0);
  assert.notEqual(run("revoke", "claude-cloud").status, 0);
});

test("templates/mcp.json is the lane config: HTTP, three headers from environment variables, no literal secret", () => {
  const raw = fs.readFileSync(path.join(here, "..", "templates", "mcp.json"), "utf8");
  const cfg = JSON.parse(raw).mcpServers["agent-hub"];
  assert.equal(cfg.type, "http");
  assert.match(cfg.url, /^https:\/\/.+\/mcp$/);
  assert.equal(cfg.headers["CF-Access-Client-Id"], "${AGENT_HUB_CF_ID}");
  assert.equal(cfg.headers["CF-Access-Client-Secret"], "${AGENT_HUB_CF_SECRET}");
  assert.equal(cfg.headers.Authorization, "Bearer ${AGENT_HUB_REMOTE_TOKEN}");
  assert.equal(/ahr_[0-9a-f]{16}/.test(raw), false);
});
