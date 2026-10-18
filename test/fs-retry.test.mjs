// example-216: a transient Windows lock during state-file replacement. No real antivirus or
// indexer lock has been reproduced, so the decision is made with fault injection: EPERM is
// forced on the rename and the state file is then checked for atomicity and content.
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { isTransient, replaceFileSync, retrying, TRANSIENT_CODES } from "../dist/fs-retry.js";
import { AgentStore } from "../dist/store.js";

const isWin = process.platform === "win32";

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-hub-fs-retry-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** Fail `fs.renameSync` the first `times` calls with `code`, then let it through. */
function failRenames(t, { times, code }) {
  const real = fs.renameSync;
  let seen = 0;
  fs.renameSync = (...args) => {
    if (seen++ < times) {
      const e = new Error(`fault injection: ${code}`);
      e.code = code;
      throw e;
    }
    return real.apply(fs, args);
  };
  t.after(() => {
    fs.renameSync = real;
  });
  return () => seen;
}

function record(id) {
  const now = new Date().toISOString();
  return {
    agent_id: id,
    provider: "fake",
    session_id: `session-${id}`,
    cwd: process.cwd(),
    permission_mode: "auto",
    created_at: now,
    updated_at: now,
  };
}

describe("transient-lock classification", () => {
  test("only Windows treats a lock code as transient", () => {
    assert.equal(isTransient({ code: "EPERM" }), isWin);
    assert.equal(isTransient({ code: "EACCES" }), isWin);
    assert.equal(isTransient({ code: "EBUSY" }), isWin);
    assert.equal(TRANSIENT_CODES.has("ENOENT"), false);
    assert.equal(isTransient({ code: "ENOSPC" }), false);
    assert.equal(isTransient(new Error("no code at all")), false);
  });

  test("a non-transient error is thrown at once, without retrying", () => {
    let calls = 0;
    assert.throws(
      () =>
        retrying(() => {
          calls++;
          const e = new Error("disk full");
          e.code = "ENOSPC";
          throw e;
        }),
      /disk full/,
    );
    assert.equal(calls, 1);
  });

  test("a transient error is retried up to the cap and then surfaces", () => {
    let calls = 0;
    const always = () => {
      calls++;
      const e = new Error("locked");
      e.code = "EPERM";
      throw e;
    };
    if (isWin) {
      assert.throws(() => retrying(always, 3), /locked/);
      assert.equal(calls, 4, "expected the three retries plus the first attempt");
    } else {
      assert.throws(() => retrying(always, 3), /locked/);
      assert.equal(calls, 1, "EPERM is not transient off Windows");
    }
  });

  test("a transient error that clears is not visible to the caller", () => {
    let calls = 0;
    const result = retrying(() => {
      if (++calls < 3 && isWin) {
        const e = new Error("locked");
        e.code = "EPERM";
        throw e;
      }
      return "written";
    });
    assert.equal(result, "written");
    assert.equal(calls, isWin ? 3 : 1);
  });
});

describe("replaceFileSync", () => {
  test("replaces the file atomically and leaves no temp file behind", (t) => {
    const dir = tempDir(t);
    const file = path.join(dir, "state.json");
    replaceFileSync(file, '{"v":1}');
    replaceFileSync(file, '{"v":2}');
    assert.equal(fs.readFileSync(file, "utf8"), '{"v":2}');
    assert.deepEqual(fs.readdirSync(dir), ["state.json"]);
  });

  test(
    "a lock that clears costs nothing but a retry, and the old content survives until it does",
    { skip: isWin ? false : "EPERM is only transient on Windows" },
    (t) => {
      const dir = tempDir(t);
      const file = path.join(dir, "state.json");
      replaceFileSync(file, '{"v":1}');
      const attempts = failRenames(t, { times: 3, code: "EPERM" });
      replaceFileSync(file, '{"v":2}');
      assert.equal(attempts(), 4);
      assert.equal(fs.readFileSync(file, "utf8"), '{"v":2}');
      assert.deepEqual(fs.readdirSync(dir), ["state.json"], "the temp file was not cleaned up");
    },
  );

  test("a permanent failure is raised, not swallowed, and the temp file is removed", (t) => {
    const dir = tempDir(t);
    const file = path.join(dir, "state.json");
    replaceFileSync(file, '{"v":1}');
    failRenames(t, { times: Infinity, code: "ENOSPC" });
    assert.throws(() => replaceFileSync(file, '{"v":2}'), /ENOSPC|fault injection/);
    assert.equal(fs.readFileSync(file, "utf8"), '{"v":1}', "the old table must still be whole");
    assert.deepEqual(fs.readdirSync(dir), ["state.json"]);
  });
});

describe("the agent table under a lock", () => {
  test(
    "a transient lock does not lose an agent record",
    { skip: isWin ? false : "EPERM is only transient on Windows" },
    (t) => {
      const dir = tempDir(t);
      const file = path.join(dir, "agents.json");
      const store = new AgentStore(file);
      store.upsert(record("a"));
      failRenames(t, { times: 5, code: "EPERM" });
      store.upsert(record("b"));
      assert.equal(store.persistFailure(), null);
      const onDisk = JSON.parse(fs.readFileSync(file, "utf8")).agents.map((r) => r.agent_id);
      assert.deepEqual(onDisk.sort(), ["a", "b"]);
    },
  );

  test("a permanent failure is reported rather than dropped, and a sibling's records survive", (t) => {
    const dir = tempDir(t);
    const file = path.join(dir, "agents.json");
    const store = new AgentStore(file);
    store.upsert(record("a"));

    // What another live hub sharing the state dir wrote, which this hub must not erase.
    const sibling = new AgentStore(file);
    sibling.upsert(record("from-sibling"));

    failRenames(t, { times: Infinity, code: "ENOSPC" });
    store.upsert(record("b"));

    const failure = store.persistFailure();
    assert.ok(failure, "a dropped write must be reported");
    assert.equal(failure.file, file);
    assert.match(failure.message, /ENOSPC|fault injection/);

    const onDisk = JSON.parse(fs.readFileSync(file, "utf8")).agents.map((r) => r.agent_id);
    assert.deepEqual(onDisk.sort(), ["a", "from-sibling"], "the last good table must be intact");
    assert.ok(store.find("b"), "the record is still live in memory");
  });

  test("a record only in memory is carried forward until a write lands", (t) => {
    const dir = tempDir(t);
    const file = path.join(dir, "agents.json");
    const store = new AgentStore(file);
    const stop = failRenames(t, { times: 1, code: "ENOSPC" });
    store.upsert(record("a"));
    assert.ok(store.persistFailure(), "the first write must be reported as dropped");
    assert.equal(stop(), 1);

    store.upsert(record("b"));
    assert.equal(store.persistFailure(), null);
    const onDisk = JSON.parse(fs.readFileSync(file, "utf8")).agents.map((r) => r.agent_id);
    assert.deepEqual(onDisk.sort(), ["a", "b"], "the dropped record must be written with the next one");
  });

  test("a sibling's newer record is not overwritten by a carried-forward copy", (t) => {
    const dir = tempDir(t);
    const file = path.join(dir, "agents.json");
    const store = new AgentStore(file);
    store.upsert(record("mine"));

    const stop = failRenames(t, { times: 1, code: "ENOSPC" });
    store.upsert({ ...record("mine"), name: "second try" });
    assert.ok(store.persistFailure());
    assert.equal(stop(), 1);

    // Another hub records an agent of its own while this hub's write is still only in memory.
    new AgentStore(file).upsert(record("theirs"));

    store.upsert(record("later"));
    const onDisk = JSON.parse(fs.readFileSync(file, "utf8")).agents;
    assert.deepEqual(onDisk.map((r) => r.agent_id).sort(), ["later", "mine", "theirs"]);
    assert.equal(onDisk.find((r) => r.agent_id === "mine").name, "second try");
  });

  test("the report clears once a write gets through again", (t) => {
    const dir = tempDir(t);
    const file = path.join(dir, "agents.json");
    const store = new AgentStore(file);
    const stop = failRenames(t, { times: 1, code: "ENOSPC" });
    store.upsert(record("a"));
    assert.ok(store.persistFailure());
    assert.equal(stop(), 1);
    store.upsert(record("b"));
    assert.equal(store.persistFailure(), null);
    const onDisk = JSON.parse(fs.readFileSync(file, "utf8")).agents.map((r) => r.agent_id);
    assert.deepEqual(onDisk.sort(), ["a", "b"]);
  });
});

