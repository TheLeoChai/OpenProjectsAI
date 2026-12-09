// Self-update installs into a staged copy of the checkout, never the live node_modules (audit round 21, B4).
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { selfUpdate } from "../dist/self-update.js";
import { fakeBuild, makeProject } from "./fixtures/self-update-project.mjs";

const DEPS = JSON.stringify({ name: "fake", version: "1.0.0", dependencies: { dep: "2" } }) + "\n";

/** A checkout on its first build, with node_modules/dep at version 1, then a new commit whose package.json needs an install. */
async function project(t) {
  const p = makeProject(t);
  const dep = path.join(p.checkout, "node_modules", "dep");
  const put = (dir, v) => {
    fs.mkdirSync(path.join(dir, "node_modules", "dep"), { recursive: true });
    fs.writeFileSync(path.join(dir, "node_modules", "dep", "index.js"), `export const ok = ${v};\n`);
  };
  const run = (o = {}) => selfUpdate({ root: p.checkout, install: async (dir) => put(dir, 1), build: (out, r) => fakeBuild(out, r), check: async () => undefined, ...o });
  assert.equal((await run()).status, "updated");
  p.push({ "package.json": DEPS, "src/app.js": "v2\n" });
  const live = () => fs.readFileSync(path.join(dep, "index.js"), "utf8");
  const state = () => path.join(p.checkout, ".self-update", "state.json");
  return { p, run, live, state };
}

test("an install that dies part-way leaves node_modules and dist/ as they were, and is recorded", async (t) => {
  const { p, run, live, state } = await project(t);
  let ranIn;
  const out = await run({
    install: async (dir) => {
      ranIn = dir;
      // npm's behaviour on ENOSPC: it removes the old copy of the package, then fails extracting the new one.
      const dep = path.join(dir, "node_modules", "dep");
      fs.mkdirSync(dep, { recursive: true });
      throw new Error("npm install exited 1: ENOSPC no space left on device");
    },
  });
  assert.equal(out.status, "failed");
  assert.equal(out.step, "install");
  assert.notEqual(path.resolve(ranIn), path.resolve(p.checkout), "the install ran in a staged copy");
  assert.equal(live(), "export const ok = 1;\n");
  assert.equal(p.app(), "v1\n");
  assert.equal(JSON.parse(fs.readFileSync(state(), "utf8")).failed.step, "install");
  assert.deepEqual(p.leftovers(), []);
  const again = await run();
  assert.equal(again.status, "skipped", "the next start does not retry it");
});

test("a good install and build replace node_modules and dist/ together", async (t) => {
  const { p, run, live } = await project(t);
  const out = await run({
    install: async (dir) => {
      fs.mkdirSync(path.join(dir, "node_modules", "dep"), { recursive: true });
      fs.writeFileSync(path.join(dir, "node_modules", "dep", "index.js"), "export const ok = 2;\n");
    },
  });
  assert.equal(out.status, "updated");
  assert.equal(live(), "export const ok = 2;\n");
  assert.equal(p.app(), "v2\n");
  assert.deepEqual(p.leftovers(), []);
  assert.deepEqual(fs.readdirSync(p.checkout).filter((n) => n.startsWith(".nm-old-")), []);
});

test("a build that fails after a good install keeps the old node_modules", async (t) => {
  const { p, run, live } = await project(t);
  const out = await run({
    install: async (dir) => fs.mkdirSync(path.join(dir, "node_modules", "dep"), { recursive: true }),
    build: async () => {
      throw new Error("tsc failed");
    },
  });
  assert.equal(out.step, "build");
  assert.equal(live(), "export const ok = 1;\n");
  assert.equal(p.app(), "v1\n");
});

test("too little free disk refuses before installing, and is not recorded", async (t) => {
  const { p, run, live, state } = await project(t);
  let installed = false;
  const out = await run({ freeBytes: () => 1024, install: async () => void (installed = true) });
  assert.equal(out.status, "failed");
  assert.equal(out.step, "install");
  assert.match(out.reason, /free/);
  assert.equal(installed, false);
  assert.equal(live(), "export const ok = 1;\n");
  assert.equal(JSON.parse(fs.readFileSync(state(), "utf8")).failed, undefined, "a retry once space is freed is allowed");
  assert.deepEqual(p.leftovers(), []);
});

test("on Windows a process running inside node_modules blocks the swap: the update fails untouched and is retried, not recorded", { skip: process.platform !== "win32" }, async (t) => {
  const { spawn } = await import("node:child_process");
  const { p, run, live, state } = await project(t);
  const holder = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { cwd: path.join(p.checkout, "node_modules", "dep"), stdio: "ignore" });
  t.after(() => holder.kill());
  await new Promise((r) => setTimeout(r, 500));
  const out = await run({
    install: async (dir) => {
      fs.mkdirSync(path.join(dir, "node_modules", "dep"), { recursive: true });
      fs.writeFileSync(path.join(dir, "node_modules", "dep", "index.js"), "export const ok = 2;\n");
    },
  });
  assert.equal(out.status, "failed");
  assert.equal(out.step, "swap");
  assert.equal(live(), "export const ok = 1;\n");
  assert.equal(p.app(), "v1\n");
  assert.equal(JSON.parse(fs.readFileSync(state(), "utf8")).failed, undefined);
  assert.deepEqual(p.leftovers(), []);
  assert.deepEqual(fs.readdirSync(p.checkout).filter((n) => n.startsWith(".nm-old-") || n.startsWith(".dist-staging-")), []);
  holder.kill();
  await new Promise((r) => holder.once("exit", r));
  assert.equal((await run({ install: async (dir) => { fs.mkdirSync(path.join(dir, "node_modules", "dep"), { recursive: true }); fs.writeFileSync(path.join(dir, "node_modules", "dep", "index.js"), "export const ok = 2;\n"); } })).status, "updated");
  assert.equal(live(), "export const ok = 2;\n");
});
