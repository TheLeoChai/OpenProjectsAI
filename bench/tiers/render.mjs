// Renderer: high, then mid, then as many of the most recent live turns as fit in `budget` bytes.
// Output depends only on the tier text and the turns: no timestamps, no session ids, no harness name,
// so it is the same bytes on every harness and on every render of an unchanged store.
import { byteLength, liveTurns, truncateBytes } from "./store.mjs";

export const DEFAULT_BUDGET = 16384;
const TURN_FIELD_CAP = 600;

function renderTurn(t) {
  return `[turn ${t.n}]\nuser: ${truncateBytes(t.prompt, TURN_FIELD_CAP)}\nassistant: ${truncateBytes(t.reply, TURN_FIELD_CAP)}`;
}

export function render(store, { budget = DEFAULT_BUDGET } = {}) {
  const head = `# Memory: high\n${store.high}\n\n# Memory: mid\n${store.mid}\n\n# Recent turns\n`;
  let left = budget - byteLength(head);
  const kept = [];
  // Newest first until the budget runs out, then restored to oldest first. Sorted by turn number.
  for (const t of liveTurns(store).sort((a, b) => b.n - a.n)) {
    const text = renderTurn(t);
    const cost = byteLength(text) + 2;
    if (cost > left) break;
    left -= cost;
    kept.unshift(text);
  }
  return head + kept.join("\n\n") + "\n";
}
