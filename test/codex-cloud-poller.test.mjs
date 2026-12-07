// The cloud reply poller for Codex Cloud lanes (src/cloud/poller.ts, src/cloud/codex-cloud.ts). The `codex` CLI is a fake
// (test/fixtures/fake-codex-cloud.mjs) run as a real child process, which answers only `cloud list` and `cloud status`;
// the daemon is real (comms on), so a delivered task is the same notice a hook or relay would cause. No real Codex Cloud
// task is read or submitted here.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { SessionDaemon } from "../dist/session-daemon.js";
import { SessionClient } from "../dist/session-client.js";
import { CloudPoller, codexPollerActive, polledProviders } from "../dist/cloud/poller.js";
import { CODEX_CLOUD_NO_FOLLOWUP, codexCloud, parseCodexCloudList, parseCodexCloudStatus } from "../dist/cloud/codex-cloud.js";
import { cloudChannels } from "../dist/cloud/index.js";
import { cloudDoctor } from "../dist/cloud/doctor.js";
import { ShapeError } from "../dist/cloud/claude-sessions-api.js";
import { runCli } from "../dist/cloud/exec.js";
import { stampSetup } from "../dist/setup-stamp.js";

const TOKEN = "codex-poller-daemon-token-1234567";
const FAKE = fileURLToPath(new URL("./fixtures/fake-codex-cloud.mjs", import.meta.url));
const TASK_A = "task_e_aaa111";
const TASK_B = "task_e_bbb222";
const url = (id) => `https://chatgpt.com/codex/tasks/${id}`;

/** One task as `codex cloud list --json` prints it (codex-cli 0.165.0, codex-rs/cloud-tasks/src/lib.rs run_list_command). */
function task(id, status, { title = `Task ${id}`, files = 2, added = 3, removed = 1 } = {}) {
  return {
    id,
    url: url(id),
    title,
    status,
    updated_at: new Date().toISOString(),
    environment_id: "env_test",
    environment_label: "test env",
    summary: { files_changed: files, lines_added: added, lines_removed: removed },
    is_review: false,
    attempt_total: 1,
  };
}
const listOf = (...tasks) => ({ stdout: JSON.stringify({ tasks, cursor: null }, null, 2), code: 0 });

async function setup(t, { lanes = [TASK_A], missingCli = false, wrap = null } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-hub-codex-poller-"));
  const stateFile = path.join(dir, "codex-state.json");
  const setState = (s) => fs.writeFileSync(stateFile, JSON.stringify(s));
  setState({ list: listOf() });
  const calls = () => (fs.existsSync(`${stateFile}.calls`) ? fs.readFileSync(`${stateFile}.calls`, "utf8").trim().split("\n").filter(Boolean) : []);
  // The fake CLI as a real process; `missingCli` asks for a program that does not exist.
  const real = (cmd, args, o) => (missingCli ? runCli("agent-hub-no-such-codex-cli", args, o) : runCli(process.execPath, [FAKE, stateFile, ...args], o));
  // `wrap` lets a test answer some calls itself (a CLI that times out) and pass the rest to the fake.
  const run = wrap ? (cmd, args, o) => wrap(args, () => real(cmd, args, o)) : real;

  const d = new SessionDaemon({ port: 0, dbPath: path.join(dir, "s.db"), token: TOKEN, comms: true, stateDir: dir });
  await d.start();
  const c = new SessionClient(d.address, TOKEN);
  const warnings = [];
  let now = Date.now();
  const make = () => new CloudPoller({ client: c, now: () => now, warn: (m) => warnings.push(m), codex: { run }, accountDirs: () => ({}) });
  const pollers = [make()];
  t.after(async () => {
    for (const p of pollers) await p.stop();
    await d.stop().catch(() => undefined);
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  await c.registerSession({ session_id: "parent", cli_type: "claude", provider: "claude", name: "parent", status: "idle" });
  for (const [i, id] of lanes.entries()) {
    const lane = `cloud-cx${i}`;
    await c.registerSession({
      session_id: lane,
      parent_session_id: "parent",
      cli_type: "codex",
      provider: "codex",
      account: "main",
      name: `codex-cloud-${i}`,
      status: "cloud",
      provider_session_id: id,
      channel_type: "mcp_poll",
      channel_endpoint: { cloud: true, provider: "codex", project: "github.com/x/y", branch: "b", lane_key_sha256: "abc", url: url(id), cloud_session_id: id },
    });
    await c.subscribe({ subscriber: "parent", session: lane, events: ["turn_end", "completed", "waiting_input", "failed"], ttl_s: 600 });
  }
  const notices = () =>
    d.db.db
      .prepare("SELECT * FROM messages WHERE to_session_id = 'parent' AND from_session_id = 'agent-hub' ORDER BY created_at")
      .all()
      .map((m) => ({ notice: JSON.parse(m.metadata ?? "{}").notice ?? null, body: m.body }));
  return {
    d,
    c,
    poller: () => pollers.at(-1),
    restart: () => {
      pollers.push(make());
      return pollers.at(-1);
    },
    setState,
    calls,
    warnings,
    notices,
    advance: (ms) => (now += ms),
    lane: (i = 0) => c.getSession(`cloud-cx${i}`),
  };
}

// ---------------------------------------------------------------- parsing

test("codex cloud list --json: tasks with status, title, URL and the diff summary as text", () => {
  const got = parseCodexCloudList(listOf(task(TASK_A, "ready"), task(TASK_B, "pending", { files: 0 })).stdout);
  assert.equal(got.cursor, null);
  assert.deepEqual(got.tasks[0], { id: TASK_A, status: "ready", title: `Task ${TASK_A}`, url: url(TASK_A), diff: "2 files changed, +3/-1" });
  assert.equal(got.tasks[1].diff, "no diff");
  assert.throws(() => parseCodexCloudList("Not signed in"), ShapeError);
  assert.throws(() => parseCodexCloudList('{"items":[]}'), ShapeError);
  const odd = parseCodexCloudList(JSON.stringify({ tasks: [{ ...task(TASK_A, "ready"), status: "cancelled" }, task(TASK_B, "ready")] }));
  assert.deepEqual(odd.tasks.map((x) => x.id), [TASK_B]);
  assert.match(odd.unreadable.get(TASK_A), /unknown Codex Cloud task status "cancelled"/);
});

test("codex cloud status: the [STATUS] title line, colours stripped, and the diff line", () => {
  const out = "\x1b[32m[READY]\x1b[0m Fix the flaky test\ntest env  •  2m ago\n+3/-1 • 2 files\n";
  assert.deepEqual(parseCodexCloudStatus(out), { id: null, status: "ready", title: "Fix the flaky test", url: null, diff: "+3/-1 • 2 files" });
  assert.equal(parseCodexCloudStatus("[PENDING] Still going\nenv  •  now\nno diff\n").status, "pending");
  assert.equal(parseCodexCloudStatus("[ERROR] Broke\nenv\nno diff").status, "error");
  assert.throws(() => parseCodexCloudStatus("Not signed in. Please run 'codex login'"), ShapeError);
});

// ---------------------------------------------------------------- the reader

test("a pending task is not delivered and is read again next interval", async (t) => {
  const h = await setup(t);
  h.setState({ list: listOf(task(TASK_A, "pending")) });
  await h.poller().tick();
  assert.deepEqual(h.notices(), []);
  assert.equal((await h.lane()).status, "cloud");
  assert.deepEqual(h.calls(), ["cloud list --json --limit 20"]);
  await h.poller().tick(); // not due yet
  assert.equal(h.calls().length, 1);
  h.advance(15_000);
  await h.poller().tick();
  assert.equal(h.calls().length, 2);
  assert.deepEqual(h.notices(), []);
});

test("a ready task is delivered once as completed, with its summary as the preview, and ends the lane", async (t) => {
  const h = await setup(t);
  h.setState({ list: listOf(task(TASK_A, "ready", { title: "Fix the flaky test" })) });
  await h.poller().tick();
  const n = h.notices();
  assert.equal(n.length, 1);
  assert.equal(n[0].notice, "completed");
  assert.match(n[0].body, /completed/);
  assert.match(n[0].body, /Codex Cloud task ready: Fix the flaky test/);
  assert.match(n[0].body, /2 files changed, \+3\/-1/);
  assert.match(n[0].body, new RegExp(url(TASK_A)));
  assert.equal((await h.lane()).status, "cloud_finished");
  // Not read again: the lane is no longer `cloud`.
  h.advance(60_000);
  await h.poller().tick();
  assert.equal(h.notices().length, 1);
  assert.equal(h.calls().length, 1);
  assert.deepEqual(h.warnings, []);
});

test("an error task is delivered once as failed and ends the lane as cloud_failed", async (t) => {
  const h = await setup(t);
  h.setState({ list: listOf(task(TASK_A, "error", { title: "Broke", files: 0 })) });
  await h.poller().tick();
  const n = h.notices();
  assert.equal(n.length, 1);
  assert.equal(n[0].notice, "failed");
  assert.match(n[0].body, /failed: Codex Cloud reported the task as error; see https:\/\/chatgpt\.com\/codex\/tasks\/task_e_aaa111/);
  assert.match(n[0].body, /Codex Cloud task error: Broke/);
  assert.equal((await h.lane()).status, "cloud_failed");
});

test("two tasks: one list read serves both lanes, and each is delivered once", async (t) => {
  const h = await setup(t, { lanes: [TASK_A, TASK_B] });
  h.setState({ list: listOf(task(TASK_A, "ready", { title: "first" }), task(TASK_B, "pending", { title: "second" })) });
  await h.poller().tick();
  assert.deepEqual(h.calls(), ["cloud list --json --limit 20"]);
  assert.equal(h.notices().length, 1);
  assert.equal((await h.lane(0)).status, "cloud_finished");
  assert.equal((await h.lane(1)).status, "cloud");

  h.setState({ list: listOf(task(TASK_A, "ready", { title: "first" }), task(TASK_B, "applied", { title: "second" })) });
  h.advance(15_000);
  await h.poller().tick();
  const n = h.notices();
  assert.equal(n.length, 2);
  assert.match(n[0].body, /first/);
  assert.match(n[1].body, /Codex Cloud task applied: second/);
  assert.equal((await h.lane(1)).status, "cloud_finished");
  assert.equal(h.calls().length, 2);
});

test("a task not among the 20 listed is read with codex cloud status", async (t) => {
  const h = await setup(t);
  h.setState({ list: listOf(task(TASK_B, "ready")), status: { [TASK_A]: { stdout: "\x1b[1m[READY]\x1b[0m Older task\ntest env  •  3d ago\n+10/-2 • 4 files\n", code: 0 } } });
  await h.poller().tick();
  assert.deepEqual(h.calls(), ["cloud list --json --limit 20", `cloud status ${TASK_A}`]);
  const n = h.notices();
  assert.equal(n.length, 1);
  assert.match(n[0].body, /Codex Cloud task ready: Older task/);
  assert.match(n[0].body, /\+10\/-2 • 4 files/);
  // No URL from status: the one the summon saved on the lane is used.
  assert.match(n[0].body, new RegExp(url(TASK_A)));
});

test("restart: a new poller does not deliver a finished task again", async (t) => {
  const h = await setup(t);
  h.setState({ list: listOf(task(TASK_A, "ready")) });
  await h.poller().tick();
  assert.equal(h.notices().length, 1);
  const again = h.restart();
  await again.tick();
  h.advance(120_000);
  await again.tick();
  assert.equal(h.notices().length, 1);
  assert.equal(h.calls().length, 1, "a finished lane is not read again");

  // The same notice sent twice (a crash between the notice and anything after it) is one notice: same event_id.
  const preview = `Codex Cloud task ready: Task ${TASK_A}\n2 files changed, +3/-1\n${url(TASK_A)}`;
  await h.c.notify({ event: "completed", session_id: "cloud-cx0", last_assistant_message: preview, event_id: `cloud-poll:cloud-cx0:codex:${TASK_A}` });
  assert.equal(h.notices().length, 1);
});

test("malformed output: reported once on the lane, nothing delivered, then delivered when the CLI answers again", async (t) => {
  const h = await setup(t);
  h.setState({ list: { stdout: "<html>oops</html>", code: 0 }, status: { [TASK_A]: { stdout: "something else entirely", code: 1 } } });
  await h.poller().tick();
  assert.deepEqual(h.notices(), []);
  assert.equal(h.warnings.length, 1);
  assert.match(h.warnings[0], /reply path unavailable: `codex cloud status` printed no `\[STATUS\] title` line/);
  assert.match(h.warnings[0], /`codex cloud list --json` did not print JSON/);
  assert.match((await h.lane()).channel_endpoint.reply_path_note, /reply path unavailable/);
  assert.equal((await h.lane()).status, "cloud");

  // Backed off: not read again inside the idle interval, and the same failure is not warned twice.
  h.advance(15_000);
  await h.poller().tick();
  assert.equal(h.calls().length, 2);
  h.advance(60_000);
  await h.poller().tick();
  assert.equal(h.calls().length, 4);
  assert.equal(h.warnings.length, 1);

  h.setState({ list: listOf(task(TASK_A, "ready")) });
  h.advance(60_000);
  await h.poller().tick();
  assert.equal(h.notices().length, 1);
  assert.equal(h.notices()[0].notice, "completed");
});

test("a list that fails (not signed in) falls back to status, and its reason is kept", async (t) => {
  const h = await setup(t);
  h.setState({ list: { stdout: "", stderr: "Not signed in. Please run 'codex login'", code: 1 } });
  await h.poller().tick();
  assert.equal(h.warnings.length, 1);
  assert.match(h.warnings[0], /`codex cloud list --json` failed: Not signed in/);
  assert.deepEqual(h.notices(), []);
});

test("an unknown status on another task does not spoil the list; on the lane's own task it is reported", async (t) => {
  const h = await setup(t, { lanes: [TASK_A, TASK_B] });
  h.setState({ list: listOf(task(TASK_A, "ready"), { ...task(TASK_B, "pending"), status: "cancelled" }, { ...task("task_e_other", "pending"), status: "archived" }) });
  await h.poller().tick();
  assert.deepEqual(h.calls(), ["cloud list --json --limit 20"], "no status call for either lane");
  assert.equal(h.notices().length, 1);
  assert.equal((await h.lane(0)).status, "cloud_finished");
  assert.equal(h.warnings.length, 1);
  assert.match(h.warnings[0], /cloud-cx1: reply path unavailable: unknown Codex Cloud task status "cancelled"/);
  assert.equal((await h.lane(1)).status, "cloud");
});

test("a list that times out: every lane is told once and no status runs behind it", async (t) => {
  const timedOut = { code: null, stdout: "", stderr: "", timedOut: true, notFound: false };
  const h = await setup(t, { lanes: [TASK_A, TASK_B], wrap: async (args, pass) => (args[1] === "list" ? timedOut : pass()) });
  await h.poller().tick();
  assert.deepEqual(h.calls(), [], "no `codex cloud status` was run");
  assert.equal(h.warnings.length, 2);
  for (const w of h.warnings) assert.match(w, /the codex CLI did not answer in time/);
  assert.deepEqual(h.notices(), []);
});

test("a read that works after a failure clears the note, and a later failure is warned again", async (t) => {
  const h = await setup(t);
  h.setState({ list: { stdout: "garbage", code: 0 }, status: { [TASK_A]: { stdout: "Not signed in (request 1)", code: 1 } } });
  await h.poller().tick();
  assert.equal(h.warnings.length, 1);
  assert.ok((await h.lane()).channel_endpoint.reply_path_note);

  // The CLI's own wording changes between runs: still one warning.
  h.setState({ list: { stdout: "garbage", code: 0 }, status: { [TASK_A]: { stdout: "Not signed in (request 2)", code: 1 } } });
  h.advance(60_000);
  await h.poller().tick();
  assert.equal(h.warnings.length, 1);

  h.setState({ list: listOf(task(TASK_A, "pending")) });
  h.advance(60_000);
  await h.poller().tick();
  assert.equal((await h.lane()).channel_endpoint.reply_path_note, undefined, "a pending read clears the note");
  assert.deepEqual(h.notices(), []);

  h.setState({ list: { stdout: "garbage", code: 0 }, status: { [TASK_A]: { stdout: "Not signed in", code: 1 } } });
  h.advance(15_000);
  await h.poller().tick();
  assert.equal(h.warnings.length, 2, "warned again after it had recovered");
  assert.ok((await h.lane()).channel_endpoint.reply_path_note);
});

test("CLI missing: one warning and a note on the lane, never a notice", async (t) => {
  const h = await setup(t, { missingCli: true });
  await h.poller().tick();
  h.advance(60_000);
  await h.poller().tick();
  assert.deepEqual(h.notices(), []);
  assert.equal(h.warnings.length, 1);
  assert.match(h.warnings[0], /the codex CLI was not found on PATH/);
  assert.match((await h.lane()).channel_endpoint.reply_path_note, /codex CLI was not found/);
  assert.equal((await h.lane()).status, "cloud");
});

test("a lane stopped while the CLI ran gets no notice", async (t) => {
  const h = await setup(t);
  h.setState({ list: listOf(task(TASK_A, "ready")) });
  const orig = h.c.getSession.bind(h.c);
  let first = true;
  h.c.getSession = async (id) => {
    if (first) {
      first = false;
      await h.c.updateSession(id, { status: "stopped", ended_at: new Date().toISOString() });
    }
    return orig(id);
  };
  await h.poller().tick();
  assert.deepEqual(h.notices(), []);
});

test("the poller reads codex lanes on every platform, and doctor's check follows the same switches", () => {
  assert.ok(polledProviders("win32").includes("codex"));
  assert.ok(polledProviders("linux").includes("codex"));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-hub-codex-doctor-"));
  const env = { AGENT_HUB_CONFIG: path.join(dir, "none.json"), AGENT_HUB_REMOTE: "1", AGENT_HUB_COMMS: "1" };
  try {
    assert.equal(codexPollerActive(env), true);
    assert.equal(codexPollerActive({ ...env, AGENT_HUB_CLOUD_POLL: "0" }), false, "the kill switch for the poller");
    assert.equal(codexPollerActive({ ...env, AGENT_HUB_COMMS: "0" }), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("doctor: the codex reply path, and that the poller has nothing to read until an environment id is set", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-hub-codex-doctor-"));
  const cfg = path.join(dir, "config.json");
  fs.writeFileSync(cfg, JSON.stringify(stampSetup({ remoteMcp: { enabled: true }, remote_callers: [] })));
  const base = { AGENT_HUB_CONFIG: cfg, AGENT_HUB_REMOTE_OFF_FILE: path.join(dir, "off"), PATH: process.env.PATH };
  const agySignIn = async () => ({ ok: true, notFound: false, detail: "signed in" });
  const line = async (env, name) => (await cloudDoctor(env, { agySignIn, readOnly: true })).find((l) => l.name === name);
  try {
    const off = await line(base, "codex reply path");
    assert.equal(off.status, "WARN");
    assert.match(off.detail, /poller is off .*only through the GitHub relay/);

    const noEnv = await line({ ...base, AGENT_HUB_COMMS: "1" }, "codex reply path");
    assert.equal(noEnv.status, "WARN");
    assert.match(noEnv.detail, /codex cloud list --json/);
    assert.match(noEnv.detail, /nothing to read until an environment id is set \(cloud\.codex\.environment_id or AGENT_HUB_CODEX_CLOUD_ENV\)/);
    assert.equal((await line({ ...base, AGENT_HUB_COMMS: "1" }, "codex environment")).status, "WARN");

    const withEnv = { ...base, AGENT_HUB_COMMS: "1", AGENT_HUB_CODEX_CLOUD_ENV: "env_test" };
    assert.equal((await line(withEnv, "codex reply path")).status, "ok");
    assert.equal((await line(withEnv, "codex environment")).status, "ok");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------- agent_send to a Codex Cloud lane

test("agent_send to a Codex Cloud lane is declined at once with one notice: no follow-ups, summon a new lane", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-hub-codex-send-"));
  const codexChannels = cloudChannels({ codex: codexCloud() }, () => false);
  const d = new SessionDaemon({ port: 0, dbPath: path.join(dir, "s.db"), token: TOKEN, comms: true, stateDir: dir, channels: codexChannels, retry: { baseMs: 20, maxMs: 80, maxAttempts: 5 } });
  await d.start();
  t.after(async () => {
    await d.stop().catch(() => undefined);
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  const c = new SessionClient(d.address, TOKEN);
  await c.registerSession({ session_id: "sender", cli_type: "claude", provider: "claude", name: "sender", status: "idle" });
  await c.registerSession({ session_id: "cloud-cx0", cli_type: "codex", provider: "codex", name: "codex-cloud-0", status: "cloud", provider_session_id: TASK_A, channel_endpoint: { cloud: true, provider: "codex" } });
  const r = await c.sendMessage({ from_session_id: "sender", to_session_id: "cloud-cx0", kind: "question", body: "and also fix the docs", notify: ["failed"] });
  assert.equal(r.delivered, false);
  assert.match(r.detail, /Codex Cloud tasks do not accept follow-ups/);

  const end = Date.now() + 3000;
  let row;
  while (Date.now() < end) {
    row = d.db.db.prepare("SELECT * FROM messages WHERE msg_id = ?").get(r.message.msg_id);
    if (row.delivery_status !== "queued") break;
    await new Promise((x) => setTimeout(x, 20));
  }
  assert.equal(row.delivery_status, "failed", "settled at once, not held queued until the lane ends");
  await new Promise((x) => setTimeout(x, 200)); // no retry adds a second notice
  const told = d.db.db.prepare("SELECT body FROM messages WHERE to_session_id = 'sender' AND from_session_id = 'agent-hub'").all();
  assert.equal(told.length, 1, JSON.stringify(told));
  assert.match(told[0].body, /Codex Cloud tasks do not accept follow-ups/);
  assert.match(told[0].body, /Summon a new Codex Cloud lane with this message instead/);
  assert.doesNotMatch(told[0].body, /Send it again once that is fixed/);
  assert.match(CODEX_CLOUD_NO_FOLLOWUP, /https:\/\/learn\.chatgpt\.com\/docs\/developer-commands/);
});

test("a cloud lane whose provider has no cloud_push op at all keeps the message queued (not failed for good)", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-hub-codex-send-"));
  const d = new SessionDaemon({ port: 0, dbPath: path.join(dir, "s.db"), token: TOKEN, comms: true, stateDir: dir, channels: [{ key: "codex", ops: {} }], retry: { baseMs: 20, maxMs: 80, maxAttempts: 5 } });
  await d.start();
  t.after(async () => {
    await d.stop().catch(() => undefined);
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  const c = new SessionClient(d.address, TOKEN);
  await c.registerSession({ session_id: "sender", cli_type: "claude", provider: "claude", name: "sender", status: "idle" });
  await c.registerSession({ session_id: "cloud-cx0", cli_type: "codex", provider: "codex", name: "codex-cloud-0", status: "cloud", provider_session_id: TASK_A, channel_endpoint: { cloud: true, provider: "codex" } });
  const r = await c.sendMessage({ from_session_id: "sender", to_session_id: "cloud-cx0", kind: "question", body: "hello", notify: ["failed"] });
  assert.equal(r.delivered, false);
  assert.match(r.detail, /no cloud_push channel/);
  await new Promise((x) => setTimeout(x, 200));
  assert.equal(d.db.db.prepare("SELECT delivery_status FROM messages WHERE msg_id = ?").get(r.message.msg_id).delivery_status, "queued");
});

test("a Codex Cloud summon passes the task on stdin, not on the command line (#48)", async () => {
  const seen = [];
  const provider = codexCloud(async (cmd, args, o) => {
    seen.push({ cmd, args, input: o?.input });
    return { code: 0, stdout: `${url(TASK_A)}\n`, stderr: "", timedOut: false, notFound: false };
  });
  const long = "x".repeat(40_000);
  const r = await provider.start_cloud.run({ prompt: long, account: "main", cwd: os.tmpdir(), environmentId: "env_test" });
  assert.equal(r.ok, true);
  assert.equal(r.cloudSessionId, TASK_A);
  assert.deepEqual(seen[0].args, ["cloud", "exec", "--env", "env_test", "-"]);
  assert.equal(seen[0].input, long);
});
