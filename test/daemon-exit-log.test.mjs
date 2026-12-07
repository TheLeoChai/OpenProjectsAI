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
