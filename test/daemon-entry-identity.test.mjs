// The pid-reuse check through daemon-entry's real wiring: the daemon is started as its own process
// (dist/daemon-entry.js) with no injected prober, so the identity probe is the one the entry builds.
// A fake provider comes in through AGENT_HUB_CHANNELS_MODULE. Everything lives in a temp dir and on a
// free port; the live hub's state directory and ports are never touched.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { SessionClient } from "../dist/session-client.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const entry = path.join(here, "..", "dist", "daemon-entry.js");
const DEAD = 2_000_000_000;

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

async function until(pred, ms = 20_000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    try {
      if (await pred()) return;
    } catch {
      // not up yet
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  assert.fail("condition not met in time");
}

async function startEntry(t, { resumeIdentity } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wp2entry-"));
  // A live process that stands for the resumed session.
  const helper = spawn(process.execPath, ["-e", "setTimeout(() => {}, 120000)"], { stdio: "ignore" });
  const callsFile = path.join(dir, "calls.log");
  const channelsFile = path.join(dir, "channels.mjs");
  fs.writeFileSync(
    channelsFile,
    `import fs from "node:fs";
const log = (x) => fs.appendFileSync(${JSON.stringify(callsFile)}, x + "\\n");
const op = (name, extra) => ({
  supported: true,
  mechanism: "fake-" + name,
  run: async (r) => { log(name); return extra ? extra() : { ok: true }; },
});
export const channels = [{
  key: "fake",
  status: async (s) => (s.session_id === "S" ? { state: "notLoaded" } : { state: "idle" }),
  ops: {
    wake: op("wake"),
    deliver: op("deliver"),
    resume: op("resume", () => ({ ok: true, session: { pid: ${helper.pid}${resumeIdentity ? `, pid_identity: ${JSON.stringify(resumeIdentity)}` : ""} } })),
  },
}];
`,
  );
  const port = await freePort();
  assert.ok(![8786, 8787, 8788].includes(port));
  const child = spawn(process.execPath, [entry], {
    stdio: ["ignore", "ignore", "pipe"],
    env: {
      ...process.env,
      AGENT_HUB_COMMS: "1",
      AGENT_HUB_DAEMON_PORT: String(port),
      AGENT_HUB_DAEMON_HOST: "127.0.0.1",
      AGENT_HUB_SESSIONS_DB: path.join(dir, "sessions.db"),
      AGENT_HUB_DAEMON_TOKEN_FILE: path.join(dir, "daemon.token"),
      AGENT_HUB_STATE_DIR: path.join(dir, "state"),
      AGENT_HUB_CHANNELS_MODULE: channelsFile,
    },
  });
  let stderr = "";
  child.stderr.on("data", (d) => (stderr += d));
  t.after(async () => {
    child.kill();
    helper.kill();
    await new Promise((r) => setTimeout(r, 300));
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  });
  const tokenFile = path.join(dir, "daemon.token");
  await until(() => fs.existsSync(tokenFile));
  const client = new SessionClient(`http://127.0.0.1:${port}`, fs.readFileSync(tokenFile, "utf8").trim());
  await until(async () => (await client.health()).comms === true);
  const calls = () => (fs.existsSync(callsFile) ? fs.readFileSync(callsFile, "utf8").split("\n").filter(Boolean) : []);
  return { client, calls, helper, stderr: () => stderr };
}
const reg = (c, id, o = {}) => c.registerSession({ session_id: id, cli_type: "fake", provider: "fake", name: id, status: "idle", ...o });
const send = (c, to, body) => c.sendMessage({ from_session_id: "A", to_session_id: to, kind: "question", body });

test("daemon-entry wiring: a resumed pid gets its real start-time identity recorded, and a lagging listing does not resume again", async (t) => {
  const { client, calls, helper } = await startEntry(t);
  await reg(client, "A");
  await reg(client, "S", { status: "stopped", adapter_pid: DEAD });
  const one = await send(client, "S", "one");
  assert.equal(one.rung, "resume");
  const row = await client.getSession("S");
  assert.equal(row.adapter_pid, helper.pid);
  assert.equal(typeof row.channel_endpoint?.pid_identity, "string", "the entry's prober recorded the identity (no channel supplied one)");
  assert.ok(row.channel_endpoint.pid_identity.length > 0);
  const two = await send(client, "S", "two");
  assert.notEqual(two.rung, "resume");
  assert.equal(calls().filter((x) => x === "resume").length, 1);
});

test("daemon-entry wiring: a pid whose real identity differs from the resumed one is a stranger, so the session is resumed again", async (t) => {
  // The channel claims an identity that is not the helper's real start time: the same situation as a pid
  // reused by another process, seen through the entry's real prober.
  const { client, calls } = await startEntry(t, { resumeIdentity: "not-the-real-start-time" });
  await reg(client, "A");
  await reg(client, "S", { status: "stopped", adapter_pid: DEAD });
  await send(client, "S", "one");
  const two = await send(client, "S", "two");
  assert.equal(two.rung, "resume", "the pid is alive but is not the resumed process");
  assert.equal(calls().filter((x) => x === "resume").length, 2);
});
