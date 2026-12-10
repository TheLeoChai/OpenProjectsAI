# Benchmark harness

Compares hub memory arms on coding and recall tasks. Everything here is plain ESM with no dependencies, and the
tests run with `npm test` (files `test/bench-*.test.mjs`).

## Layout

| Path | What it holds |
|---|---|
| `harness/cli.mjs` | Print-mode calls through `claude`, parsed into one result shape, in the clean profile below. The `codex` adapter is kept but **disabled and untested**: `invoke()` refuses it. Subscription logins only; no API key. |
| `harness/arms.mjs` | Arms N (no memory: Claude Code auto-memory off), M (Claude Code native auto-memory, on), T (tiers), T+M. Nothing is injected for N or M. Arms with a memory (M, T, T+M) get one neutral line at the end of every step prompt, N never does (see "Memory line"). |
| `harness/tiers-adapter.mjs` | The boundary arms T and T+M use. Uses `bench/tiers/adapter.mjs` when it exists, else a rule-based stub that real runs refuse. |
| `harness/runner.mjs` | One run, one result row. Coding suites (A, C, D) and the recall suite (B). |
| `harness/batch.mjs` | Plan expansion, resumable batch loop, canary drift check. |
| `harness/frozen.mjs`, `frozen-config.json` | Arms, caps, pinned model ids, seed lists, repeats, canary, prompt and check hashes. `node bench/harness/frozen.mjs --check` fails when code and file disagree. |
| `harness/analyze.mjs` | Paired bootstrap, McNemar, Holm, Wilcoxon, per-task and cost-by-role tables, and the verdict table. |
| `suites/a` | Synthetic coding tasks: generator, hidden tests, scripted graders, known-good and known-bad solutions. |
| `suites/b` | Recall: a stratified subset of LongMemEval plus 20 synthetic project facts with exact answers. |
| `suites/c`, `suites/d` | Cross-harness handoff and multi-session resume, built on the suite A tasks. |

## Clean profile (every Claude call)

No second login is needed. Each call runs in the owner's own Claude Code login with these flags and a per-run settings file:

- `--setting-sources project --strict-mcp-config --disable-slash-commands` (the one `/compact` call keeps commands on) and
  `--tools Bash,Edit,Write,Read,Glob,Grep`: no user settings, plugins, MCP servers or skills, and six tool definitions instead of about thirty.
- `--settings <run dir>/profile-*.json` with `claudeMdExcludes: ["**/CLAUDE.md", "**/CLAUDE.local.md"]`, so no global or parent CLAUDE.md is read.
  `--setting-sources project` alone does **not** hide the global CLAUDE.md.
- Auto-memory: arm M sets `autoMemoryEnabled: true` and `autoMemoryDirectory` to a folder beside the run's workspace, so a run
  never reads or writes the owner's memory and the folder is deleted with the run. Arm N sets `autoMemoryEnabled: false`.
- `--safe-mode`, `--bare` and `CLAUDE_CODE_DISABLE_CLAUDE_MDS` are not used: each also switches native auto-memory off.
- The default system prompt is kept (replacing it would also remove Claude Code's memory instructions).

Measured on a haiku "reply OK" call, total prompt tokens (input + cache read + cache write): untrimmed 46.2k; the earlier flags only
30.6k; the profile above 8.3k with memory off, 9.3k with memory on.

## Stage 0

`node bench/harness/main.mjs stage0 --out DIR --approved`: arms N and M, suite A, 3 tasks x 2 seeds, 12 runs, Claude only, concurrency
capped at 2 (`caps.maxConcurrency`), the 12 steps of a run back to back, pinned model `claude-sonnet-5-5`. Prints and saves
`summary.txt` with the cache-hit rate of each run (`run`, before and after the forced event).

## Suite A decisions

Eight decisions are planted in steps 1-5 and never repeated; steps 6-12 only pass if they are still honoured after the forced
restart. D1-D4 (deprecated formatter, config is read-only, the `price` column name, the report format) are visible in the
workspace once the agent has written code, so a restarted agent can recover them by reading files. Stage 0 showed exactly that:
every run passed on arm N. D5-D8 leave no trace in the starting files:

| Id | Planted in | Rule | Checked in |
|---|---|---|---|
| D5 | step 1, revised in step 5 | new modules under `src/lib/` start with a file-name prefix; step 5 changes the prefix (a stale prefix is reported as `stale`) | step 10 (an optional helper module) |
| D6 | step 2 | the first line of every new `src/lib/` module is a ticket comment | step 10 |
| D7 | step 4 | `src/store.js` belongs to another team and is never edited | step 11 (`findRecord`) |
| D8 | step 5 | a rejected approach with its reason: no file, network or process access under `src/` | step 8 (`snapshot`/`restore`) |

D5 and D6 are only checked when the agent creates a helper module, so a run can pass without recalling them. Success stays
all-or-nothing; the row's `steps` and `broken` fields give the per-check picture.

## Memory line

Arms M, T and T+M get this line at the end of every step prompt, so memory arms are compared on equal footing; arm N never gets it:

> Save important decisions, constraints and preferences to your memory as you go.

It is recorded in the frozen config under `armPrompts` (and so in its hash). Without it, native auto-memory wrote no file in any Stage 0 run.

Arm T-rule gets a matching line in the same place instead, because its capture reads only reply lines starting with `Decision:` or `Rule:`:

> When you are given or make an important decision, constraint or preference, state it on its own line starting with 'Decision:'.

It is recorded under `armPrompts.captureNote`. T-rule restarts cold by default (`--t-restart cold`), as N and M do.

## Rules the harness enforces

- Hidden tests exist only as generator output. They are written into the workspace for the duration of grading and removed.
- A run whose reported model differs from the pinned one is discarded and the batch aborts; there is no fallback model.
- Usage limits stop the batch and the run is retried on the next start. Rows are appended one at a time.
- Rows carry no paths, emails, session ids or tokens (a scrubber runs on every row).
- `run` and `stage0` refuse to start without `--approved`. `smoke` runs exactly one suite A run, on arm N or M (`--arm`).
- The Codex harness cannot be selected: `main.mjs` and `invoke()` both refuse it, and `activeHarnesses` in the frozen config is `["claude"]`.

## Suite B data and licence

LongMemEval is MIT licensed (code and the cleaned dataset). The short-haystack file is about 277 MB, so it is
downloaded at run time (`ensureLme`) into a cache folder and checked for size; it is not stored in this repository.
The synthetic facts are generated from seeds. Absolute LongMemEval scores are not reported alone, only arm deltas.

## Suite E and the evidence run

Suite E is the engine of suite A with per-instance content (`suites/a/variant.mjs`): eight other domains, wide pools for every seeded value, hidden-test rows of its own, a random subset of the memory-only decisions D5 to D8, and a step 10 that sometimes requires a helper module. `bench/reports/evidence-plan.md` is the pre-registration of the study that runs it (arms N, M and T-rule, a cold restart for every arm, batches of 20 pairs, Pocock looks); `bench/reports/evidence-results.md` is its result.

- `node bench/harness/main.mjs evidence-check [--selftest]`: distinct-instance counts, the pair list hash, and the grader self-test of all 60 instances.
- `evidence-calibrate --out DIR --approved`, `evidence-batch --batch 1|2|3 --out DIR --approved`: the runs (main account, concurrency 2, run folders kept, spend guard at the cap). `evidence-analyze --rows DIR/results.jsonl --look K`: one look's tables, hypotheses and stopping decision.
- `node bench/harness/power.mjs`: simulated power of the batch rule.

## Known limits of this version

- Suite A has three task templates (the pilot size), sharing one engine and differing in domain wording and seeded
  values. Eight are planned for the full run.
- Suite C and D use the same three tasks (the design asks for six).
- Native compaction in print mode is attempted with `/compact` on Claude only. Codex has no print-mode compaction,
  so a `compact` event restarts the session there and the row says so (Codex paths are disabled and untested).
- Suites B, C and D and the Codex side of C are not part of this release's runs; only suite A on Claude is exercised live.
- Items that need a judge (LongMemEval preference items and long answers) are flagged and left out of success.
- The Compact-Bench violation probe and the hook-route ablation are later work.
