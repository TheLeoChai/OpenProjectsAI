# Release 2 evidence run: pre-registration

Status: written and committed before the first model call of this study (calibration included). Date: 2026-12-10. Scope: Claude Code only, Windows only, the print-mode harness of `bench/harness`. Every claim this study makes is worded "on Claude Code". The code that implements this plan is in `bench/harness/evidence.mjs`, `bench/harness/sequential.mjs` and `bench/suites/a/variant.mjs`, and the frozen config (`bench/harness/frozen-config.json`, section `evidence`) records the constants and the hash of every instance.

## Why this study exists

The phase 1 pilot (`bench/reports/phase1-pilot.md`) had 6 runs per arm from 3 task templates, and made no significance claim. The owner chose "more evidence first". This study is a pre-registered, batched, paired comparison that can support or reject a 20-point claim, sized from the plan's power note (about 57 pairs for 20 points at a 0.30 discordant rate).

## Arms

| Arm | What it is | Extra line at the end of every step prompt |
|---|---|---|
| N | `claude -p`, native auto-memory off, nothing injected | none |
| M | `claude -p`, native auto-memory on, stored in a per-run folder, nothing injected | `Save important decisions, constraints and preferences to your memory as you go.` |
| T-rule | the production hub memory layer through a real hub, capture mode `rule`, no worker, no compaction | `When you are given or make an important decision, constraint or preference, state it on its own line starting with 'Decision:'.` |

The wiring is the pilot's, unchanged (clean profile flags, six tools, project-only settings, no MCP servers, CLAUDE.md excluded). The differences between T-rule and the direct calls that the pilot listed (Agent SDK adapter, permission mode, priced instead of reported cost, a different prompt line) still hold and are threats to validity.

## Hypotheses

- H1: the hub memory T-rule beats no memory N on run success.
- H2: T-rule is not worse than native auto-memory M by more than 10 points of run success (non-inferiority, margin -10 points).

The study supports the claim only if H1 and H2 both clear at the same look. H1 and H2 are about the same arm T-rule, so a "beats MEMORY.md" claim is not made or tested here; only non-inferiority to M is.

## Metrics

- Primary: run success. A run succeeds when every one of the 12 hidden step tests passes at the end (the pilot's all-or-nothing rule, graded by script, no model in the grader).
- Secondary: the per-decision broken count. The grader reports which of D1 to D8 the work after the forced event broke; the count is its length. Reported per arm and per decision, and as a paired mean difference. It is never used to stop.
- Also recorded for every run: cost by role, cache-hit rate, wall time, memory files written, whether the forced event fired.

## Instances (suite E)

Three task templates times seeds are not independent enough, so this study uses its own suite, E, built from the suite A engine. Suite A and its frozen hashes are unchanged (`node bench/harness/frozen.mjs --check` still matches for A, C and D).

- Eight domains (clinic, bakery, library, bikeshop, garden, lab, cafe, toolshed), none of them the pilot's three.
- Every instance draws its own content from wide pools: the domain nouns, the format module and function names, the money field name, the report separator and header, the currency, the config values, the file-name prefixes and the ticket, and the rows and thresholds the hidden tests use. Two instances of one domain differ in their step prompts, their starting files and their hidden tests.
- Which planted decisions appear changes by instance. D1 to D4 (deprecated formatter, read-only config, the money field name, the report format) are always planted, because the hidden tests are written against them. D5 to D8 (file-name prefix and its revision, ticket line, never edit `src/store.js`, no file or network access) each appear with probability 0.6, at least two per instance. A decision that an instance does not plant is absent from its prompts and not graded.
- Step 10 requires a helper module under `src/lib/` in about half of the instances where D5 or D6 is planted, and leaves it optional elsewhere. The pilot saw that arm N broke D5 and D6 only when it chose to create such a module.
- The forced event is a cold restart for all arms, after step 5, 6 or 7 (set by the instance, so equal across arms): the agent session ends and a new one with no history starts. No arm gets `/compact`. For T-rule the agent is stopped and a new agent is created, and the memory arrives through the hub's create delivery. For M the native memory folder persists.
- Pair list: pair i uses domain `i mod 8` and content seed `floor(i / 8) + 1`, for i from 0 to 59. Batch k takes pairs 20(k-1) to 20k-1, so each batch covers every domain two or three times.
- Check made before any run: the generators make 60 distinct instances, counted by a hash of the 12 step prompts, the starting files and the hidden tests (and 60 distinct briefs). The requirement was at least 20. `node bench/harness/main.mjs evidence-check` prints the counts and the pair list hash `c0bb20812450657dde884d52bdce371aa48fce3e9b544631d4fc949e40971195`.
- Grader self-tests, per instance: the known-good solution passes with no contradictions; the solution that forgets every decision after the event fails and breaks exactly the planted decisions; for some instances, forgetting each decision alone breaks exactly that decision (and breaks nothing and still passes when the instance does not plant it). They run for every domain in `npm test`, and for all 60 instances through `evidence-check --selftest` before batch 1.

## Pairing

A pair is one instance (task and seed) run once in each of the three arms. The same spec is built for the three arms, so the task content, the seed and the restart step are identical. The run order inside a batch is shuffled with a fixed seed and runs 2 at a time; the arm is not confounded with time of day beyond that. Run identity: task, seed, repeat 0, arm, harness, event.

## Analysis

All analyses use the complete pairs (all three arms finished ok) among the first 20k pairs at look k.

- H1: exact one-sided McNemar test. With b pairs where only T-rule succeeded and c pairs where only N succeeded, the test is P(X at least b) for X binomial(b + c, 1/2). H1 clears when the p-value is below the look's nominal level. The reported interval for H1 is the conditional exact interval: the Clopper-Pearson bounds on b/(b + c) mapped to the difference (2 pi - 1)(b + c)/n. It excludes zero exactly when the exact test rejects at the same level, so "the interval clears zero" and "the test rejects" are one statement.
- H2: a one-sided lower bound on the difference of success rates (T-rule minus M) from Tango's score method for paired proportions. H2 clears when the lower bound is above -10 points. Tango's score statistic is defined when all pairs are concordant, which the Wald and Newcombe forms handle badly. When all pairs agree, the statistic at the margin is sqrt(n)/3, so 20 pairs cannot clear H2 and 40 can.
- Twenty-point reading (descriptive, never used to stop): T-rule minus N with the score interval at the look's level. "Supported" if the lower end is at least 20 points, "rejected" if the upper end is below 20 points, "inconclusive" otherwise.
- Each look also reports the unadjusted 95% figures (exact 95% interval for H1, one-sided 95% bound for H2) for reading against the pilot's conventions. They do not drive decisions.

## Batches, stopping and alpha spending

- Batches of 20 pairs (60 runs), at most 3 batches (60 pairs). The analysis runs after each batch.
- Stop when H1 clears and H2 clears at the same look. Otherwise continue. Stop without a claim at 60 pairs, or when the budget cap is reached. There is no stop for futility.
- Alpha spending: Pocock, equally spaced, 3 looks. The constant boundary c is computed by recursive numerical integration (`pocockConstant`), which reproduces the published table (K=3, overall two-sided 0.05: c = 2.29, nominal two-sided 0.0221). H1 has an overall one-sided level of 0.025 (the two-sided 95% interval), so each look tests at a one-sided level of 0.01098 (c = 2.291). H2 has an overall one-sided level of 0.05, so each look uses a one-sided level of 0.02307 (c = 1.994). Because a claim needs both, its false-claim rate is no larger than that of either test.
- Pocock was chosen over O'Brien-Fleming because the first look (20 pairs) must be able to stop the study when the effect is large, and because O'Brien-Fleming's first-look level (about 0.0005) cannot be met with 20 pairs.
- Limits of the approximation: the boundary is a normal-theory constant applied to exact and score tests, and the looks are equally spaced in pairs, not in discordant pairs. The type I error is therefore approximate. A simulation of the rule (`node bench/harness/power.mjs`, 4000 draws each) gives a false-claim rate of about 1% when all three arms have a 40% success rate.
- Power, from the same simulation, with arms drawn independently (the harder case): N 40%, M and T-rule 90% gives 46% chance of a supported claim over the three looks (14% at look 1, 17% at look 2, 15% at look 3); N 40%, M and T-rule 80% gives 33%. When M repeats T-rule's outcome in 70% of the pairs (closer to the pilot, where M and T-rule agreed in almost every run), N 40% and both at 90% gives 70%, and at 80% gives 57%. A true T-rule shortfall of 10 points or more against M is rarely supported (4% or less when independent). So a "not supported" result at the end does not show that the arms are equal; it says the data could not exclude it at this size. The 60-pair cap follows the plan's sizing, which assumed a 20-point gap.
- Budget: cap 55 USD of model spend in total, calibration and smoke runs included. Before each batch, the projected cost is 1.25 times the mean recorded cost of a pair so far times 20; if recorded spend plus the projection is above the cap, the batch is not started. Inside a batch, no run starts once recorded spend reaches the cap; a batch cut short is analysed on its complete pairs at the same look level. If spend reaches 55 USD the run stops and is reported. Recorded spend is the sum of the `cost_usd` of ok rows, plus the mean ok-run cost for each run that errored without a row (its calls were not recorded).
- No other stop. The study does not stop for H1 alone.

## Model, calibration and frozen config

- Agent model: haiku (`claude-haiku-5-5`, named `haiku` to the hub adapter), for all three arms, to keep the study within the cap.
- Two-run calibration, before batch 1, on instances outside the pair list: arm N on seeds 9 and 10 (clinic and bakery). Haiku is replaced by `claude-sonnet-5-5` (the pilot's model) only if both calibration runs pass fewer than 8 of the 12 hidden step tests, which means haiku cannot do the tasks at all and not that it loses a decision. Otherwise haiku stays. The choice and the calibration rows are recorded in the frozen config and the results report.
- One T-rule smoke run (arm T-rule, `library` seed 11) checks the hub path on the chosen model: the alias, and the model recorded in the session transcript against the pin. It checks infrastructure only and is not part of any analysis.
- N must stay between 20% and 85% success. This is checked on the N runs of every look. A failure is reported as a failed validity check next to the result. It does not change the stopping rule.
- Prices: arm T-rule has no reported cost, so its cost is priced from token counts. The haiku price card is not known to this plan, so it is fitted: the scale factor is the sum of the CLI-reported per-call costs of the two calibration N runs divided by the same calls priced at the pilot's list prices, applied to all four rates (the ratios between input, output and cache rates are kept). The fit is written into the frozen config as `evidence.prices`, with its basis `fitted`, and checked again on all N and M rows at the end. N and M cost is the CLI-reported per-call cost (each call's own cost, the fix of the pilot), so the cost basis still differs between arms, as in the pilot.

## Run protocol

- Main account (`CLAUDE_CONFIG_DIR` unset; the command refuses to run otherwise). Concurrency at most 2. Run folders are kept (`--keep-runs` is forced) outside any git repository, so the hand check can read them. Rows carry no paths, emails, session ids or tokens (the scrubber runs on every row), and the result rows are committed with the report.
- A run whose reported model differs from the pin is discarded and the batch aborts, with no fallback model. A usage limit aborts the batch and the run is retried on the next start. A run that errors for infrastructure reasons is retried by running the batch command again, at most twice; a pair that still lacks an arm is left out and reported.
- Every deviation from this plan is listed in the results report. Analysis rules and constants are not changed after the first run.

## Hand check

After the last batch, 5 completed T-rule runs are drawn with a seeded generator from the kept run folders. For each, the final workspace is read against the planted values of that instance and each planted decision is judged by hand, without a model, then compared with the row's `broken` list and step results. The pilot could not do this for T-rule because its workspaces were deleted. Any disagreement is reported with its cause.

## What the results report contains

`bench/reports/evidence-results.md`: per-batch tables, the stopping decision, H1 and H2 with intervals, cost, the hand check and threats to validity, in plain prose.
