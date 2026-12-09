#!/usr/bin/env node
/**
 * Fails when a tracked file carries something that should not be in a general-purpose repository:
 * an absolute user home path or a path on another drive, an email address outside example domains, a Claude session
 * or environment id, an Azure subscription id in a `/subscriptions/` path, an Azure connection string key, or a token.
 * A bare UUID is only a warning.
 *
 * Extra terms a particular maintainer wants kept out (names, hosts, internal ids) are not stored here. They are read
 * from the LEAK_TERMS environment variable (one term per line), from the file named by LEAK_TERMS_FILE and, when that is
 * unset, from the file named by the git setting `leakcheck.termsfile` (which also works for a git client that does not
 * pass your shell's environment). A term is a case-insensitive substring; a line starting with `re:` is a regular
 * expression instead. A hit on a private term prints only the file, the line and the term's number, never the term.
 * An invalid regular expression reports its number only.
 *
 * Allowing a deliberate fake (a test fixture):
 *  - put `leak-check:allow` in a comment on the same line or on the line above, or
 *  - list the fake value in `.leak-allow` (a line `value: <text>` allows a hit that is exactly that text), or
 *  - list one file of deliberate fakes in `.leak-allow` (`file: <exact path>`, or `shapes-in:` as a synonym). Only the
 *    generic shapes are skipped there; private terms are always checked. A directory or a prefix is rejected.
 *  - list one line of one file (`line: <exact path>:<line number>`) whose text is the public record, such as the copyright
 *    holder in the licence. Everything on that line is skipped, private terms included, and nothing else in the file.
 * `.leak-allow` entries are read from the working tree; CI reads the file from the base branch (see ci.yml).
 *
 * Skipped at the repository root only: package-lock.json, .leak-allow, and the dist, node_modules and .git folders.
 * A file over 2 MB is not scanned and is reported as a warning; a binary file is skipped quietly.
 *
 * Usage: node scripts/check-leaks.mjs [--staged] [--root <dir>] [--allow <file>]
 *   default: every file `git ls-files` lists in the current repository.
 *   --staged: the staged version of each staged file (the pre-commit hook).
 *   --root:   every file under <dir>, without git (used by the tests).
 *   --allow:  read the allow list from this file instead of <root>/.leak-allow.
 * Exit code: 0 clean (warnings do not fail), 1 hits found, 2 bad usage, an unreadable terms file or a bad allow entry.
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
// `foo@bar.ts` is an npm-style or import reference, not an address.
const CODE_EXT = /\.(js|mjs|cjs|ts|mts|cts|tsx|jsx|json|ya?ml|css|html?|txt|lock|map)$/i;

const isPlaceholderGuid = (g) => /^([0-9a-f])\1{7}-/i.test(g) || /^0{8}-/.test(g) || /-prod-|-dev-|-sub$/i.test(g);
const GUID = "[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}";
const all = (line, re) => [...line.matchAll(re)].map((m) => m[0]);

/** A generic rule: `find(line)` returns the matched strings that are a leak. A `warn` rule never fails the check. */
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
    // A path on a drive other than C: names a particular machine's layout. C: is the Windows system drive and shows up in
    // documentation of the platform itself, and the home-path rule covers its user folders.
    id: "drive-path",
    find: (line) => all(line, /(?<![A-Za-z0-9])[D-Zd-z]:[\\/]{1,2}(?=[A-Za-z0-9_.$~-])/g),
  },
  {
    id: "email",
    find(line) {
      const out = [];
      for (const m of line.matchAll(/[A-Za-z0-9._%+-]+@([A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,})/g)) {
        if (!OK_EMAIL.test(m[1]) && !CODE_EXT.test(m[1])) out.push(m[0]);
      }
      return out;
    },
  },
  {
    // Fixtures use `session_01EXAMPLE...`; a real id never spells that.
    id: "claude-session-id",
    find: (line) => all(line, /session_01[A-Za-z0-9]{8,}/g).filter((s) => !/EXAMPLE/i.test(s)),
  },
  {
    id: "claude-environment-id",
    find: (line) => all(line, /\bcse_01[A-Za-z0-9]{8,}/g).filter((s) => !/EXAMPLE/i.test(s)),
  },
  {
    id: "azure-subscription",
    find(line) {
      const out = [];
      for (const m of line.matchAll(new RegExp(`/subscriptions/(${GUID})`, "gi"))) {
        if (!isPlaceholderGuid(m[1])) out.push(m[0]);
      }
      return out;
    },
  },
  {
    id: "azure-connection-string",
    find: (line) => all(line, /\b(?:AccountKey|SharedAccessKey)=[A-Za-z0-9+/]{20,}={0,2}/gi),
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
      return shapes.flatMap((re) => all(line, re));
    },
  },
  {
    id: "uuid",
    warn: true,
    find: (line) => all(line, new RegExp(`(?<!/subscriptions/)\\b${GUID}\\b`, "g")).filter((g) => !isPlaceholderGuid(g)),
  },
];

/** The private terms from LEAK_TERMS, LEAK_TERMS_FILE and the `termsFile` setting, as matchers numbered in the order given. */
export function loadTerms(env = process.env, { termsFile } = {}) {
  const raw = [];
  if (env.LEAK_TERMS) raw.push(...env.LEAK_TERMS.split(/\r?\n/));
  const file = env.LEAK_TERMS_FILE || termsFile;
  if (file) {
    let text;
    try {
      text = fs.readFileSync(file, "utf8");
    } catch (e) {
      throw new Error(`the private terms file is set but cannot be read (${e.code ?? "error"})`);
    }
    raw.push(...text.split(/\r?\n/));
  }
  const terms = [];
  for (const line of raw.map((l) => l.trim()).filter((l) => l && !l.startsWith("#"))) {
    if (line.startsWith("re:")) {
      try {
        terms.push({ test: new RegExp(line.slice(3), "i") });
      } catch {
        // The message names the number only: the pattern may itself be what must not be printed.
        throw new Error(`private term #${terms.length + 1} is not a valid regular expression`);
      }
    } else {
      const needle = line.toLowerCase();
      terms.push({ test: { test: (s) => s.toLowerCase().includes(needle) } });
    }
  }
  return terms;
}

/** The `leakcheck.termsfile` git setting of the repository at `cwd`, or undefined. Works for clients that pass no shell variables. */
export function termsFileFromGit(cwd = process.cwd()) {
  try {
    return execFileSync("git", ["-C", cwd, "config", "--get", "leakcheck.termsfile"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim() || undefined;
  } catch {
    return undefined;
  }
}

/** Parses `.leak-allow`: `value:` entries, and `file:` (or `shapes-in:`) entries that are exact paths. Bad lines are listed in `errors`. */
export function parseAllow(text) {
  const values = [];
  const files = [];
  const lines = [];
  const errors = [];
  String(text ?? "").split(/\r?\n/).forEach((line, i) => {
    const t = line.trim();
    if (!t || t.startsWith("#")) return;
    const m = /^(value|file|shapes-in|line):\s*(.+)$/.exec(t);
    if (!m) return;
    const v = m[2].trim();
    if (m[1] === "value") values.push(v);
    else if (m[1] === "line") {
      if (/^[^*?]+:\d+$/.test(v)) lines.push(v.replace(/\\/g, "/"));
      else errors.push(`.leak-allow line ${i + 1}: "line:" takes <exact file path>:<line number>`);
    }
    else if (/[\\/]$/.test(v) || /[*?]/.test(v)) errors.push(`.leak-allow line ${i + 1}: "${m[1]}:" takes one exact file path, not a directory or a pattern`);
    else files.push(v.replace(/\\/g, "/"));
  });
  return { values, files, lines, errors };
}

/**
 * The hits in one file's text: `{ file, line, rule, warn? }`. `rule` is a generic rule id, or `term` with `term` the term's number.
 * Never returns the matched text.
 */
export function scanText(rel, text, { terms = [], allow = { values: [], files: [], lines: [] } } = {}) {
  const posix = rel.replace(/\\/g, "/");
  const shapesOk = allow.files.includes(posix);
  const lines = text.split(/\r?\n/);
  const hits = [];
  lines.forEach((line, i) => {
    if (line.includes(MARKER) || (i > 0 && lines[i - 1].includes(MARKER))) return;
    if (allow.lines?.includes(`${posix}:${i + 1}`)) return;
    for (const rule of shapesOk ? [] : RULES) {
      for (const found of rule.find(line)) {
        if (allow.values.includes(found)) continue;
        hits.push({ file: posix, line: i + 1, rule: rule.id, ...(rule.warn ? { warn: true } : {}) });
      }
    }
    terms.forEach((t, n) => {
      if (t.test.test(line) || t.test.test(posix)) hits.push({ file: posix, line: i + 1, rule: "term", term: n + 1 });
    });
  });
  return hits;
}

/** Skipped by name, at the repository root only. */
function skippedAtRoot(rel) {
  const parts = rel.split(/[\\/]/);
  return (parts.length === 1 && SKIP_FILES.has(parts[0])) || (parts.length > 1 && SKIP_DIRS.has(parts[0]));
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
      const full = path.join(dir, e.name);
      if (e.isDirectory()) walk(full);
      else if (e.isFile()) files.push(path.relative(root, full));
    }
  };
  walk(root);
  return files;
}

/** The file's text; `{ large: true }` for one over the limit, `{ binary: true }` for one with a NUL byte. */
function readContent(root, rel, mode) {
  let buf;
  if (mode === "staged") {
    buf = execFileSync("git", ["-C", root, "show", `:${rel}`], { maxBuffer: 64 * 1024 * 1024 });
  } else {
    buf = fs.readFileSync(path.join(root, rel));
  }
  if (buf.includes(0)) return { binary: true };
  if (buf.length > MAX_BYTES) return { large: true };
  return { text: buf.toString("utf8") };
}

/** Scans a repository or folder; returns `{ hits, warnings }`. A bad allow entry throws. */
export function scanRepo({ root, mode = "git", terms = [], allowFile } = {}) {
  const allowPath = allowFile ?? path.join(root, ".leak-allow");
  const allow = parseAllow(fs.existsSync(allowPath) ? fs.readFileSync(allowPath, "utf8") : "");
  if (allow.errors.length) throw new Error(allow.errors.join("\n"));
  const hits = [];
  const warnings = [];
  for (const rel of listFiles(root, mode)) {
    if (skippedAtRoot(rel)) continue;
    let content;
    try {
      content = readContent(root, rel, mode);
    } catch {
      continue; // deleted in the working tree, or not readable
    }
    if (content.binary) continue;
    if (content.large) {
      warnings.push({ file: rel.replace(/\\/g, "/"), line: 0, rule: "not-scanned-over-2MB" });
      continue;
    }
    for (const h of scanText(rel, content.text, { terms, allow })) (h.warn ? warnings : hits).push(h);
  }
  return { hits, warnings };
}

const describe = (h) => `${h.file}${h.line ? `:${h.line}` : ""}: ${h.rule === "term" ? `private term #${h.term}` : h.rule}`;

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
  let result;
  try {
    terms = loadTerms(process.env, { termsFile: mode === "folder" ? undefined : termsFileFromGit(root) });
    result = scanRepo({ root, mode, terms, allowFile });
  } catch (e) {
    console.error(`check-leaks: ${e.message}`);
    return 2;
  }
  const { hits, warnings } = result;
  for (const w of warnings) console.error(`warning: ${describe(w)}`);
  for (const h of hits) console.error(describe(h));
  if (hits.length) {
    console.error(`check-leaks: ${hits.length} hit${hits.length === 1 ? "" : "s"}. Generalise the text, or mark a deliberate fake with "${MARKER}" or an entry in .leak-allow.`);
    return 1;
  }
  console.log(`check-leaks: clean (${terms.length} private term${terms.length === 1 ? "" : "s"} loaded, ${warnings.length} warning${warnings.length === 1 ? "" : "s"})`);
  return 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
  process.exitCode = main(process.argv.slice(2));
}
