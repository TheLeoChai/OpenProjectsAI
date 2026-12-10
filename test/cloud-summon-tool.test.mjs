// cloud_summon: the MCP tool that replaced `node dist/cloud/cli.js summon`. Only dry runs here: nothing starts a cloud session.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { removeDir, startHub } from "./fixtures/hub-client.mjs";

const tmp = (t) => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "summon-")));
  t.after(() => removeDir(dir));
  return dir;
};

test("cloud_summon exists only in the cloud layer", async (t) => {
  const core = await startHub(t, { setup: {} });
  const names = (await core.client.listTools()).tools.map((x) => x.name);
  assert.ok(!names.includes("cloud_summon"));
  const cloud = await startHub(t, { setup: { comms: true, remoteMcp: { enabled: true } } });
  assert.ok((await cloud.client.listTools()).tools.some((x) => x.name === "cloud_summon"));
});

test("a dry run builds the envelope and starts nothing; a bad cwd and an unknown provider are refused", async (t) => {
  const repo = tmp(t);
  const hub = await startHub(t, { setup: { comms: true, remoteMcp: { enabled: true } } });
  const r = await hub.call("cloud_summon", { task: "say hello", cwd: repo, project: "github.com/acme/p", dry_run: true, callback: "none" });
  assert.equal(r.ok, true);
  assert.equal(r.provider, "claude");
  assert.match(r.prompt, /^\[agent-hub\] lane=[0-9a-f]{8} provider=claude/);
  assert.match(r.branch, /^agent-hub\/[0-9a-f]{8}-say-hello$/);
  assert.match((await hub.call("cloud_summon", { task: "x", cwd: path.join(repo, "nope") })).error, /cwd does not exist/);
  // agy cloud is a labs feature: without labs the tool says so instead of starting it.
  const agy = await hub.call("cloud_summon", { provider: "antigravity", task: "x", cwd: repo, project: "github.com/acme/p", dry_run: true });
  assert.match(agy.error, /no cloud sessions/);
});

test("the kill switch stops a summon", async (t) => {
  const repo = tmp(t);
  const off = path.join(tmp(t), "remote.off");
  fs.writeFileSync(off, "");
  process.env.AGENT_HUB_REMOTE_OFF_FILE = off;
  t.after(() => delete process.env.AGENT_HUB_REMOTE_OFF_FILE);
  const hub = await startHub(t, { setup: { comms: true, remoteMcp: { enabled: true } } });
  const r = await hub.call("cloud_summon", { task: "x", cwd: repo, project: "github.com/acme/p", dry_run: true });
  assert.match(r.error, /switched off/);
});
