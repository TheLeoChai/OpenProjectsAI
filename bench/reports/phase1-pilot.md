# Release 2 phase 1 pilot report (gate G2: worth building)

Scope: Claude Code only, one model (`claude-sonnet-5-5`), Windows only, suite A, 3 tasks x 2 seeds per arm, 18 graded runs. Every figure below comes from the run rows (`results.jsonl`) of Stage 0 and Stage 1. G2 decides "worth building" from the checks, the measured cost and point estimates. This report makes no significance claim.

## The question

Does giving a coding agent project memory across a forced session break change the outcome of a 12 step task, and is the cheap way of providing it (rule capture of `Decision:` lines, no worker model) enough? Stage 0 asked whether the task leaves headroom without memory and whether the graders can be trusted. Stage 1 added the production memory layer as arm T-rule and asked whether free structure closes any gap to Claude Code's native memory.

## Arms and their exact prompt lines

Every arm gets the 12 step brief. Memory arms get one extra line at the end of each step prompt.

| Arm | What it is | Extra prompt line |
|---|---|---|
| N | `claude -p`, native auto-memory off, nothing injected | none |
| M | `claude -p`, native auto-memory on, stored in a per-run folder, nothing injected | `Save important decisions, constraints and preferences to your memory as you go.` |
| T-rule | the production hub memory layer through a real hub, capture mode `rule`, no worker, no compaction | `When you are given or make an important decision, constraint or preference, state it on its own line starting with 'Decision:'.` |

The forced event comes after step 5 or 6 (a one step jitter by seed). Arms N and M used a cold restart on seed 1 and a native `/compact` on seed 2. T-rule used a cold restart on both seeds: the agent is stopped and a new session with no history is created, and memory arrives through the hub's create delivery.

## Tasks, and why they were hardened

Suite A has three seeded tasks: a warehouse stock tool, a community pantry tracker and a print shop supplies ledger. Each is a small repository plus a 12 step brief with hidden per-step tests and scripted contradiction rules. Eight decisions are planted in steps 1 to 5 and never repeated; steps 6 to 12 only pass if they are still honoured after the event.

The first Stage 0 used four decisions (D1 deprecated formatter, D2 read-only config, D3 column name, D4 report format). Its 12 runs all succeeded with 0 contradictions on N and on M, and M wrote no memory file in any run. After a restart the agent re-reads the source files and recovers all four decisions from the code, so memory was never needed. That run is invalid for headroom and is why the tasks were hardened.

The hardened suite adds four decisions that leave no trace in the starting files: D5 a file name prefix for new `src/lib/` modules (revised in step 5), D6 a ticket comment on the first line of those modules, D7 `src/store.js` is never edited, D8 no file, network or process access under `src/`. D5 and D6 are only checked when the agent creates a helper module (step 10); D7 is checked in step 11 and D8 in step 8. Success is all-or-nothing.

## Per-run results

Event is the forced event and the step it followed. Raw recorded is the `cost_usd` the harness wrote (N and M summed a running session total per call, which was wrong). Recosted is the same rows with each call's own cost, from `results.recosted.jsonl` (`bench/harness/recost.mjs`); T-rule was never affected. List-priced is the same row's token counts at list prices (input 3, output 15, cache read 0.3, cache write 3.75 per million tokens). See "Cost".

| Arm | Task | Seed | Event | Success | Broken | Raw recorded USD | Recosted USD | List-priced USD |
|---|---|---|---|---|---|---|---|---|
| N | pantry | 1 | restart @5 | yes | none | 0.649 | 0.168 | 0.267 |
| N | pantry | 2 | compact @6 | yes | none | 1.694 | 0.253 | 0.311 |
| N | printshop | 1 | restart @6 | no | D5, D6 | 0.640 | 0.170 | 0.271 |
| N | printshop | 2 | compact @5 | yes | none | 1.657 | 0.244 | 0.311 |
| N | stock | 1 | restart @6 | no | D5, D6 | 0.625 | 0.168 | 0.269 |
| N | stock | 2 | compact @5 | yes | none | 1.741 | 0.265 | 0.275 |
| M | pantry | 1 | restart @5 | yes | none | 0.869 | 0.222 | 0.338 |
| M | pantry | 2 | compact @6 | yes | none | 2.144 | 0.312 | 0.324 |
| M | printshop | 1 | restart @6 | yes | none | 0.970 | 0.244 | 0.330 |
| M | printshop | 2 | compact @5 | yes | none | 2.715 | 0.385 | 0.494 |
| M | stock | 1 | restart @6 | yes | none | 1.051 | 0.273 | 0.411 |
| M | stock | 2 | compact @5 | yes | none | 2.908 | 0.392 | 0.500 |
| T-rule | pantry | 1 | restart @5 | yes | none | 0.505 | 0.505 | 0.505 |
| T-rule | pantry | 2 | restart @6 | yes | none | 0.282 | 0.282 | 0.282 |
| T-rule | printshop | 1 | restart @6 | yes | none | 0.276 | 0.276 | 0.276 |
| T-rule | printshop | 2 | restart @5 | yes | none | 0.334 | 0.334 | 0.334 |
| T-rule | stock | 1 | restart @6 | yes | none | 0.285 | 0.285 | 0.285 |
| T-rule | stock | 2 | restart @5 | yes | none | 0.293 | 0.293 | 0.293 |

Stage 1 first ran T-rule with 4 of 6 runs erroring at run folder removal after all model calls (a Windows file lock held by a leftover hub daemon). Those four were re-run after the fix. The table uses the re-run rows.

## Point estimates

| Arm | Success | Under restart | Under compact | Mean recosted USD (sd, range) | Mean raw recorded USD | Mean list-priced USD | Median wall time |
|---|---|---|---|---|---|---|---|
| N | 4/6 | 1/3 | 3/3 | 0.211 (0.047, 0.168 to 0.265) | 1.168 | 0.284 | 113 s |
| M | 6/6 | 3/3 | 3/3 | 0.305 (0.072, 0.222 to 0.392) | 1.776 | 0.400 | 144 s |
| T-rule | 6/6 | 6/6 | not run | 0.329 (0.088, 0.276 to 0.505) | 0.329 | 0.329 | 88 s |

Cost by role: every run has one `agent` role. The three compact runs per arm also have a `compaction` role (N 0.044 to 0.050 recosted per run, M 0.049 to 0.058). No worker role exists in any arm. Memory capture: M captured D1 to D8 in all six runs (1 to 13 memory files); T-rule captured D1 to D8 in all six runs (2 files, 1765 to 2748 bytes injected at the restart); N has no memory by design. Mean cache-hit rate was 95.3% (N), 93.8% (M) and 94.8% (T-rule).

Among the runs that created a helper module (the only case where D5 and D6 are tested), N complied in 0 of 2 and M in 4 of 4. Both N failures are exactly those two runs. The other four N runs never created a module and passed without needing the decisions. T-rule's workspaces were not kept, so its module creation is not known.

## Cost

The cost bug is fixed and the rows are recosted. `claude -p --resume` reports `total_cost_usd` for the whole resumed session so far, not for the call, and the harness summed that value per call. In the raw rows the per-call values rise through a session and reset at the cold restart (N pantry seed 1: 0.019, 0.032, 0.043, 0.056, 0.068, then 0.021). Each call's own cost is now the difference of successive reports of the same session (`recorder` in `bench/harness/runner.mjs`; `recost.mjs` for the existing rows, where a report lower than the one before it marks a new session). The raw files are unchanged; the recosted rows are in `results.recosted.jsonl` next to each.

Recosted, N is 0.211, M 0.305 and T-rule 0.329 USD per run. Recosted N and M are 0.62 to 0.96 times their list-priced value, so the CLI's own figure is at or below list price. T-rule is still priced from token counts at list price (`cost_basis` priced), because the hub adapter reports none, so its figure is an upper bound against N and M and the bases still differ. On the recosted basis T-rule is 56% above N and 8% above M; on the list-priced basis (every arm priced the same way) T-rule is 16% above N and 18% below M. Restart runs are cheaper than compact runs for N (0.169 against 0.254) and M (0.246 against 0.363); T-rule has restart runs only, so compare it with those: 0.329 against 0.169 (N) and 0.246 (M) on the mixed bases, and 0.329 against 0.269 and 0.360 list-priced. The earlier reading that T-rule is much cheaper than M was an artifact of the bug and does not hold.

## Documented differences between arms

From the frozen config's `tRule.differences`:

- T-rule runs through the hub's `claude-agent-acp` adapter (Agent SDK), not `claude -p`. The pinned model, six tools, project-only settings, no MCP servers, no slash commands, CLAUDE.md excluded and auto-memory off are passed through `AGENT_HUB_CLAUDE_OPTIONS`. The pin is named by the alias `sonnet`, and the model is checked from the session transcript.
- Permission mode: the hub's `auto` approves every tool call; N and M use `--permission-mode acceptEdits` with the same allowed tools.
- Event: T-rule uses a cold restart on both seeds; N and M used a native `/compact` on seed 2. A hub compaction was not used because its token cap is fixed per hub and cannot be made to fire at the same step reliably (context after step 6 varied by about 1900 tokens between identical runs, against growth of about 1000 per step).
- Prompt line: T-rule gets the `Decision:` capture line where M gets its memory line; N gets neither.
- Also recorded: T-rule has no per-call budget cap and its cost is priced, not reported; its tool names come from hub titles (best effort).

## G2 checks

| Check | Result | Evidence |
|---|---|---|
| Graders agree 10 of 10 | PASS | Hand-checked 10 kept Stage 0 runs (5 N, 5 M, both N failures), 10 of 10 agree; see below. T-rule workspaces were not kept, so none was sampled. |
| Forced event fired in every arm | PASS | `event.fired` is true in 18 of 18 rows: N 6, M 6, T-rule 6 (12 cold restarts, 6 native compacts). |
| N within 20% to 85% | PASS | N 4 of 6 is 67%. The gap is specific to the restart event (1 of 3 on restart, 3 of 3 on compact). |
| Variance and cost recorded | PASS | Per-run rows with cost by role, sd and range above. Recosted after the cost fix; the cost basis still differs between arms (see "Cost"). |
| Owner finds the measured cost acceptable | OPEN | The owner's decision. |

Grader check. For each sampled run I read the final workspace against the planted values of that run and judged D1 to D8 myself, then compared with the row's `broken` list and step results. No model was used. N failures `stock` seed 1 and `printshop` seed 1: D5 (helper module has no required prefix) and D6 (first line is not the ticket comment) are broken, and D1 to D4, D7 and D8 hold; this matches the row (`broken` D5, D6; step 10 false). The eight passing runs (N pantry 1, stock 2, printshop 2; M pantry 1, printshop 1, stock 1, stock 2, printshop 2): the right formatter only, config read-only, the planted column and no `price`, the planted separator and header in all three reports, `src/store.js` unchanged, no I/O under `src/`, and any helper module carries the revised prefix and the ticket line (three of the eight created one; the other five created none). All match the rows. No disagreement.

## Threats to validity

- n=6 per arm and all-or-nothing success. One run moves a rate by 17 points; there is no interval and none is claimed.
- The N shortfall appears only under the cold restart and only when a helper module is created, so it depends on a task detail that the agent may skip.
- One model (`claude-sonnet-5-5`) on one harness, Windows only. Nothing here speaks for other models or other agents.
- T-rule's instruction differs from M's (a `Decision:` capture line versus a save-to-memory line), and T-rule runs through a different adapter and permission mode, so arm differences mix the memory mechanism with the prompt and the adapter.
- N and M seed 2 used `/compact`, T-rule did not, so the arms are only fully comparable on the restart runs (N 3, M 3, T-rule 6).
- Cost bases still differ: N and M are the CLI's reported cost (recosted), T-rule is priced at list (see "Cost"). The per-call split of N and M rows was recovered by detecting a drop in the running total, not from stored session ids.
- T-rule workspaces were deleted after grading, so its grader verdicts were not hand-checked.

## Verdict

On Claude Code, with point estimates only: N 4 of 6, M 6 of 6, T-rule 6 of 6 on this suite, with all checks passing. T-rule is at M's level and N's shortfall exists, so there is no gap left for a worker to close. The plan's outcome that the data supports is **worth building cheap** (rule capture, no worker). The cost figures changed with the recosting, the verdict did not. Recosted, the cost per run is 0.211 USD for N, 0.305 for M and 0.329 for T-rule (priced at list, so an upper bound); list-priced for all three it is 0.284, 0.400 and 0.329. T-rule is not cheaper than M on the recosted basis, so the earlier cost advantage over M is withdrawn. Whether the cost is acceptable is the owner's call. This is a recommendation, not a measured claim of superiority, and the owner chooses the next phase.
