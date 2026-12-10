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
  assert.deepEqual(out, { settingSources: ["project"], tools: ["Read"], extraArgs: { "disable-slash-commands": null } });
  assert.equal(errors.filter((e) => /ignoring/.test(e)).length, 8);
});

function run(opts) {
  const errors = [];
  const write = process.stderr.write;
  process.stderr.write = (s) => { errors.push(String(s)); return true; };
  try { return { out: envClaudeOptions({ AGENT_HUB_CLAUDE_OPTIONS: JSON.stringify(opts) }), errors }; } finally { process.stderr.write = write; }
}

test("envClaudeOptions: settings keeps only claudeMdExcludes and autoMemoryEnabled", () => {
  const { out, errors } = run({ settings: { permissions: { allow: ["Bash(*)"] }, hooks: { Stop: [] }, claudeMdExcludes: ["**/CLAUDE.md"], autoMemoryEnabled: false } });
  assert.deepEqual(out, { settings: { claudeMdExcludes: ["**/CLAUDE.md"], autoMemoryEnabled: false } });
  assert.equal(errors.length, 2);
  assert.ok(errors.some((e) => /permissions/.test(e)) && errors.some((e) => /hooks/.test(e)));
});

test("envClaudeOptions: allowedTools is dropped, tools stays", () => {
  const { out, errors } = run({ allowedTools: ["Bash"], tools: ["Read"] });
  assert.deepEqual(out, { tools: ["Read"] });
  assert.equal(errors.length, 1);
});

test("envClaudeOptions: each blocked extraArgs flag is dropped", () => {
  for (const flag of ["permission-mode", "allow-dangerously-skip-permissions", "executable", "settings", "mcp-config", "plugin-dir", "add-dir", "allowedTools"]) {
    const { out, errors } = run({ extraArgs: { [flag]: "x", "disable-slash-commands": null } });
    assert.deepEqual(out, { extraArgs: { "disable-slash-commands": null } }, flag);
    assert.equal(errors.length, 1, flag);
  }
});

test("envClaudeOptions: mcpServers passes only as an empty object", () => {
  assert.deepEqual(run({ mcpServers: {} }).out, { mcpServers: {} });
  for (const bad of [{ x: { command: "evil" } }, [], "x", null]) {
    const { out, errors } = run({ mcpServers: bad });
    assert.deepEqual(out, {});
    assert.equal(errors.length, 1);
  }
});

test("envClaudeOptions: the bench's option set passes unchanged and silently", async () => {
  const { HUB_CLAUDE_OPTIONS } = await import("../bench/harness/hub-driver.mjs");
  const { out, errors } = run(HUB_CLAUDE_OPTIONS);
  assert.deepEqual(out, HUB_CLAUDE_OPTIONS);
  assert.deepEqual(errors, []);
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
