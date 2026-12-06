// example-214: with both npm shims on PATH, the lookup must pick the one Windows can start.
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { resolveCursorCommand, resolveAntigravityCommand, loadConfig } from "../dist/config.js";

const isWin = process.platform === "win32";

/** A PATH directory holding what `npm install` lays down for a bin on Windows. */
function shimDir({ bare = true, cmd = true, name = "cursor-agent", dirName = "shim bin " } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), dirName));
  fs.writeFileSync(path.join(dir, "real.mjs"), 'process.stdout.write("ran " + JSON.stringify(process.argv.slice(2)));\n');
  // The POSIX shim npm writes beside the Windows one. Windows cannot start it.
  if (bare) fs.writeFileSync(path.join(dir, name), '#!/bin/sh\nexec node "$(dirname "$0")/real.mjs" "$@"\n');
  if (cmd) fs.writeFileSync(path.join(dir, `${name}.cmd`), `@echo off\r\n"${process.execPath}" "%~dp0real.mjs" %*\r\n`);
  return dir;
}

describe("resolveCursorCommand", () => {
  test("prefers the specific name over the generic one", () => {
    const specific = shimDir({ name: "cursor-agent" });
    const generic = shimDir({ name: "agent" });
    try {
      const found = resolveCursorCommand([generic, specific].join(path.delimiter));
      assert.match(path.basename(found), /^cursor-agent/);
    } finally {
      for (const d of [specific, generic]) fs.rmSync(d, { recursive: true, force: true });
    }
  });

  test("falls back to the generic name when only it is installed", () => {
    const dir = shimDir({ name: "agent" });
    try {
      assert.match(path.basename(resolveCursorCommand(dir)), /^agent/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test("names the command it could not find rather than returning nothing", () => {
    const empty = fs.mkdtempSync(path.join(os.tmpdir(), "agent hub empty "));
    try {
      assert.equal(resolveCursorCommand(empty), isWin ? "cursor-agent.cmd" : "cursor-agent");
    } finally {
      fs.rmSync(empty, { recursive: true, force: true });
    }
  });

  test(
    "picks the .cmd shim, not the extensionless one, and that choice can actually run",
    { skip: isWin ? false : "Windows-only PATHEXT behaviour" },
    async () => {
      const dir = shimDir();
      try {
        const found = resolveCursorCommand(dir);
        assert.match(path.extname(found).toLowerCase(), /^\.(cmd|bat|exe)$/, `picked ${found}`);

        const out = await new Promise((resolve) => {
          const child = spawn(`"${found}" acp`, [], { shell: true, windowsHide: true });
          let text = "";
          child.stdout.on("data", (d) => (text += d));
          child.on("error", (e) => resolve(`spawn failed: ${e.code}`));
          child.on("close", () => resolve(text.trim()));
        });
        assert.equal(out, 'ran ["acp"]');

        // The witness for the bug: the candidate the old order would have chosen cannot start.
        const bare = path.join(dir, "cursor-agent");
        const failure = await new Promise((resolve) => {
          const child = spawn(bare, ["acp"], { windowsHide: true });
          child.on("error", (e) => resolve(e.code));
          child.on("close", () => resolve("started"));
        });
        assert.equal(failure, "ENOENT", "expected Windows to refuse the extensionless shim");
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  test(
    "keeps an extensionless binary as a last resort",
    { skip: isWin ? false : "Windows-only PATHEXT behaviour" },
    () => {
      const dir = shimDir({ cmd: false });
      try {
        assert.equal(resolveCursorCommand(dir), path.join(dir, "cursor-agent"));
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  test("finds a shim in a PATH directory whose name contains spaces", () => {
    const dir = shimDir({ dirName: "dir with spaces " });
    try {
      assert.equal(path.dirname(resolveCursorCommand(dir)), dir);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("resolveAntigravityCommand", () => {
  test("resolves agy from PATH and falls back to agy.exe/agy when missing", () => {
    const empty = fs.mkdtempSync(path.join(os.tmpdir(), "agent hub agy empty "));
    const dir = shimDir({ name: "agy" });
    try {
      assert.equal(resolveAntigravityCommand(empty, ""), isWin ? "agy.exe" : "agy");
      const found = resolveAntigravityCommand(dir);
      assert.match(path.basename(found), /^agy/);
      assert.equal(path.dirname(found), dir);
    } finally {
      for (const d of [empty, dir]) fs.rmSync(d, { recursive: true, force: true });
    }
  });

  test("on Windows falls back to the installer folder under LOCALAPPDATA (agy/bin/agy.exe) when PATH has no agy", { skip: isWin ? false : "the installer folder is a Windows convention" }, () => {
    const empty = fs.mkdtempSync(path.join(os.tmpdir(), "agent hub agy empty "));
    const local = fs.mkdtempSync(path.join(os.tmpdir(), "agent hub localappdata "));
    try {
      assert.equal(resolveAntigravityCommand(empty, local), "agy.exe", "nothing installed there: the bare name, so the failure says what is missing");
      fs.mkdirSync(path.join(local, "agy", "bin"), { recursive: true });
      const exe = path.join(local, "agy", "bin", "agy.exe");
      fs.writeFileSync(exe, "");
      assert.equal(resolveAntigravityCommand(empty, local), exe);
      const onPath = shimDir({ name: "agy" });
      try {
        assert.equal(path.dirname(resolveAntigravityCommand(onPath, local)), onPath, "PATH wins when it has one");
      } finally {
        fs.rmSync(onPath, { recursive: true, force: true });
      }
    } finally {
      for (const d of [empty, local]) fs.rmSync(d, { recursive: true, force: true });
    }
  });

  test("registers antigravity as a builtin provider speaking acp", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agent-hub-cfg-"));
    const prev = process.env.AGENT_HUB_STATE_DIR;
    process.env.AGENT_HUB_STATE_DIR = tmp;
    try {
      const cfg = loadConfig();
      assert.ok(cfg.providers.antigravity, "expected antigravity builtin provider");
      assert.deepEqual(cfg.providers.antigravity.args, ["acp"]);
      assert.match(cfg.providers.antigravity.label ?? "", /Antigravity.*Gemini 4 Argon/i);
    } finally {
      if (prev === undefined) delete process.env.AGENT_HUB_STATE_DIR;
      else process.env.AGENT_HUB_STATE_DIR = prev;
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
