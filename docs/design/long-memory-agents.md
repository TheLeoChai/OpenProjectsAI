# Long-memory agents, templates and wake: design review

Review of example's plan of 2 December 2026 (verbatim in appendix A), revised the same day after his
rulings on the first draft (verbatim in appendix B). Written against the hub at commit d9fab85 and
the usage audit of the same day: 3,281 Claude transcripts across both accounts, in which Claude
called agent_send 188 times, agent_wait 64, agent_dispatch 51, agent_status 16, agent_ask 10, and
the other 17 tools never.

The rulings settle most of what the first draft left open. Where this revision still disagrees
with the plan it says so in place. Spots the separate verifier is checking are marked UNVERIFIED
and left as they are until its results arrive.

## 1. The target system

example talks to one long-running manager session. The manager does not do project work; it keeps
the list of projects, knows which orchestrator owns each, routes example's requests to them, and
reports back. It is a local interactive session on example's main Claude account by default, and it
can be any provider: a Gemini or Codex manager uses the same hub tools, the same opinion document
and the same memory tiers, because all of those are owned by the hub, not by the CLI.

Each project has one orchestrator. An orchestrator is a long-lived identity, not a long-running
process: it has a name, a template it was born from, three tiers of memory in the hub's database,
and a provider session it can be resumed into. It is off whenever nothing is asked of it. When the
manager, another orchestrator, or a finishing agent sends it a message, the hub wakes it, it
works, it goes back to sleep.

Under each orchestrator are agents. An agent is the same kind of thing one level down: born from
a template, carrying its own three-tier memory, run on whichever harness and model the caller
chose at wake time (Claude on either account, Codex, Antigravity, Cursor, cloud lanes of any of
them), and off unless woken. Agents message each other and their orchestrator through the hub's
mailbox; the message is what wakes the recipient.

Templates are the reusable starting points: a role, a working method, a scope, pointers to the
knowledge the role needs, and defaults for harness and model. They are versioned rows in the
hub's database. A new agent is born from a template version and keeps that pin until the nightly
pass moves it.

Across all of this sits one short document of example's opinions: how he wants bugs investigated,
designs made, PRs written, decisions escalated. Every agent on every provider gets it, rendered
the same way.

Every night at 04:00 Toronto an orchestrator with helper agents reviews every session the hub saw
that day, every session on the machine being registered, and learns from them under strict
evidence rules. It applies its own changes, logs each one with its evidence, tunes the system's
limits, and restarts the pipeline without interrupting agents still working.

The hub's job is five things: the registry (projects, templates, agents, sessions), routing (which
agent for this task, by rules, project first), wake (make the chosen agent run on any harness
without timers, locally or in the cloud), memory (three tiers, enforced on every provider by the
hub itself), and consolidation (the nightly orchestrator and its guards).

## 2. Data model

### example: rows, not files

example ruled that templates live in database rows, because this is personal use and he wants to see
how well it works before anything company-wide. The same goes for agent memory and the opinion
document. The hub's SQLite database (`~/.agent-hub/sessions.db`, already in WAL mode under the
daemon) is the source of truth for all of them.

What stays with the provider is the provider session itself: Claude Code's JSONL, Codex's
rollouts. The hub cannot replay those into a provider losslessly, so the database indexes them and
holds the hub's own record of every turn, and an agent is resumed through the provider's own
resume whenever its session still exists. When it does not, or when the harness changes, the hub
rebuilds context from the memory tiers (section 4).

### How example still inspects and diffs

Three things make rows as readable as files were:

| Mechanism | What it gives |
|---|---|
| History tables | Every table that the nightly pass can change (`templates`, `opinions`, `agent_memory`, `limits`, `projects`) has a `_history` twin: full previous content, the diff, who changed it (example, dream run id, orchestrator agent id), the evidence ids, and a reason line. Nothing is updated in place without a history row. |
| Export | `agent-hub export [--since <date>]` writes the current rows as markdown under `~/.agent-hub/export/` (one file per template, one per opinion tier, one per agent memory, one `CHANGES.md` per dream run) and the nightly pass runs it after applying changes. example can open the folder, grep it, or keep it in a private git repository if he wants `git diff`; the export is derived, never read back. |
| `agent_admin(action: "history" | "diff" | "show")` | The same from inside any session: show a template or opinion as it is now, as it was at a date, or the diff between two versions, with the evidence. |

Rendered definition files under `~/.agent-hub/agents/*.md` are written from the rows at hub
startup and after each dream run, so `agent_types`, `agent_type:` and any `.claude/agents` reader
keep working. They carry a header saying they are generated.

### Entities

| Entity | Table | Holds |
|---|---|---|
| Project | `projects` | project_id, name, description, identity keys (git remote URLs, normalised), roots (paths and worktrees seen), aliases, owner orchestrator agent_id, status, created_at |
| Template | `templates` | name, version, status (draft, active, superseded, retired), extends, tags, role, method (ordered rules with per-rule first_seen, last_confirmed, confirmations, source), scope, scope_not, knowledge pointers, provider and model and effort defaults, tools, metrics snapshot |
| Agent | `agents` | agent_id, name, template name and version, project_id, managed_by (the session or agent that created it), status (off, idle, running, retired), last_active, harness and account last used, compacted_through turn |
| Agent memory | `agent_memory` | agent_id, tier (high, mid), content, token_count, updated_at, updated_by (agent tool call, memory worker, compaction) |
| Agent session | `agent_sessions` | agent_id, harness, account, provider_session_id, transcript path, worktree, started and ended, turn count, ended reason, token totals |
| Turn | `turns` | agent_id, session, index, prompt, reply, stop reason, usage, structured, sha256, token_count; this is the low tier |
| Message | `messages` (exists) | from, to, kind, body, delivery status, delivered_by (acp_steer, ws, resume, hook_drain, cloud_push, tunnel) |
| Routing decision | `routing_decisions` | query, project resolution and how it was resolved, rule that decided, agent or template chosen, caller override if any, outcome |
| Opinion | `opinions` | rule id, tier (core or situational tag), text, reason, evidence refs, first_seen, last_confirmed, confirmations, supersedes |
| Limit | `limits` | name, value, floor, ceiling, unit, last_changed, reason |
| Dream run | `dream_runs` | run id, started, ended, sessions reviewed, episodes summarised, changes applied, rollbacks, cost, report path |
| Change | `changes` | run id, table, row id, kind, before, after, evidence ids and quotes, rule that admitted it, canary state, rolled_back_at and why |
| Remote caller | `remote_callers` | token id, label, allowed tools, allowed projects, rate limit, expires, last seen |

Versioning is a version column plus the history table. An agent pins (template, version); the
nightly pass moves idle agents to the newest version and records the move on the agent row so a
behaviour change can be traced.

The database is backed up nightly before the dream run (SQLite online backup to
`exampleexample\db\<date>.db`, next to the run archive the 03:30 task already writes).

## 3. Projects and routing

### example: rules, not a score

example rejected the 90% top-3 gate: routing should use the agent already working on the project,
projects must be stored and new ones actively distinguished from existing ones, and a request to
an agent the calling session manages must not be duplicated into a copy while it is busy unless
the MCP call asks for it. So routing is a set of ordered rules the hub applies deterministically
and explains. Lexical search survives only as a tiebreaker inside a project.

### The project registry

A project's identity is its git remote URL, normalised (scheme, host, owner, repo, no `.git`), plus
the default branch. Every worktree of the same repository is the same project, which matters
because this hub runs agents in worktrees by design. A directory with no git remote is identified
by its path.

When a call arrives with a `cwd`, the hub resolves the project:

1. The remote URL matches a stored identity key: that project.
2. No remote match but the path is under a stored root: that project, and the new root is added.
3. Neither, but the repository name or the caller's description is close to a stored project's
   name or aliases: the hub returns `project_ambiguous` with the candidates and does nothing
   until the caller answers with `project_id` or `new_project: {name}`.
4. Nothing close: the hub returns `project_unknown` and requires `new_project: {name,
   description}`. A project is never created silently, because a session landing in the wrong
   project is exactly the failure example named.

Each project has one owner orchestrator, created from the `orchestrator` template the first time
the project is registered. The manager talks to projects through their orchestrators.

### Decision rules

Applied in order; the first that matches decides, and the result names the rule.

| Rule | Condition | Decision |
|---|---|---|
| R1 explicit, managed, busy | caller names an agent by id or name; the agent is running; the caller is its manager (its `managed_by`, or an ancestor in the session tree) | Queue the message in the agent's inbox; it is delivered when the current turn ends. The result says `queued_behind_turn`. No copy. |
| R2 explicit, not managed, busy | as R1 but the caller does not manage it | Refuse with `busy`, name the manager, and list the idle agents of the same template in the project. No copy. |
| R3 explicit, copy requested | caller passes `copy: true` on a busy agent | Make a copy from the memory tiers (section 4) on the requested harness, register it as a new agent with `copied_from`, and say so. This is the only path that duplicates an agent. |
| R4 explicit, idle or off | caller names an agent that is not running | Wake it on the requested harness and account. |
| R5 same project, same run | no agent named; an agent in the resolved project is tagged with the caller's `run_id` and matches the requested role | Prefer it: idle, wake; running and managed by the caller, queue (as R1); running and not managed, continue to R6. |
| R6 same project, same role | an idle agent in the project was born from a template with the requested role tag | Wake the most recently active one. Ties broken by lexical match of the task against mid-tier memory. |
| R7 same project, no fit | no idle agent fits | New agent from the template with the role tag; among several, the one with the best completion rate in this project over 30 days, else the newest active version. |
| R8 no template | no active template carries the role tag | Draft template from the nearest by tags (`extends:` it), status `draft`; drafts are offered to other callers only after one completed episode and one dream run. |

Cross-project reuse is never automatic: an agent in another project is offered only when the
call passes `cross_project: true`, and even then it is copied, not moved.

What the hub records: the resolved project and how it was resolved, the rule that fired, the
candidates it considered, and the caller's override when the caller then named something else.
The nightly pass reads the override rate per rule and the rework rate per decision as health
signals, which is what it tunes on (section 7). There is no accuracy gate, because the hub is not
guessing; it is applying rules, and a wrong outcome is a wrong rule or a missing project fact,
both of which the report names.

### Copying a busy agent

A copy is built from the memory tiers, not from a raw transcript: the high and mid tiers in full,
then as much of the low tier (recent raw turns, newest first) as the target model's window allows
after the opinion document and the template. On the same harness and account the hub also uses
the provider's native fork where it exists (Claude Code `--fork-session`, Codex `fork`), because
that keeps provider-side state the hub never saw. Across harnesses the tiers are the copy, and
they are the same on every provider.

## 4. Memory: three tiers, enforced by the hub on every provider

### example

A busy agent, and in fact every agent, has three levels of memory: a high level (goal, what we
are trying to achieve, the steps and where we are, context of previous steps), a mid level (the
working memory), and a low level (up to about 300k tokens of raw recent turns, with older turns
compacted into the high and mid levels). It must be forced into Claude, GPT and Antigravity alike.

### The tiers

| Tier | Content | Where | Default cap (tunable, section 7) |
|---|---|---|---|
| High | goal; plan as numbered steps with status; where we are now; one line of outcome per completed step | `agent_memory` row | 2 KB |
| Mid | working memory: decisions taken and why, open items, files touched, blockers, next step | `agent_memory` row | 8 KB |
| Low | the raw recent turns (prompt, reply, tool summaries) newest first | `turns` rows | 300k tokens, or three quarters of the model's window if smaller |

`compacted_through` on the agent row marks the oldest turn still in the low tier. Everything
before it has been folded into high and mid.

### Why the hub owns it

No CLI can be trusted to keep this shape, and each has different compaction. So the hub does the
work itself and the CLI's cooperation is a bonus, not a requirement. The levers already exist:
every hub-spawned agent, on every provider, gets the uplink MCP server injected (`parent_message`,
`parent_inbox`, `session_whoami` today), and the hub sees every turn end (hooks.ts). Those two
points are where memory is enforced.

### Enforcement, per path

| Path | At turn end | Compaction | Injection at wake |
|---|---|---|---|
| Hub-spawned ACP agents (Claude, example, Codex, Antigravity, Cursor, any ACP command) | A memory worker (cheap model, Sonnet by default, provider configurable) reads the turn's prompt, reply and tool summaries and rewrites the high and mid rows under their caps. The agent may also write them directly through new uplink tools `memory_update(tier, content)` and `memory_read()`, and templates instruct it to; but the worker runs whether or not it did. The turn is appended to `turns` with its token count. | When the low tier's token count passes the cap, the hub folds the oldest turns into high and mid (same worker), moves `compacted_through`, and replaces the provider session: it starts a fresh session on the same harness from opinion document, template, high, mid and the turns still in the low tier, retires the old provider session, and keeps the agent id. This is forced compaction that behaves identically on every provider because it never relies on the provider's own compaction. | The same renderer for every provider: opinion core tier, then the template, then high, then mid, then low cut to fit, in that order, as the `context` prefix the hub already supports. Only the delivery differs (ACP prompt, CLI resume prompt, cloud push). |
| Interactive Claude sessions (either account) registered by hooks | Stop hook posts the turn's transcript delta to the daemon; the worker updates tiers for the session's agent row. | Claude compacts on its own; the PreCompact hook (example already runs one that archives the transcript) posts the transcript to the daemon first, so the fold into high and mid happens from the full text, and the hub's low tier is rebuilt from its own `turns`, not from Claude's summary. UNVERIFIED: that PreCompact delivers the transcript path in time and that a Stop hook sees the full turn; the verifier is checking hook and compaction support per CLI. | On resume with `claude --bg --resume`, the message carries high and mid as a prefix, because the provider session already holds its own low tier. |
| Interactive Codex sessions | `notify` on turn completion (UNVERIFIED on 0.165.0) posts to the daemon; else the daemon reads the rollout file at the next registration scan. | Codex's own compaction is opaque; the hub keeps its own low tier from rollouts and compacts into tiers on its own schedule. | `codex exec resume <id> "<prefix + message>"`. |
| Interactive Antigravity sessions | UNVERIFIED; until probed, Antigravity is enforced only on the hub-spawned path. | same | same |
| Cloud sessions (section 6) | The cloud session calls `memory_update` over the tunnel; the hub's worker also runs on whatever the session reports through `parent_message`. | Cloud sessions are short-lived per task; compaction is a new cloud session from tiers. | The dispatch message carries the tiers. |

Memory discipline is a metric: the share of turns after which the high or mid tier changed. A
template whose agents show low discipline gets its memory instruction strengthened by the nightly
pass, and the worker's model can be raised for that template.

### What is still lost

Provider-side state the hub never saw (thinking, cached prompt state, tool results not echoed) is
lost on cross-harness copies and on forced compaction. The tiers are the mitigation; native fork
and native resume are used wherever harness and account match.

## 5. Templates and their lifecycle

### What a template is

A template is a way of working, not a store of knowledge. Knowledge goes into files the template
points to. The body has three sections with caps that are ceilings, not starting sizes: a new
template starts at about 2 to 4 KB (a role paragraph and eight to twelve rules) and grows only by
evidence.

| Section | Content | Ceiling (tunable within floor and ceiling, section 7) |
|---|---|---|
| Role | who this agent is, one paragraph | 120 words |
| Method | numbered rules, one line each, each with a reason | 20 rules |
| Scope | what it handles, what it does not, which template takes the rest | 80 words |

Plus `knowledge:` (15 pointers), `extends:` (one base, one level), `tags:` (role tags routing
uses), `scope_not`, provider and model defaults, `tools`. Total body ceiling 12 KB. The loader
refuses a row over the ceiling, and the nightly pass cannot write one.

`extends:` is the structural defence against duplicates: a `reviewer` base holds the rules every
reviewer follows; `reviewer-security` adds five. The common part exists once.

### Overload signals

What overloads is the live agent, and the fix for that is compaction (section 4). A template is
overloaded when it is doing two jobs:

| Signal | Measured how | Raises a split after |
|---|---|---|
| Ceiling reached | loader | immediately: the pass must remove before it adds |
| Scope spread | cluster the template's last 30 days of episodes by project and file-path prefixes; two clusters with under 20% file overlap, each at least five episodes and a quarter of the total | seven consecutive runs |
| Split method usage | episode summaries attribute rules used; two rule subsets never used together | seven consecutive runs |
| Override rate | callers override persona, model or tools on over 30% of dispatches | 30 days |
| Rework rate | tasks re-dispatched with a correction within 24 hours, over twice the median | 30 days |

### Split, merge, retire

Split: the pass computes the two clusters, writes a base (role plus shared rules) and two children
that extend it with their own rules, pointers and scope, with `scope_not` naming each other, marks
the old template `superseded_by`, and applies it. The change row holds the table of which recent
episodes route to which child. Idle agents move to the better child on their next wake; running
ones keep their pin.

Merge: when two active templates co-occur as routing candidates more than half the time either
appears with no outcome difference, or their rules overlap over 60% by similarity, or one has
under three uses in 30 days and the other's scope covers it. The merged body is applied; both
parents become superseded.

Retire: automatically after 60 days without a dispatch and no idle agent pinned, or when
completion rate stays under half the median for 30 days. Retired rows stay, with history, and can
be revived by the pass when a role tag reappears.

### Quality metrics per template, over 30 days

Uses; completion rate (episodes ending in a `result` message or an orchestrator marking done);
rework rate; override rate; mean turns to done; cost per completed task; corrections received;
memory discipline. Shown by `agent_types` and in the morning report.

## 6. Wake, registration and cloud

### example

Every session on the machine is registered with the hub. Cloud agents must be able to be invoked
and to invoke back, through the hub's MCP exposed over a Cloudflare tunnel with strong
authentication, and cloud lanes are forced to have the hub MCP installed. The event bus folds into
the daemon.

### One daemon

The event bus (8787) and the session daemon (8786) merge into one process on one port. The daemon
keeps the websocket subscriptions it already has, gains the `/wait` long-poll and `/notify`
endpoints from the bus, and becomes the agent host: adapter processes become children of the
daemon rather than of the per-session hub, so a hub (one per CLI session, stdio) is a thin client
and a hub restart, or the nightly pipeline restart, never kills a running agent. That last part is
what example's "restart without interrupting existing working agents" needs; it is a real change to
registry.ts and is its own milestone.

### What each harness supports today

Checked on this machine on 2 December 2026 (Claude Code 2.1.334, Codex CLI 0.165.0; the
Antigravity CLI was not on PATH in the shell used). Rows marked UNVERIFIED are with the verifier.

| Harness | Cold start | Resume an idle session with a message | Reach a running session | Hooks the hub can use |
|---|---|---|---|---|
| Claude Code, either account | `claude --bg -p "<prompt>"` with `CLAUDE_CONFIG_DIR` for example; or ACP (exists) | `claude --bg --resume <id> -p "<msg>"` continues under the same id, or starts a copy and says so if already running (UNVERIFIED on an idle interactive session); `--fork-session` for a copy | No inbound channel to an interactive turn; outward websocket only | SessionStart, Stop, UserPromptSubmit, PreCompact; a Stop hook can return a block decision with a reason that continues the session (UNVERIFIED field names) |
| Claude cloud | `claude --cloud "<description>"` | `claude -p "<msg>" --cloud session_<id>` (verified 18 Nov on both accounts) | same | none from the hub; the tunnel replaces them |
| Codex | `codex exec`; or ACP (exists) | `codex exec resume <id> "<prompt>"`; `codex fork` | `codex queue` (UNVERIFIED that it wakes an idle session); ACP steer for hub-spawned | `notify` on turn completion (UNVERIFIED on 0.165.0) |
| Antigravity | `agy acp` (exists) | ACP session/load (UNVERIFIED) | ACP steer for hub-spawned | UNVERIFIED |

### Registration of every session

Two layers, so "all sessions" is true even where a hook fails:

Hooks and notify. Claude SessionStart posts (session id, cwd, account) and Stop marks idle and
drains the inbox; Codex `notify` posts turn completions; Antigravity when its CLI is probed. The
hooks are installed by `sync-cli-configs --apply`, which today misses the second Claude account's
`.claude.json` and all hooks; both are added.

The scan. The daemon scans the CLIs' own session stores (`~/.claude/projects` and
`~/.claude-example/projects` JSONL, `~/.codex/sessions`, Antigravity's store once known) at the start
of the dream run and every hour, and registers any session it has not seen, with its agent row
created from the transcript. A session the hooks missed is still reviewed that night.

`agent-hub doctor` checks every CLI's MCP entry carries `AGENT_HUB_CLIENT_CLI`, both accounts'
hooks, the daemon, the token file, the scheduled tasks, node 22 or newer, and the tunnel (below),
prints one line per check with the fix command, runs in the background at hub startup, and
reports in `agent_status` as `install_health`. The manager template says: refuse dispatch to a
harness whose check failed and name the fix.

### Delivery without timers

When a message is enqueued the daemon tries, in order: a live channel (ACP steer for a daemon-hosted
agent, websocket if the session is monitoring, the tunnel for a cloud session); the harness resume
command if the session is idle (`claude --bg --resume`, `codex exec resume`), run detached with
the message and the memory prefix as the prompt; otherwise the inbox, drained by the recipient's
Stop hook, which asks the daemon once for unread messages and, if there are any, returns a block
decision whose reason is the message so the session continues. No polling anywhere. Each delivery
records `delivered_by`.

### Cloud: invoked and invoking back

example asked what the difference is between a status check per wake and a public relay. A status
check is the local hub asking the cloud session how it is doing, which is a timer in disguise. A
relay is the cloud session telling the hub when something happens. The tunnel makes the relay the
hub's own MCP, which is better than either: the cloud session is a full participant.

| Piece | Design |
|---|---|
| Exposure | The daemon serves the hub's MCP over streamable HTTP on loopback; `cloudflared` runs as a Windows service with a named tunnel to a hostname example owns (say `hub.<domain>`), so nothing listens on the public internet from this machine. |
| Authentication, edge | Cloudflare Access in front of the hostname, service-token policy: a remote caller must present `CF-Access-Client-Id` and `CF-Access-Client-Secret`; nothing without them reaches the daemon. UNVERIFIED by the verifier: MCP clients in Claude cloud, Codex cloud and Antigravity can send custom headers. |
| Authentication, hub | A second check inside the daemon: a hub bearer token per remote caller, from `remote_callers`, with label, expiry, allowed tools, allowed projects and a rate limit. Cloudflare proves the request came through Access; the hub token says which lane it is. |
| Narrowed tool set | Remote callers see `parent_message`, `parent_inbox`, `memory_update`, `memory_read`, `agent_wake` (message an agent in an allowed project), `agent_status` (own run only), `agent_route` (allowed projects only). `agent_dispatch` and `agent_ask` are not offered remotely unless a caller's row allows them, and then only with `permission_mode: ask`. Every remote call is logged with caller, tool and project. |
| Invoking a cloud agent | The hub creates the cloud session (`claude --cloud`, `codex cloud exec`; Antigravity UNVERIFIED) with a prompt that carries the memory prefix and the agent id, and pushes later messages with `claude -p "<msg>" --cloud session_<id>` or the provider's equivalent. |
| Invoking back | The cloud session calls `parent_message` or `agent_wake` over the tunnel; the daemon delivers to the local orchestrator by the same ladder as any message. Results arrive as a message plus a branch or PR. |
| Forcing the MCP into cloud lanes | Each repository that cloud lanes work in carries a project-scoped `.mcp.json` (or the provider's equivalent) naming the hub's tunnel URL, with the Access and hub tokens taken from environment variables set in the cloud environment's settings, never committed. The dispatch prompt's first line tells the lane to confirm `session_whoami` answers before doing anything else; a lane that cannot reach the hub reports it and stops. UNVERIFIED: that Claude cloud honours `.mcp.json` or a `--mcp-config` on `--cloud`, and the Codex cloud and Antigravity equivalents. |
| Kill switch | A file the daemon checks before any remote delivery, and a `remote_callers` row can be disabled in one update. |

## 7. The nightly orchestrator (dreaming) and self-tuning

### example

Not a proposal queue for weekly review. An orchestrator with helper agents reviews every session
of the day, learns strictly, applies what it learned itself, and restarts the pipeline without
interrupting agents still working. Limits tune themselves without example's attention.

### Shape of the run

At 04:00 Toronto a Windows scheduled task (after the 03:30 archive and the database backup)
starts the dream orchestrator on example (Opus or Fable, as example's rule has it; any provider can
run it). It dispatches Sonnet helpers through the hub like any other orchestrator, so the run is
itself registered, metered and reviewed tomorrow.

1. Registration scan, so the day's session list is complete.
2. Helpers summarise every episode (one agent session, or one interactive session) into a fixed
   shape: task, project, outcome, rules used, rules contradicted, corrections received (by whom),
   facts learned, memory discipline, with quotes and turn ids. Episodes summarised at turn end
   during the day are reused; only the rest are summarised now.
3. The orchestrator judges summaries against the admission rules below and writes changes to
   templates, opinions, knowledge pointers, agent memory of idle agents (fold-ups the day's
   compaction did not get to), and limits.
4. It applies them, with each change written to `changes` with its evidence, bumps versions, and
   re-renders the definition files and the export.
5. It restarts the pipeline: the daemon reloads limits and templates; hubs are told they are
   stale (the `hub_version` mechanism exists) and pick up the new state on their next tool call;
   adapters hosted by the daemon are untouched, so an agent mid-turn finishes on its pinned
   version and is moved to the new one at its next idle wake. Nothing is killed.
6. It writes the morning report and ends.

### Admission rules (all must hold for a template or opinion change)

1. Evidence from at least two distinct episodes, or one episode plus an explicit correction from
   example. Episode ids and quotes attached.
2. The change is a method rule, a scope statement, or an opinion. A fact about one task is not
   admissible; it becomes a knowledge pointer or goes to the project's docs.
3. Not already covered: similarity against existing rules in the template and its base under the
   threshold; otherwise it is a reword, applied as such.
4. Fits the ceiling, or names the rule it replaces, which must be the lowest-confirmed rule.
5. Written as an instruction with a one-line reason, in plain prose.
6. Does not contradict an existing rule, or names which wins and why. For opinions, the newest
   dated statement by example wins provisionally and the contradiction is listed in the report; that
   list is the only thing in the whole pass that asks for his eye, and it does not block.

Opinion changes need the stricter form of rule 1: a correction by example himself in two episodes, or
one correction plus a memory entry saying the same thing. The opinion document reaches every
provider identically, so it holds instructions and references only, never task content.

### Guards that replace human approval

| Guard | How |
|---|---|
| Canary | A new version of a template with more than ten uses a month serves a fifth of new dispatches for seven days; the report compares versions on completion, rework and corrections. |
| Automatic rollback | If the canary's rework or correction rate is worse than the previous version by more than the tolerance in `limits`, the change is rolled back by the next run and its `changes` row says so. Rollback is a history-table restore; it cannot fail halfway. |
| Rate caps | At most three changes per template per run and the `changes_per_run` limit in total; a run that hits its token budget stops and reports what it did not examine. |
| Decay | A method rule unconfirmed for the `rule_decay_days` limit is removed, with a change row; an opinion unconfirmed for `opinion_decay_days` is marked stale and listed, not removed. |
| Overlap | Every active template pair is checked for overlap each run; pairs over the threshold become merge candidates by the rules in section 5. |
| Audit log | `changes` plus the morning report under `~/.agent-hub/dreams/<date>.md`: sessions reviewed, changes applied with evidence, rollbacks, tuned limits, contradictions for example, cost. Readable in two minutes; nothing in it needs a reply. |

### Self-tuning limits

Every cap in this document is a row in `limits` with a floor and a ceiling. The orchestrator may
move a limit once per run, by at most 10% of its range, within floor and ceiling, with a reason,
and only on measured outcomes:

| Limit | Floor, ceiling | Raise when | Lower when |
|---|---|---|---|
| Template body | 4 KB, 12 KB | agents from templates at the cap receive corrections the pass classifies as "missing instruction" | completion or memory discipline falls as bodies grow |
| Method rules | 8, 20 | same | same |
| High tier | 1 KB, 4 KB | copies and resumes show repeated "where was I" turns | high tier is at cap and rarely changes |
| Mid tier | 4 KB, 16 KB | same | same |
| Low tier (per model) | 50k, min(300k, three quarters of the window) | compaction is followed by rework | cost per completed task rises with no completion gain |
| Changes per run | 3, 20 | rollback rate under 5% for 14 days | rollback rate over 20% |
| Canary share | one tenth, one half | rollbacks are rare | a rollback happened |
| Rule decay days | 45, 180 | removed rules get re-added within 30 days | templates stay at cap |

The 12 KB example asked about is the ceiling of the template body limit, not a starting size; a new
template starts at 2 to 4 KB and the live cap starts at 8 KB.

## 8. example's opinion document

Built once from the audit, then maintained by the nightly pass under the rules above.

Bootstrap, on example, map and reduce because one session cannot read 4.8 GB. Map (Sonnet
helpers, one per project directory): from each transcript extract corrections (a user message that
redirects an assistant action) and repeated instructions (imperatives whose normalised form
appears in three or more sessions), each with session id, date, quote and the action it answered;
redact login codes, tokens, emails and database output. Reduce (Opus or Fable): cluster into at
most 60 rules with instruction, reason in example's words, evidence, latest date, confidence; resolve
contradictions by recency. example reads the draft once. That is the only review step in the whole
design.

Tiers: core (25 rules, 1,000 words, injected into every dispatch on every provider) and
situational (10 rules per tag: bug investigation, design, PR and review, CI and runners, security,
Linear and reporting; loaded when the template or the task carries the tag). Project rules do not
belong in it; they go to the project's CLAUDE.md or memory.

Relation to what exists: nothing is replaced and nothing is maintained twice. The global
CLAUDE.md's working-rules block and the example-mode skill's numbered rules become generated blocks
between markers, written by the export step; everything outside the markers stays hand-written.
The memory folder stays the capture channel: agents keep writing memories, the pass reads new ones
as evidence, a promoted memory gets a `promoted_to:` line. Project memories are never promoted.

## 9. What to cut or simplify

| Existing piece | In this plan |
|---|---|
| definitions.ts, `agent_types`, `agent_type` | Loader reads template rows and renders the files; same frontmatter plus the new fields. |
| context.ts | The renderer for opinion, template and memory tiers; `from_agent` is replaced by the tiers. |
| session-db, daemon, uplink, `parent_message`, `child_reply`, `session_inbox` | The mailbox and registry; uplink gains `memory_update` and `memory_read`; `session_tree` and `session_list` fold into `agent_status`. |
| hooks.ts (`onTurnEnd`, markers, webhook) | Turn end is where the memory worker runs and the turn row is written. |
| `run_id`, worktree isolation, `agent_resume`, claims, `hub_version` staleness | Reused unchanged; staleness is how the pipeline restart reaches running hubs. |
| migrate-runs.mjs and the 03:30 task | Reused; the backup and the 04:00 run follow it. |
| sync-cli-configs.mjs | Extended: second Claude account, hooks, tunnel config check. |
| registry.ts spawning adapters in the hub process | Moves to the daemon (agent host). The biggest code change in the plan. |
| event bus (8787), `agent_events`, `agent_wake` with OpenCode and webhook targets | Folded into the daemon; `agent_wake` is reused to mean "wake this agent with this message"; OpenCode push dropped. |
| `agent_permission`, `agent_release_claim`, `agent_auth`, `agent_update` | Behind `agent_admin`, with `history`, `diff`, `show`, `export`, `limits`. |
| Personas and chat mode | Subsumed by templates; `agent_ask` stays. |

Surface: `agent_ask`, `agent_dispatch`, `agent_send`, `agent_wait`, `agent_status`,
`agent_transcript`, `agent_stop`, `agent_types`, `agent_route`, `agent_wake`, `agent_admin`.
Remote callers see the narrowed set from section 6.

## 10. Risks

Cost. Every wake is a model turn, every cold start reads the opinion core and the tiers, and the
memory worker runs on every turn. Keep the worker on a cheap model, prefer native resume over cold
start, summarise episodes at turn end so the nightly run reads summaries, and give the run a hard
token budget. The report carries cost per day so a creep is visible.

Runaway agents. Nesting depth cap stays; add a per-run wake budget and a daemon wake rate limit;
quiet hours for non-urgent wakes; the kill-switch file. Rule R1 (queue, do not copy) removes the
commonest way agents multiply.

Privacy. Transcripts contain login codes, tokens, customer data and example's private conversations,
and the example is that all sessions are reviewed. So: redaction in the helpers before any text
reaches the orchestrator; templates and opinions hold rules and references only; the database and
the export are on example's machine and the E: backup only; the tunnel exposes tools, never rows.

Context poisoning without a human gate. The defences are the two-episode rule, the canary with
automatic rollback, rate caps, decay, the history tables, and the report. The one to watch in the
first month is rollback rate; the `changes_per_run` limit lowers itself when it rises.

The tunnel. Anything that reaches the daemon can wake agents on example's machine. Access service
tokens at the edge, a hub token per caller, the narrowed tool set, per-caller project allowlists,
rate limits, logging, and the kill switch are the controls; `agent_dispatch` with auto
permissions is never offered remotely by default.

Database as the only truth. Nightly backup before the run, history tables, export after the run.
A corrupt database restores from the backup and loses at most one day of changes, which the
report of that day lists.

The manager's drift. A long-running session compacts and forgets. The manager is stateless about
projects between turns: it reads the registry each turn and keeps only its own tiers.

## 11. Roadmap

| Milestone | Builds | Acceptance test |
|---|---|---|
| M0 Rows, templates, opinions | `projects`, `templates`, `opinions`, `limits` tables with history; loader reads rows and renders files; opinion v0 by hand from the example-mode rules; export and `agent_admin(history, diff, show)` | A dispatch with `agent_type: reviewer` on Codex, Claude and Antigravity: each agent states three of example's rules when asked. `agent_admin(diff)` shows a hand edit with its history row. A template over the ceiling is refused with the limit named. |
| M1 Memory tiers | `agent_memory` and `turns` rows; uplink `memory_update` and `memory_read`; memory worker at turn end; forced compaction by session replacement; renderer order | A Claude agent is told a fact in turn 2 and run past a 20k-token test cap; after forced compaction it still answers about the fact; the same test passes on Codex and Antigravity with the same tiers. A Codex copy of a busy Claude agent answers the question from its tiers. |
| M2 Projects and routing | project registry and resolution; rules R1 to R8; `agent_route`; `routing_decisions` | A worktree of a known repo resolves to the same project; an unknown repo returns `project_unknown`; a message to a busy agent the caller manages is queued, not copied; `copy: true` copies and says so. |
| M3 One daemon and wake | bus folded into the daemon; hooks on both Claude accounts; registration scan; Stop-hook drain; resume delivery; doctor and sync extended | A Claude orchestrator dispatches a Codex agent and ends its turn with nothing waiting; when the agent finishes the orchestrator continues within 30 seconds. Doctor is green on both accounts and Codex. A session started with hooks disabled is still registered after the scan. |
| M4 Dreaming, applied | dream orchestrator and helpers; admission rules; `changes`; canary and rollback; report | Seven nights. Every change row has two episodes or a example correction; a seeded bad rule (worse rework on canary) is rolled back by the next run; a seeded duplicate template is reported as a merge candidate; the morning report reads in two minutes. |
| M5 Self-tuning, split and merge | limits tuning; overlap; split and merge application; decay | A limit moves only within its floor and ceiling and only with a measured reason; a seeded two-job template is split after seven runs with a correct re-routing table. |
| M6 Agent host and any-provider manager | adapters hosted by the daemon; pipeline restart; manager and orchestrator templates; Gemini or Codex manager | A dream run restarts the pipeline while an agent is mid-turn; the agent finishes and is moved to the new version at its next wake. A Gemini manager answers "status of two projects" from two orchestrators' tiers without either running. |
| M7 Cloud | tunnel, Access, `remote_callers`, narrowed remote tools, `.mcp.json` in lane repos, cloud providers for Claude and Codex | A Claude cloud lane reports `session_whoami` over the tunnel, works, calls `parent_message`, and the local orchestrator wakes within 30 seconds. A request without the Access headers never reaches the daemon; a caller outside its project allowlist is refused and logged. |

The bootstrap audit runs beside M0 and M1 on example; M0 ships with the hand-made opinion v0.

## 12. Settled by example, and what is still open

Settled on 2 December 2026: rows not files; dreaming applies its own changes with helpers and
restarts the pipeline without interrupting work; all sessions reviewed; three memory tiers on every
provider; routing by project rules, no silent copies; cloud agents invoked and invoking back over a
tunnel with the hub MCP forced into lanes; every provider equal; the manager any provider; bus
into the daemon; limits self-tuned; the UNVERIFIED claims to be verified.

Still open, each with the recommended answer first:

1. Adapters move from the hub process to the daemon (agent host), which is the only way a restart
   leaves running agents alone. Recommended yes, as M6; until then the dream run restarts only
   hubs with no running turn.
2. The first remote callers: Claude cloud lanes on example only (recommended), adding Codex cloud
   when its MCP support is verified.
3. The tunnel hostname and Cloudflare Access setup need example's Cloudflare account; this is an action
   for him, not a design choice.

## UNVERIFIED, with the verifier

Left marked until its results arrive:

- Claude Code Stop hook: a block decision with a reason continues the session; exact JSON fields.
- `claude --bg --resume <id> -p "<msg>"` on an idle interactive session continues the same
  conversation.
- `codex queue` waking an idle session; `notify` on 0.165.0.
- Antigravity: ACP session load or resume; any cloud or platform dispatch; hooks.
- Node 22's bundled SQLite built with FTS5.
- Per-CLI hook and compaction support (PreCompact transcript access on Claude; Codex and
  Antigravity equivalents).
- Cloud MCP feasibility: custom headers from Claude cloud, Codex cloud and Antigravity MCP clients;
  `.mcp.json` or `--mcp-config` honoured by `claude --cloud`; Codex cloud MCP configuration.

## Appendix A: example's plan, verbatim (2 December 2026)

Something I wanted to speak to you about is to add some more features and make using mcp agent hub easier. Right now it already can allow any CLI to make new sessions of any other CLI. What I want to achieve is:
Automatically seperate context to maintain long memory agents templates on the computer with different knowledge bases, and when an agent's knowledge is overloaded the agent hub splits the agent template into two seperate agents templates. These agent templates and also real agent's context live in a database, and when evoked the evoker can choose which harness/model is used to operate on this pre-existing context, whether from an existing agent (check if it is running first, if running makes a copy) or a template (start the fresh session off the template). The context templates should be constanlty improved, and whenver a session wants to spawn an agent mcp agent hub is responsible of doing a accurate search of whether if there is an existing agent that will be good for this task? Or if not make a new agent and what template to use? And if the agent good on this task is already working on something else then a copy of the agent's transcript should be made and be used with the new model we are using to perform this task.

My image of the workflow I want is in the future I want a long running claude session helping me manage between proejcts and orchastrators that I can talk to where the orchastrators for each project or thing that i am working on is directed by the long running claude manager session. Orchastrators are able to pick agents whether existing or new, and agents are also able to talk to each other. Agents are default off unless evoked, and they will be usually off unless woken by another session. At 4 am Toronto time everyday we run a big audit/dreaming activity where we look at each agent's transcripts for that day and decide in a strict manner whether if there are anything good to add to context (this should be strict to avoid bloating agent contexts with unecessary information) and we should also upkeep a basic context to pass to agents that forms my opinion on things and direct agents what to do in different situations. i.e. in bug investigations push hard for finding the root cause and it has to be the root root cause that we fix. This could also be other things like how we design things, etc. To start this document off we can start with an audit using example account to read all transcripts on my computer and gather what do I keep saying and how do I keep reacting to different situations? As of agent templates we need to think of a mechanism for them to be organically created and maintained. We can start a similar audit to get starter templates but your focus should be how to maintaining them for a long term. Pass this to a Fable agent from example to think about and for it to look over my entire plan and give suggestions/improvements.

For this to work we need agent hub to require all CLIs be setup with agent hub on one's computer, whether claude, codex, agy, etc. and for situations like us both claude accounts should have this setup. We need the ability to start a session from cold, or activate a session not actively working when an agent is done so we do not rely on timers to check and make sure progress does not hang because of communication. We should also be able to include the ability to dispatch agents in cloud (on my computer there is only claude but this ability should be done for agy and gpt as well). For everything we need to find mechanisms to enforce this, whether through scripts, direct calling of CLIs or whatever.

Given this goal and process, immediately also send a example subagent to update the readme with what the behavior is, etc. and this subagent should use the humanize and impeccable skill to simplify so the readme is intuitive and covers all the features and how this is designed to work without going into too much of technical detail so anyone can use when we opensource this.

## Appendix B: example's rulings on the first draft, verbatim (2 December 2026)

templates should live in database rows, because this is personal for me not for use for the entire company yet because that would need approval, I want to see how good this works.
What do you mean safe changes? the dreaming should be applying to our conversations that we had that day and seeing if there are anything that can be learnt or improved? This itself should be done by an orchastrator with agents helping it. and once done it restarts the pipeline without interrupting existing working agents over night.
nightly reviewing should be reviewing all sessions because ideally all sessions on my computer is registered with the hub.
If a busy agent is actively working the it gets 1. a high level memory of high levle goal, what we are trying to achieve, what steps nad where we are at, context of rpevious steps, etc. Then mid level memory which is the working memory then low levle memory which is 300k context (only from turns with previous turns being compacted into the high and mid levels) This may be hard to achieve but we need to force into CLIs like claude, gpt and agy and you need to find a way

what is this 90% agent score? this should be more complex than a store, it should use an agent if that agent is already working on this project (projects needs to be stored and new projects needs to be actively differentiated from existing ones to avoid conflicts and sessions going to the wrong project, and also we need to avoid over duplicating agents i.e. an request to an existing agent this session is managing while that agent is working should not just go to a new agent duplicated from this agent's memory unless explicitly requested in MCP call).

cloud agents what is difference between status check per wake vs public relay? cloud agents must be able to actively evoked and be evoked from. If needed we could use cloudflare tunnel to host an MCP directly to this machine to expose our MCP? and we will just need to force cloud lanes to have our MCP installed if that makes it easier.

opinion documents go to GPT and Gemini same way they go to claude, and we also need to build the same memroy management we talked about for GPT and Gemini. Each provider is treated equaly and all must be equally good and effective.

manager could be a local interactive claude session on my main account, but we should support if someone wants to use lets say gemini as their main manager

event bus into daemon this is a question you should follow your recommendation for waht is best for efficiency and speed.

starting limits 12kb is this starting size of new templates? How do we make sure this gets actively tuned without needing my explicit attention?

for the five claims in the doc unverified just go verify them, whether via web searches or just trying them out.

Orchestrator notes

- Event bus: example delegated; follow the review's recommendation (fold into the daemon) unless verification shows a speed/efficiency reason not to.
- Security: a Cloudflare tunnel exposing the hub MCP lets anything that reaches it spawn agents with auto permissions on example's machine. The design must include authentication (e.g. Cloudflare Access service tokens or mTLS plus a hub token), an allowlist of callers, and a narrowed tool set for remote callers.
