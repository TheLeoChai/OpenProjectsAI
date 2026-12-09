#!/usr/bin/env node
/**
 * Fails when a tracked file carries something that should not be in a general-purpose repository:
 * an absolute user home path, an email address outside example domains, a Claude session id, an Azure
 * subscription id in a `/subscriptions/` path, or a token.
 *
 * Extra terms a particular maintainer wants kept out (names, hosts, internal ids) are not stored here. They are read
 * from the LEAK_TERMS environment variable (one term per line) and from the file named by LEAK_TERMS_FILE.
 * A term is a case-insensitive substring; a line starting with `re:` is a regular expression instead.
 * A hit on a private term prints only the file, the line and the term's number, never the term itself.
 *
 * Allowing a deliberate fake (a test fixture):
 *  - put `leak-check:allow` in a comment on the same line or on the line above, or
 *  - list the fake value in `.leak-allow` (a line `value: <text>` allows any hit containing that text), or
 *  - list a file of deliberate fake secrets in `.leak-allow` (`shapes-in: <path>`, a path or a prefix ending in `/`). Only the
 *    generic shapes are skipped there; private terms are still checked.
 *  - list a whole file in `.leak-allow` (`file: <path>`), for one whose content is the public record, such as the licence.
 *
 * Usage: node scripts/check-leaks.mjs [--staged] [--root <dir>] [--allow <file>]
 *   default: every file `git ls-files` lists in the current repository.
 *   --staged: the staged version of each staged file (the pre-commit hook).
 *   --root:   every file under <dir>, without git (used by the tests).
 * Exit code: 0 clean, 1 hits found, 2 bad usage or an unreadable terms file.
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const MARKER = "leak-check:allow";
const SKIP_DIRS = new Set([".git", "node_modules", "dist"]);
const SKIP_FILES = new Set(["package-lock.json", ".leak-allow"]);
const MAX_BYTES = 2_000_000;

// Names that stand for "some user" in an example path.
const PLACEHOLDER_USERS = new Set(
  ["x", "u", "me", "user", "users", "you", "name", "someone", "example", "test", "runner", "username", "alice", "bob", "public", "default", "all", "shared", "your-name", "yourname"],
);
// Email domains that are documentation, reserved or a platform's own placeholder addresses.
const OK_EMAIL = /(^|\.)(example\.(com|org|net)|example|invalid|test|localhost|users\.noreply\.github\.com)$|^(github\.com|anthropic\.com)$/i;

const isPlaceholderGuid = (g) => /^([0-9a-f])\1{7}-/i.test(g) || /^0{8}-/.test(g) || /-prod-|-dev-|-sub$/i.test(g);

/** A generic rule: `find(line)` returns the matched strings that are a leak. */
const RULES = [
  {
    id: "home-path",
    find(line) {
      const out = [];
      for (const m of line.matchAll(/(?:[A-Za-z]:[\\/]{1,2}Users[\\/]{1,2}|\/Users\/|\/home\/)([^\\/\s"'`)\]},;:*]+)/g)) {
        const name = m[1].replace(/~\d+$/, ""); // RUNNER~1, a Windows short name
        if (PLACEHOLDER_USERS.has(name.toLowerCase())) continue;
        if (/^[<%$({~[]/.test(name) || /[<>%$]/.test(name)) continue; // <user>, %USERNAME%, $USER, a regex class
        out.push(m[0]);
      }
      return out;
    },
  },
  {
    id: "email",
    find(line) {
      const out = [];
      for (const m of line.matchAll(/[A-Za-z0-9._%+-]+@([A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,})/g)) {
        if (!OK_EMAIL.test(m[1])) out.push(m[0]);
      }
      return out;
    },
  },
  {
    id: "claude-session-id",
    find: (line) => [...line.matchAll(/session_01[A-Za-z0-9]{20,}/g)].map((m) => m[0]),
  },
  {
    id: "azure-subscription",
    find(line) {
      const out = [];
      for (const m of line.matchAll(/\/subscriptions\/([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})/g)) {
        if (!isPlaceholderGuid(m[1])) out.push(m[0]);
      }
      return out;
    },
  },
  {
    id: "token",
    find(line) {
      const shapes = [
        /\bgh[pousr]_[A-Za-z0-9]{36,}\b/g,
        /\bgithub_pat_[A-Za-z0-9_]{50,}\b/g,
        /\bsk-ant-[A-Za-z0-9_-]{20,}/g,
        /\bsk-[A-Za-z0-9]{32,}\b/g,
        /\bAKIA[0-9A-Z]{16}\b/g,
        /\bxox[abprs]-[A-Za-z0-9-]{10,}/g,
        /\bAIza[0-9A-Za-z_-]{35}\b/g,
        /\bnpm_[A-Za-z0-9]{36}\b/g,
        /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{5,}/g,
        /-----BEGIN (?:RSA |EC |DSA |OPENSSH |PGP )?PRIVATE KEY(?: BLOCK)?-----/g,
      ];
      return shapes.flatMap((re) => [...line.matchAll(re)].map((m) => m[0]));
    },
  },
];

/** The private terms from LEAK_TERMS and LEAK_TERMS_FILE, as matchers numbered in the order given. */
export function loadTerms(env = process.env) {
  const raw = [];
  if (env.LEAK_TERMS) raw.push(...env.LEAK_TERMS.split(/\r?\n/));
  if (env.LEAK_TERMS_FILE) {
    let text;
    try {
      text = fs.readFileSync(env.LEAK_TERMS_FILE, "utf8");
    } catch (e) {
      throw new Error(`LEAK_TERMS_FILE is set but cannot be read (${e.code ?? "error"})`);
    }
    raw.push(...text.split(/\r?\n/));
  }
  const terms = [];
  for (const line of raw.map((l) => l.trim()).filter((l) => l && !l.startsWith("#"))) {
    if (line.startsWith("re:")) terms.push({ test: new RegExp(line.slice(3), "i") });
    else {
      const needle = line.toLowerCase();
      terms.push({ test: { test: (s) => s.toLowerCase().includes(needle) } });
    }
  }
  return terms;
}

/** Parses `.leak-allow`: `value:` and `file:` entries, `#` comments. */
export function parseAllow(text) {
  const values = [];
  const files = [];
  const shapeFiles = [];
  for (const line of String(text ?? "").split(/\r?\n/)) {
    const t = line.trim();
    if (!t || t.startsWith("#")) continue;
    const m = /^(value|file|shapes-in):\s*(.+)$/.exec(t);
    if (!m) continue;
    (m[1] === "value" ? values : m[1] === "file" ? files : shapeFiles).push(m[2].trim());
  }
  return { values, files, shapeFiles };
}

const pathMatches = (rel, list = []) => list.some((f) => (f.endsWith("/") ? rel.startsWith(f) : rel === f));

/**
 * The hits in one file's text: `{ file, line, rule }`. `rule` is a generic rule id, or `term` with `term` the term's number.
 * Never returns the matched text.
 */
export function scanText(rel, text, { terms = [], allow = { values: [], files: [], shapeFiles: [] } } = {}) {
  const posix = rel.replace(/\\/g, "/");
  if (pathMatches(posix, allow.files)) return [];
  const shapesOk = pathMatches(posix, allow.shapeFiles);
  const lines = text.split(/\r?\n/);
  const hits = [];
  lines.forEach((line, i) => {
    if (line.includes(MARKER) || (i > 0 && lines[i - 1].includes(MARKER))) return;
    for (const rule of shapesOk ? [] : RULES) {
      for (const found of rule.find(line)) {
        if (allow.values.some((v) => found.includes(v) || v.includes(found))) continue;
        hits.push({ file: posix, line: i + 1, rule: rule.id });
      }
    }
    terms.forEach((t, n) => {
      if (t.test.test(line) || t.test.test(posix)) hits.push({ file: posix, line: i + 1, rule: "term", term: n + 1 });
    });
  });
  return hits;
}

function listFiles(root, mode) {
  if (mode === "staged") {
    const out = execFileSync("git", ["-C", root, "diff", "--cached", "--name-only", "--diff-filter=ACMR", "-z"], { encoding: "utf8" });
    return out.split("\0").filter(Boolean);
  }
  if (mode === "git") {
    const out = execFileSync("git", ["-C", root, "ls-files", "-z"], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
    return out.split("\0").filter(Boolean);
  }
  const files = [];
  const walk = (dir) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      if (e.isDirectory()) {
        if (!SKIP_DIRS.has(e.name)) walk(path.join(dir, e.name));
      } else if (e.isFile()) files.push(path.relative(root, path.join(dir, e.name)));
    }
  };
  walk(root);
  return files;
}

function readContent(root, rel, mode) {
  let buf;
  if (mode === "staged") {
    buf = execFileSync("git", ["-C", root, "show", `:${rel}`], { maxBuffer: 64 * 1024 * 1024 });
  } else {
    buf = fs.readFileSync(path.join(root, rel));
  }
  if (buf.length > MAX_BYTES || buf.includes(0)) return null; // large or binary
  return buf.toString("utf8");
}

/** Scans a repository or folder; returns the hits. */
export function scanRepo({ root, mode = "git", terms = [], allowFile } = {}) {
  const allowPath = allowFile ?? path.join(root, ".leak-allow");
  const allow = parseAllow(fs.existsSync(allowPath) ? fs.readFileSync(allowPath, "utf8") : "");
  const hits = [];
  for (const rel of listFiles(root, mode)) {
    const base = path.basename(rel);
    if (SKIP_FILES.has(base) || rel.split(/[\\/]/).some((p) => SKIP_DIRS.has(p))) continue;
    let text;
    try {
      text = readContent(root, rel, mode);
    } catch {
      continue; // deleted in the working tree, or not readable
    }
    if (text === null) continue;
    hits.push(...scanText(rel, text, { terms, allow }));
  }
  return hits;
}

function main(argv) {
  let mode = "git";
  let root = process.cwd();
  let allowFile;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--staged") mode = "staged";
    else if (argv[i] === "--root" && argv[i + 1]) {
      root = path.resolve(argv[++i]);
      mode = "folder";
    } else if (argv[i] === "--allow" && argv[i + 1]) allowFile = path.resolve(argv[++i]);
    else {
      console.error("usage: node scripts/check-leaks.mjs [--staged] [--root <dir>] [--allow <file>]");
      return 2;
    }
  }
  let terms;
  try {
    terms = loadTerms();
  } catch (e) {
    console.error(`check-leaks: ${e.message}`);
    return 2;
  }
  const hits = scanRepo({ root, mode, terms, allowFile });
  for (const h of hits) {
    console.error(`${h.file}:${h.line}: ${h.rule === "term" ? `private term #${h.term}` : h.rule}`);
  }
  if (hits.length) {
    console.error(`check-leaks: ${hits.length} hit${hits.length === 1 ? "" : "s"}. Generalise the text, or mark a deliberate fake with "${MARKER}" or an entry in .leak-allow.`);
    return 1;
  }
  console.log(`check-leaks: clean (${terms.length} private term${terms.length === 1 ? "" : "s"} loaded)`);
  return 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
  process.exitCode = main(process.argv.slice(2));
}
