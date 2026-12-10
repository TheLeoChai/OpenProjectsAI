// One JSON file per agent: the three memory tiers. high and mid are text with byte caps; the low tier is
// the raw `turns` list, of which only those after `compacted_through` are live.
import fs from "node:fs";
import path from "node:path";

export const HIGH_CAP = 2048;
export const MID_CAP = 8192;

const enc = new TextEncoder();
export const byteLength = (s) => enc.encode(s).length;

/** Normalise line endings and trailing space so equal content is equal bytes. */
export const normalize = (s) => String(s ?? "").replace(/\r\n?/g, "\n").replace(/[ \t]+$/gm, "").trim();

/** Cut text to at most `cap` bytes without splitting a character; keeps the head. */
export function truncateBytes(text, cap) {
  if (byteLength(text) <= cap) return text;
  let out = "";
  let used = 0;
  for (const ch of text) {
    const n = byteLength(ch);
    if (used + n > cap) break;
    out += ch;
    used += n;
  }
  return out.trimEnd();
}

export function emptyStore(agent, harness) {
  return { version: 1, agent, harness, high: "", mid: "", turns: [], compacted_through: 0, session: null };
}

/** Enforce the tier caps. Applied to every store write, so no saved store exceeds them. */
export function enforceCaps(store, caps = {}) {
  store.high = truncateBytes(normalize(store.high), caps.high ?? HIGH_CAP);
  store.mid = truncateBytes(normalize(store.mid), caps.mid ?? MID_CAP);
  return store;
}

export function loadStore(file, agent, harness) {
  if (!fs.existsSync(file)) return emptyStore(agent, harness);
  return JSON.parse(fs.readFileSync(file, "utf8"));
}

export function saveStore(file, store, caps) {
  enforceCaps(store, caps);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  // Write then rename, so a kill mid-write leaves the previous store intact for resume.
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(store, null, 2));
  fs.renameSync(tmp, file);
  return store;
}

/** Live turns: those after the compaction marker. Turn numbers start at 1. */
export const liveTurns = (store) => store.turns.filter((t) => t.n > store.compacted_through);
export const lowTokens = (store) => liveTurns(store).reduce((s, t) => s + t.tokens, 0);
