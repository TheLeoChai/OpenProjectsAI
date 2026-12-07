// Audit rounds 17 and 18, O1: a daemon that ends says why in its log, so an exit is never silent.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const entry = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "dist", "daemon-entry.js");

/** Start dist/daemon-entry.js in a sandbox; `preload` is code node runs in the daemon's own process first. */
async function runDaemon(t, port, preload) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "daemon-exit-log-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const config = path.join(dir, "config.json");
  fs.writeFileSync(config, "{}");
  const env = {
    ...process.env,
    HOME: dir,
    USERPROFILE: dir,
    AGENT_HUB_CONFIG: config,
    AGENT_HUB_DAEMON_PORT: String(port),
    AGENT_HUB_SESSIONS_DB: path.join(dir, "sessions.db"),
    AGENT_HUB_DAEMON_TOKEN_FILE: path.join(dir, "daemon.token"),
    AGENT_HUB_STATE_DIR: path.join(dir, "runs"),
    AGENT_HUB_REMOTE: "0",
    AGENT_HUB_COMMS: "0",
  };
  delete env.NODE_OPTIONS;
  const child = spawn(process.execPath, [...(preload ? [`--import=data:text/javascript,${encodeURIComponent(preload)}`] : []), entry], { env, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
  t.after(() => child.exitCode === null && child.kill());
  let err = "";
  child.stderr.on("data", (d) => (err += d));
  const code = await new Promise((r) => child.on("exit", r));
  return { code, err };
}

test("review of fa48646, 1: an unhandled rejection is logged and still ends the daemon with exit code 1, as Node's default does", async (t) => {
  const { code, err } = await runDaemon(t, 0, "setTimeout(() => Promise.reject(new Error('r18-rejected')), 1500);");
  assert.equal(code, 1);
  assert.match(err, /unhandled rejection: Error: r18-rejected/);
  assert.match(err, /exit code 1 \(unhandled rejection\)/);
});

test("O1: an uncaught exception is logged with its stack and ends the daemon with exit code 1", async (t) => {
  const { code, err } = await runDaemon(t, 0, "setTimeout(() => { throw new Error('r18-thrown'); }, 1500);");
  assert.equal(code, 1);
  assert.match(err, /uncaught exception: Error: r18-thrown/);
  assert.match(err, /exit code 1 \(uncaught exception\)/);
});

test("O1: a daemon that cannot take its port exits with its code and reason written to stderr", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "daemon-exit-log-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const busy = net.createServer();
  await new Promise((r) => busy.listen(0, "127.0.0.1", r));
  t.after(() => new Promise((r) => busy.close(r)));
  const config = path.join(dir, "config.json");
  fs.writeFileSync(config, "{}");
  const child = spawn(process.execPath, [entry], {
    env: {
      ...process.env,
      HOME: dir,
      USERPROFILE: dir,
      AGENT_HUB_CONFIG: config,
      AGENT_HUB_DAEMON_PORT: String(busy.address().port),
      AGENT_HUB_SESSIONS_DB: path.join(dir, "sessions.db"),
      AGENT_HUB_DAEMON_TOKEN_FILE: path.join(dir, "daemon.token"),
      AGENT_HUB_STATE_DIR: path.join(dir, "runs"),
      AGENT_HUB_REMOTE: "0",
      AGENT_HUB_COMMS: "0",
    },
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });
  let err = "";
  child.stderr.on("data", (d) => (err += d));
  const code = await new Promise((r) => child.on("exit", r));
  assert.equal(code, 0);
  assert.match(err, /\[session-daemon\] .* pid \d+: exit code 0 \(another daemon already listens on this port\)/);
});
