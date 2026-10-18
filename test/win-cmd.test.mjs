// example-212 / example-213: what an adapter behind a `.cmd` shim, and an `onTurnEnd` hook, really
// receive after cmd.exe has parsed the command line. Windows only — there is no cmd.exe to
// misparse anything elsewhere, and the POSIX paths pass the string straight to /bin/sh.
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { cmdArg, cmdInvocation, cmdLine, crtQuote } from "../dist/win-cmd.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const shim = path.join(here, "fixtures", "echo-argv.cmd");
const isWin = process.platform === "win32";
const BS = String.fromCharCode(92);

/** Run the shim through cmd.exe exactly as AgentRun.start does, and report its argv. */
function runShim(args, { cwd } = {}) {
  const invocation = cmdInvocation(cmdLine(shim, args));
  return new Promise((resolve, reject) => {
    const child = spawn(invocation.command, invocation.args, {
      cwd,
      env: { ...process.env, ECHO_ARGV_NODE: process.execPath },
      windowsHide: true,
      ...invocation.options,
    });
    let out = "";
    let err = "";
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (err += d));
    child.on("error", reject);
    child.on("close", (code) => {
      if (code !== 0) return reject(new Error(`shim exited ${code}: ${err.trim()}`));
      try {
        resolve(JSON.parse(out.trim()));
      } catch (e) {
        reject(new Error(`shim printed ${JSON.stringify(out)} (stderr: ${err.trim()})`));
      }
    });
  });
}

describe("cmd.exe argument quoting", () => {
  // Pure string construction, so it is worth checking everywhere: the rules are the same
  // whatever platform computes them, and a regression shows up on the CI runner that is free.
  test("CRT quoting doubles the backslashes a closing quote would otherwise escape", () => {
    assert.equal(crtQuote("plain"), "plain");
    assert.equal(crtQuote("with space"), '"with space"');
    assert.equal(crtQuote(`C:${BS}dir${BS}`), `C:${BS}dir${BS}`);
    assert.equal(crtQuote(`C:${BS}dir with space${BS}`), `"C:${BS}dir with space${BS}${BS}"`);
    assert.equal(crtQuote('say "hi"'), `"say ${BS}"hi${BS}""`);
    assert.equal(crtQuote(""), '""');
  });

  test("every percent sign is emitted outside the quotes, where a caret suppresses expansion", () => {
    assert.equal(cmdArg("%PATH%"), "^%PATH^%");
    assert.equal(cmdArg("100% sure"), '100^%" sure"');
    assert.equal(cmdArg("%%"), "^%^%");
    assert.equal(cmdArg(""), '""');
    // No stray carets anywhere else: a caret-escaped `&` would survive cmd.exe's first pass
    // and then split the command on the shim's own `%*` pass.
    assert.equal(cmdArg("a&b"), '"a&b"');
  });

  test("the command line quotes the command as well as the arguments", () => {
    assert.equal(cmdLine("C:\\Program Files\\x.cmd", ["acp"]), '"C:\\Program Files\\x.cmd" acp');
  });

  test("cmd.exe is invoked verbatim, so it sees the command line we built", () => {
    const invocation = cmdInvocation("a b");
    assert.deepEqual(invocation.args, ["/d", "/s", "/c", '"a b"']);
    assert.equal(invocation.options.windowsVerbatimArguments, true);
  });
});

describe("arguments reaching a program behind a .cmd shim", { skip: isWin ? false : "Windows only" }, () => {
  // Each case is the argv the adapter must receive, byte for byte. `%PATH%` and the trailing
  // backslashes are the two defects in example-212; the rest guard the fix against the second
  // parse the shim's `%*` performs.
  const cases = {
    "plain argument": ["plain"],
    "spaces": ["with space"],
    "embedded quotes": ['say "hi"'],
    "a literal percent variable": ["%PATH%"],
    "a percent in prose": ["100% sure"],
    "doubled and bare percent signs": ["%%", "%"],
    "an undefined percent variable": ["%NOT_A_REAL_VAR_1234%"],
    "a caret": ["a^b"],
    "cmd.exe operators": ["a&b", "a|b", "a>b", "a<b"],
    "parentheses and bangs": ["(paren)", "!bang!"],
    "a trailing backslash": [`C:${BS}dir${BS}`],
    "a trailing backslash after a space": [`C:${BS}dir with space${BS}`],
    "doubled backslashes": [`a${BS}${BS}b`],
    "an empty argument": ["", "after"],
    "a tab": ["tab\there"],
    "everything at once": [`mixed %PATH% "q" & ^ trail${BS}`, "--flag=%USERPROFILE%", `a"b${BS}`],
  };

  for (const [what, args] of Object.entries(cases)) {
    test(what, async () => {
      assert.deepEqual(await runShim(args), args);
    });
  }

  test("a shim run from a directory whose path contains spaces", async () => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "agent hub cwd "));
    try {
      assert.deepEqual(await runShim(["%PATH%", `trail${BS}`], { cwd }), ["%PATH%", `trail${BS}`]);
    } finally {
      fs.rmSync(cwd, { recursive: true, force: true });
    }
  });

  test("the old quoting is what actually broke: %VAR% expanded and a trailing backslash was lost", async () => {
    // The pre-example-212 construction, kept here as the regression's witness. One argument per
    // run: the expanded PATH is full of spaces, so it would shift every later argv index.
    const quoteCmdArg = (arg) =>
      arg !== "" && !/[\s"^&|<>()%!]/.test(arg) ? arg : `"${arg.replace(/"/g, '""')}"`;
    const oldWay = (arg) =>
      new Promise((resolve, reject) => {
        const child = spawn([shim, arg].map(quoteCmdArg).join(" "), [], {
          shell: true,
          env: { ...process.env, ECHO_ARGV_NODE: process.execPath },
          windowsHide: true,
        });
        let out = "";
        child.stdout.on("data", (d) => (out += d));
        child.on("error", reject);
        child.on("close", () => resolve(JSON.parse(out.trim())));
      });

    const expanded = await oldWay("%PATH%");
    assert.notEqual(expanded.join(" "), "%PATH%", "expected the old quoting to expand %PATH%");

    const corrupted = await oldWay(`C:${BS}dir with space${BS}`);
    assert.deepEqual(
      corrupted,
      [`C:${BS}dir with space"`],
      "expected the old quoting to corrupt the trailing backslash",
    );
  });
});

describe("onTurnEnd hook commands", { skip: isWin ? false : "Windows only" }, () => {
  // example-213: a hook command is a shell command string, quotes and all. Reproduced first as a
  // failure — the hook did not run at all — so the fix is measured, not assumed.
  function hookFixture() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agent hub hook "));
    fs.writeFileSync(
      path.join(dir, "hook.mjs"),
      'import fs from "node:fs";\nimport path from "node:path";\n' +
        'fs.appendFileSync(path.join(import.meta.dirname, "argv.json"), JSON.stringify(process.argv.slice(2)) + "\\n");\n',
    );
    fs.writeFileSync(path.join(dir, "hook.cmd"), `@echo off\r\n"${process.execPath}" "%~dp0hook.mjs" %*\r\n`);
    return { dir, cmd: path.join(dir, "hook.cmd"), seen: () => fs.readFileSync(path.join(dir, "argv.json"), "utf8").trim() };
  }

  function runHook(command, { verbatim }) {
    // `verbatim: false` is the pre-fix construction: spawn(cmd.exe, ["/c", command]).
    const invocation = verbatim
      ? cmdInvocation(command)
      : { command: process.env.ComSpec || "cmd.exe", args: ["/c", command], options: {} };
    return new Promise((resolve, reject) => {
      const child = spawn(invocation.command, invocation.args, {
        stdio: ["ignore", "ignore", "pipe"],
        windowsHide: true,
        ...invocation.options,
      });
      let err = "";
      child.stderr.on("data", (d) => (err += d));
      child.on("error", reject);
      child.on("close", (code) => resolve({ code, err: err.trim() }));
    });
  }

  test("a quoted hook command in a path with spaces runs, with its arguments intact", async () => {
    const hook = hookFixture();
    try {
      const command = `"${hook.cmd}" "a b" plain "say ""hi"""`;

      const before = await runHook(command, { verbatim: false });
      assert.notEqual(before.code, 0, "expected the unquoted spawn to fail outright");
      assert.match(before.err, /is not recognized|cannot find/i);
      assert.equal(fs.existsSync(path.join(hook.dir, "argv.json")), false, "the hook must not have run");

      const after = await runHook(command, { verbatim: true });
      assert.equal(after.code, 0, after.err);
      assert.equal(hook.seen(), JSON.stringify(["a b", "plain", 'say "hi"']));
    } finally {
      fs.rmSync(hook.dir, { recursive: true, force: true });
    }
  });
});
