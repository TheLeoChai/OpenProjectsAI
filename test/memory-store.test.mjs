// Release 2, U3: the memory store. Real files in a temp folder, real child processes for the write races.
import assert from "node:assert/strict";
import { spawnSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { CAPS, HISTORY_KEEP, applyUpdate, forget, readDoc, tierBytes } from "../dist/memory/store.js";
import { removeDir } from "./fixtures/hub-client.mjs";

const writer = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures", "memory-writer.mjs");

function memDir(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "mem-store-")));
  t.after(() => removeDir(root));
  return path.join(root, "agent-hub", "memory");
}
const entry = (id, text, extra = {}) => ({ id, text, source: "agent", turn: 1, ...extra });
const ok = (r) => {
  assert.equal(r.ok, true, JSON.stringify(r));
  return r;
};

test("reading a missing store gives an empty version-0 doc and writes nothing", (t) => {
  const dir = memDir(t);
  assert.deepEqual(readDoc(dir), { version: 0, high: [], mid: [], compactedThrough: 0 });
  assert.equal(fs.existsSync(dir), false);
});

test("an update is written to high.md and mid.md, versioned, and read back", async (t) => {
  const dir = memDir(t);
  const r = ok(await applyUpdate(dir, { add: [entry("a", "use tabs", { tier: "high", source: "user" }), entry("b", "the build is `npm run build`")], drop: [] }, 0));
  assert.equal(r.doc.version, 1);
  assert.deepEqual(readDoc(dir), r.doc);
  assert.deepEqual(r.doc.high.map((e) => e.id), ["a"]);
  assert.deepEqual(r.doc.mid.map((e) => e.id), ["b"]);
  assert.equal(r.doc.high[0].source, "user");
  assert.match(fs.readFileSync(path.join(dir, "high.md"), "utf8"), /^---\nversion: 1\n/);
  // Adding an id that exists replaces it: a retried update does not duplicate.
  const again = ok(await applyUpdate(dir, { add: [entry("b", "the build is `npm run build` (tsc)")], drop: [] }, 1));
  assert.deepEqual(again.doc.mid.map((e) => e.text), ["the build is `npm run build` (tsc)"]);
  const dropped = ok(await applyUpdate(dir, { add: [], drop: ["a"] }, 2));
  assert.deepEqual(dropped.doc.high, []);
});

test("a stale version is rejected and changes nothing", async (t) => {
  const dir = memDir(t);
  ok(await applyUpdate(dir, { add: [entry("a", "one")], drop: [] }, 0));
  const stale = await applyUpdate(dir, { add: [entry("b", "two")], drop: [] }, 0);
  assert.equal(stale.ok, false);
  assert.equal(stale.error, "stale");
  assert.equal(stale.version, 1);
  assert.deepEqual(readDoc(dir).mid.map((e) => e.id), ["a"]);
});

test("dropping an unknown id is a no-op: no new version, no write, no history", async (t) => {
  const dir = memDir(t);
  ok(await applyUpdate(dir, { add: [entry("a", "one")], drop: [] }, 0));
  const before = fs.readFileSync(path.join(dir, "mid.md"), "utf8");
  const r = ok(await applyUpdate(dir, { add: [], drop: ["nope", "also-nope"] }, 1));
  assert.equal(r.changed, false);
  assert.equal(r.doc.version, 1);
  assert.equal(fs.readFileSync(path.join(dir, "mid.md"), "utf8"), before);
});

test("caps drop the oldest mid entries first", async (t) => {
  const dir = memDir(t);
  const text = "note word ".repeat(60);
  let version = 0;
  for (let i = 0; i < 20; i++) {
    const r = ok(await applyUpdate(dir, { add: [entry(`m${i}`, `${text}${i}`)], drop: [] }, version));
    version = r.doc.version;
    assert.ok(tierBytes(r.doc.mid) <= CAPS.mid, `mid ${tierBytes(r.doc.mid)} within ${CAPS.mid}`);
  }
  const ids = readDoc(dir).mid.map((e) => e.id);
  assert.ok(ids.length < 20 && ids.length >= 10, `kept ${ids.length}`);
  assert.equal(ids.at(-1), "m19", "the newest is kept");
  assert.deepEqual(ids, ids.slice().sort((a, b) => Number(a.slice(1)) - Number(b.slice(1))), "what is kept is a run of the newest, in order");
  assert.equal(ids[0], `m${20 - ids.length}`, "the oldest went first");
});

test("high is never trimmed silently: an update that would pass its cap is rejected whole, and the error names the cap", async (t) => {
  const dir = memDir(t);
  ok(await applyUpdate(dir, { add: [entry("h1", "note word ".repeat(150), { tier: "high" })], drop: [] }, 0));
  const r = await applyUpdate(dir, { add: [entry("h2", "more text ".repeat(90), { tier: "high" }), entry("m1", "fine")], drop: [] }, 1);
  assert.equal(r.ok, false);
  assert.equal(r.error, "cap");
  assert.match(r.message, /high/);
  assert.match(r.message, new RegExp(String(CAPS.high)));
  assert.deepEqual(readDoc(dir).mid, [], "nothing of the rejected update was applied");
  const big = await applyUpdate(dir, { add: [entry("big", "long text ".repeat(900))], drop: [] }, 1);
  assert.equal(big.ok, false);
  assert.match(big.message, new RegExp(String(CAPS.mid)));
});

test("invalid ids and empty text are refused; text is one line", async (t) => {
  const dir = memDir(t);
  for (const bad of [entry("has space", "x"), entry("", "x"), entry("a|b", "x"), entry("ok", "   "), entry("ok", "x", { source: "bogus" }), entry("ok", "x", { turn: -1 }), entry("ok", "x", { tier: "low" })]) {
    const r = await applyUpdate(dir, { add: [bad], drop: [] }, 0);
    assert.equal(r.ok, false, JSON.stringify(bad));
    assert.equal(r.error, "invalid");
  }
  const r = ok(await applyUpdate(dir, { add: [entry("one", "line one\r\nline two\n\nline   three")], drop: [] }, 0));
  assert.equal(r.doc.mid[0].text, "line one line two line three");
});

test("a secret in an update is redacted before it reaches the disk", async (t) => {
  const dir = memDir(t);
  const key = "sk-ant-" + "a1B2c3D4e5F6g7H8".repeat(2);
  ok(await applyUpdate(dir, { add: [entry("k", `deploy with token=${key} please`)], drop: [] }, 0));
  const files = ["high.md", "mid.md"].map((f) => fs.existsSync(path.join(dir, f)) ? fs.readFileSync(path.join(dir, f), "utf8") : "").join("");
  assert.doesNotMatch(files, /a1B2c3D4e5F6g7H8/);
  assert.match(files, /\[redacted\]/);
});

test("200 random update sequences never exceed a cap and always leave a readable store", async (t) => {
  let seed = 12345;
  const rnd = (n) => {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    return seed % n;
  };
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "mem-rand-")));
  t.after(() => removeDir(root));
  for (let s = 0; s < 200; s++) {
    const dir = path.join(root, `s${s}`, "agent-hub", "memory");
    let version = 0;
    const ids = [];
    for (let step = 0; step < 6; step++) {
      const add = [];
      for (let k = rnd(4); k > 0; k--) {
        const id = `e${s}-${step}-${k}`;
        ids.push(id);
        add.push(entry(id, "word ".repeat(1 + rnd(rnd(4) === 0 ? 600 : 80)), { tier: rnd(5) === 0 ? "high" : "mid", turn: step }));
      }
      const drop = [];
      for (let k = rnd(3); k > 0 && ids.length; k--) drop.push(ids[rnd(ids.length)]);
      const r = await applyUpdate(dir, { add, drop }, version);
      if (r.ok) version = r.doc.version;
      const doc = readDoc(dir);
      assert.ok(tierBytes(doc.high) <= CAPS.high, `sequence ${s} step ${step}: high ${tierBytes(doc.high)}`);
      assert.ok(tierBytes(doc.mid) <= CAPS.mid, `sequence ${s} step ${step}: mid ${tierBytes(doc.mid)}`);
      assert.equal(doc.version, version);
    }
  }
});

test("history keeps the last 20 versions", async (t) => {
  const dir = memDir(t);
  let version = 0;
  for (let i = 0; i < 30; i++) version = ok(await applyUpdate(dir, { add: [entry(`h${i}`, `note ${i}`)], drop: [] }, version)).doc.version;
  const kept = fs.readdirSync(path.join(dir, "history"));
  assert.equal(new Set(kept.map((f) => f.split(".")[0])).size, HISTORY_KEEP);
  assert.ok(kept.some((f) => f.startsWith("v000029.")), "the version before the latest is there");
  assert.ok(!kept.some((f) => f.startsWith("v000001.")), "the oldest is gone");
});

test("forget removes the project's memory directory, and only a memory directory", async (t) => {
  const dir = memDir(t);
  ok(await applyUpdate(dir, { add: [entry("a", "one")], drop: [] }, 0));
  assert.equal(await forget(dir), true);
  assert.equal(fs.existsSync(dir), false);
  assert.equal(await forget(dir), false, "nothing there is not an error");
  const other = path.join(path.dirname(dir), "not-memory");
  fs.mkdirSync(other, { recursive: true });
  await assert.rejects(() => forget(other), /not a memory directory/);
  assert.ok(fs.existsSync(other));
});

test("a killed write leaves no torn file, and the next writer takes over the dead writer's lock", async (t) => {
  const dir = memDir(t);
  ok(await applyUpdate(dir, { add: [entry("kept", "before the kill", { tier: "high" }), entry("kept2", "also before")], drop: [] }, 0));
  const before = { high: fs.readFileSync(path.join(dir, "high.md"), "utf8"), mid: fs.readFileSync(path.join(dir, "mid.md"), "utf8") };
  const r = spawnSync(process.execPath, [writer, "die", dir], { encoding: "utf8", timeout: 60_000 });
  assert.equal(r.status, 3, r.stderr);
  assert.ok(fs.readdirSync(dir).some((f) => f.endsWith(".tmp") || f === ".lock"), "the dead writer left its temp or lock file behind");
  assert.equal(fs.readFileSync(path.join(dir, "high.md"), "utf8"), before.high);
  assert.equal(fs.readFileSync(path.join(dir, "mid.md"), "utf8"), before.mid);
  assert.deepEqual(readDoc(dir).mid.map((e) => e.id), ["kept2"]);
  const next = ok(await applyUpdate(dir, { add: [entry("after", "after the kill")], drop: [] }, 1));
  assert.deepEqual(next.doc.mid.map((e) => e.id), ["kept2", "after"]);
  assert.deepEqual(fs.readdirSync(dir).filter((f) => f.endsWith(".tmp")), [], "stale temp files are cleaned up");
});

test("writers serialise: three processes and one in-process burst lose no update", async (t) => {
  const dir = memDir(t);
  const run = (tag) =>
    new Promise((resolve, reject) => {
      const c = spawn(process.execPath, [writer, "add", dir, tag, "12"], { stdio: ["ignore", "ignore", "pipe"] });
      let err = "";
      c.stderr.on("data", (d) => (err += d));
      c.on("exit", (code) => (code === 0 ? resolve() : reject(new Error(`writer ${tag} exited ${code}: ${err}`))));
    });
  const inProcess = (async () => {
    // No version retry here: the stale ones are rejected, so only the ones that applied count, which the doc version tells.
    for (let i = 0; i < 12; i++) {
      for (;;) {
        const r = await applyUpdate(dir, { add: [entry(`p-${i}`, `note p ${i}`)], drop: [] }, readDoc(dir).version);
        if (r.ok) break;
        assert.equal(r.error, "stale");
      }
    }
  })();
  await Promise.all([run("a"), run("b"), run("c"), inProcess]);
  const doc = readDoc(dir);
  assert.equal(doc.mid.length, 48);
  assert.equal(new Set(doc.mid.map((e) => e.id)).size, 48);
  assert.equal(doc.version, 48);
});

test("a hand-edited store is read as it is: front matter optional, bare lines become user notes", (t) => {
  const dir = memDir(t);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "mid.md"), "﻿- [x1|rule|3] a decision\r\n- just a note someone typed\r\n\r\nand a bare line\r\n");
  const doc = readDoc(dir);
  assert.deepEqual(doc.mid.map((e) => [e.source, e.turn, e.text]), [["rule", 3, "a decision"], ["user", 0, "just a note someone typed"], ["user", 0, "and a bare line"]]);
  assert.equal(doc.mid[0].id, "x1");
  assert.match(doc.mid[1].id, /^u-[0-9a-f]{8}$/);
});
