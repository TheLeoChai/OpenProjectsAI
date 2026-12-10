// LongMemEval (MIT licence, github.com/xiaowu0162/LongMemEval). The cleaned short-haystack file is about 277 MB, so
// it is not vendored: it is downloaded at run time into a cache folder and sampled from there. Only the sampling,
// the replay shape and the scripted scoring live in this repository.
import fs from "node:fs";
import path from "node:path";
import { rng } from "../../harness/util.mjs";

export const LME_URL = "https://huggingface.co/datasets/xiaowu0162/longmemeval-cleaned/resolve/main/longmemeval_s_cleaned.json";
export const LME_FILE = "longmemeval_s_cleaned.json";
export const LME_BYTES = 277383467; // size at the time the design was written; a different size aborts the download check
export const STRATA = ["single-session", "multi-session", "temporal", "knowledge-update", "abstention"];

export const stratum = (item) => {
  if (String(item.question_id).endsWith("_abs")) return "abstention";
  const t = String(item.question_type);
  if (t.startsWith("single-session")) return "single-session";
  if (t.startsWith("temporal")) return "temporal";
  return t === "knowledge-update" ? "knowledge-update" : "multi-session";
};

/** Download once; a present file of the expected size is reused. `fetchFn` is injectable for tests. */
export async function ensureLme(cacheDir, { fetchFn = fetch, expectedBytes = LME_BYTES } = {}) {
  const file = path.join(cacheDir, LME_FILE);
  if (fs.existsSync(file) && fs.statSync(file).size === expectedBytes) return file;
  fs.mkdirSync(cacheDir, { recursive: true });
  const res = await fetchFn(LME_URL);
  if (!res.ok) throw new Error(`LongMemEval download failed: HTTP ${res.status}`);
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.length !== expectedBytes) throw new Error(`LongMemEval size ${buf.length} differs from the expected ${expectedBytes}; refusing to use it`);
  fs.writeFileSync(file, buf);
  return file;
}

/** `perStratum` items per stratum, drawn with a seeded shuffle so every arm sees the same questions. */
export function stratifiedSubset(items, { perStratum = 12, seed = 1 } = {}) {
  const r = rng(`lme/${seed}`);
  const out = [];
  for (const s of STRATA) out.push(...r.shuffle(items.filter((i) => stratum(i) === s)).slice(0, perStratum));
  return out;
}

const norm = (s) => String(s).toLowerCase().replace(/[^a-z0-9 ]+/g, " ").replace(/\s+/g, " ").trim();
const ABSTAIN = /(do not|don't|did not|didn't|no) (know|have|record|mention|information)|not (mentioned|stated|provided|specified)|cannot (find|tell)|unknown/i;

/**
 * Scripted score. Short answers: normalised containment. Abstention: a refusal pattern (flagged heuristic).
 * Long answers and preference items need a judge: they return needsJudge and are reported apart.
 */
export function scoreLme(item, reply) {
  const answer = norm(item.answer);
  const kind = stratum(item);
  if (kind === "abstention") return { correct: ABSTAIN.test(reply), needsJudge: false, heuristic: true };
  if (String(item.question_type).includes("preference") || answer.split(" ").length > 8) return { correct: null, needsJudge: true, heuristic: false };
  return { correct: norm(reply).includes(answer), needsJudge: false, heuristic: false };
}

/** The sessions of one item as replayable chunks, oldest first: [{ date, text }]. */
export function lmeSessions(item) {
  return item.haystack_sessions.map((turns, i) => ({
    date: item.haystack_dates?.[i] ?? "",
    text: turns.map((t) => `${t.role}: ${t.content}`).join("\n"),
  }));
}
