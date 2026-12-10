> Design document, not a user guide. It records how a part of the hub was designed and may describe things that are not built or that changed.  For using the hub, see the [guide](../guide.md).

# Resuming a multi-agent run

Design note. Status: **(b) built**, see the README's "Resuming a run".

## The problem

Claude Code's Workflow can resume a run from its id: steps that already finished return cached
results, and only the steps that changed run again. The hub has no idea of a "run". It has
individual agents, and each one can be resumed after a restart. If an orchestrator crashes halfway
through a plan (three reviewers dispatched, two finished), the new session can get the agents back,
but it has no way to ask the hub *which* agents belonged to that plan or *what they had already
concluded*.

## What survives a crash today

The hub already persists more than the tool surface exposes:

| On disk | Holds |
|---|---|
| `<stateDir>/agents.json` | Every agent: id, name, provider, provider session, cwd, settings, turn count, `stopped_at` |
| `<stateDir>/<agent_id>/turn-N.json`, `latest.json` | Every finished turn: prompt, reply text, stop reason, usage |

What a new orchestrator session can reach through tools:

- `agent_status` lists live agents and `resumable` ones (name, id, turn count). It does **not** show
  what a resumable agent last replied.
- `agent_transcript` on a resumable agent resumes it first, which spawns an adapter process. The
  in-memory transcript then starts empty, so even after paying for the respawn, the last reply is
  not shown.
- `agent_resume` brings the conversation back. The provider still has the context.

## Options

### (a) Do nothing; document how to rebuild state

The orchestrator encodes the run in agent names (`r7-reviewer-1`). After a crash it lists
`agent_status`, picks out its agents by prefix, reads `latest.json` from disk for their results,
and resumes the ones it still needs.

- **Cost:** a README section.
- **Problems:**
  - It relies on a naming convention every orchestrator has to invent and follow.
  - Names collide across runs. `agent_ask(agent: "reviewer")` silently *continues* a stored agent
    with that name from an earlier run, instead of starting a fresh one.
  - Results have to be read from files outside the tool surface. A sub-orchestrator's agents are
    in a nested state dir it may not know about.
  - The gap noted above, a resumable agent's last result being unreachable through tools, stays.

### (b) A light `run_id` tag

- `agent_dispatch` / `agent_ask` take an optional `run_id` string, which is stored in the agent's
  `agents.json` record. It is a per-call parameter only; a run id belongs to one run, not to a role,
  so agent definitions don't carry it.
- `agent_status(run_id: "...")` lists every agent tagged with that id: live, resumable and stopped.
  For each it gives state and its last finished turn, read from `latest.json` (reply, stop reason,
  error, and `structured` if `latest.json` starts recording it), so nothing has to be resumed just
  to be read.
- The orchestrator records one id in its own plan and does the rest itself: `agent_wait(agent_ids)`
  on what is still running, `agent_resume` on what it wants to continue, fresh dispatches for the
  steps that never started.

- **Cost:** one optional parameter, one record field, one filter in `agent_status`, and a reader for
  `latest.json`. About 80 lines plus tests and README, and nothing changes for callers that don't
  pass it.
- **What it deliberately leaves out:** deciding which steps to re-run. That stays with the caller,
  which is the only party that knows what its plan is and whether the inputs changed.

### (c) A full step cache keyed by prompt and options

The hub would hash `(provider, model, persona, prompt, options)` and, on a repeat, return the
stored reply instead of running the agent.

- **Cost:** a cache store with eviction, a definition of step identity, a bypass and invalidation
  API, and tests for all of it.
- **Problems:**
  - It is the wrong key. A coding agent's output depends on the repository it reads, so an
    identical prompt against a changed tree must not return the old answer. The hub cannot see that
    dependency, so the cache would serve stale results without saying so.
  - It moves plan semantics into the hub, which is exactly the orchestration logic the README
    ("build almost none of it") keeps on the caller's side.
  - Orchestrators that want step caching, such as Claude Code's Workflow, already have it on their
    side, where the inputs are known.

## Recommendation

**(b).** The hub is the only party that still holds the run's state after the orchestrator
crashes, so it is reasonable for it to answer "what belonged to this run and where did each part
get to". It costs one tag and a read path, adds no orchestration logic, and also closes the gap
where a finished agent's last result could only be read by resuming it. (a) leaves that gap and
pushes a collision-prone naming convention onto every caller. (c) costs the most and would return
wrong answers without signalling them.

Follow-up build issue: "Tag dispatches with a run_id and list a run's agents with their
last results".
