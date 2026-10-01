import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { AgentRegistry } from "../dist/registry.js";
import { extractStructured, structuredRequest } from "../dist/structured.js";
import { startHub } from "./fixtures/hub-client.mjs";

const SCHEMA = {
  type: "object",
  properties: { verdict: { enum: ["ship", "block"] }, issues: { type: "array", items: { type: "string" } } },
  required: ["verdict", "issues"],
  additionalProperties: false,
};
const fenced = (v) => "```json\n" + JSON.stringify(v) + "\n```";
const script = (...replies) => `REPLIES:${JSON.stringify(replies)}`;

test("the last fenced JSON block is extracted and validated", () => {
  const req = structuredRequest(SCHEMA, 1);
  const good = { verdict: "ship", issues: [] };
  assert.deepEqual(extractStructured(`Looks fine.\n${fenced({ verdict: "block" })}\nOn reflection:\n${fenced(good)}`, req), { ok: true, value: good });
  assert.deepEqual(extractStructured(JSON.stringify(good), req), { ok: true, value: good }, "a bare object is accepted");
  assert.match(extractStructured("no json here", req).errors[0], /no fenced ```json block/);
  assert.match(extractStructured("```json\n{oops}\n```", req).errors[0], /not valid JSON/);
  assert.match(extractStructured(fenced({ verdict: "maybe", issues: [] }), req).errors.join(), /verdict/);
  assert.throws(() => structuredRequest({ type: "not-a-type" }, 1), /output_schema is not a valid JSON Schema/);
});

test("a matching reply comes back parsed as `structured`, with the full text in `reply`", async (t) => {
  const hub = await startHub(t);
  const text = `Two nits, nothing blocking.\n${fenced({ verdict: "ship", issues: ["naming"] })}`;
  const r = await hub.call("agent_ask", { agent: "rev", message: `review ${script(text)}`, output_schema: SCHEMA });
  assert.deepEqual(r.structured, { verdict: "ship", issues: ["naming"] });
  assert.equal(r.structured_error, null);
  assert.equal(r.reply, text);
  assert.equal(r.corrections, undefined);
  assert.equal(r.round, 1);

  // The instruction and schema rode along with the prompt.
  const prompt = (await hub.call("agent_transcript", { agent_id: "rev" })).prompt;
  assert.match(prompt, /^review REPLIES:/);
  assert.match(prompt, /exactly one JSON object that matches this JSON Schema/);
  assert.match(prompt, /"required": \[\s*"verdict"/);

  const next = await hub.call("agent_ask", { agent: "rev", message: "and without a schema?" });
  assert.equal(next.structured, undefined, "turns without output_schema are unchanged");
  assert.equal(next.structured_error, undefined);
});

test("a reply that does not match gets one correction turn", async (t) => {
  const hub = await startHub(t);
  const first = `Ship it.\n${fenced({ verdict: "yes" })}`;
  const fixed = fenced({ verdict: "ship", issues: [] });
  const r = await hub.call("agent_ask", { agent: "a", message: `go ${script(first, fixed)}`, output_schema: SCHEMA });
  assert.deepEqual(r.structured, { verdict: "ship", issues: [] });
  assert.equal(r.structured_error, null);
  assert.equal(r.reply, first, "reply is the answer to what was asked");
  assert.equal(r.correction_reply, fixed);
  assert.equal(r.corrections, 1);

  const turns = (await hub.call("agent_transcript", { agent_id: "a", mode: "turns" })).turns;
  assert.equal(turns.length, 2);
  assert.match(turns[1].prompt, /did not end with JSON matching the required schema/);
  assert.match(turns[1].prompt, /verdict/, "the validation errors are sent back");
});

test("still failing after the correction: structured is null and the errors are listed", async (t) => {
  const hub = await startHub(t);
  const r = await hub.call("agent_ask", {
    agent: "b",
    message: `go ${script("no idea", "still no json")}`,
    output_schema: SCHEMA,
  });
  assert.equal(r.structured, null);
  assert.match(r.structured_error.join(), /no fenced ```json block/);
  assert.equal(r.reply, "no idea");
  assert.equal(r.corrections, 1);
  assert.equal((await hub.call("agent_transcript", { agent_id: "b", mode: "turns" })).turns.length, 2, "only one retry");
});

test("dispatch and send take output_schema too; agent_wait reports the result", async (t) => {
  const hub = await startHub(t);
  const good = fenced({ verdict: "block", issues: ["races"] });
  const d = await hub.call("agent_dispatch", { name: "w", prompt: `x ${script(good)}`, output_schema: SCHEMA });
  const w = await hub.call("agent_wait", { agent_id: d.agent_id, timeout_s: 10 });
  assert.deepEqual(w.structured, { verdict: "block", issues: ["races"] });

  const s = await hub.call("agent_send", {
    agent_id: "w", mode: "turn", message: `again ${script(fenced({ verdict: "ship", issues: [] }))}`, output_schema: SCHEMA, wait: true,
  });
  assert.deepEqual(s.structured, { verdict: "ship", issues: [] });

  const bad = await hub.call("agent_dispatch", { prompt: "x", output_schema: { type: 5 } });
  assert.match(bad.error, /output_schema is not a valid JSON Schema/);
});

test("with no retries configured, a bad reply is reported without a correction turn", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-hub-structured-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const fixture = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures", "fake-acp-agent.mjs");
  const registry = new AgentRegistry({
    providers: { fake: { command: process.execPath, args: [fixture], env: { FAKE_ACP_STATE: path.join(dir, "f.json") } } },
    defaultProvider: "fake", permissionMode: "auto", stateDir: path.join(dir, "runs"), maxEvents: 1000,
    eventsPort: 0, updateCheck: false, autoUpdate: false, hubDepth: 0, maxNestingDepth: 1,
  });
  const run = await registry.spawn({});
  run.startTurn(`x ${script("nope")}`, structuredRequest(SCHEMA, 0));
  const r = await run.wait(10_000);
  assert.equal(run.turns.length, 1);
  assert.equal(r.turn.structured, undefined);
  assert.match(r.turn.structuredError.join(), /no fenced/);
  await registry.shutdown();
});
