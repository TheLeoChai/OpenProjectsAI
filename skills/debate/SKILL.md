---
name: debate
description: Think a decision through with an external AI model (OpenAI/GPT via Codex, or another configured provider) using frequent short exchanges instead of a one-shot review. Use when choosing between designs, pressure-testing a plan, or when the user asks to "debate", "argue this out", "get a second opinion", "check this with GPT", or "what would OpenAI say". Requires the agent-hub MCP server.
---

# Debating a decision with another model

The point of this is **many short exchanges**, not one long review. A reviewing agent
reads your finished plan and comments on it. A debate changes the plan while you are
still writing it, because you have to defend each claim as you make it.

`agent_ask` is the whole interface: one call sends a message and returns the reply.
The same `agent` name keeps the conversation going, so the partner remembers everything
already said.

## Shape of a debate

**1. Open with a position, not a question.**

A question gets a survey of options. A position gets a real objection.

```
agent_ask(
  agent: "gpt",
  persona: "a skeptical staff engineer. Disagree when you disagree. Be blunt and brief.",
  model: "gpt-5.6-sol[high]",
  message: "I'm going to <decision>, because <reason>. The constraints are <constraints>.
            Where is this wrong? At most 4 sentences."
)
```

**2. Between calls, do your own work.** This is the part that makes it worth doing.
Read the file it referenced. Check whether its objection actually holds in this codebase.
Do not relay its answer to the user as if it settled anything.

**3. Push back with evidence, not agreement.**

```
agent_ask(agent: "gpt",
  message: "That fails here: <specific fact from the repo>. Given that, does your objection stand?")
```

**4. Converge deliberately.** After 3-6 rounds, force a decision:

```
agent_ask(agent: "gpt",
  message: "We've agreed on <X> and still disagree on <Y>. Give me your final position on Y
            in one sentence, and the one thing that would change your mind.")
```

**5. Report the disagreement, not just the conclusion.** Tell the user what the
argument was and what remains unresolved. A debate whose output is "we agreed" was
probably a bad debate.

## Rules that make it work

- **Cap every reply.** "At most 3 sentences", "one paragraph". Uncapped replies turn a
  2-second exchange into a 40-second essay and kill the rhythm.
- **Give it a persona with a stake.** A neutral assistant agrees with you. `persona:
  "argues against this proposal"` produces the objection you needed to hear.
- **Keep tools off** (the default). The partner should argue from what you tell it. Pass
  `allow_tools: true` only when you genuinely want it reading the repo — it is much slower.
- **Feed it the constraints you actually have.** It cannot see your repo. Paste the
  relevant 20 lines rather than describing them.
- **Raise the model for hard problems.** `model: "gpt-5.6-sol[high]"` or `[xhigh]` thinks
  harder; `[low]` is for fast back-and-forth.
- **You are not obliged to agree.** You have the codebase; it has an opinion. Say when it
  is wrong, and say so to the user too.

## Panels

For a genuinely contested decision, run two partners with opposed personas and put each
one's argument to the other:

```
agent_ask(agent: "pro",   persona: "argue FOR the proposal",     message: ...)
agent_ask(agent: "con",   persona: "argue AGAINST the proposal", message: ...)
agent_ask(agent: "con",   message: "Pro's strongest point was: <quote>. Answer it.")
```

`agent_transcript(agent_id: "pro", mode: "turns")` gives the full record when you want to
write the decision up.

## Long jobs, not debates

If you hand a partner real work (`allow_tools: true`, a big task) rather than a
conversation, don't sit blocked on it:

- `agent_dispatch(..., wait: false)` returns an `agent_id` immediately.
- `agent_events` returns a websocket URL. `Monitor({ws: {url}, persistent: true})` turns
  every completed turn into a notification that wakes this session.
- Or `Bash(command: "curl -sS 'http://127.0.0.1:8787/wait?agent_id=<id>&timeout_s=1800'",
  run_in_background: true)` — it exits when that agent replies, waking the session once.

## Cleanup

`agent_stop(agent_id: "gpt")` when done. Partners hold a live process each.
