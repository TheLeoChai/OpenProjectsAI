// `npx mcp-agent-hub enable|disable <layer>` and `status` go through the package bin (dist/index.js) to the layer setup.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { removeDir } from "./fixtures/hub-client.mjs";

const bin = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "dist", "index.js");

test("the package bin enables and disables a layer and reports status, without starting the hub", (t) => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "binlayers-")));
  t.after(() => removeDir(dir));
  const config = path.join(dir, "config.json");
  const run = (...args) => spawnSync(process.execPath, [bin, ...args], { env: { ...process.env, AGENT_HUB_CONFIG: config, HOME: dir, USERPROFILE: dir, AGENT_HUB_ADVANCED: "" }, encoding: "utf8", timeout: 30_000 });
  const on = run("enable", "extras");
  assert.equal(on.status, 0, on.stderr);
  assert.equal(JSON.parse(fs.readFileSync(config, "utf8")).advancedTools, true);
  const st = run("status");
  assert.equal(st.status, 0, st.stderr);
  assert.match(st.stdout, /extras/);
  const off = run("disable", "extras");
  assert.equal(off.status, 0, off.stderr);
  assert.equal(JSON.parse(fs.readFileSync(config, "utf8")).advancedTools, false);
});
