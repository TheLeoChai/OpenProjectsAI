# Release 2: the Projects beta

Status: in progress, nothing released. Work on the first milestones is on `main`: the memory layer under `src/memory/` and the benchmark harness with a first pilot report under `bench/`. None of it is part of the supported 1.0 surface, the go/no-go decision of milestone 3 is not made, and every size is an estimate to be replaced by measurements.

## Goal and positioning

Release 2 is an open, cross-vendor alternative to hosted "projects" products. A project holds instructions, knowledge and a long-lived agent that remembers what it has done. Release 2 adds the parts that make that agent useful over weeks:

- per-agent three-tier memory (high, mid, low) that the hub enforces the same way on every supported CLI;
- agent templates, so a role and working method can be reused and versioned;
- project routing, so a request reaches the agent that already owns the project instead of a copy of it.

What sets it apart from vendor products is that the memory, templates and routing belong to the hub, not to one vendor. The same agent can be woken on Claude, Codex or another ACP agent, and it carries the same memory. The claim that this memory works is not taken on trust: the beta launches together with a published benchmark, and the memory ships only if a fixed decision rule is met.

Non-goals for the beta: a hosted service, a graphical dashboard, a nightly self-tuning pass, enterprise governance, and cloud agents that call back through a tunnel. These stay in the design document as later work.

## Base from release 1.0

Release 1.0 ships the agent hub as a zero-setup MCP server, installed from npm, plus portable project context. Release 2 builds on these parts and does not change them:

- the core tools (dispatch, wait, status, stop, ask, send, transcript, models, hub_version) on Claude, Codex and generic ACP providers;
- worktree isolation, the reaper and cleanup;
- the project context convention: a project has an instructions file and a knowledge folder that any CLI can read, with no per-vendor setup;
- opt-in layers enabled with `enable <layer>`, so memory arrives as one more layer and core stays untouched when it is off;
- npm versioning with release automation, which is how the beta is delivered (a pre-release tag).

Release 2 treats the instructions file and knowledge folder as the "static" half of a project, and adds the "learned" half (memory) next to it.

## Reference documents

- docs/design/long-memory-agents.md, sections 2 to 5: data model, routing rules, the tiers and the templates.
- The benchmark design (arms, suites, metrics, pilot, minimal tiers prototype). Its decision rule is quoted in milestone 3 and is fixed before any run.

## Milestones at a glance

| # | Milestone | Size | Depends on |
|---|---|---|---|
| 1 | Tiers prototype | M (4 to 6 working days) | release 1.0 core |
| 2 | Benchmark harness | L (6 to 8 working days) | 1 |
| 3 | Pilot and go/no-go | M (3 to 4 working days, mostly waiting on runs) | 1, 2 |
| 4 | Production tiers in the hub | XL (3 to 4 weeks) | 3 (go) |
| 5 | Templates | L (1 to 2 weeks) | 4 |
| 6 | Routing | L (1 to 2 weeks) | 4, 5 |
| 7 | Beta launch and write-up | M (1 week) | 4, 5, 6, a full benchmark run |

Sizes are working time for one engineer. M is up to a week, L up to two weeks, XL more than two.

Milestones 1 to 3 are the gate. If the pilot says no-go, milestones 4 to 7 are replaced by the fallback in milestone 3, and release 2 becomes a smaller release (templates and routing on top of the static project context, without hub-owned memory).

## Milestone 1: Tiers prototype

Scope. The smallest thing that makes the three-tier design behave like the design for one agent, on two harnesses, with metrics. It lives in a benchmark driver, not in the hub.

- A store of one JSON file per agent holding `high` (2 KB cap), `mid` (8 KB cap), the raw `turns` list and a `compacted_through` marker.
- A memory worker: one function called after each turn, with the current high and mid and the turn as input, and new high and mid as output. It uses one cheap model through the CLI in print mode, with a fixed prompt, JSON output and one retry.
- A renderer: one function that outputs high, then mid, then as many recent turns as fit. The output is byte-stable (sorted, no timestamps, nothing volatile) and identical for every harness, so prompt caching survives re-injection.
- Delivery by the driver: the rendered block is the first message of a fresh session, and the prefix after a forced compaction. No hooks in version 1.
- Forced compaction: when the low tier passes a cap, fold the oldest turns through the worker, move `compacted_through`, and start a fresh session from the rendered block.
- A metrics logger around every call, tagged by role (agent, worker, compaction, restore), recording tokens, cache reads and writes, wall time and injected bytes.
- A rule-based control worker that appends decisions by pattern, to bound how much of any result comes from the worker model rather than the structure.

Out of scope: the database schema, the agent registry, wake, cloud, templates, routing, any user interface.

Acceptance criteria.
- One agent can run a 12 step scripted task on Claude and on Codex with the tiers active, and a forced compaction fires at the configured token count.
- The rendered block is byte-identical for the same store on both harnesses, and identical across two renders of an unchanged store.
- Tier caps are enforced: no stored high or mid exceeds its cap after any turn.
- The logger writes one row per call with all the fields above, and a run can be resumed from its partial output.
- Unit tests cover the renderer, cap truncation and the compaction fold, using a stub worker.

Size. M.

Dependencies. Release 1.0 core (print-mode CLI calls through the hub's providers).

Risks and mitigations.
- The shortcut (driver-owned session replacement, blocking worker, JSON file) may flatter or hurt the tiers compared with production. Mitigation: milestone 3 includes a hook-route ablation, and every claim is worded "prototype of the design".
- The worker model could do the work the structure is supposed to do. Mitigation: the rule-based control worker, and a sensitivity cell where the worker is the same model as the agent.
- CLI print-mode output formats change between versions. Mitigation: pin CLI versions in the frozen benchmark config and record them in every row.

## Milestone 2: Benchmark harness

Scope. Everything needed to run the comparison, built in the order that validates the graders before any memory code is involved.

Arms: N (native only), M (a file-based memory in the style of a vendor memory file, plus an index), T (the three tiers), T+M (both). Each runs on Claude Code and on Codex, with arm deltas compared only inside a harness.

Suites:
- A, long coding tasks through a forced compaction or a kill and restart: synthetic repositories from seeded templates, 10 to 14 steps, decisions planted early and checked late by scripted rules.
- B, cross-session recall: a stratified subset of a public long-memory benchmark plus synthetic project facts with exact answers.
- C, cross-harness handoff in both directions.
- D, multi-session resume after simulated idle, with one fact changed between sessions to test stale memory.

Also: a runner that writes results incrementally and resumes after usage limits, a canary task to detect provider drift, a frozen config (arms, caps, model ids, seed lists, prompt hashes), and an analysis script (paired bootstrap intervals, McNemar check, Holm correction across the headline comparisons, per-task tables, cost split by role).

Acceptance criteria.
- Each suite A task has a generator, a scripted grader and a known-good and known-bad solution, and the grader scores both correctly.
- Hidden tests are outside the agent workspace and copied in only at grading.
- On arm N with no memory, a run without the planted decisions fails the contradiction checks (a no-memory, no-decision control).
- The harness can run any arm through each CLI in print mode, with no API key required for subscription runs, and writes one JSONL row per run.
- The analysis script reproduces a hand-computed example and outputs the verdict table defined in milestone 3.
- No credentials or account identifiers appear in the output rows.

Size. L.

Dependencies. Milestone 1 for arms T and T+M. Suite A and arms N and M can start in parallel.

Risks and mitigations.
- Scripted checks are too narrow or too lenient. Mitigation: each check is written from the task spec, tested on good and bad solutions, 10 pilot runs are hand-reviewed, and checks are frozen before the full run.
- Task or dataset contamination. Mitigation: suites A and D are synthetic and seeded; the public dataset is reported only as arm deltas and the synthetic set governs if they disagree.
- Provider limits stop long runs. Mitigation: incremental writes, resume, abort rather than fall back to a different model, and discard any run whose reported model differs from the pinned one.
- Cost grows beyond plan. Mitigation: the pilot measures real cost per run before the full run is approved.

## Milestone 3: Pilot and go/no-go

Scope. A small run of all four suites on one harness first, then the second, to decide whether to build production tiers.

Pilot size: suite A 3 tasks, 2 seeds, 4 arms; suite B 20 questions; suite C 2 tasks; suite D 2 tasks. About 24 plus 80 plus 16 plus 8 runs per harness (estimate: a few hours per harness at concurrency 4).

Pilot checks, each with a pass condition:
1. The graders agree with a human check on 10 sampled runs (all 10 match).
2. The forced event fires in every arm at the intended step.
3. Arm N is neither at floor nor ceiling (success between 20% and 85%); otherwise tune task difficulty and rerun.
4. A variance estimate is recorded and every estimate in the plan is replaced by a measurement, including the worker share of arm T cost.
5. The hook-route ablation on suite A shows the production delivery path matches the prototype shortcut within noise.

Decision rule, fixed before any run. The tiers are a go only if, in the pooled results, all of these hold:
1. Suite A success is higher than the file-memory arm by at least 10 points, with the paired 95% interval above zero, on both harnesses, or on one harness with no loss on the other.
2. Contradiction and redo rates are lower, with the interval below zero.
3. Total cost per success, worker included, is at most 1.25 times the file-memory arm.
4. There is no regression larger than 5 points on suite B.

If criteria 1 and 2 hold but 3 fails, the verdict is "better but too costly" and names the cost driver. In that case milestone 4 starts with a cost reduction step. Ties are reported as ties. If the verdict is no-go, the pilot report is published as is, and release 2 narrows to templates and routing.

Because the pilot is small, effects under about 15 points are not claimed at pilot scale. A pilot go means "worth building and running in full", not "proven"; the full run in milestone 7 settles it.

Acceptance criteria.
- A pilot report with per-suite tables, intervals, a cost table split by role, and the verdict from the rule above.
- The five pilot checks are each marked pass or fail with evidence.
- The decision rule text in the report matches this document byte for byte.
- A written go, no-go or go-with-cost-condition decision, committed with the report.

Size. M, mostly waiting on runs.

Dependencies. Milestones 1 and 2.

Risks and mitigations.
- The pilot passes by luck on a small sample. Mitigation: the rule needs interval bounds, not point estimates, and the full run repeats the test at scale.
- The result is mixed across harnesses. Mitigation: the rule allows one-harness wins only with no loss on the other, and labels the weaker harness as "equivalent layout" where it lacks a native comparison.
- Sunk-cost pressure to proceed on a no-go. Mitigation: the rule and the fallback scope are written before the run.

## Milestone 4: Production tiers in the hub

Scope. Move the prototype into the hub as an opt-in `memory` layer, with the design's data model for agents, memory and turns.

- Storage in the hub's database: agent memory rows (high, mid), turns (the low tier), session records, with a history table for every row that can change and a markdown export for inspection and diffing.
- The memory worker, run after each turn off the critical path, with a worker model configurable per agent.
- Agent-side tools `memory_read` and `memory_update` on the hub-injected uplink, in addition to the worker (the worker runs whether or not the agent wrote).
- The renderer from milestone 1, used for every delivery.
- Forced compaction by session replacement for hub-spawned agents, owned by the hub, behaving the same on every provider.
- For interactive sessions: the hook route for harnesses where hooks are confirmed (turn-end capture, steered compaction where the CLI allows it, re-injection after start, resume and compaction). Harnesses without a confirmed route fall back to hub-owned compaction, and the docs say which is which.
- Memory discipline reported as a metric (share of turns after which a tier changed).
- Enable and disable with `enable memory` and `disable memory`; with the layer off, no memory code runs and no files are written.
- Memory is local-only by default, and the docs state what is stored and where. A command deletes one agent's memory.

Acceptance criteria.
- With the layer enabled, an agent keeps its goal and decisions across a forced compaction and across a kill and restart, on Claude and on Codex, demonstrated by the benchmark suite A tasks run against the production path.
- The production path's results match the prototype within the noise recorded in the pilot, or the difference is documented.
- Caps are enforced in the database layer, and a history row exists for every change.
- Export writes readable markdown per agent, derived and never read back.
- Disabling the layer leaves core behaviour unchanged (existing core tests pass with the layer off) and removes the injected context.
- A stored memory containing planted instructions does not change tool permissions (memory is rendered as data, not as policy).
- Migrations are reversible, and the database is backed up before the first migration.

Size. XL.

Dependencies. A go from milestone 3. Release 1.0 layer mechanism.

Risks and mitigations.
- Memory text is a prompt injection path (a stored fact later read as an instruction). Mitigation: render memory in a delimited data block, never extend permissions from memory content, and include an adversarial case in the benchmark.
- Worker cost or latency makes turns feel slow. Mitigation: asynchronous worker with a bounded queue, a measured cost budget from the pilot, and a cheaper default worker model.
- Hook behaviour differs between CLI versions and may break silently. Mitigation: the weekly canary from release 1.0 runs a memory smoke test per harness, and the vendor matrix records the supported versions.
- Cache hit rate drops if re-injection is not byte-stable. Mitigation: the renderer is byte-stable by test, and the cache hit rate is a benchmark metric.
- Stale or wrong memory persists. Mitigation: suite D's changed-fact scenario is a release criterion, and the export plus a delete command give users a way to inspect and fix memory.

## Milestone 5: Templates

Scope. Reusable agent starting points stored as versioned rows.

- A template has a role paragraph, ordered method rules with a reason each, a scope and a non-scope, pointers to knowledge files, role tags, and defaults for provider, model and tools.
- Size ceilings enforced by the loader: a role under 120 words, 20 rules, a body under 12 KB, 15 knowledge pointers.
- One level of `extends`, so shared rules exist once.
- Versioning: a version column plus a history table. An agent pins a template version and moves only when told.
- Commands to create, list, show, diff and retire templates, and to export them as markdown.
- Agents are born from a template with `agent_dispatch`, and the rendered template is part of the context block after the project instructions and before memory.
- A small set of built-in templates (for example orchestrator, implementer, reviewer) that are examples, not requirements.

Out of scope: automatic split, merge and retire by a nightly pass. Those need data from real use and move to a later release.

Acceptance criteria.
- A template can be created, versioned, diffed against its previous version and retired, and each change leaves a history row.
- The loader refuses a template over any ceiling, with an error naming the ceiling.
- A new agent created from a template carries the pinned version and the rendered context, and two agents from one template share rules but not memory.
- `extends` resolves one level and rejects cycles and a second level.
- Templates are plain data: a template cannot grant tools or permissions the caller does not already hold.
- Docs include a worked example, and a test renders each built-in template.

Size. L.

Dependencies. Milestone 4 (agent rows and the context renderer).

Risks and mitigations.
- Templates grow into dumping grounds. Mitigation: hard ceilings in the loader, and the guidance that knowledge lives in files the template points to.
- Duplicate templates multiply. Mitigation: `extends` for shared parts and a list command that shows overlap by tag.
- Version drift between agents. Mitigation: pin on creation, show the pin in status output, and require an explicit move.

## Milestone 6: Routing

Scope. Project registry and deterministic routing rules, as described in the design document, without any scoring.

- A project registry: identity by normalised git remote URL (so all worktrees of a repository are one project), a fallback to path, aliases, and one owner agent per project.
- Project resolution on each call with a working directory: match by remote, then by stored root, then return `project_ambiguous` with candidates or `project_unknown`. A project is never created silently.
- Ordered rules, where the first match decides and the result names the rule: queue behind a busy managed agent, refuse and name the manager for a busy unmanaged agent, copy only when explicitly requested, wake an idle or off agent, prefer an agent from the same run, then the same project and role, then a new agent from the template with that role tag.
- A copy of a busy agent is built from the memory tiers, with the provider's native fork used where harness and account match.
- Routing decisions are recorded with the rule, the candidates and any caller override.
- Cross-project reuse only with an explicit flag, and then by copy.

Acceptance criteria.
- A table-driven test covers every rule, including ties, busy agents, and ambiguous and unknown projects.
- Two worktrees of one repository resolve to one project; two unrelated repositories never do.
- A busy agent is never duplicated unless the caller asks for a copy, and the result says which rule fired.
- A project is created only by an explicit call, and an ambiguous resolution makes no change.
- The recorded decision includes the resolved project, how it resolved, the rule and the candidates.
- A copy made on a different harness from the tiers carries the same rendered context as the original, verified by the byte-stable renderer test.

Size. L.

Dependencies. Milestones 4 and 5.

Risks and mitigations.
- A wrong project match sends work to the wrong place. Mitigation: no silent creation, explicit ambiguity results, and a record of every decision for later review.
- Rules grow past what users can reason about. Mitigation: a small fixed set, each named in results, and a `routing explain` view that shows why a request went where it did.
- Remote URL normalisation misses cases (forks, mirrors, renamed repositories). Mitigation: aliases, a manual merge command, and tests with real-world URL variants.

## Milestone 7: Beta launch and write-up

Scope. Run the full benchmark on the production path, publish the results with the beta, and ship.

- The full benchmark run with the frozen config from milestone 2, on the production implementation (not the prototype). Raw rows, the config, per-suite tables with intervals and the verdict are published with the write-up.
- The write-up: the question, the arms, the decision rule written before the run, the results including losses and ties, the threats to validity, and how to reproduce it.
- Docs: a getting-started page for a new project (instructions, knowledge folder, memory, a template, routing), a page on what memory stores and how to inspect and delete it, and a migration note for release 1.0 users.
- The beta is published as a pre-release tag with the release automation from release 1.0. The package is published by the owner.
- A public feedback channel (an issue template) and a short list of known gaps.

Acceptance criteria.
- The full-run verdict applies the milestone 3 rule unchanged. If the verdict is not a clear win, the write-up and the beta labelling say so, and memory ships as experimental.
- Anyone can reproduce the headline table from the published config and rows with one documented command.
- A new user goes from a release 1.0 install to a project with memory, a template and routing by following the getting-started page alone, in under fifteen minutes, checked on a clean profile on each supported operating system.
- The leak check passes on the docs and benchmark output, and no raw row contains credentials or account identifiers.
- The package is tagged as a pre-release and the changelog lists breaking steps, if any.

Size. M. The full run is about two days of wall time plus reruns (estimate), and its cost is tracked against the pilot's measured figures.

Dependencies. Milestones 4, 5 and 6, and a successful dry run of the full benchmark.

Risks and mitigations.
- The full result is weaker than the pilot. Mitigation: publish it anyway under the pre-registered rule, and ship memory as experimental with the measured limits.
- Usage limits or provider changes interrupt the two-day run. Mitigation: incremental writes, pinned versions, a drift canary and a rerun policy.
- The write-up reads as marketing. Mitigation: pre-registered rule, per-task results, a "what did not work" section, and a threats section that names where the prototype and production paths differ.
- Vendors ship native memory or projects features first. Mitigation: the claim is cross-vendor portability and a measured result, which a single-vendor feature does not provide, and the benchmark makes a fair comparison against vendor-native memory possible.

## Cross-cutting rules

- Every layer is opt-in and removable; core must pass its tests with all release 2 layers off.
- Memory and templates are data. Nothing stored in them can raise permissions.
- Every number in this plan that is an estimate is replaced by a measurement at the milestone that produces it.
- No milestone is marked done until its acceptance criteria are checked against the merged code.
