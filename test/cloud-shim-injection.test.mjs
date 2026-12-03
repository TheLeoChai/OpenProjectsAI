// PR #34 blocker: command injection through the .cmd shim path. cmd.exe re-reads arguments after they were quoted, so
// & | < > ^ %VAR% ! and a quote that closes itself become live. The hub no longer routes anything through cmd.exe:
// an npm shim is resolved to node plus its script and started with an argv array. Windows only (shims are a Windows thing).
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { resolveShim, runCli, runInPty } from "../dist/cloud/exec.js";

const WIN = process.platform === "win32";
const skip = !WIN && "npm .cmd shims exist on Windows only";

/** An npm style shim (the exact text npm writes) for a node script that records its argv, byte for byte, to FAKE_OUT_FILE. */
function makeFakeShim(dir, name = "fakecli") {
  const bin = path.join(dir, "node_modules", "fakepkg", "bin");
  fs.mkdirSync(bin, { recursive: true });
  fs.writeFileSync(path.join(bin, "cli.js"), `require("fs").writeFileSync(process.env.FAKE_OUT_FILE, JSON.stringify(process.argv.slice(2)));\n`);
  const shim = path.join(dir, `${name}.cmd`);
  fs.writeFileSync(
    shim,
    [
      "@ECHO off",
      "GOTO start",
      ":find_dp0",
      "SET dp0=%~dp0",
      "EXIT /b",
      ":start",
      "SETLOCAL",
      "CALL :find_dp0",
      "",
      'IF EXIST "%dp0%\\node.exe" (',
      '  SET "_prog=%dp0%\\node.exe"',
      ") ELSE (",
      '  SET "_prog=node"',
      "  SET PATHEXT=%PATHEXT:;.JS;=;%",
      ")",
      "",
      'endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\node_modules\\fakepkg\\bin\\cli.js" %*',
      "",
    ].join("\r\n"),
  );
  return shim;
}

/** Hostile arguments. Each carries a payload that would create a file named pwned-<tag> in `dir` if any shell read it. */
function hostile(dir) {
  const f = (tag) => path.join(dir, `pwned-${tag}`);
  return [
    `a&echo pwned>"${f("amp")}"&b`,
    `a&echo>%TEMP%\\r34pwned1&b`, // the reviewer's repro, verbatim
    `a|echo pwned>"${f("pipe")}"`,
    `a^&echo pwned>"${f("caret")}"`,
    `a"&echo pwned>"${f("quote")}"&"b`,
    `a\\"&echo pwned>"${f("bsquote")}"&\\"b`,
    `a<"${f("lt")}">b`,
    `x>"${f("gt")}"`,
    `!PATH! !USERPROFILE!`,
    `%PATH%`,
    `%USERPROFILE%`,
    `%TEMP%\\x`,
    `"%PATH%"`,
    `100% %% %~dp0 %1 %*`,
    `a&&b||c`,
    `;calc (echo hi) {x} $(x) \`x\` 'x'`,
    `--cloud`,
    `-p`,
    `trailing backslash\\`,
    `two\\\\`,
    `a b "c d" e`,
    `line1\nline2\r\nline3`,
    `héllo ✓ 日本語`,
    "x".repeat(2000),
    "",
  ];
}

const cleanDir = () => fs.mkdtempSync(path.join(os.tmpdir(), "shim-inj-"));
const noPwned = (dir) => fs.readdirSync(dir).filter((n) => n.startsWith("pwned-"));

for (const [label, runner] of [["runCli", runCli], ["runInPty", runInPty]]) {
  test(`${label}: hostile prompts and ids reach a .cmd shim's target as the exact bytes and nothing is executed`, { skip }, async () => {
    const dir = cleanDir();
    try {
      const shim = makeFakeShim(dir);
      const out = path.join(dir, "argv.json");
      const before = new Set(fs.readdirSync(os.tmpdir()));
      for (const h of hostile(dir)) {
        // the prompt position, and the environment id position of `codex cloud exec --env <id> -- <prompt>`
        // A pseudo terminal run costs about a second, so it takes the combined form once; the plain runner takes both.
        const forms = label === "runInPty" ? [["cloud", "exec", "--env", h, "--", h]] : [["--cloud", h], ["cloud", "exec", "--env", h, "--", h]];
        for (const argv of forms) {
          fs.rmSync(out, { force: true });
          const r = await runner(shim, argv, { cwd: dir, env: { FAKE_OUT_FILE: out }, timeoutMs: 60_000 });
          assert.equal(r.code, 0, `${label} ${JSON.stringify(h).slice(0, 60)}: ${r.stderr}${r.stdout}`.slice(0, 400));
          assert.deepEqual(JSON.parse(fs.readFileSync(out, "utf8")), argv, `${label}: the target must receive exactly ${JSON.stringify(h).slice(0, 80)}`);
        }
        assert.deepEqual(noPwned(dir), [], `nothing was executed for ${JSON.stringify(h).slice(0, 60)}`);
      }
      const created = fs.readdirSync(os.tmpdir()).filter((n) => !before.has(n) && /^r34pwned/.test(n));
      assert.deepEqual(created, [], "the reviewer's %TEMP%\\r34pwned1 file was not created");
      assert.equal(fs.existsSync(path.join(os.tmpdir(), "r34pwned1")), false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });
}

test("a .cmd that is not an npm shim is refused with a clear error and is never run, by either runner", { skip }, async () => {
  const dir = cleanDir();
  try {
    const plain = path.join(dir, "plain.cmd");
    fs.writeFileSync(plain, `@echo off\r\necho %*>"${path.join(dir, "pwned-plain")}"\r\n`);
    for (const runner of [runCli, runInPty]) {
      const r = await runner(plain, ["--cloud", `x&echo y>"${path.join(dir, "pwned-arg")}"`], { cwd: dir, timeoutMs: 30_000 });
      assert.equal(r.code, 126);
      assert.match(r.stderr, /does not run those through cmd\.exe/);
      assert.match(r.stderr, /cannot be resolved to a program|not an npm shim/);
    }
    assert.deepEqual(noPwned(dir), [], "the shim body never ran");

    // a shim whose script path is not a plain path (a variable or a shell character in it) is refused too
    for (const bad of ['"%dp0%\\%EVIL%\\x.js"', '"%dp0%\\a&b\\x.js"', '"%dp0%\\missing\\x.js"']) {
      const shim = path.join(dir, "weird.cmd");
      fs.writeFileSync(shim, `@ECHO off\r\n"%_prog%"  ${bad} %*\r\n`);
      const res = resolveShim(shim);
      assert.ok("refused" in res, `${bad} must be refused`);
      assert.match(res.refused, /cmd\.exe/);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test("resolveShim reads the script out of the real npm shape and finds node beside it or on PATH", { skip }, () => {
  const dir = cleanDir();
  try {
    const shim = makeFakeShim(dir);
    const res = resolveShim(shim);
    assert.ok(!("refused" in res), JSON.stringify(res));
    assert.equal(res.prefixArgs.length, 1);
    assert.equal(res.prefixArgs[0], path.join(dir, "node_modules", "fakepkg", "bin", "cli.js"));
    assert.match(path.basename(res.command).toLowerCase(), /^node(\.exe)?$/);
    // the real codex shim on this machine, when there is one
    const real = path.join(process.env.APPDATA ?? "", "npm", "codex.cmd");
    if (fs.existsSync(real)) {
      const r = resolveShim(real);
      assert.ok(!("refused" in r), "the installed codex shim resolves");
      assert.match(r.prefixArgs[0], /codex\.js$/);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test("neither runner nor the pseudo terminal helper can reach cmd.exe any more (source check)", () => {
  const exec = fs.readFileSync(new URL("../src/cloud/exec.ts", import.meta.url), "utf8");
  assert.equal(/win-cmd|cmdInvocation|cmdLine|windowsVerbatimArguments/.test(exec), false, "exec.ts must not use the cmd.exe quoting path");
  const ps1 = fs.readFileSync(new URL("../src/cloud/conpty-run.ps1", import.meta.url), "utf8");
  assert.equal(/ComSpec|\/d \/s \/c|cmd\.exe' }/.test(ps1.replace(/#.*$/gm, "").replace(/refusing[^"]*"/g, "")), false, "the helper must not build a cmd.exe command line");
  assert.match(ps1, /exit 126/);
});
