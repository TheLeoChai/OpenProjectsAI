// The frozen config: arms, caps, pinned model ids, seed lists, repeats, canary and the hashes of every prompt and
// every hidden check. Committed as frozen-config.json; `node bench/harness/frozen.mjs --check` fails if the code
// and the file disagree, so a changed prompt or check cannot slip into a run unnoticed.
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { ARMS, START_CAP, MEMORY_NOTE, MEMORY_NOTE_ARMS, CAPTURE_NOTE, CAPTURE_NOTE_ARMS } from "./arms.mjs";
import { buildArgs, profileSettings } from "./cli.mjs";
import { HUB_CLAUDE_OPTIONS } from "./hub-driver.mjs";
import { sha256 } from "./util.mjs";
import { makeSpec, stepPrompt, hiddenTests } from "../suites/a/index.mjs";
import * as C from "../suites/c/index.mjs";
import * as D from "../suites/d/index.mjs";
import { TASKS } from "../suites/a/index.mjs";
import { SYNTHETIC_SEED_COUNT, SYNTHETIC_PROMPT_TEXT } from "../suites/b/index.mjs";
import { EVIDENCE, pairList, pairListHash, calibrationPlans, instanceHash } from "./evidence.mjs";

// Line endings differ between checkouts; the hash must not.
export const hashText = (s) => sha256(String(s).replace(/\r\n/g, "\n"));

/** How arm T-rule is wired, and where it differs from arms N and M. Recorded so every T-rule row can be read against N and M. */
export const T_RULE = {
  hub: "dist/index.js (production build), one hub per run over MCP stdio, claude provider",
  memory: { layer: "AGENT_HUB_MEMORY=1 (AGENT_HUB_ADVANCED=1 only to register agent_resume)", capture: "rule", worker: "none", compactTokens: 0 },
  isolation: "own hub state dir, config, sessions db and token file under the run folder; memory under <state dir>/projects/<id>/memory; the run folder must be outside any git repository",
  ports: { first: 9600, last: 9649, perRun: 2 },
  event: "restart",
  restartMode: "cold",
  captureNote: CAPTURE_NOTE,
  claudeOptions: HUB_CLAUDE_OPTIONS,
  differences: [
    "agents run through the hub's claude-agent-acp adapter (Agent SDK), not `claude -p`; the pinned model, the six tools, project-only settings, no MCP servers, no slash commands, CLAUDE.md excluded and auto-memory off are passed through AGENT_HUB_CLAUDE_OPTIONS",
    "hub permission_mode auto approves every tool call; the direct calls use --permission-mode acceptEdits with the same --allowedTools list",
    "the hub's adapter names the pinned claude-sonnet-5-5 by its alias `sonnet` (Sonnet 5.5; its `default` is Opus); the model checked against the pin is read from the session's own transcript, every assistant message of the session",
    "no --max-budget-usd cap, and no reported cost: cost is priced from the token counts at list price (cost_basis priced)",
    "the forced restart is cold, like N and M: the agent is stopped and a new agent (new session, no history) is created; the memory arrives through the hub's create delivery. `--t-restart resume` (agent_resume, history kept) exists only as an option",
    "the event is a cold restart for both seeds; Stage 0 N and M runs of seed 2 used a native /compact. A hub compaction (AGENT_HUB_MEMORY_COMPACT_TOKENS at the context size of the event step) was not used: the cap is fixed per hub, and the context size after a step varies more between identical runs (15150 vs 17023 tokens after step 6 of stock seed 1) than it grows per step (about 1000), so it cannot be made to fire at the same step reliably",
    "arm T-rule gets the capture line (armPrompts.captureNote, 'Decision:' on its own line) at the end of each step prompt where arm M gets its memory line; arm N gets neither",
    "tool names, commands and files come from the hub's tool-call titles and kinds (best effort)",
  ],
};

export const SEEDS = [1, 2, 3, 4, 5];
export const JITTER_SEEDS = [0, 1, 2, 3, 4];

export function buildFrozen() {
  const prompts = {}, checks = {};
  for (const task of TASKS) {
    for (const [suite, opts] of [["A", {}], ["C", C.specOpts()], ["D", D.specOpts()]]) {
      for (const seed of SEEDS) {
        const spec = makeSpec(task, seed, opts);
        const key = `${suite}/${task}/${seed}`;
        prompts[key] = hashText(Array.from({ length: spec.nSteps }, (_, i) => stepPrompt(spec, i + 1)).join("\n---\n"));
        checks[key] = hashText(JSON.stringify(hiddenTests(spec)));
      }
    }
  }
  return {
    schema: 1,
    arms: ARMS,
    harnesses: {
      claude: { model: "claude-sonnet-5-5", workerModel: "claude-haiku-5-5", cli: "2.1.341 (Claude Code)" },
      codex: { disabled: true, note: "disabled and untested in this release; the adapter is kept but invoke() refuses it", model: "gpt-6.1-terra", workerModel: "gpt-6.1-terra", cli: "codex-cli 0.165.0" },
    },
    activeHarnesses: ["claude"],
    // Appended to every step prompt of the listed arms (never N), so memory arms are compared on equal footing.
    // T-rule gets captureNote at the same place instead: its rule capture reads only reply lines starting `Decision:` or `Rule:`.
    armPrompts: { memoryNote: MEMORY_NOTE, arms: MEMORY_NOTE_ARMS, captureNote: CAPTURE_NOTE, captureNoteArms: CAPTURE_NOTE_ARMS },
    // The clean profile every Claude call runs in (see profileSettings in cli.mjs).
    profile: { args: buildArgs({ harness: "claude", model: "claude-sonnet-5-5" }), settingsNoMemory: profileSettings(null), settingsMemory: profileSettings("<run memory folder>") },
    caps: { tierHighBytes: 2048, tierMidBytes: 8192, startInjectBytes: START_CAP, midRunInjectBytes: 10240, perCallBudgetUsd: 3, callTimeoutMs: 1_200_000, driftCanaryPoints: 15, maxConcurrency: 2 },
    stage0: { suite: "A", harness: "claude", arms: ["N", "M"], tasks: 3, seeds: 2, repeats: 1, concurrency: 2 },
    // Stage 1: arm T-rule on the same 3 tasks x 2 seeds, through a real hub. N and M rows are reused from Stage 0.
    stage1: { suite: "A", harness: "claude", arms: ["T-rule"], tasks: 3, seeds: 2, repeats: 1, event: "restart", concurrency: 2, reuseArms: ["N", "M"] },
    tRule: T_RULE,
    // The evidence study (suite E, bench/reports/evidence-plan.md): design constants, the model it ran on, and the hash of every instance.
    evidence: { ...EVIDENCE, pairListHash: pairListHash(), instanceHashes: Object.fromEntries([...pairList(), ...calibrationPlans()].map((p) => [`E/${p.task}/${p.seed}`, instanceHash(p.task, p.seed)])) },
    seeds: { content: SEEDS, trigger: JITTER_SEEDS },
    repeats: { A: 2, B: 1, C: 1, D: 2, bAnswers: 3 },
    pilot: { A: { tasks: 3, seeds: 2, repeats: 1 }, B: { questions: 20 }, C: { tasks: 2, seeds: 1 }, D: { tasks: 2, seeds: 1 } },
    canary: { suite: "A", task: TASKS[0], arm: "N", seeds: SEEDS, repeats: 1 },
    prices: { // USD per million tokens; used only where a CLI reports no cost. Codex figures are an assumption until measured.
      claude: { input: 3, cacheRead: 0.3, cacheWrite: 3.75, output: 15, basis: "list" },
      codex: { input: 3, cacheRead: 0.3, cacheWrite: 3.75, output: 15, basis: "assumed" },
    },
    hashes: {
      syntheticFactsPrompt: hashText(SYNTHETIC_PROMPT_TEXT),
      syntheticSeeds: SYNTHETIC_SEED_COUNT,
      stepPrompts: prompts,
      hiddenChecks: checks,
    },
  };
}

export const FROZEN_FILE = fileURLToPath(new URL("./frozen-config.json", import.meta.url));
export const loadFrozen = () => JSON.parse(fs.readFileSync(FROZEN_FILE, "utf8"));
export const configHash = (cfg) => hashText(JSON.stringify(cfg)).slice(0, 16);

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const text = JSON.stringify(buildFrozen(), null, 2) + "\n";
  if (process.argv.includes("--write")) { fs.writeFileSync(FROZEN_FILE, text); console.log("wrote frozen-config.json"); }
  else if (process.argv.includes("--check")) {
    const same = fs.existsSync(FROZEN_FILE) && hashText(fs.readFileSync(FROZEN_FILE, "utf8")) === hashText(text);
    console.log(same ? "frozen config matches" : "frozen config DIFFERS from the code");
    process.exit(same ? 0 : 1);
  } else console.log(text);
}
