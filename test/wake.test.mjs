import assert from "node:assert/strict";
import test from "node:test";
import { deliverWake } from "../dist/wake.js";

test("OpenCode wake lets the server generate its message ID and inherits selection", async (t) => {
  const requests = [];
  t.mock.method(globalThis, "fetch", async (url, options) => {
    const body = JSON.parse(options.body);
    requests.push({ url, ...options, body });
    // The running OpenCode /doc schema makes messageID optional with pattern ^msg.
    if ("messageID" in body && (typeof body.messageID !== "string" || !body.messageID.startsWith("msg"))) {
      return new Response("invalid messageID", { status: 400 });
    }
    return new Response(null, { status: 204 });
  });

  const result = await deliverWake(
    { kind: "opencode", url: "http://localhost:37865/", sessionId: "ses_test", registeredAt: "2026-09-12T00:00:00Z" },
    { type: "turn_end", agent_id: "worker", turn_index: 1, stop_reason: "end_turn", preview: "Completed." },
  );

  assert.deepEqual(result, { ok: true, status: 204 });
  assert.equal(requests.length, 1);
  assert.equal(requests[0].url, "http://localhost:37865/session/ses_test/prompt_async");
  assert.equal(requests[0].method, "POST");
  assert.deepEqual(Object.keys(requests[0].body), ["parts"]);
  assert.equal(requests[0].body.parts[0].type, "text");
  assert.match(requests[0].body.parts[0].text, /worker.*finished turn 1/);
  assert.match(requests[0].body.parts[0].text, /Completed\./);
  assert.match(requests[0].body.parts[0].text, /agent_transcript/);
});
