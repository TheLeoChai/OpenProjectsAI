---
name: debate
description: Think a decision through with an external AI model (OpenAI/GPT via Codex, or another configured provider) using frequent short exchanges instead of a one-shot review. Use when choosing between designs, pressure-testing a plan, or when the user asks to "debate", "argue this out", "get a second opinion", "check this with GPT", or "what would OpenAI say". Requires the OpenProjects MCP server.
---

# Thinking a decision through with another model

The point is **many short exchanges**, not one long review. A reviewing agent reads your
finished plan and comments on it. This changes the plan while you are still writing it,
because you have to defend each claim as you make it.

`agent_ask` is the whole interface: one call sends a message and returns the reply. The
same `agent` name keeps the conversation going, so the partner remembers everything
already said.

## Set the stance once, at the start

Give the partner an opening position and a disposition — then let the conversation go
where the arguments take it.

```
agent_ask(
  agent: "gpt",
  persona: "a skeptical staff engineer. Push back on complexity that buys little.
            Be blunt and brief.",
  model: "gpt-5.6-sol[high]",
  message: "I'm going to <decision>, because <reason>. The constraints are <constraints>.
            Where is this wrong? At most 4 sentences."
)
```

**Do not re-assert the stance every turn.** The persona is set once at creation and holds
for the session; repeating "remember, you disagree" turns a conversation into a
performance and produces objections the model does not actually hold.

## Then just have the conversation

1. **Do your own work between calls.** Read the file it referenced. Check whether its
   objection holds in this codebase. This is the part that makes it worth doing.
2. **Answer with evidence.**
   ```
   agent_ask(agent: "gpt",
     message: "That fails here: <specific fact from the repo>. Does your objection stand?")
   ```
3. **Follow the argument.** If it convinces you, say so and move to the next open
   question. If you convince it, take the win and move on. If a third option appears that
   neither of you started with, chase that instead.
4. **Close when it stops producing new information** — usually 3–6 rounds:
   ```
   agent_ask(agent: "gpt",
     message: "Where we've landed: <summary>. Anything you'd still change?")
   ```

## Agreement is a real outcome

If you converge, that is a result, not a failure — two independently-reasoning models
arriving at the same answer is evidence worth having. Do not manufacture a disagreement
to keep the debate alive, and do not keep pushing a position you no longer hold.

When you report back, say what was actually settled and what wasn't. If something stayed
open, name it and say what would resolve it. If you agreed on everything, say that
plainly and note what changed your mind along the way.

## Rules that make it work

- **Cap every reply.** "At most 3 sentences", "one paragraph". Uncapped replies turn a
  2-second exchange into a 40-second essay and kill the rhythm.
- **Give the persona a stake.** A neutral assistant agrees with you. A disposition —
  skeptical, cost-conscious, security-minded — produces the objection you needed. That is
  a lens, not a script: it should be willing to concede.
- **Keep tools off** (the default). The partner argues from what you tell it. Pass
  `allow_tools: true` only when you genuinely want it reading the repo — much slower.
- **Feed it the constraints you actually have.** It cannot see your repo. Paste the
  relevant 20 lines rather than describing them.
- **Raise the model for hard problems.** `gpt-5.6-sol[high]`/`[xhigh]`/`[ultra]` think
  harder; `[low]` is for fast back-and-forth. `agent_models` lists what's available.
- **You are not obliged to agree.** You have the codebase; it has an opinion.

## Panels

For a genuinely contested decision, run two partners with different dispositions and put
each one's argument to the other:

```
agent_ask(agent: "pro", persona: "optimistic about new infrastructure", message: ...)
agent_ask(agent: "con", persona: "cost-conscious and wary of new moving parts", message: ...)
agent_ask(agent: "con", message: "The other view was: <quote>. What do you make of it?")
```

Mix providers for genuinely independent priors — a Codex agent and a Claude agent are
different training runs, not two masks on one model:

```
agent_ask(agent: "gpt",  provider: "codex",  ...)
agent_ask(agent: "cl",   provider: "claude", ...)
```

`agent_transcript(agent_id: "pro", mode: "turns")` gives the full record.

## Long jobs, not conversations

If you hand a partner real work (`allow_tools: true`, a big task), don't sit blocked:

- `agent_dispatch(..., wait: false)` returns an `agent_id` immediately.
- **Claude Code:** `agent_events` returns a websocket URL;
  `Monitor({ws: {url}, persistent: true})` turns each finished turn into a notification
  that wakes this session.
- **OpenCode:** `agent_wake(action: "register", kind: "opencode", url: "http://127.0.0.1:4096",
  session_id: "<your session>")` — finished turns are pushed into the session directly.

## Cleanup

`agent_stop(agent_id: "gpt")` when done. Partners hold a live process each.
