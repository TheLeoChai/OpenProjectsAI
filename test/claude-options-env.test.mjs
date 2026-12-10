import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { adapterSessionMeta, envClaudeOptions } from "../dist/agent-run.js";

test("envClaudeOptions: unset, empty, bad JSON and non-objects change nothing", () => {
  for (const v of [undefined, "", "{", "[1]", "null", "3", '"x"']) {
    assert.deepEqual(envClaudeOptions({ AGENT_HUB_CLAUDE_OPTIONS: v }), {}, String(v));
  }
});

test("adapterSessionMeta: AGENT_HUB_CLAUDE_OPTIONS narrows the session; unset leaves the hub's own options", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "claude-options-"));
  const cfg = { command: "x", args: [], env: { CLAUDE_CONFIG_DIR: dir } };
  const saved = process.env.AGENT_HUB_CLAUDE_OPTIONS;
  try {
    delete process.env.AGENT_HUB_CLAUDE_OPTIONS;
    assert.deepEqual(adapterSessionMeta("claude", cfg, dir), { claudeCode: { options: { strictMcpConfig: true } } });
    process.env.AGENT_HUB_CLAUDE_OPTIONS = JSON.stringify({ settingSources: ["project"], tools: ["Read"], mcpServers: {} });
    assert.deepEqual(adapterSessionMeta("claude", cfg, dir), {
      claudeCode: { options: { strictMcpConfig: true, settingSources: ["project"], tools: ["Read"], mcpServers: {} } },
    });
    assert.equal(adapterSessionMeta("codex", { command: "x", args: [] }, dir), undefined);
  } finally {
    if (saved === undefined) delete process.env.AGENT_HUB_CLAUDE_OPTIONS;
    else process.env.AGENT_HUB_CLAUDE_OPTIONS = saved;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
