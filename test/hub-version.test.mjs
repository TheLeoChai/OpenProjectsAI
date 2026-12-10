// hub_version reports whether npm has a newer release; the hub no longer updates itself; adapters are pinned exactly.
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const pkg = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));

async function registry(reply) {
  const server = http.createServer((req, res) => {
    server.lastUrl = req.url;
    res.statusCode = reply.status ?? 200;
    res.setHeader("connection", "close");
    res.end(JSON.stringify(reply.body ?? {}));
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  process.env.AGENT_HUB_REGISTRY_URL = `http://127.0.0.1:${server.address().port}`;
  return server;
}

test("isNewer compares x.y.z numerically", async () => {
  const { isNewer } = await import("../dist/build-info.js");
  assert.equal(isNewer("1.0.0", "0.2.0"), true);
  assert.equal(isNewer("0.10.0", "0.9.9"), true);
  assert.equal(isNewer("0.2.0", "0.2.0"), false);
  assert.equal(isNewer("0.1.9", "0.2.0"), false);
});

test("describeBuild says a newer release exists, or that it is current, or that it does not know", async (t) => {
  const { describeBuild, HUB_VERSION, PACKAGE_NAME } = await import("../dist/build-info.js");
  t.after(() => delete process.env.AGENT_HUB_REGISTRY_URL);

  let server = await registry({ body: { version: "99.0.0" } });
  let r = await describeBuild();
  assert.equal(server.lastUrl, `/${PACKAGE_NAME}/latest`);
  assert.deepEqual([r.checked, r.newer_available, r.latest], [true, true, "99.0.0"]);
  assert.match(r.action, /npx -y mcp-agent-hub@latest/);
  server.closeAllConnections();
  await new Promise((r) => server.close(r));

  server = await registry({ body: { version: HUB_VERSION } });
  r = await describeBuild();
  assert.equal(r.newer_available, false);
  assert.equal(r.action, undefined);
  server.closeAllConnections();
  await new Promise((r) => server.close(r));

  server = await registry({ status: 404 });
  r = await describeBuild();
  assert.equal(r.checked, false, "an unreachable or unpublished package is unknown, never up to date");
  assert.equal(r.newer_available, undefined);
  server.closeAllConnections();
  await new Promise((r) => server.close(r));

  r = await describeBuild({ check: false });
  assert.equal(r.checked, false);
});

test("there is no self-update path left", () => {
  assert.equal(fs.existsSync(path.join(root, "src", "self-update.ts")), false);
  assert.doesNotMatch(fs.readFileSync(path.join(root, "src", "hub.ts"), "utf8"), /agent_update/);
});

test("every runtime dependency is pinned exactly", () => {
  for (const [name, range] of Object.entries(pkg.dependencies)) {
    assert.match(range, /^\d+\.\d+\.\d+$/, `${name} is ${range}`);
  }
});
