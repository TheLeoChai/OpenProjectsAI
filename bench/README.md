# Benchmark harness

Compares hub memory arms on coding and recall tasks. Everything here is plain ESM with no dependencies, and the
tests run with `npm test` (files `test/bench-*.test.mjs`).

## Layout

| Path | What it holds |
|---|---|
| `harness/cli.mjs` | Print-mode calls through `claude` and `codex`, parsed into one result shape. Subscription logins only; no API key. |
| `harness/arms.mjs` | Arms N (native only), M (file memory plus index), T (tiers), T+M. |
| `harness/tiers-adapter.mjs` | The boundary arms T and T+M use. Uses `bench/tiers/adapter.mjs` when it exists, else a rule-based stub that real runs refuse. |
| `harness/runner.mjs` | One run, one result row. Coding suites (A, C, D) and the recall suite (B). |
| `harness/batch.mjs` | Plan expansion, resumable batch loop, canary drift check. |
| `harness/frozen.mjs`, `frozen-config.json` | Arms, caps, pinned model ids, seed lists, repeats, canary, prompt and check hashes. `node bench/harness/frozen.mjs --check` fails when code and file disagree. |
| `harness/analyze.mjs` | Paired bootstrap, McNemar, Holm, Wilcoxon, per-task and cost-by-role tables, and the verdict table. |
| `suites/a` | Synthetic coding tasks: generator, hidden tests, scripted graders, known-good and known-bad solutions. |
| `suites/b` | Recall: a stratified subset of LongMemEval plus 20 synthetic project facts with exact answers. |
| `suites/c`, `suites/d` | Cross-harness handoff and multi-session resume, built on the suite A tasks. |

## Rules the harness enforces

- Hidden tests exist only as generator output. They are written into the workspace for the duration of grading and removed.
- A run whose reported model differs from the pinned one is discarded and the batch aborts; there is no fallback model.
- Usage limits stop the batch and the run is retried on the next start. Rows are appended one at a time.
- Rows carry no paths, emails, session ids or tokens (a scrubber runs on every row).
- `run` refuses to start without `--approved`. `smoke` runs exactly one suite A run on arm N.

## Suite B data and licence

LongMemEval is MIT licensed (code and the cleaned dataset). The short-haystack file is about 277 MB, so it is
downloaded at run time (`ensureLme`) into a cache folder and checked for size; it is not stored in this repository.
The synthetic facts are generated from seeds. Absolute LongMemEval scores are not reported alone, only arm deltas.

## Known limits of this version

- Suite A has three task templates (the pilot size), sharing one engine and differing in domain wording and seeded
  values. Eight are planned for the full run.
- Suite C and D use the same three tasks (the design asks for six).
- Native compaction in print mode is attempted with `/compact` on Claude only. Codex has no print-mode compaction,
  so a `compact` event restarts the session there and the row says so.
- Items that need a judge (LongMemEval preference items and long answers) are flagged and left out of success.
- The Compact-Bench violation probe and the hook-route ablation are later work.
