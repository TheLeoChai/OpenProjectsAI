// A test file that passes and then leaves a timer running, the way a leaked handle (a socket, a child process,
// an interval) keeps a file's process alive after its tests are done. Used by run-tests.test.mjs; not a test itself.
import test from "node:test";
import assert from "node:assert/strict";

test("passes, and leaves the event loop busy", () => {
  setInterval(() => {}, 1000);
  assert.ok(true);
});
