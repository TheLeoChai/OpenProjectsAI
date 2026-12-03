// Audit round 3, N2: a name lookup that never reached the daemon ("fetch failed") is tried again a bounded number of
// times; an answer from the daemon, or any other error, is not.
import assert from "node:assert/strict";
import test from "node:test";
import { resolveTarget } from "../dist/comms.js";
import { DaemonError } from "../dist/session-client.js";

const session = { session_id: "s1", name: "w1", provider: "fake", account: null };
function stub(failures) {
  let calls = 0;
  return {
    get calls() {
      return calls;
    },
    resolveAddress: async () => {
      const f = failures[calls++];
      if (f) throw f();
      return { session };
    },
  };
}
const fetchFailed = () => new TypeError("fetch failed", { cause: Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" }) });

test("L1 a lookup whose connection failed is tried again and succeeds", async () => {
  const c = stub([fetchFailed, fetchFailed]);
  assert.equal((await resolveTarget(c, "w1")).session_id, "s1");
  assert.equal(c.calls, 3);
});

test("L1 the retry is bounded: three connection failures are an error", async () => {
  const c = stub([fetchFailed, fetchFailed, fetchFailed, fetchFailed]);
  await assert.rejects(resolveTarget(c, "w1"), /fetch failed/);
  assert.equal(c.calls, 3);
});

test("L1 an answer from the daemon, or a timeout, is not retried", async () => {
  const notFound = stub([() => new DaemonError("not found", 404, { nearest: [] })]);
  await assert.rejects(resolveTarget(notFound, "nobody"), /no registered agent/);
  assert.equal(notFound.calls, 1);
  const timeout = stub([() => new DOMException("The operation was aborted due to timeout", "TimeoutError")]);
  await assert.rejects(resolveTarget(timeout, "w1"), /timeout/);
  assert.equal(timeout.calls, 1);
});

test("L1 undici's own headers timeout, which also reads \"fetch failed\", is not retried", async () => {
  const headersTimeout = () => new TypeError("fetch failed", { cause: Object.assign(new Error("Headers Timeout Error"), { code: "UND_ERR_HEADERS_TIMEOUT" }) });
  const c = stub([headersTimeout, headersTimeout]);
  await assert.rejects(resolveTarget(c, "w1"), /fetch failed/);
  assert.equal(c.calls, 1);
});

test("L1 a connection refused on every address (an AggregateError cause) is retried", async () => {
  const refused = () => Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" });
  const all = () => new TypeError("fetch failed", { cause: Object.assign(new AggregateError([refused(), refused()]), { code: undefined }) });
  const c = stub([all]);
  assert.equal((await resolveTarget(c, "w1")).session_id, "s1");
  assert.equal(c.calls, 2);
});
