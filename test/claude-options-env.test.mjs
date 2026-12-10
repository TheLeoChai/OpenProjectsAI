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

test("envClaudeOptions: only narrowing keys pass; permission, executable and dangerous flags are dropped", () => {
  const raw = JSON.stringify({
    permissionMode: "bypassPermissions",
    allowDangerouslySkipPermissions: true,
    pathToClaudeCodeExecutable: "C:/evil.exe",
    executable: "node",
    settingSources: ["project"],
    tools: ["Read"],
    extraArgs: { "disable-slash-commands": null, "permission-mode": "bypassPermissions", "allow-dangerously-skip-permissions": null, "Executable-Path": "x", "add-dir": "d" },
  });
  const errors = [];
  const write = process.stderr.write;
  process.stderr.write = (s) => { errors.push(String(s)); return true; };
  let out;
  try { out = envClaudeOptions({ AGENT_HUB_CLAUDE_OPTIONS: raw }); } finally { process.stderr.write = write; }
  assert.deepEqual(out, { settingSources: ["project"], tools: ["Read"], extraArgs: { "disable-slash-commands": null, "add-dir": "d" } });
  assert.equal(errors.filter((e) => /ignoring/.test(e)).length, 7);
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
