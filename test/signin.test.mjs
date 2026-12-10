// First-run sign-in check: fake CLIs on a private PATH, answering through their own status command.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { checkSignin, findOnPath } from "../dist/signin.js";
import { removeDir, startHub } from "./fixtures/hub-client.mjs";

const win = process.platform === "win32";

/** A fake CLI `name` whose status command prints `out` and exits `code`; it records its arguments next to itself. */
function fakeCli(dir, name, { code = 0, out = "" }) {
  const js = path.join(dir, `${name}.mjs`);
  fs.writeFileSync(js, `import fs from "node:fs"; fs.appendFileSync(${JSON.stringify(path.join(dir, name + ".args"))}, process.argv.slice(2).join(" ") + "\\n"); process.stdout.write(${JSON.stringify(out)}); process.exit(${code});\n`);
  if (win) fs.writeFileSync(path.join(dir, `${name}.cmd`), `@"${process.execPath}" "%~dp0${name}.mjs" %*\r\n`);
  else {
    fs.writeFileSync(path.join(dir, name), `#!/bin/sh\nexec "${process.execPath}" "${js}" "$@"\n`);
    fs.chmodSync(path.join(dir, name), 0o755);
  }
}
const tmp = (t) => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "signin-")));
  t.after(() => removeDir(dir));
  return dir;
};

test("an installed CLI that is signed in is ok, and the check runs only its own status command", async (t) => {
  const dir = tmp(t);
  fakeCli(dir, "claude", { out: '{"loggedIn":true,"authMethod":"claude.ai"}' });
  fakeCli(dir, "codex", { out: "Logged in using ChatGPT\n" });
  const claude = await checkSignin("claude", { pathValue: dir });
  assert.deepEqual(claude, { provider: "claude", cli: "claude", installed: true, signed_in: true, ok: true });
  assert.equal((await checkSignin("codex", { pathValue: dir })).ok, true);
  assert.equal(fs.readFileSync(path.join(dir, "claude.args"), "utf8").trim(), "auth status");
  assert.equal(fs.readFileSync(path.join(dir, "codex.args"), "utf8").trim(), "login status");
});

test("a signed-out CLI gets a plain fix line, from the exit code or the words", async (t) => {
  const dir = tmp(t);
  fakeCli(dir, "claude", { code: 1, out: '{"loggedIn":false}' });
  fakeCli(dir, "codex", { code: 0, out: "Not logged in\n" });
  const claude = await checkSignin("claude", { pathValue: dir });
  assert.equal(claude.installed, true);
  assert.equal(claude.signed_in, false);
  assert.equal(claude.fix, "run: claude auth login");
  const codex = await checkSignin("codex", { pathValue: dir });
  assert.equal(codex.signed_in, false);
  assert.equal(codex.fix, "run: codex login");
});

test("a missing CLI is reported as not installed, with the install and the login line", async (t) => {
  const dir = tmp(t);
  const r = await checkSignin("codex", { pathValue: dir });
  assert.equal(r.installed, false);
  assert.equal(r.ok, false);
  assert.match(r.fix, /install codex: npm i -g @openai\/codex, then run: codex login/);
  assert.equal(findOnPath(["codex"], dir), null);
});

test("a status command that does not answer is unknown, not a failure; a provider with no check is skipped", async (t) => {
  const dir = tmp(t);
  fakeCli(dir, "codex", {});
  const hang = async () => ({ code: null, out: "", timedOut: true });
  const r = await checkSignin("codex", { pathValue: dir, runner: hang });
  assert.equal(r.signed_in, null);
  assert.equal(r.ok, true);
  assert.match(r.detail, /run: codex login/);
  assert.equal(await checkSignin("gemini", { pathValue: dir }), null);
});

test("agent_status lists the check per provider and dispatch warns about a signed-out CLI, using a fake on PATH", async (t) => {
  const dir = tmp(t);
  fakeCli(dir, "codex", { code: 1, out: "Not logged in\n" });
  // Claude is left off this PATH: not installed.
  const prev = process.env.PATH;
  process.env.PATH = dir + path.delimiter + (win ? process.env.SystemRoot + "\\System32" : "/usr/bin:/bin");
  t.after(() => (process.env.PATH = prev));
  const hub = await startHub(t, { providers: { codex: {}, claude: {} } });
  const status = await hub.call("agent_status", {});
  const by = Object.fromEntries(status.signin.map((s) => [s.provider, s]));
  assert.equal(by.codex.installed, true);
  assert.equal(by.codex.signed_in, false);
  assert.equal(by.codex.fix, "run: codex login");
  assert.equal(by.claude.installed, false);
  assert.match(by.claude.fix, /claude auth login/);
  const d = await hub.call("agent_dispatch", { name: "w", provider: "codex", prompt: "hi" });
  assert.equal(d.signin_warning.fix, "run: codex login");
  await hub.call("agent_stop", { agent_id: "w" });
});
