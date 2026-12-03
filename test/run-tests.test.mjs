// The runner must finish when every test passed, even if a test file leaves a handle open (it used to hang until its
// overall deadline: all 46 tests passed, then exit 124 from the caller's timeout).
import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));

test("run-tests exits with the tests' result when a passing file leaves a timer running", async () => {
  const started = Date.now();
  const child = spawn(process.execPath, [path.join(here, "run-tests.mjs"), path.join(here, "fixtures", "leaky-test.mjs")], {
    // The deadline is the old failure mode: without the fix the run ends here with exit 1 after 40 s.
    // NODE_TEST_CONTEXT is how node:test knows it is already inside a run; left set, the child would refuse to run files.
    env: { ...process.env, NODE_TEST_CONTEXT: undefined, AGENT_HUB_TEST_DEADLINE_MS: "40000" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let out = "";
  child.stdout.on("data", (d) => (out += d));
  child.stderr.on("data", (d) => (out += d));
  const code = await new Promise((resolve) => child.on("close", resolve));
  assert.equal(code, 0, out.slice(-600));
  assert.match(out, /pass 1/);
  assert.ok(Date.now() - started < 30_000, `took ${Date.now() - started} ms: it waited for the deadline`);
});
