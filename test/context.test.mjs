import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { startHub } from "./fixtures/hub-client.mjs";

test("context.text is in front of the first prompt, so the agent can answer from it", async (t) => {
  const hub = await startHub(t);
  const r = await hub.call("agent_ask", {
    agent: "a",
    persona: "a terse reviewer",
    context: { text: "The release branch is called release/7 and freezes Friday." },
    message: "When does it freeze?",
  });
  assert.match(r.reply, /^heard 1: Your role in this conversation: a terse reviewer/);
  assert.match(r.reply, /## Context\n\nThe release branch is called release\/7 and freezes Friday\.\n\n---\n\nWhen does it freeze\?/);
  assert.deepEqual(r.context, { text: { bytes: 58, sent: 58 } });
  assert.equal(r.context_truncated, false);

  // Creation-time only: a later round with context sends just the message.
  const again = await hub.call("agent_ask", { agent: "a", context: { text: "ignored" }, message: "ok" });
  assert.equal(again.context, undefined);
  assert.doesNotMatch(again.reply.split(" | ").at(-1), /ignored/);
});

test("context.files are attached as resources where supported, inline otherwise, and capped", async (t) => {
  const hub = await startHub(t, { providers: { embed: { FAKE_ACP_EMBEDDED: "1" }, plain: {} } });
  const small = path.join(hub.dir, "small.ts");
  const big = path.join(hub.dir, "big.log");
  fs.writeFileSync(small, "export const answer = 42;\n");
  fs.writeFileSync(big, "x".repeat(100 * 1024));

  const e = await hub.call("agent_dispatch", {
    provider: "embed", cwd: hub.dir, context: { files: ["small.ts", big] }, prompt: "read them", wait: true,
  });
  assert.equal(e.context.files_attached_as, "resource");
  assert.deepEqual(e.context.files, [
    { path: small, bytes: 26, sent: 26 },
    { path: big, bytes: 102400, sent: 65536 },
  ]);
  assert.equal(e.context_truncated, true);
  assert.ok(e.reply.includes(`[resource ${pathToFileURL(small).href} 26]`), e.reply);
  assert.ok(e.reply.includes(`[resource ${pathToFileURL(big).href} 65536]`));
  assert.match(e.reply, /big\.log \(truncated: first 65536 of 102400 bytes\)/);

  const p = await hub.call("agent_dispatch", {
    provider: "plain", cwd: hub.dir, context: { files: ["small.ts"] }, prompt: "read it", wait: true,
  });
  assert.equal(p.context.files_attached_as, "inline_text");
  assert.equal(p.context_truncated, false);
  assert.match(p.reply, /### .*small\.ts\n\n```\nexport const answer = 42;\n\n```/);

  const missing = await hub.call("agent_dispatch", { cwd: hub.dir, context: { files: ["nope.txt"] }, prompt: "x" });
  assert.match(missing.error, /context\.files: cannot read .*nope\.txt: ENOENT/);
  const status = await hub.call("agent_status", {});
  assert.equal(status.agents.length, 2, "a bad file is caught before an agent is spawned");
});

test("context.from_agent hands over another agent's turn history", async (t) => {
  const hub = await startHub(t);
  await hub.call("agent_ask", { agent: "first", message: "The bug is in the retry loop." });
  await hub.call("agent_ask", { agent: "first", message: "Fix it by capping attempts at 5." });

  const r = await hub.call("agent_ask", { agent: "second", context: { from_agent: "first" }, message: "Carry on." });
  assert.match(r.reply, /## Conversation so far with agent "first"/);
  assert.match(r.reply, /### Turn 1\n\n\*\*Asked:\*\*\nThe bug is in the retry loop\.\n\n\*\*Replied:\*\*\nheard 1: The bug is in the retry loop\./);
  assert.match(r.reply, /### Turn 2\n\n\*\*Asked:\*\*\nFix it by capping attempts at 5\./);
  assert.equal(r.context.from_agent.turns, 2);
  assert.equal(r.context_truncated, false);

  const unknown = await hub.call("agent_ask", { agent: "third", context: { from_agent: "nobody" }, message: "x" });
  assert.match(unknown.error, /context\.from_agent: no live agent "nobody"/);
});

test("callers that pass no context see no change", async (t) => {
  const hub = await startHub(t);
  const r = await hub.call("agent_dispatch", { prompt: "plain", wait: true });
  assert.equal(r.reply, "heard 1: plain");
  assert.equal(r.context, undefined);
  assert.equal(r.context_truncated, undefined);
});

test("a long transcript keeps its most recent turns within the cap", async () => {
  const { loadContext, CONTEXT_LIMITS } = await import("../dist/context.js");
  const turn = (index) => ({ index, prompt: `q${index}`, text: `${index}:` + "y".repeat(20 * 1024) });
  const source = { id: "src-id", name: "src", turns: [0, 1, 2, 3, 4].map(turn) };
  const loaded = loadContext({ from_agent: "src" }, "/", () => source);
  assert.equal(loaded.from.turns, 3, "only what fits in the transcript cap");
  assert.ok(loaded.from.sent <= CONTEXT_LIMITS.transcript);
  assert.ok(loaded.from.bytes > loaded.from.sent);
  assert.match(loaded.from.content, /^### Turn 3\n/, "the oldest turns are the ones dropped");
  assert.match(loaded.from.content, /### Turn 5\n/);
});
