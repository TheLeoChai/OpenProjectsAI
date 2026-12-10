// Memory workers. A worker is `async ({ high, mid, turns, caps }) => { high, mid, ok }`: the current tiers and
// the new turn(s) in, the new tiers out. `ok:false` means the worker failed twice and the tiers are unchanged.
import { HIGH_CAP, MID_CAP, byteLength, normalize } from "./store.mjs";

export const WORKER_PROMPT = `You maintain the memory of a coding agent. You receive its current HIGH and MID memory and the latest turn(s). Return the updated memory.
HIGH: the project goal and the standing decisions, constraints and rules. At most {highCap} bytes.
MID: current state, what is done, what is next, open items, facts needed later. At most {midCap} bytes.
Keep every explicit decision, rule and "never" item. Drop what is finished or no longer true. Be terse. Plain text, one fact per line.
Answer with only one JSON object: {"high": "...", "mid": "..."}`;

export const workerInput = ({ high, mid, turns }) =>
  `CURRENT HIGH:\n${high}\n\nCURRENT MID:\n${mid}\n\nLATEST TURN(S):\n` +
  turns.map((t) => `user: ${t.prompt}\nassistant: ${t.reply}`).join("\n---\n");

/** Pull the first JSON object out of model text; null when there is none or it lacks string high and mid. */
export function parseWorkerOutput(text) {
  const m = String(text).match(/\{[\s\S]*\}/);
  if (!m) return null;
  try {
    const o = JSON.parse(m[0]);
    return typeof o.high === "string" && typeof o.mid === "string" ? { high: o.high, mid: o.mid } : null;
  } catch {
    return null;
  }
}

/**
 * Model-backed worker. `call({ role, step, prompt, injectedBytes })` runs one print-mode CLI call on the worker
 * model and resolves to `{ text }`; the caller owns logging. One retry on a failed call or unparseable output.
 */
export function makeCliWorker(call) {
  return async ({ high, mid, turns, caps = {}, role = "worker", step = null }) => {
    const prompt = WORKER_PROMPT.replace("{highCap}", caps.high ?? HIGH_CAP).replace("{midCap}", caps.mid ?? MID_CAP) +
      "\n\n" + workerInput({ high, mid, turns });
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const { text } = await call({ role, step, prompt, injectedBytes: byteLength(high) + byteLength(mid) });
        const out = parseWorkerOutput(text);
        if (out) return { ...out, ok: true };
      } catch {
        // fall through to the retry
      }
    }
    return { high, mid, ok: false };
  };
}

/** Rule-based control worker: appends "decision: ..." lines from prompt or reply to mid, no model. */
export async function ruleWorker({ high, mid, turns, caps = {} }) {
  const lines = mid ? mid.split("\n") : [];
  for (const t of turns) {
    for (const src of [t.prompt, t.reply]) {
      for (const m of String(src).matchAll(/^[ \t>*-]*decision:[ \t]*(.+)$/gim)) {
        const line = `decision: ${normalize(m[1])}`;
        if (!lines.includes(line)) lines.push(line);
      }
    }
  }
  // Over the cap, drop the oldest lines first.
  while (lines.length > 1 && byteLength(lines.join("\n")) > (caps.mid ?? MID_CAP)) lines.shift();
  return { high, mid: lines.join("\n"), ok: true };
}
