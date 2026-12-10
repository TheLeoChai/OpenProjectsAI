// Small shared helpers: seeded randomness, hashing, JSONL, scrubbing. No dependencies.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export const sha256 = (s) => crypto.createHash("sha256").update(s).digest("hex");

/** Deterministic 32-bit PRNG (mulberry32) from any string or number seed. */
export function rng(seed) {
  let a = typeof seed === "number" ? seed >>> 0 : parseInt(sha256(String(seed)).slice(0, 8), 16);
  const next = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  next.int = (n) => Math.floor(next() * n);
  next.pick = (arr) => arr[next.int(arr.length)];
  next.shuffle = (arr) => {
    const out = [...arr];
    for (let i = out.length - 1; i > 0; i--) {
      const j = next.int(i + 1);
      [out[i], out[j]] = [out[j], out[i]];
    }
    return out;
  };
  return next;
}

export function readJsonl(file) {
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
}

/** Append one row and flush it to disk, so a killed batch loses at most the run in flight. */
export function appendJsonl(file, row) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const fd = fs.openSync(file, "a");
  try {
    fs.writeSync(fd, JSON.stringify(row) + "\n");
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

// Output rows must carry no credentials, account ids, emails or absolute paths.
const SCRUBBERS = [
  [/[A-Za-z]:[\\/][^\s"'`)]*/g, "<path>"],
  [/(?:^|[\s"'(=])\/(?:home|Users|root|tmp|var|private)\/[^\s"'`)]*/g, " <path>"],
  [/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, "<email>"],
  [/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, "<id>"],
  [/\b(?:sk|ghp|gho|github_pat|xox[abp])[-_][A-Za-z0-9_-]{10,}/g, "<token>"],
  [/\b(?:Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/g, "<token>"],
];
export function scrubString(s) {
  return SCRUBBERS.reduce((acc, [re, to]) => acc.replace(re, to), String(s));
}
export function scrub(value) {
  if (typeof value === "string") return scrubString(value);
  if (Array.isArray(value)) return value.map(scrub);
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, scrub(v)]));
  return value;
}
