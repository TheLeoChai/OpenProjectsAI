// scripts/check-leaks.mjs and scripts/install-hooks.mjs. Every fake secret is built at run time, so this file
// holds no leak-shaped literal and needs no allowlist entry.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { loadTerms, parseAllow, scanRepo, scanText } from "../scripts/check-leaks.mjs";
import { setHook } from "../scripts/install-hooks.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const script = path.join(here, "..", "scripts", "check-leaks.mjs");
const B = "\\";
const rules = (text, opts) => scanText("a.md", text, opts).map((h) => h.rule);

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
  for (const ok of ["a@example.com", "a@example.org", "t@example.invalid", "x@foo.test", "git@github.com:o/r", "12345+someone@users.noreply.github.com", "noreply@anthropic.com", "pkg@1.2.3", "@types/node"]) {
    assert.deepEqual(rules(ok), [], ok);
  }
});

test("a Claude session id is a hit, a short placeholder is not", () => {
  assert.deepEqual(rules("id session_01" + "A".repeat(22)), ["claude-session-id"]);
  assert.deepEqual(rules("id session_01ABC and session_01X"), []);
});

test("an Azure subscription id in a /subscriptions/ path is a hit, a placeholder is not", () => {
  const guid = ["3a9c1e52", "7b4d", "4f60", "9d21", "c8e5a0b7f314"].join("-");
  assert.deepEqual(rules(`/subscriptions/${guid}/resourceGroups/x`), ["azure-subscription"]);
  assert.deepEqual(rules(`the id ${guid} alone`), []);
  assert.deepEqual(rules("/subscriptions/00000000-0000-0000-0000-000000000000/x"), []);
  assert.deepEqual(rules("/subscriptions/11111111-2222-3333-4444-555555555555/x"), []);
  assert.deepEqual(rules("/subscriptions/x/resourcegroups"), []);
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

test(".leak-allow: a value, a shapes-in file and a whole file", () => {
  const fake = "gh" + "p_" + "a1B2".repeat(9);
  const allow = parseAllow(["# comment", `value: ${fake}`, "shapes-in: fixtures/", "file: LICENSE", "junk line"].join("\n"));
  assert.deepEqual(scanText("a.md", fake, { allow }), []);
  assert.deepEqual(scanText("fixtures/x.mjs", `other ${"gh" + "s_" + "Q9".repeat(18)}`, { allow }), []);
  assert.equal(scanText("docs/y.md", `other ${"gh" + "s_" + "Q9".repeat(18)}`, { allow }).length, 1);
  assert.deepEqual(scanText("LICENSE", "jane@corp-mail.io", { allow }), []);
  // a shapes-in file still gets the private-term check
  const terms = loadTerms({ LEAK_TERMS: "secretword" });
  assert.equal(scanText("fixtures/x.mjs", "a secretword here", { allow, terms }).length, 1);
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

test("--staged reads the staged version, not the working tree", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "leak-staged-"));
  const git = (...a) => execFileSync("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@example.invalid", ...a], { encoding: "utf8" });
  try {
    git("init", "-q");
    fs.writeFileSync(path.join(dir, "a.md"), "mail jane@corp-mail.io\n");
    git("add", "a.md");
    fs.writeFileSync(path.join(dir, "a.md"), "clean now\n"); // the working tree is clean, the index is not
    assert.equal(scanRepo({ root: dir, mode: "staged" }).length, 1);
    git("add", "a.md");
    assert.equal(scanRepo({ root: dir, mode: "staged" }).length, 0);
    assert.equal(scanRepo({ root: dir, mode: "git" }).length, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("install-hooks: installs, is idempotent, leaves a foreign hook alone, uninstalls", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "leak-hooks-"));
  try {
    const hooks = path.join(dir, "hooks");
    assert.equal(setHook(hooks), "installed");
    assert.match(fs.readFileSync(path.join(hooks, "pre-commit"), "utf8"), /check-leaks\.mjs" --staged/);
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
