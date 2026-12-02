# Long-memory agents, templates and wake: design review

Review of example's plan of 2 December 2026 (verbatim in the appendix). Written against the hub at
commit d9fab85 and the usage audit of the same day: 3,281 Claude transcripts across both accounts,
in which Claude called agent_send 188 times, agent_wait 64, agent_dispatch 51, agent_status 16,
agent_ask 10, and the other 17 tools never.

Where I disagree with the plan I say so in the section it belongs to. The short version: the
direction is right, three parts of the plan should change shape (what lives in the database, what
a "copy of a busy agent" is, and what "overloaded" means for a template), and the smallest proof
of the idea is a week of work, not a quarter.

## 1. The target system

example talks to one long-running manager session. The manager does not do project work; it keeps
the list of projects, knows which orchestrator owns each, routes example's requests to them, and
reports back. It runs on Claude, interactive, on the primary account, and it is the only session
that is "on" because a human is in it.

Each project (or each thing example is working on) has one orchestrator. An orchestrator is a
long-lived identity, not a long-running process: it has a name, a template it was born from, a
working memory file, and a provider session it can be resumed into. It is off whenever nothing is
asked of it. When the manager, another orchestrator, or a finishing agent sends it a message, the
hub wakes it, it works, it goes back to sleep.

Under each orchestrator are agents. An agent is the same kind of thing as an orchestrator, one
level down: born from a template, carries its own working memory, runs on whichever harness and
model the caller chose at wake time (Claude on either account, Codex, Antigravity, Cursor), and is
off unless woken. Agents can message each other and their orchestrator through the hub's mailbox;
the message is what wakes the recipient.

Templates are the reusable starting points: a role, a working method, a scope, pointers to the
knowledge the role needs, and defaults for harness and model. They are versioned. A new agent is
born from a template version and keeps that pin until someone upgrades it.

Across all of this sits one shared, short document of example's opinions: how he wants bugs
investigated, designs made, PRs written, decisions escalated. Every agent gets it. It is generated
from evidence and reviewed by example, not hand-edited in five places.

Every night at 04:00 Toronto a consolidation pass ("dreaming") reads the day's agent episodes and
proposes, with evidence, a small number of changes to templates and to the opinion document. Most
proposals wait for example. A narrow safe class applies itself.

The hub's job in this picture is five things: the registry (templates, agents, sessions), routing
(which agent or template for this task), wake (make the chosen agent run, on any harness, without
timers), capture (turn records and working memory, so an agent can be resumed or copied), and
consolidation (the nightly pass and its gates). Everything else the hub has today either serves
one of those five or should go.

## 2. Data model

### What the plan says, and where it is wrong

The plan says templates and real agents' context live in a database. For templates, agents,
routing decisions, metrics and proposals, yes. For the agent's conversation, no. The conversation
of a Claude agent is a JSONL file Claude Code writes and resumes from; a Codex agent's is a rollout
under ~/.codex/sessions. The hub cannot put either into a database and replay it into the same
provider losslessly, let alone a different one; the provider's own resume is the only full-fidelity
path. So the database must hold an index of provider sessions and the hub's own text record of
turns, and must never be the thing an agent is resumed from when a provider session still exists.

The second correction is about files. Claude Code reads CLAUDE.md, .claude/agents/*.md, skills and
the memory folder from disk. Codex reads AGENTS.md. Antigravity reads its own config. If the
database becomes the source of truth for template text, the hub has to render files anyway, and
example loses the ability to edit a template in his editor and see it in a git diff. Keep template
text and the opinion document as markdown files in a git repository; keep the database as the
index, the metrics and the history. The files are what the CLIs read; the database is what the hub
reasons over.

### Entities

| Entity | Lives in | Holds | Notes |
|---|---|---|---|
| Template | markdown file, git-versioned (`~/.agent-hub/templates/<name>.md`) | frontmatter (name, version, status, extends, scope, provider/model/effort defaults, tools, knowledge pointers, caps) and a body in three sections: role, method, scope | Same format as today's definitions.ts, plus the new fields. A rendered copy in `~/.agent-hub/agents/` keeps `agent_types` and `.claude/agents` readers working. |
| Template version | git commit plus a `templates` row per (name, version) | commit sha, created_at, created_by (example, dreaming, orchestrator), supersedes, superseded_by, metrics snapshot | Immutable. An agent pins one. |
| Agent (long-lived identity) | SQLite `agents` | agent_id, name, template name and version, project (repo root), status (off, idle, running, retired), working memory path, last_active, born_at, harness last used, account last used | This is the row routing searches. It is not a provider session. |
| Agent session | SQLite `agent_sessions` | agent_id, harness, account, provider_session_id, transcript path, worktree, started/ended, turn count, ended reason | Today's agents.json record, one per provider session; an agent can have many (one per harness it has been run on). |
| Turn record | files (`runs/<agent_id>/turn-N.json`), indexed in SQLite `turns` | prompt, reply, stop reason, usage, structured, sha256 | Exists already (hooks.ts writes it). The index adds search. |
| Working memory | file (`runs/<agent_id>/memory.md`) | goal, current state, decisions taken, open items, files touched, next step | Written by the agent itself at the end of every turn, by instruction in every template. Capped (4 KB). This is what a copy or a cross-harness resume carries. |
| Message | SQLite `messages` (exists) | from, to, kind, body, delivery status | Add `wake_requested` and `delivered_by` (resume, hook, ws, acp_steer). |
| Routing decision | SQLite `routing_decisions` | query text, project, candidates returned with scores, choice made, chosen_by (hub, orchestrator, explicit), outcome (completed, overridden, reworked) | The evaluation set for routing accuracy grows from this. |
| Proposal | SQLite `proposals` | kind (template_add, template_remove, template_split, template_merge, template_retire, opinion_add, opinion_retire, knowledge_pointer), target, diff, evidence (episode ids, quotes), confidence, status (proposed, approved, rejected, applied, expired), created by which dream run | The dreaming pass writes these; example approves them. |
| Opinion entry | markdown file (`~/.agent-hub/opinions/example.md`) rendered from SQLite `opinions` | rule text, tier (core, situational by tag), reason, evidence refs, first_seen, last_confirmed, confirmations, supersedes | The file is what gets injected. The table is what decays and dedupes. |

### Versioning

Template text is versioned by git; the `version:` field in frontmatter is bumped by the tool that
changes the file and the commit records why (a proposal id or "example: manual"). An agent row pins
(template, version). Upgrading an agent to a newer version is an explicit action, done by routing
when it wakes an idle agent and finds its template has moved, and it is recorded on the agent row
so a behaviour change can be traced to a version change.

The opinion document is versioned the same way. Each rule carries an id so a template, a memory
entry or a proposal can reference it.

### What stays as files the CLIs already read

CLAUDE.md (global and per project), the memory folder, skills, .claude/agents, AGENTS.md. None of
these move. Two of them become generated outputs (see section 5). The hub never writes into a
project's CLAUDE.md; project rules belong to the project and to example.

## 3. Routing

### The decision ladder

The plan asks the hub to do "an accurate search" and decide between an existing agent, a copy of a
busy agent, a new agent from a template, or a brand new template. I would not let the hub decide
alone for the first several months, because the hub cannot judge fit; it can only produce
evidence. The orchestrator asking for help is an LLM with the task in front of it, and it is the
better judge given a short, honest candidate list.

So the hub offers `agent_route(task, project, hints)` and the ladder runs in two halves.

The hub's half is deterministic and cheap. It filters agents by project (the repo root of the
caller's cwd, with cross-project allowed only when asked), by status (idle first, then running,
never retired), and by template tags. It then ranks with full-text search over each agent's name,
working memory, template scope and the last five turn prompts, and over each active template's
description and scope. It returns at most five candidates, each with the evidence that produced
it: the agent's last task in one line, its project, when it was last active, which template and
version, whether it is running now and on what harness, how big its working memory is, and the
matched terms. It also returns a recommendation with one of three confidence levels and a reason,
and the top two templates if no agent fits.

The orchestrator's half is the choice. It calls `agent_dispatch` (or `agent_wake`) with the
`route_id` and its choice: resume that agent, copy that agent, new agent from that template, or
new template. The hub records the choice against the route so the decision can be scored later.

Four outcomes:

| Situation | What the hub does |
|---|---|
| Idle agent fits | Resume it on the harness and account the caller asked for; if the provider session is on a different harness, start a new session from template plus working memory plus the last K turns (see copy semantics). |
| Fitting agent is running | Offer a copy. Never steer a running agent with a second task; the README's "busy is an error" rule stays. |
| No agent fits, a template does | New agent from that template version, registered with project and name. |
| No template fits | New template in `draft` status, created from the caller's description plus the nearest template as `extends`. Drafts are not offered by routing to other callers until they have completed one task and survived one dreaming pass. A draft unused for 14 days is retired automatically. |

Explicit names bypass the ladder, as today.

### Accuracy, and how to know it

Routing accuracy is measurable, so measure it before trusting it. Build a labelled set from the
transcript audit: every past agent_dispatch and agent_ask whose prompt and outcome are visible,
labelled with which agent or template should have handled it (the one that did, unless the
transcript shows it was wrong). Fifty to a hundred items is enough to start; grow it from
`routing_decisions` where the orchestrator overrode the recommendation.

Three numbers, reported nightly:

| Metric | Meaning | Gate |
|---|---|---|
| Top-1 hit | the recommendation was the labelled answer | informational |
| Top-3 hit | the labelled answer was in the candidates | the hub may auto-pick without an orchestrator confirmation only when this is at or above 90% over the last 30 days |
| Override rate | orchestrators chose something not recommended | above 25% means the ranking is misleading; drop back to recommend-only |

Until the gate is met, the hub recommends and the orchestrator chooses. After it is met, the hub
may pick when confidence is high and still report what it picked and why; an orchestrator can
always override. This also keeps the behaviour explainable, which matters when a wrong resume
causes an agent to mix two tasks.

Fallbacks: if the daemon is down, routing degrades to today's behaviour (explicit names, templates
by file). If full-text search finds nothing, the hub returns the two most recently active agents
in the project and the project's default template, labelled as "no match", rather than nothing.

### Copy-on-busy, and what is lost

The plan says a copy of the busy agent's transcript should be made and used with the new model.
The hub can already do a version of that (`context.from_agent`, 64 KiB, text only). It is lossy
in ways that matter, and the loss is worse across harnesses.

What a copy can carry: the hub's turn record (what was asked, what was replied, as text), the
working memory file, the files the agent touched and its worktree, the template and the opinion
document.

What a copy cannot carry: anything the provider holds and the hub never saw. For Claude that is
tool results that were not echoed into the reply, thinking, the system preamble, cached prompt
state, and permission decisions. For Codex it is the same plus the sandbox state. An in-flight
turn is not copyable at all. A Claude transcript replayed into Codex arrives as "Asked / Replied"
pairs in one user message; Codex has no idea which lines it wrote, and will not treat them as its
own commitments.

So the default copy should not be a raw transcript. It should be the working memory file plus the
last five turns, under a heading that says "you are taking over this task from another agent;
this is its own summary of where it got to". That is small, harness-neutral, and it is the same
thing a human hands over. The raw transcript copy stays available for the same-harness case, where
the provider's native fork does it properly: Claude Code has `--fork-session` on resume, Codex has
`codex fork`. The hub should use those when harness and account match, and the handoff brief
otherwise.

Working memory is the piece that makes this work, and it is cheap: every template ends with the
instruction to rewrite `memory.md` at the end of each turn in a fixed shape (goal, state,
decisions, open items, files touched, next step; 4 KB cap). The hub checks the file changed after
each turn and marks the agent `memory_stale` when it did not, which the dreaming pass reports.

## 4. Template lifecycle for the long term

This is the part example asked for most, so it gets the most detail. The guiding rule: a template is a
way of working, not a store of knowledge. Knowledge goes in files the template points to (a
project's docs, a runbook, a design note). The moment task facts start accumulating inside a
template body, the template is doing the wrong job and will bloat no matter how strict the
nightly pass is.

### What a template is

A template body has three sections and hard caps.

| Section | Content | Cap |
|---|---|---|
| Role | who this agent is, in one paragraph | 120 words |
| Method | how it works: numbered rules, each one line, each with a reason | 20 rules |
| Scope | what it handles, what it does not, and which template to hand the rest to | 80 words |

Frontmatter carries `knowledge:` (a list of files or directories to read first; 15 entries at
most), `extends:` (one base template at most, one level deep), `tags:`, provider and model
defaults, `tools`, `version`, `status` (draft, active, superseded, retired), and `scope_not`
(templates it explicitly does not overlap).

Total body cap 12 KB. A proposal that would breach a cap must name what it removes. The caps are
the first line of defence against bloat and they are enforced by the loader, not by the dreaming
pass's good judgement.

Method rules carry metadata in the table, not in the file: `first_seen`, `last_confirmed` (the
last episode where the rule visibly guided behaviour), `confirmations`, and `source` (example,
dreaming, manual). The rendered file shows the rules; the metadata drives decay.

`extends:` exists so that shared method text is written once. A `reviewer` base template holds
the ten rules every reviewer follows; `reviewer-security` and `reviewer-migration` extend it
with their own five. This is the main structural defence against two templates drifting into
near-duplicates: the common part is literally one file.

### Signals that a template is overloaded

The plan says "when an agent's knowledge is overloaded the hub splits the template". I would
change both halves of that sentence. What overloads is the live agent (its working memory and
transcript), and the fix for that is a fresh agent or a reset of memory, not a template split. A
template is overloaded when it is doing two jobs, and the signals for that are measurable:

| Signal | Measured how | Threshold to raise a split proposal |
|---|---|---|
| Size cap breached | loader | any breach, immediately |
| Scope spread | cluster the template's last 30 days of episodes by project and by the file-path prefixes touched; two clusters whose file sets overlap under 20% (Jaccard) and each with at least five episodes and at least 25% of the total | seven consecutive nightly runs |
| Split method usage | dreaming attributes each episode to the method rules it used; two rule subsets that are never used in the same episode | seven consecutive runs |
| Override rate | orchestrators pick this template and then override persona, model or tools on more than 30% of dispatches | 30 days |
| Rework rate | tasks from this template re-dispatched within 24 hours with a correction, above the median of active templates by two times | 30 days |

Only the first is applied without a human. The others produce proposals.

### The split

1. The dreaming pass computes the two clusters and names them from their dominant project,
   path prefixes and task verbs.
2. It writes a proposal with three bodies: a base (role plus the method rules used by both
   clusters), and two children that `extends:` the base, each with its own cluster's rules,
   knowledge pointers and scope statement. The children's `scope_not` name each other.
3. The proposal shows which recent episodes would have routed to which child, so example can see
   whether the split is real.
4. On approval the old template becomes `superseded_by: [a, b]`. Live agents keep their pinned
   version; the next time one wakes idle, routing offers the better child by the same clustering
   and records the upgrade.
5. A split is never automatic. It changes who answers what, which is a product decision.

### Merge

Raise a merge proposal when two active templates co-occur in the top three of routing more than
half the time either appears, and the orchestrator's choice between them shows no outcome
difference; or when their bodies overlap heavily (over 60% of method rules equivalent by similarity,
or the `extends:` base holds nearly everything); or when one has fewer than three uses in 30 days
and the other's scope covers it. The proposal is a merged body with the diff from each parent.
Both parents become `superseded_by` the merge.

### Retire

Retire automatically when a template has had no dispatch in 60 days and no agent pinned to it is
idle (as opposed to off). Retire by proposal when its completion rate is below the floor (half the
median) for 30 days. Retired templates stay in git and in the table and can be revived by a
proposal or by example; their agents are archived, not deleted.

### Quality metrics per template

Shown in `agent_types` and in the nightly report, computed over 30 days:

| Metric | Definition |
|---|---|
| Uses | dispatches and wakes |
| Completion rate | episodes ending in a `result` message or an orchestrator marking done, over all episodes |
| Rework rate | same task re-dispatched within 24 hours |
| Override rate | caller overrode a template default |
| Mean turns to done | turns per completed episode |
| Cost per completed task | tokens, from usage records |
| Correction count | messages from example or an orchestrator that the dreaming pass classifies as a correction |
| Memory discipline | share of turns after which memory.md changed |

### Keeping the dreaming pass strict

The 04:00 pass is where bloat enters if anywhere, so its rules are the strictest in the design.

Inputs. The hub's own turn records, working memory files, messages and routing decisions for the
day, for sessions registered with the hub. Raw CLI JSONL is read only for registered sessions, and
only for the fields the hub records anyway. example's own interactive sessions are not inputs unless he
opts a session in, except for the one-time bootstrap audit.

Process. A Sonnet worker summarises each episode into a fixed shape (task, outcome, rules used,
rules contradicted, corrections received, facts learned, with quotes). A stronger model (Opus or
Fable, as example's rule has it) judges the summaries against the admission criteria and writes
proposals. No model in the pass edits a template directly; it writes a proposal row and a diff.

Admission criteria for a template change. All must hold:

1. Evidence from at least two distinct episodes, or one episode plus an explicit correction from
   example. Quotes and episode ids are attached.
2. The change is a method rule or a scope statement. A fact about one task is not admissible; it
   goes to a knowledge pointer proposal (add this file to `knowledge:`) or to the project's own
   docs.
3. Not already covered: similarity against existing rules in the template and its base under a
   threshold, otherwise it is a reword proposal, not an addition.
4. Fits the caps, or names the rule it replaces.
5. Written as an instruction with a one-line reason.
6. Does not contradict an existing rule, or says which wins and why. Contradictions are never
   auto-applied.

Caps on the pass itself: at most three proposals per template per night, ten in total, and a
token budget that stops the pass rather than overruns. If the budget is hit, the report says what
was not examined.

Decay. A rule unconfirmed for 90 days is proposed for removal. A knowledge pointer whose file no
longer exists is removed automatically. The pass also checks every active template pair for
overlap and reports pairs above threshold as merge candidates.

Human review gates. Three classes:

| Class | Examples | Who applies |
|---|---|---|
| Safe | add a knowledge pointer; remove a dead pointer; reword a rule with the same meaning (similarity above 0.9); retire a 60-day-unused draft | hub, at the end of the pass, with a line in the report |
| Reviewed | add, remove or replace a method rule; change scope; change defaults; any opinion change | example, from a weekly batch |
| Structural | split, merge, retire an active template, new base template | example, from the same batch, with the episode re-routing table |

example's review surface is one short list in the place he reads decisions, each item in his
preferred shape (problem, recommended change, tick boxes with the recommended one first), batched,
never one at a time. That matches his existing rules on decisions and keeps the pass from becoming
a daily chore. Anything not answered within 30 days expires and is listed in the next report as
expired, not re-asked.

Rollback. Every applied change is a commit. Reverting a template to its previous version is a
one-line action, and the agent rows record which version each was pinned to, so a regression can
be traced to a version and the version undone.

Canary. A new version of an active template with more than ten uses a month is used for a fifth
of new dispatches for seven days before becoming the default, and the report compares the two
versions' metrics. This is the practical defence against a plausible-looking rule that turns out
to make the agent worse.

## 5. example's opinion context

### Build it from the audit

The bootstrap is a one-time read of the 3,281 transcripts on example, as example asked. Shape it as
map and reduce, because a single session cannot read 4.8 GB.

Map (Sonnet workers, one per project directory, in cloud lanes): for each transcript, extract two
things. Corrections: a user message that follows an assistant action and redirects it (markers
like "no", "don't", "why did you", "I said", "stop", "instead", and any message that repeats an
earlier instruction). Repeated instructions: imperative user messages whose normalised form appears
in three or more sessions. Each item is emitted with the session id, date, the quote, and the
assistant action it responded to. Secrets and customer data are redacted at this stage by pattern
(login codes, tokens, emails, anything from mcp-db output).

Reduce (Opus or Fable): cluster items into candidate rules; for each rule write the instruction,
the reason in example's words where a quote gives one, the evidence list, the date of the latest
statement, and a confidence from frequency and recency. Resolve contradictions by recency (the
later explicit statement wins) and note the earlier one as superseded. Emit at most 60 rules.

example reviews that draft once, in one sitting, and what survives becomes version 1 of
`opinions/example.md`.

The existing example-mode skill and the 50 memory files are a second input to the reduce step, and a
check on it: each of the skill's 21 rules should reappear in the draft or be explained as absent.

### Keep it short

Three tiers, and only the first is always injected:

| Tier | Where it goes | Cap |
|---|---|---|
| Core | every dispatch, before the template persona | 25 rules, 1,000 words |
| Situational | loaded by tag when the template or the task names it: bug investigation, design, PR and review, CI and runners, security, Linear and reporting | 10 rules per tag |
| Project | not in the opinion document at all; goes to that project's CLAUDE.md or memory | n/a |

Rules are written as instructions with a reason, in plain prose, in example's own phrasing where a
quote exists ("it has to be the root root cause that we fix"). No bold labels, no dashes, since
that is itself one of his rules.

### Resolve contradictions and keep it current

Each rule has `supersedes:` and a dated source. When the dreaming pass finds a correction from example
that contradicts a rule, it proposes a replacement with both quotes; it never silently flips.
When two recent statements conflict and neither clearly supersedes, that is one of the few things
that goes to example as a question, batched.

Admission to the opinion document is stricter than for templates: a correction by example himself
(not by an orchestrator) in at least two episodes, or one correction plus one memory entry saying
the same thing. Decay: a rule with no confirmation in 120 days is listed for example as "still true?"
rather than removed, because opinions do not expire the way method rules do.

### Relation to CLAUDE.md, the memory folder and example-mode

Do not replace any of them, and do not maintain a second copy by hand. Make two of them generated
outputs of the opinion store, and keep the third as the capture channel.

| Today | Role in the new design |
|---|---|
| Global CLAUDE.md working rules | A marked block (`<!-- opinions:core -->` to `<!-- /opinions -->`) is regenerated from the core tier whenever the store changes. Everything outside the markers stays example's hand-written text. |
| example-mode SKILL.md decision rules | The numbered rules section becomes a generated block from the core and the "decisions" situational tier. The triage gate and the question format stay hand-written. |
| Memory folder | Stays the capture channel: agents keep writing feedback memories exactly as now. The dreaming pass reads new memory files as evidence; a memory that gets promoted into a rule gets a `promoted_to:` line, and MEMORY.md keeps its pointer. Project memories are never promoted. |

Feeding the whole memory folder to every agent would be the wrong move: it is 50 files of mixed
project state and preference, much of it stale by design. Agents get the rendered opinion
document; the memory folder stays with the Claude sessions that use it.

One more thing the audit should check: whether a rule in the memory folder is contradicted by a
later transcript. Several memory entries carry "update 27 Nov overrides the earlier part"; the
store makes that explicit with `supersedes:` instead of prose.

## 6. Wake without timers

### What each harness supports today

Checked on this machine on 2 December 2026 (Claude Code 2.1.334, Codex CLI 0.165.0; the
Antigravity CLI was not on PATH in the shell used, so its rows are from the README and marked).

| Harness | Cold start | Resume an idle session with a message | Reach a running session | Hooks the hub can use | Notes |
|---|---|---|---|---|---|
| Claude Code, either account | `claude --bg -p "<prompt>"` with `CLAUDE_CONFIG_DIR` for example; or ACP via claude-agent-acp (exists) | `claude --bg --resume <id> -p "<msg>"` continues the session under the same id, or starts a copy and says so if it is already running; `--fork-session` for a true copy | No inbound channel to an interactive turn. Outward only: the Monitor websocket on the event bus. | SessionStart, Stop, UserPromptSubmit, PreCompact and others in settings.json; a Stop hook can return a block decision with a reason, which makes the session continue with that reason as input (documented in the Claude Code hooks reference; re-verify the exact field names against the current docs before building) | `claude agents`, `attach`, `logs`, `stop`, `rm` manage background sessions. |
| Claude cloud | `claude --cloud "<description>"` | `claude -p "<msg>" --cloud session_<id>` (verified 18 Nov on both accounts) | Same command | None reachable from the hub | No completion callback to a loopback daemon; see section 7. |
| Codex | `codex exec "<prompt>"`; or ACP via codex-acp (exists) | `codex exec resume <id> "<prompt>"`; `codex fork` for a copy | `codex queue` queues a message for an existing session (UNVERIFIED that it wakes an idle one; test it); ACP steer for hub-spawned agents | `notify` command in config.toml runs on turn completion (UNVERIFIED against 0.165.0) | `codex app-server` and `codex agents` are a shared local daemon; `codex doctor` exists. |
| Antigravity | `agy acp` via ACP (exists) | ACP session/load if the adapter advertises it (UNVERIFIED) | ACP steer only for hub-spawned agents | None known | Interactive agy sessions are opaque to the hub until probed. |
| OpenCode | exists in wake.ts | `POST /session/:id/prompt_async` | same | n/a | Not in use; see section 8. |

### The design

Every wake is a message. The daemon already has the mailbox; what is missing is a delivery method
per harness and the registration that lets the daemon know how to reach a session. Four pieces:

Registration. Every session that can be woken must be in the `sessions` table with a `wake`
record: harness, account, provider session id, cwd, and the method the daemon may use. Hub-spawned
agents register themselves (they do today). Interactive Claude sessions register through a
SessionStart hook that posts to the daemon (session id, cwd, account) and a Stop hook that marks
the session idle. Codex sessions register through `notify` if it works, otherwise through the
app-server listing. Antigravity sessions register only when hub-spawned until its CLI is probed.

Delivery. When a message is enqueued the daemon tries, in order: the live channel if one is open
(ACP steer for a hub-spawned agent, websocket if the session is monitoring); the harness resume
command if the session is idle (`claude --bg --resume`, `codex exec resume`), run detached with
the message as the prompt, which is a cold wake of an idle session; and otherwise the inbox, with
the Stop-hook drain below. Each delivery records `delivered_by` so a failure is visible in
`session_inbox`.

The Stop-hook drain. This is the piece that removes timers from Claude orchestrators. When a
Claude session finishes a turn, its Stop hook asks the daemon for unread messages once. If there
are none, the session stops as normal. If there are, the hook returns a block decision whose
reason is the message, and the session continues with it. No polling, no sleep loop, no Monitor
needed for the common case. An orchestrator that dispatched three agents and has nothing else to
do simply ends its turn; the first agent to finish wakes it. The hook has a two-second budget and
fails open.

Cold start. Starting an agent from off is what the hub does today with ACP, plus the template and
working memory as context. The only new part is doing it on a specific account and harness chosen
at wake time, which the provider table already allows (example is a provider entry with
`CLAUDE_CONFIG_DIR`).

Two Claude accounts: both are harnesses in the table, with their own config dir, their own
`.claude.json` MCP entry, their own settings.json hooks and their own session list. The daemon
tags every session with the account so a resume runs with the right `CLAUDE_CONFIG_DIR`.

### Enforcement

The plan asks that every CLI on the machine be set up with the hub. Three mechanisms:

`agent-hub doctor` (a script and a hub tool). It checks: each installed CLI's MCP config names the
hub with `AGENT_HUB_CLIENT_CLI` set; both Claude accounts' settings.json carry the SessionStart and
Stop hooks; the daemon answers on its port and the token file is readable; the nightly archive
task and the dreaming task are registered and ran within 48 hours; node is 22 or newer; the
templates repository exists and is clean. It prints one line per check and the exact fix command.

`sync-cli-configs.mjs --apply` becomes the fix. Today it misses two things the plan needs: the
second Claude account's `.claude.json` (it only writes `~/.claude.json`), and hooks in settings.json
for either account. Extend it to both.

Startup check. The hub runs doctor in the background at startup, like the update check, and
reports the result in `agent_status` as `install_health`. The manager session's template tells it
to refuse dispatch to a harness whose check failed and to say what to run. That is the enforcement
example asked for: not a hard block in the hub, which would strand a session, but a visible refusal
with the fix attached.

## 7. Cloud dispatch

| Provider | What exists | What is plausible now | Defer |
|---|---|---|---|
| Claude | `claude --cloud` creates a session; `claude -p "<msg>" --cloud session_<id>` messages it; RemoteTrigger routines on a schedule. Cloud cannot reach local Azure, Cosmos or the databases (example's memory). | A `claude-cloud` provider that dispatches via the CLI, records the session id, and reads completion from the session's PR or branch via `gh`. One bounded status check per wake, not a loop; accept that cloud completion is the one place a timer remains until a public relay exists. | A public relay the cloud session can POST to, which would need a tunnel or a hosted endpoint; not worth it until cloud lanes are the majority of work. |
| Codex | `codex cloud exec`, `status`, `list`, `diff`, `apply`, marked experimental in 0.165.0. | A `codex-cloud` provider on the same shape as Claude's: submit, record the task id, read status and diff, apply locally into a worktree. | Anything that depends on the experimental surface staying stable. |
| Antigravity | The adapter advertises an `agent-platform` auth method, which suggests a hosted mode. UNVERIFIED; nothing on this machine shows a cloud dispatch command. | Probe `agy` for a remote or platform subcommand; if one exists, same provider shape. | Build nothing until probed. |

The provider shape is the useful outcome: a cloud provider is one that cannot be steered and whose
result arrives as a branch or PR. The hub treats it like any other agent for routing, registry and
working memory (the working memory file is committed on the branch so the next wake can read it),
and only the delivery method differs.

## 8. What to cut or simplify

The audit numbers are the argument: 17 of 22 tools were never called by Claude in 3,281 sessions.
PR #23 proposes nine. This plan reuses most of the machinery under those tools and makes some of
the surface obsolete.

| Existing piece | In this plan |
|---|---|
| definitions.ts, `agent_types`, `agent_type` on dispatch | Reused as the template loader and rendered-file format, extended with the new frontmatter fields. |
| context.ts (`text`, `files`, `from_agent`) | Reused: the opinion document and the handoff brief go in as `text`; `from_agent` is rewired to read the turn index instead of requiring a live agent. |
| session-db, session-daemon, uplink, `parent_message`, `child_reply`, `session_inbox` | Reused as the mailbox and registry. `session_tree` and `session_list` fold into `agent_status`. |
| hooks.ts (`onTurnEnd`, marker files, webhook) | Reused: turn end is where working memory is checked and the turn index updated. |
| `run_id`, worktree isolation, `agent_resume`, claims | Reused unchanged. |
| migrate-runs.mjs and the 03:30 archive task | Reused; the 04:00 dreaming task runs after it and reads the archive paths from the index. |
| sync-cli-configs.mjs | Reused and extended (second account, hooks). |
| event bus (8787) and `agent_events` | Obsolete as a separate server once the daemon (8786) carries websocket subscriptions, which it already does. One process, one port. Keep the websocket; drop the tool. |
| `agent_wake` with OpenCode and webhook targets | Obsolete as a user-facing tool. OpenCode is not in use. Wake becomes a daemon delivery method, and the tool name is reused for "wake this agent with this message". |
| `agent_permission`, `agent_release_claim`, `agent_auth`, `agent_update`, `hub_version` | Hide behind one `agent_admin` tool, as PR #23 suggests. |
| `agent_ask` personas and chat mode | Subsumed by templates (a debate partner is a template with `tools: none`). Keep the tool; stop documenting personas as the primary way to shape an agent. |

Resulting surface: `agent_ask`, `agent_dispatch`, `agent_send`, `agent_wait`, `agent_status`,
`agent_transcript`, `agent_stop`, `agent_types`, `agent_admin`, plus `agent_route` and
`agent_wake`. Eleven, of which an orchestrator uses six in a normal day.

## 9. Risks

Cost. Every wake is a model turn and every template-born agent reads the opinion document and its
knowledge pointers on every cold start. Keep the core tier at 1,000 words, cap knowledge pointers,
and prefer resume over cold start (a resumed Claude session reuses its cached context). The
dreaming pass is the other cost centre: summarise episodes at turn end incrementally (Sonnet, one
call per episode when it ends) so the nightly judge reads summaries, not transcripts, and give the
pass a hard token budget.

Runaway agents. Agents waking agents is a cycle waiting to happen. Keep the nesting depth cap,
add a per-run wake budget (an agent may wake at most N others per hour, and a run_id at most M in
total), a wake rate limit in the daemon, and a kill switch file the daemon checks before any
delivery. Quiet hours for non-urgent wakes are cheap to add and worth it on a machine example also
works on.

Privacy of transcripts. The transcripts contain dev login codes, tokens, customer names from
database queries, and example's private conversations. Three rules: the dreaming pass reads hub turn
records and summaries, not raw JSONL, except in the bootstrap; a redaction pass runs before any
text leaves a worker; and the opinion document and templates contain rules and references, never
quoted task content, because they are injected into GPT and Gemini sessions too.

Context poisoning. A bad rule learned from one bad day would reach every agent the next morning.
The evidence thresholds, the human gate for every non-safe class, the caps, git versioning with
one-line rollback, and the canary for busy templates are the defences. The one to insist on is the
canary: it is the only one that catches a rule that reads well and works badly.

Lock-in. Templates and opinions are markdown in git; the handoff brief is harness-neutral; the
database is an index that can be rebuilt from files. The Claude-specific parts (hooks, `--bg`,
`--resume`) are delivery methods behind the daemon, not the model of the system, so a harness that
changes its CLI breaks one delivery method and nothing else.

One risk the plan does not mention: the manager session itself. A single long-running Claude
session accumulates context and compacts; its view of the projects will drift from the registry.
Make the manager stateless about projects: it reads the registry each turn (`agent_status` for
orchestrators) rather than remembering, and its working memory file is the only thing that
survives a restart.

## 10. Roadmap

Each milestone has an acceptance test an agent can run. The first proves the idea in about a
week and needs no new infrastructure.

| Milestone | Builds | Acceptance test |
|---|---|---|
| M0 Templates and opinions v1 | Template format with caps and `extends:`; rendered files; `opinions/example.md` v0 made by hand from the example-mode rules (20 rules); every dispatch from a template gets the core tier as context; the memory.md instruction in every template | A dispatch with `agent_type: reviewer` on Codex and on Claude: the agent can state three of example's rules when asked, and `memory.md` exists after turn 1. A template over the cap fails to load with the cap named. |
| M1 Working memory and handoff | Turn index in SQLite; `from_agent` reads it; `agent_handoff` creates a copy on another harness with memory plus last five turns; native fork when harness matches | A Claude agent is told a fact in turn 2; a Codex copy made while it is busy answers a question about that fact; the copy's first message shows the handoff heading. |
| M2 Registry and routing | `agents` and `agent_sessions` tables; `agent_route` with candidates and evidence; `routing_decisions`; labelled set of 50 from the audit; nightly accuracy numbers | Top-3 hit at or above 90% on the labelled set; an idle agent in another project is not offered without the cross-project flag. |
| M3 Wake | SessionStart and Stop hooks for both Claude accounts; daemon delivery by resume; Stop-hook drain; doctor and sync extended; event bus folded into the daemon | A Claude orchestrator dispatches a Codex agent and ends its turn with no Monitor and no wait. When the agent finishes, the orchestrator continues within 30 seconds and names the result. Doctor reports green on both accounts and Codex. |
| M4 Dreaming, report only | 04:00 task on example; episode summaries at turn end; nightly report with proposals and evidence; nothing applied | Two weeks of reports. example accepts at least 70% of reviewed-class proposals in the batch; any proposal without two episodes of evidence is a bug. |
| M5 Dreaming, applied | Safe class applies itself; example's weekly batch; decay; overlap report; split and merge proposals; canary | A seeded duplicate template is reported as a merge candidate within one run; a rule unconfirmed for 90 days appears as a removal proposal; a canary version with worse rework rate does not become default. |
| M6 Manager and cloud | Manager and orchestrator templates; manager reads the registry each turn; `claude-cloud` and `codex-cloud` providers | example asks the manager for the status of two projects and gets two orchestrators' working memory summaries without either having been running; a cloud dispatch ends as a PR the registry knows about. |

The bootstrap audit (section 5) runs in parallel with M0 and M1 on example and does not block
them; M0 ships with the hand-made opinion v0 and M2's labelled set is the audit's second output.

## 11. Open decisions for example

Each with my recommended answer first.

1. Source of truth for template and opinion text: markdown files in a git repository, with the
   database as index (recommended), or database rows with rendered files. Recommended because example
   and the CLIs already read files, and a proposal becomes a diff he can read.

2. What applies without you: only the safe class (knowledge pointers, dead pointer removal,
   same-meaning rewording, draft retirement), everything else in a weekly batch (recommended), or
   nothing automatic for the first quarter. Recommended because the safe class is what fills a
   backlog otherwise, and it is reversible by one revert.

3. Dreaming inputs: hub-registered sessions only (recommended), or every transcript on disk every
   night. Recommended for privacy and cost; the full read is a one-time bootstrap.

4. Copy of a busy agent: working memory plus last five turns as the default, raw transcript only
   via native fork on the same harness (recommended), or raw transcript always. Recommended because
   the raw copy is lossy across harnesses in ways the receiving model cannot see.

5. Who picks the agent: the hub recommends and the orchestrator chooses until top-3 accuracy is
   90% on the labelled set, then the hub may auto-pick with override (recommended), or auto-pick
   from day one.

6. Cloud completion: accept one bounded status check per cloud wake (recommended) rather than
   building a public relay now.

7. Opinion document into non-Claude providers: yes, with the rule that it holds instructions and
   references only, never task content (recommended), or Claude-only.

8. Where the manager lives: an interactive local Claude session on the primary account, stateless
   about projects between turns (recommended), or a cloud session.

9. Fold the event bus into the daemon: yes (recommended). It drops OpenCode push wake, which the
   audit shows unused.

10. The numbers: template body 12 KB, 20 method rules, 15 knowledge pointers; core opinions 25
    rules and 1,000 words; 10 proposals a night; 90-day decay for method rules and 120 for
    opinions; canary at a fifth of dispatches for seven days. Recommended as starting values to
    tune after M5, not to debate before it.

## Things marked UNVERIFIED in this review

To be checked by whoever builds M3 and M6, with the source that settles each:

- Claude Code Stop hook: that a block decision with a reason continues the session with that
  reason, and the exact JSON field names. Source: the Claude Code hooks reference in the docs.
- `claude --bg --resume <id> -p "<msg>"` on an idle interactive session: that it continues the same
  conversation and the interactive window sees the turn. Source: run it.
- `codex queue` waking an idle session, and `notify` in config.toml on 0.165.0. Source:
  `codex queue --help` and the Codex config reference.
- Antigravity: session load or resume over ACP, any cloud or platform dispatch command. Source:
  `agy --help` and `agy acp` capability advertisement.
- Full-text search: that Node 22's bundled SQLite is built with FTS5. Source: `PRAGMA
  compile_options` through node:sqlite.

## Appendix: example's plan, verbatim (2 December 2026)

Something I wanted to speak to you about is to add some more features and make using mcp agent hub easier. Right now it already can allow any CLI to make new sessions of any other CLI. What I want to achieve is:
Automatically seperate context to maintain long memory agents templates on the computer with different knowledge bases, and when an agent's knowledge is overloaded the agent hub splits the agent template into two seperate agents templates. These agent templates and also real agent's context live in a database, and when evoked the evoker can choose which harness/model is used to operate on this pre-existing context, whether from an existing agent (check if it is running first, if running makes a copy) or a template (start the fresh session off the template). The context templates should be constanlty improved, and whenver a session wants to spawn an agent mcp agent hub is responsible of doing a accurate search of whether if there is an existing agent that will be good for this task? Or if not make a new agent and what template to use? And if the agent good on this task is already working on something else then a copy of the agent's transcript should be made and be used with the new model we are using to perform this task.

My image of the workflow I want is in the future I want a long running claude session helping me manage between proejcts and orchastrators that I can talk to where the orchastrators for each project or thing that i am working on is directed by the long running claude manager session. Orchastrators are able to pick agents whether existing or new, and agents are also able to talk to each other. Agents are default off unless evoked, and they will be usually off unless woken by another session. At 4 am Toronto time everyday we run a big audit/dreaming activity where we look at each agent's transcripts for that day and decide in a strict manner whether if there are anything good to add to context (this should be strict to avoid bloating agent contexts with unecessary information) and we should also upkeep a basic context to pass to agents that forms my opinion on things and direct agents what to do in different situations. i.e. in bug investigations push hard for finding the root cause and it has to be the root root cause that we fix. This could also be other things like how we design things, etc. To start this document off we can start with an audit using example account to read all transcripts on my computer and gather what do I keep saying and how do I keep reacting to different situations? As of agent templates we need to think of a mechanism for them to be organically created and maintained. We can start a similar audit to get starter templates but your focus should be how to maintaining them for a long term. Pass this to a Fable agent from example to think about and for it to look over my entire plan and give suggestions/improvements.

For this to work we need agent hub to require all CLIs be setup with agent hub on one's computer, whether claude, codex, agy, etc. and for situations like us both claude accounts should have this setup. We need the ability to start a session from cold, or activate a session not actively working when an agent is done so we do not rely on timers to check and make sure progress does not hang because of communication. We should also be able to include the ability to dispatch agents in cloud (on my computer there is only claude but this ability should be done for agy and gpt as well). For everything we need to find mechanisms to enforce this, whether through scripts, direct calling of CLIs or whatever.

Given this goal and process, immediately also send a example subagent to update the readme with what the behavior is, etc. and this subagent should use the humanize and impeccable skill to simplify so the readme is intuitive and covers all the features and how this is designed to work without going into too much of technical detail so anyone can use when we opensource this.
