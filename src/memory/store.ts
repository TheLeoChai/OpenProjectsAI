import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { retrying } from "../fs-retry.js";
import { removeTreeNoFollow } from "../safe-remove.js";
import { redactChunked } from "./redact.js";
import { CAPS, SOURCES, type AddEntry, type Entry, type MemoryDoc, type Source, type Tier } from "./types.js";

export { CAPS };
export type { AddEntry, Entry, MemoryDoc, Tier };

/** Versions whose files are kept in `history/`. */
export const HISTORY_KEEP = 20;
const ID = /^[A-Za-z0-9_.-]{1,64}$/;
const LOCK_WAIT_MS = 10_000;
const LOCK_STALE_MS = 30_000;
const FILES: Record<Tier, string> = { high: "high.md", mid: "mid.md" };

export interface Update {
  add: AddEntry[];
  drop: string[];
  /** Move the compaction mark forward to this turn (a lower value changes nothing). Used by compaction. */
  compactedThrough?: number;
}

export type Result =
  | { ok: true; doc: MemoryDoc; changed: boolean; evicted: string[] }
  | { ok: false; error: "stale" | "cap" | "invalid" | "lock"; message: string; version?: number };

export interface Hooks {
  /** Called after the temp files are written and before the first rename: a test's place to die. */
  beforeCommit?: () => void;
}

const enc = (s: string) => Buffer.byteLength(s, "utf8");
const line = (e: Entry) => `- [${e.id}|${e.source}|${e.turn}] ${e.text}`;

/** Bytes the entries take in their file (one line each, newline included). */
export function tierBytes(entries: Entry[]): number {
  return entries.reduce((n, e) => n + enc(line(e)) + 1, 0);
}

function oneLine(s: string): string {
  // \s already covers U+2028 and U+2029; \x85 (NEL) is the one line break it misses.
  return s.replace(/[\s\x85]+/g, " ").trim();
}

function parseTier(text: string): { version: number; compactedThrough: number; entries: Entry[] } {
  const lines = text.replace(/^﻿/, "").split(/\r\n|\r|\n/);
  let version = 0;
  let compactedThrough = 0;
  let i = 0;
  if (lines[0]?.trim() === "---") {
    const close = lines.indexOf("---", 1);
    if (close > 0) {
      for (const l of lines.slice(1, close)) {
        const m = /^(version|compactedThrough):\s*(\d{1,12})\s*$/.exec(l);
        if (m?.[1] === "version") version = Number(m[2]);
        else if (m) compactedThrough = Number(m[2]);
      }
      i = close + 1;
    }
  }
  const entries: Entry[] = [];
  for (; i < lines.length; i++) {
    const raw = lines[i].trim();
    if (!raw) continue;
    const m = /^-\s+\[([A-Za-z0-9_.-]{1,64})\|(agent|rule|worker|user)\|(\d{1,9})\]\s+(.+)$/.exec(raw);
    if (m) {
      entries.push({ id: m[1], source: m[2] as Source, turn: Number(m[3]), text: oneLine(m[4]) });
      continue;
    }
    const bare = oneLine(raw.replace(/^-\s+/, ""));
    if (bare) entries.push({ id: `u-${crypto.createHash("sha256").update(bare).digest("hex").slice(0, 8)}`, source: "user", turn: 0, text: bare });
  }
  return { version, compactedThrough, entries };
}

function serializeTier(version: number, compactedThrough: number, entries: Entry[]): string {
  return `---\nversion: ${version}\ncompactedThrough: ${compactedThrough}\n---\n${entries.map((e) => `${line(e)}\n`).join("")}`;
}

function readFileOrEmpty(file: string): string {
  try {
    return fs.readFileSync(file, "utf8");
  } catch {
    return "";
  }
}

/** The memory in `dir`, as it is on disk. A missing or unreadable store is empty. Never throws, never writes. */
export function readDoc(dir: string): MemoryDoc {
  const high = parseTier(readFileOrEmpty(path.join(dir, FILES.high)));
  const mid = parseTier(readFileOrEmpty(path.join(dir, FILES.mid)));
  return {
    version: Math.max(high.version, mid.version),
    high: high.entries,
    mid: mid.entries,
    compactedThrough: Math.max(high.compactedThrough, mid.compactedThrough),
  };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function lockIsStale(lock: string): string | null {
  let held: string;
  try {
    held = fs.readFileSync(lock, "utf8");
  } catch {
    return null;
  }
  const [pidText, stamp] = held.split("\n");
  const pid = Number(pidText);
  let dead = false;
  if (Number.isInteger(pid) && pid > 0) {
    try {
      process.kill(pid, 0);
    } catch (e) {
      dead = (e as NodeJS.ErrnoException).code === "ESRCH";
    }
  }
  const age = Date.now() - Number(stamp);
  return dead || (Number.isFinite(age) && age > LOCK_STALE_MS) || (!stamp && fs.statSync(lock, { throwIfNoEntry: false })?.mtimeMs! < Date.now() - LOCK_STALE_MS) ? held : null;
}

async function withLock<T>(dir: string, fn: () => T | Promise<T>): Promise<T | "lock"> {
  fs.mkdirSync(dir, { recursive: true });
  const lock = path.join(dir, ".lock");
  const deadline = Date.now() + LOCK_WAIT_MS;
  for (;;) {
    try {
      const fd = fs.openSync(lock, "wx");
      fs.writeSync(fd, `${process.pid}\n${Date.now()}\n`);
      fs.closeSync(fd);
      break;
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (code !== "EEXIST" && code !== "EPERM" && code !== "EACCES") throw e;
      const stale = lockIsStale(lock);
      // Taken over only if it still reads as the one judged stale: a lock another writer has just made is left alone.
      if (stale !== null && readFileOrEmpty(lock) === stale) {
        fs.rmSync(lock, { force: true });
        continue;
      }
      if (Date.now() > deadline) return "lock";
      await sleep(5 + Math.random() * 20);
    }
  }
  try {
    return await fn();
  } finally {
    retrying(() => fs.rmSync(lock, { force: true }));
  }
}

function validate(e: AddEntry): string | null {
  if (!e || typeof e !== "object") return "an entry must be an object";
  if (typeof e.id !== "string" || !ID.test(e.id)) return `entry id ${JSON.stringify(e.id)} must be 1 to 64 characters of A-Z a-z 0-9 _ . -`;
  if (typeof e.text !== "string" || !oneLine(e.text)) return `entry ${e.id} has no text`;
  if (!(SOURCES as readonly string[]).includes(e.source)) return `entry ${e.id} has an unknown source ${JSON.stringify(e.source)}`;
  if (!Number.isInteger(e.turn) || e.turn < 0) return `entry ${e.id} needs a turn that is a whole number, 0 or more`;
  if (e.tier !== undefined && e.tier !== "high" && e.tier !== "mid") return `entry ${e.id} has an unknown tier ${JSON.stringify(e.tier)}`;
  return null;
}

function pruneHistory(dir: string): void {
  const hist = path.join(dir, "history");
  let names: string[];
  try {
    names = fs.readdirSync(hist);
  } catch {
    return;
  }
  const versions = [...new Set(names.map((n) => /^v(\d+)\./.exec(n)?.[1]).filter((v): v is string => v !== undefined))].sort();
  const drop = new Set(versions.slice(0, Math.max(0, versions.length - HISTORY_KEEP)));
  for (const n of names) if (drop.has(/^v(\d+)\./.exec(n)?.[1] ?? "")) fs.rmSync(path.join(hist, n), { force: true });
}

/**
 * Apply an update to the store in `dir`, under its lock. `expect` is the version the caller read: a store that has moved on
 * rejects the update ("stale") and the caller reads again. Text is redacted and made one line. An id that exists is replaced
 * (a retried update adds nothing twice); an unknown id in `drop` is ignored. Mid over its cap loses its oldest entries;
 * high over its cap rejects the whole update. Each write goes to temp files first, then renames, so a killed writer leaves
 * the previous files whole.
 */
export async function applyUpdate(dir: string, u: Update, expect: number, hooks: Hooks = {}): Promise<Result> {
  for (const e of u.add) {
    const bad = validate(e);
    if (bad) return { ok: false, error: "invalid", message: bad };
  }
  const added: AddEntry[] = u.add.map((e) => ({ ...e, text: oneLine(redactChunked(e.text)) }));
  const done = await withLock<Result>(dir, () => {
    for (const n of fs.readdirSync(dir)) if (n.endsWith(".tmp")) fs.rmSync(path.join(dir, n), { force: true });
    const doc = readDoc(dir);
    if (doc.version !== expect) {
      return { ok: false, error: "stale", message: `the store is at version ${doc.version}, not ${expect}; read it again`, version: doc.version };
    }
    const gone = new Set([...u.drop, ...added.map((e) => e.id)]);
    const tiers: Record<Tier, Entry[]> = { high: doc.high.filter((e) => !gone.has(e.id)), mid: doc.mid.filter((e) => !gone.has(e.id)) };
    for (const { tier, ...e } of added) tiers[tier ?? "mid"].push(e);
    for (const t of ["high", "mid"] as const) {
      const lone = tiers[t].find((e) => enc(line(e)) + 1 > CAPS[t]);
      if (lone && added.some((a) => a.id === lone.id)) return { ok: false, error: "cap", message: `entry ${lone.id} is ${enc(line(lone)) + 1} bytes, over the ${t} cap of ${CAPS[t]} bytes` };
    }
    if (tierBytes(tiers.high) > CAPS.high) {
      return { ok: false, error: "cap", message: `the high tier would be ${tierBytes(tiers.high)} bytes, over its cap of ${CAPS.high} bytes: drop or shorten a note first` };
    }
    const evicted: string[] = [];
    while (tierBytes(tiers.mid) > CAPS.mid) evicted.push(tiers.mid.shift()!.id);

    const same = (a: Entry[], b: Entry[]) => a.length === b.length && a.every((e, i) => line(e) === line(b[i]));
    const through = Math.max(doc.compactedThrough, Number.isInteger(u.compactedThrough) ? u.compactedThrough! : 0);
    if (same(tiers.high, doc.high) && same(tiers.mid, doc.mid) && through === doc.compactedThrough) return { ok: true, doc, changed: false, evicted: [] };

    const next: MemoryDoc = { version: doc.version + 1, high: tiers.high, mid: tiers.mid, compactedThrough: through };
    if (doc.version > 0) {
      const hist = path.join(dir, "history");
      fs.mkdirSync(hist, { recursive: true });
      const tag = `v${String(doc.version).padStart(6, "0")}`;
      for (const t of ["high", "mid"] as const) {
        const src = path.join(dir, FILES[t]);
        if (fs.existsSync(src)) fs.copyFileSync(src, path.join(hist, `${tag}.${FILES[t]}`));
      }
    }
    const tmp = (t: Tier) => path.join(dir, `${FILES[t]}.${process.pid}.tmp`);
    // mid first: high carries the version a reader trusts, and an update retried after a kill between the two renames is idempotent.
    for (const t of ["mid", "high"] as const) fs.writeFileSync(tmp(t), serializeTier(next.version, next.compactedThrough, next[t]));
    hooks.beforeCommit?.();
    for (const t of ["mid", "high"] as const) retrying(() => fs.renameSync(tmp(t), path.join(dir, FILES[t])));
    pruneHistory(dir);
    return { ok: true, doc: next, changed: true, evicted };
  });
  return done === "lock" ? { ok: false, error: "lock", message: `could not take the memory lock in ${dir} within ${LOCK_WAIT_MS / 1000} s` } : done;
}

/** Delete the memory directory of one project. Only a directory named `memory` is removed. Returns false when there was none. */
export async function forget(dir: string): Promise<boolean> {
  if (path.basename(path.resolve(dir)) !== "memory") throw new Error(`refusing to remove ${dir}: not a memory directory`);
  if (!fs.existsSync(dir)) return false;
  await removeTreeNoFollow(dir, path.dirname(path.resolve(dir)));
  return true;
}
