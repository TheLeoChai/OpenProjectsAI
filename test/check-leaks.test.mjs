// scripts/check-leaks.mjs and scripts/install-hooks.mjs. Every fake secret is built at run time, so this file
// holds no leak-shaped literal and needs no allowlist entry.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { loadTerms, parseAllow, scanRepo, scanText, termsFileFromGit } from "../scripts/check-leaks.mjs";
import { hooksPathIsShared, setHook } from "../scripts/install-hooks.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const script = path.join(here, "..", "scripts", "check-leaks.mjs");
const B = "\\";
const rules = (text, opts) => scanText("a.md", text, opts).filter((h) => !h.warn).map((h) => h.rule);
const warnings = (text) => scanText("a.md", text).filter((h) => h.warn).map((h) => h.rule);

test("a user home path is a hit, a placeholder user is not", () => {
  assert.deepEqual(rules(`see C:${B}Users${B}jdoe${B}notes`), ["home-path"]);
  assert.deepEqual(rules("see C:/Users/jdoe/notes"), ["home-path"]);
  assert.deepEqual(rules("cd /Users/jdoe/src"), ["home-path"]);
  assert.deepEqual(rules("cd /home/jdoe/src"), ["home-path"]);
  assert.deepEqual(rules(`C:${B}${B}Users${B}${B}jdoe${B}${B}x`), ["home-path"]);
  for (const ok of [`C:${B}Users${B}someone${B}x`, "C:/Users/x/y", "/home/user/z", `C:${B}Users${B}RUNNER~1`, "/Users/<name>/z", `%USERPROFILE%${B}x`, `C:${B}Users${B}%USERNAME%`]) {
    assert.deepEqual(rules(ok), [], ok);
  }
});

test("an email outside the example domains is a hit", () => {
  assert.deepEqual(rules("write to jane@corp-mail.io"), ["email"]);
  for (const ok of ["a@example.com", "a@example.org", "t@example.invalid", "x@foo.test", "git@github.com:o/r", "12345+someone@users.noreply.github.com", "noreply@anthropic.com", "pkg@1.2.3", "@types/node", "foo@bar.ts", "import x from \"lib@util.mjs\"", "pkg@scope.json"]) {
    assert.deepEqual(rules(ok), [], ok);
  }
});

test("a Claude session id of ten characters or more is a hit, a short or EXAMPLE placeholder is not", () => {
  assert.deepEqual(rules("id session_01" + "A".repeat(22)), ["claude-session-id"]);
  assert.deepEqual(rules("id session_01" + "Q".repeat(8)), ["claude-session-id"], "10 characters after session_");
  assert.deepEqual(rules("id session_01ABC and session_01X"), []);
  assert.deepEqual(rules("id session_01EXAMPLEA and session_01TESTEXAMPLE"), []);
});

test("a Claude environment id, a path on another drive and an Azure connection string are hits", () => {
  assert.deepEqual(rules("env cse_01" + "k".repeat(20)), ["claude-environment-id"]);
  assert.deepEqual(rules("env cse_01EXAMPLE"), []);
  assert.deepEqual(rules(`see D:${B}work${B}x`), ["drive-path"]);
  assert.deepEqual(rules("see e:/backup/runs"), ["drive-path"]);
  assert.deepEqual(rules(`F:${B}${B}Github${B}x`), ["drive-path"]);
  for (const ok of [`C:${B}Windows${B}System32`, "http://host/x", "key:/path", "a:b", "label: /usr/bin", "x=D:"]) assert.deepEqual(rules(ok), [], ok);
  const key = "q9Zr".repeat(8);
  assert.deepEqual(rules(`Account${"Key"}=${key}==;EndpointSuffix=x`), ["azure-connection-string"]);
  assert.deepEqual(rules(`Endpoint=sb://x/;SharedAccess${"Key"}=${key}`), ["azure-connection-string"]);
  assert.deepEqual(rules("AccountKey=<key>"), []);
});

test("a bare UUID is a warning, not a hit; a placeholder one is neither", () => {
  const guid = ["3a9c1e52", "7b4d", "4f60", "9d21", "c8e5a0b7f314"].join("-");
  assert.deepEqual(warnings(`id ${guid}`), ["uuid"]);
  assert.deepEqual(rules(`id ${guid}`), []);
  assert.deepEqual(warnings("id 00000000-0000-0000-0000-000000000000"), []);
  assert.deepEqual(warnings(`/subscriptions/${guid}/x`), [], "reported once, as the subscription hit");
});

test("an Azure subscription id in a /subscriptions/ path is a hit, a placeholder is not", () => {
  const guid = ["3a9c1e52", "7b4d", "4f60", "9d21", "c8e5a0b7f314"].join("-");
  assert.deepEqual(rules(`/subscriptions/${guid}/resourceGroups/x`), ["azure-subscription"]);
  assert.deepEqual(rules(`the id ${guid} alone`), []);
  assert.deepEqual(rules("/subscriptions/00000000-0000-0000-0000-000000000000/x"), []);
  assert.deepEqual(rules("/subscriptions/11111111-2222-3333-4444-555555555555/x"), []);
  assert.deepEqual(rules("/subscriptions/x/resourcegroups"), []);
  assert.deepEqual(rules(`/Subscriptions/${guid}/x`), ["azure-subscription"], "the path is case-insensitive");
  assert.deepEqual(rules(`/SUBSCRIPTIONS/${guid.toUpperCase()}/x`), ["azure-subscription"]);
});

test("token shapes are hits", () => {
  const tokens = [
    "gh" + "p_" + "a1B2".repeat(9),
    "github" + "_pat_" + "A1b2C3d4E5".repeat(6),
    "sk-" + "ant-" + "api03-" + "Zz9".repeat(10),
    "AK" + "IA" + "ABCDEFGHIJKLMNOP",
    "xo" + "xb-" + "1234567890-abcdefghij",
    "npm" + "_" + "a1B2".repeat(9),
    ["ey" + "JhbGciOiJIUzI1NiJ9", "ey" + "JzdWIiOiIxMjM0NTY3ODkwIn0", "abcdefghijklmnop"].join("."),
    "-----BEGIN " + "RSA PRIVATE KEY-----",
  ];
  for (const t of tokens) assert.deepEqual(rules(`value ${t} end`), ["token"], t.slice(0, 8));
  assert.deepEqual(rules("ghp_short and sk-short"), []);
});

test("the marker on the same line or the line above allows a deliberate fake", () => {
  const fake = "gh" + "p_" + "a1B2".repeat(9);
  assert.deepEqual(rules(`${fake} // leak-check:allow`), []);
  assert.deepEqual(rules(`// leak-check:allow\n${fake}`), []);
  assert.deepEqual(rules(`// leak-check:allow\nok\n${fake}`), ["token"], "the marker covers one line only");
});

test(".leak-allow: an exact value, an exact file and one line; directories are rejected; private terms are always checked", () => {
  const fake = "gh" + "p_" + "a1B2".repeat(9);
  const parsed = parseAllow(["# comment", `value: ${fake}`, "file: fixtures/x.mjs", "shapes-in: other/y.mjs", "line: LICENSE:3", "junk line"].join("\n"));
  assert.deepEqual(parsed.errors, []);
  const allow = parsed;
  assert.deepEqual(scanText("a.md", fake, { allow }), [], "the exact value");
  assert.equal(scanText("a.md", fake + "extra", { allow }).length, 1, "a longer token is not the allowed value");
  assert.equal(scanText("a.md", fake, { allow: { ...allow, values: [fake + "zz"] } }).length, 1, "a longer allowed value does not cover a shorter match");
  const other = `other ${"gh" + "s_" + "Q9".repeat(18)}`;
  assert.deepEqual(scanText("fixtures/x.mjs", other, { allow }), [], "an exact file");
  assert.deepEqual(scanText("other/y.mjs", other, { allow }), [], "shapes-in is a synonym");
  assert.equal(scanText("fixtures/sub/x.mjs", other, { allow }).length, 1, "a file below the listed path is not listed");
  assert.equal(scanText("docs/y.md", other, { allow }).length, 1);
  assert.deepEqual(scanText("LICENSE", "line1\nline2\njane@corp-mail.io", { allow }), [], "line 3 of LICENSE");
  assert.equal(scanText("LICENSE", "jane@corp-mail.io", { allow }).length, 1, "line 1 of LICENSE is not allowed");
  const terms = loadTerms({ LEAK_TERMS: "secretword" });
  assert.equal(scanText("fixtures/x.mjs", "a secretword here", { allow, terms }).length, 1, "a listed file still gets the private-term check");
  for (const bad of ["file: docs/", "file: docs\\", "file: src/*", "shapes-in: test/", "line: LICENSE", "line: docs/:3x"]) {
    assert.equal(parseAllow(bad).errors.length, 1, bad);
  }
});

test("private terms come from LEAK_TERMS and LEAK_TERMS_FILE, and a hit never carries the term", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "leak-terms-"));
  try {
    const file = path.join(dir, "terms.txt");
    fs.writeFileSync(file, "# comment\n\nFileTerm\nre:^regex-\\d+$\n");
    const terms = loadTerms({ LEAK_TERMS: "EnvTerm\r\n  Another Phrase  ", LEAK_TERMS_FILE: file });
    assert.equal(terms.length, 4);
    const hit = (text) => scanText("a.md", text, { terms });
    assert.deepEqual(hit("has envterm inside").map((h) => h.term), [1], "case-insensitive");
    assert.deepEqual(hit("an another phrase").map((h) => h.term), [2]);
    assert.deepEqual(hit("the FILETERM").map((h) => h.term), [3]);
    assert.deepEqual(hit("regex-42").map((h) => h.term), [4]);
    assert.deepEqual(hit("nothing here"), []);
    assert.ok(!JSON.stringify(hit("envterm")).toLowerCase().includes("envterm"), "the term is not in the hit");
    assert.deepEqual(scanText("notes-with-envterm.md", "plain", { terms }).map((h) => h.term), [1], "a path is checked too");
    assert.deepEqual(loadTerms({}), []);
    assert.deepEqual(loadTerms({ LEAK_TERMS: "" }), []);
    assert.throws(() => loadTerms({ LEAK_TERMS_FILE: path.join(dir, "missing.txt") }), /cannot be read/);
    assert.throws(() => loadTerms({ LEAK_TERMS: "ok\nre:(unclosed-secret" }), (e) => /private term #2 is not a valid regular expression/.test(e.message) && !/unclosed-secret/.test(e.message));
    assert.equal(loadTerms({}, { termsFile: file }).length, 2, "a terms file named by the caller (the git setting)");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("the command line: exit codes, no term in the output, a bad terms file is exit 2", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "leak-cli-"));
  try {
    fs.mkdirSync(path.join(dir, "sub"));
    fs.mkdirSync(path.join(dir, "node_modules"));
    fs.writeFileSync(path.join(dir, "ok.md"), "nothing to see\n");
    fs.writeFileSync(path.join(dir, "node_modules", "skipped.md"), "someone@corp-mail.io\n");
    const run = (args, env = {}) => spawnSync(process.execPath, [script, ...args], { encoding: "utf8", env: { ...process.env, LEAK_TERMS: "", LEAK_TERMS_FILE: "", ...env } });
    let r = run(["--root", dir]);
    assert.equal(r.status, 0, r.stderr);
    fs.writeFileSync(path.join(dir, "sub", "bad.md"), "line one\nmail jane@corp-mail.io\n");
    r = run(["--root", dir]);
    assert.equal(r.status, 1);
    assert.match(r.stderr, /sub[\\/]bad\.md:2: email/);
    assert.ok(!r.stderr.includes("jane@"), "the matched text is not printed");
    fs.writeFileSync(path.join(dir, ".leak-allow"), "value: jane@corp-mail.io\n");
    assert.equal(run(["--root", dir]).status, 0, "the allowlist clears it");
    fs.rmSync(path.join(dir, ".leak-allow"));
    fs.rmSync(path.join(dir, "sub", "bad.md"));
    fs.writeFileSync(path.join(dir, "sub", "t.md"), "the Zorblax project\n");
    r = run(["--root", dir], { LEAK_TERMS: "zorblax" });
    assert.equal(r.status, 1);
    assert.match(r.stderr, /sub[\\/]t\.md:1: private term #1/);
    assert.ok(!r.stderr.toLowerCase().includes("zorblax"));
    assert.equal(run(["--root", dir], { LEAK_TERMS_FILE: path.join(dir, "nope.txt") }).status, 2);
    assert.equal(run(["--bogus"]).status, 2);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("skips apply at the repository root only; a large file is reported, not skipped silently", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "leak-skip-"));
  const bad = "mail jane@corp-mail.io\n";
  try {
    for (const d of ["node_modules", "dist", ".git", "sub/node_modules", "sub/dist", "sub/.git"]) {
      fs.mkdirSync(path.join(dir, d), { recursive: true });
      fs.writeFileSync(path.join(dir, d, "x.md"), bad);
    }
    for (const f of ["package-lock.json", ".leak-allow", "sub/package-lock.json", "sub/.leak-allow"]) fs.writeFileSync(path.join(dir, f), bad);
    const files = scanRepo({ root: dir, mode: "folder" }).hits.map((h) => h.file.replace(/\\/g, "/")).sort();
    assert.deepEqual(files, ["sub/.git/x.md", "sub/.leak-allow", "sub/dist/x.md", "sub/node_modules/x.md", "sub/package-lock.json"]);
    fs.writeFileSync(path.join(dir, "big.txt"), "x".repeat(2_000_001));
    const r = scanRepo({ root: dir, mode: "folder" });
    assert.deepEqual(r.warnings, [{ file: "big.txt", line: 0, rule: "not-scanned-over-2MB" }]);
    const out = spawnSync(process.execPath, [script, "--root", dir], { encoding: "utf8", env: { ...process.env, LEAK_TERMS: "", LEAK_TERMS_FILE: "" } });
    assert.match(out.stderr, /warning: big\.txt: not-scanned-over-2MB/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("the command line: a bad allow entry and a bad regular expression exit 2 without printing the pattern; --allow reads another file", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "leak-cli2-"));
  const run = (args, env = {}) => spawnSync(process.execPath, [script, ...args], { encoding: "utf8", env: { ...process.env, LEAK_TERMS: "", LEAK_TERMS_FILE: "", ...env } });
  try {
    fs.mkdirSync(path.join(dir, "docs"));
    fs.writeFileSync(path.join(dir, "docs", "a.md"), "mail jane@corp-mail.io\n");
    fs.writeFileSync(path.join(dir, ".leak-allow"), "file: docs/\n");
    let r = run(["--root", dir]);
    assert.equal(r.status, 2);
    assert.match(r.stderr, /\.leak-allow line 1/);
    fs.writeFileSync(path.join(dir, ".leak-allow"), "file: docs/a.md\n");
    assert.equal(run(["--root", dir]).status, 0, "an exact file clears the shape");
    // the allow list of the working tree is not the one asked for
    const base = path.join(dir, "base-allow");
    fs.writeFileSync(base, "# an empty list\n");
    assert.equal(run(["--root", dir, "--allow", base]).status, 1, "the list from the base branch does not allow it");
    // a listed file is still checked for private terms
    r = run(["--root", dir], { LEAK_TERMS: "corp-mail" });
    assert.equal(r.status, 1);
    assert.match(r.stderr, /docs[\\/]a\.md:1: private term #1/);
    r = run(["--root", dir], { LEAK_TERMS: "fine\nre:(secret-unclosed" });
    assert.equal(r.status, 2);
    assert.match(r.stderr, /private term #2 is not a valid regular expression/);
    assert.ok(!r.stderr.includes("secret-unclosed") && !r.stdout.includes("secret-unclosed"));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("the terms file can be named by the git setting leakcheck.termsfile", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "leak-gitterms-"));
  const git = (...a) => execFileSync("git", ["-C", dir, ...a], { encoding: "utf8" });
  try {
    git("init", "-q");
    fs.writeFileSync(path.join(dir, "terms.txt"), "zorblax\n");
    fs.writeFileSync(path.join(dir, "a.md"), "the Zorblax project\n");
    git("add", "a.md");
    const run = () => spawnSync(process.execPath, [script], { cwd: dir, encoding: "utf8", env: { ...process.env, LEAK_TERMS: "", LEAK_TERMS_FILE: "" } });
    assert.equal(termsFileFromGit(dir), undefined);
    assert.equal(run().status, 0, "no terms loaded without the setting");
    git("config", "leakcheck.termsfile", path.join(dir, "terms.txt"));
    assert.equal(termsFileFromGit(dir), path.join(dir, "terms.txt"));
    const r = run();
    assert.equal(r.status, 1);
    assert.match(r.stderr, /a\.md:1: private term #1/);
    assert.ok(!r.stderr.toLowerCase().includes("zorblax"));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("--staged reads the staged version, not the working tree", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "leak-staged-"));
  const git = (...a) => execFileSync("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@example.invalid", ...a], { encoding: "utf8" });
  try {
    git("init", "-q");
    fs.writeFileSync(path.join(dir, "a.md"), "mail jane@corp-mail.io\n");
    git("add", "a.md");
    fs.writeFileSync(path.join(dir, "a.md"), "clean now\n"); // the working tree is clean, the index is not
    assert.equal(scanRepo({ root: dir, mode: "staged" }).hits.length, 1);
    git("add", "a.md");
    assert.equal(scanRepo({ root: dir, mode: "staged" }).hits.length, 0);
    assert.equal(scanRepo({ root: dir, mode: "git" }).hits.length, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("install-hooks: installs, is idempotent, leaves a foreign hook alone, uninstalls", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "leak-hooks-"));
  try {
    const hooks = path.join(dir, "hooks");
    assert.equal(setHook(hooks), "installed");
    assert.match(fs.readFileSync(path.join(hooks, "pre-commit"), "utf8"), /node "\$checker" --staged/);
    assert.equal(setHook(hooks), "already");
    assert.equal(setHook(hooks, { uninstall: true }), "removed");
    assert.equal(setHook(hooks, { uninstall: true }), "absent");
    fs.writeFileSync(path.join(hooks, "pre-commit"), "#!/bin/sh\necho mine\n");
    assert.equal(setHook(hooks), "foreign");
    assert.equal(setHook(hooks, { uninstall: true }), "foreign");
    assert.match(fs.readFileSync(path.join(hooks, "pre-commit"), "utf8"), /echo mine/);
    assert.equal(setHook(hooks, { force: true }), "installed");
    assert.match(fs.readFileSync(path.join(hooks, "pre-commit.bak"), "utf8"), /echo mine/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("install-hooks: the hook lets a commit through when the checker file is missing, and runs it when it is there", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "leak-hook-"));
  const git = (...a) => spawnSync("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", ...a], { encoding: "utf8" });
  try {
    assert.equal(git("init", "-q").status, 0);
    setHook(path.join(dir, ".git", "hooks"));
    fs.writeFileSync(path.join(dir, "a.md"), "mail jane@corp-mail.io\n");
    git("add", "a.md");
    let r = git("commit", "-qm", "no checker here");
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stderr, /leak check skipped/);
    fs.mkdirSync(path.join(dir, "scripts"));
    fs.copyFileSync(script, path.join(dir, "scripts", "check-leaks.mjs"));
    fs.writeFileSync(path.join(dir, "b.md"), "mail jane@corp-mail.io\n");
    git("add", "b.md");
    r = git("commit", "-qm", "with checker");
    assert.notEqual(r.status, 0, "the checker ran and refused the commit");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("install-hooks: a core.hooksPath from the global config is refused, one set for this repository is not", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "leak-hookspath-"));
  const saved = { g: process.env.GIT_CONFIG_GLOBAL, n: process.env.GIT_CONFIG_NOSYSTEM };
  try {
    const repo = path.join(dir, "repo");
    fs.mkdirSync(repo);
    execFileSync("git", ["-C", repo, "init", "-q"]);
    const globalCfg = path.join(dir, "global.cfg");
    fs.writeFileSync(globalCfg, "");
    process.env.GIT_CONFIG_GLOBAL = globalCfg;
    process.env.GIT_CONFIG_NOSYSTEM = "1";
    assert.equal(hooksPathIsShared(repo), false, "no hooksPath at all");
    execFileSync("git", ["config", "--file", globalCfg, "core.hooksPath", path.join(dir, "shared-hooks")]);
    assert.equal(hooksPathIsShared(repo), true, "global");
    execFileSync("git", ["-C", repo, "config", "core.hooksPath", path.join(dir, "mine")]);
    assert.equal(hooksPathIsShared(repo), false, "a repository setting wins");
    // the command line refuses and writes nothing
    execFileSync("git", ["-C", repo, "config", "--unset", "core.hooksPath"]);
    const r = spawnSync(process.execPath, [path.join(here, "..", "scripts", "install-hooks.mjs")], { cwd: repo, encoding: "utf8" });
    assert.equal(r.status, 1);
    assert.match(r.stderr, /global or system git config/);
    assert.ok(!fs.existsSync(path.join(dir, "shared-hooks", "pre-commit")));
  } finally {
    for (const [k, v] of [["GIT_CONFIG_GLOBAL", saved.g], ["GIT_CONFIG_NOSYSTEM", saved.n]]) v === undefined ? delete process.env[k] : (process.env[k] = v);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
