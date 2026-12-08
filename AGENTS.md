# AGENTS.md

Instructions for AI coding agents. OpenCode loads this file into context automatically;
so do Codex, Cursor and several other harnesses. Claude Code reads `CLAUDE.md`, and gets
the debate method from `~/.claude/skills/debate/SKILL.md` instead.

Two different things can live in this file, and it is worth keeping them apart:

1. **How to work on *this repo*** — the section below marked *Working on this repository*.
2. **How to use the agent-hub tools in *your own* project** — the section marked
   *Using agent-hub*. Copy that section into your project's `AGENTS.md` if you have
   agent-hub connected there. See the README's "What to put in AGENTS.md" for the
   full list of what is and isn't worth putting here.

---

## Working on this repository

- **Build:** `npm run build` (tsc, then `scripts/build-info.mjs` writes `dist/build-info.json`).
  **Never** commit `dist/`. `src/index.ts` is only the self-updating bootstrap; the server is
  `src/hub.ts`. The bootstrap may import nothing but `self-update.ts`, and the hub must never
  import `self-update.ts` at runtime — see the comment in `src/index.ts`.
- **Tests** drive the built server over stdio and hit real vendor adapters, so they cost
  tokens. Build first, then run each once (`node test/<name>.mjs`): `smoke`, `steer`,
  `busy`, `wake`, `keepalive`, `models`, `update`, `debate`, `panel`, `nesting`. `panel`
  additionally needs Anthropic credentials.
  The token-free unit suites are `test/*.test.mjs` (bundled-adapters, claims, context,
  cursor-lookup, daemon-exit-log, definitions, delivery, fs-retry, housekeeping, hub-tools, install-settings, message-file, migrate-runs, model-window, nesting, orphan-recovery, profile-mcp,
  registry, run, self-update, session-daemon, setup-tiers, shutdown, structured, tools, update-bounds,
  turn-end-and-rate-limit, uplink, wait, wake, wake-lifecycle, wake-retry, win-cmd, worktree). `npm test` runs them
  all through `test/run-tests.mjs`; pass file paths to run just some.
- **Test harnesses must pass `env: process.env`** to `StdioClientTransport`. Its default
  forwards only a 12-variable allowlist, which starves the spawned adapters of their
  credentials and surfaces as an opaque `Internal error` at session start.
- **Comments explain *why*, not *what*,** and only where the reason is non-obvious. Do not
  narrate the code.
- **Don't reimplement what a vendor already ships.** This server spawns each vendor's own
  harness over ACP and owns only the orchestration layer — registry, turn state machine,
  transcripts, waiters, event bus. Adding a provider should be a config entry, not code.

---

## Using agent-hub

Copy this section into your own project's `AGENTS.md` when agent-hub is connected there.

### Talking to another model

`agent_ask` is one call per exchange. The same `agent` name continues the conversation.

```
agent_ask(agent: "gpt",
          persona: "a skeptical staff engineer. Be blunt and brief.",
          model: "gpt-5.6-sol[high]",
          message: "I'm going to <decision>, because <reason>. Where is this wrong?
                    At most 4 sentences.")
```

- **Set the stance once**, at creation. Do not re-assert it every turn — that produces
  objections the model doesn't hold.
- **Cap every reply** ("at most 3 sentences"). Uncapped replies turn a 2-second exchange
  into a 40-second essay.
- **Do your own work between calls** — check whether its objection actually holds here.
- **Agreement is a real outcome.** Don't manufacture disagreement to keep it going. Report
  what was settled and what wasn't.
- **Tools are off by default** so the partner argues rather than acts. `allow_tools: true`
  when you want it reading the repo; it is much slower.
- It **cannot see your repo** — paste the relevant 20 lines rather than describing them.

### Talking to another agent by name

Once comms is set up (`node dist/setup.js comms`; `AGENT_HUB_COMMS=1` still overrides), any agent the hub knows can be messaged by name, across providers:

```
agent_send(to: "reviewer", message: "...", notify_on: ["done"])   // wakes it if idle, queues if running
agent_notify(agent: "reviewer", events: ["done", "failed"])       // be told, without sending anything
```

An unknown name is an error with the nearest names. A notice you get is information, not a request. A chain of
messages caused by replies or notices stops after 8 hops or 24 messages (the send is refused, its starter is told once), so do
not answer a notice unless you have something to add. From inside a dispatched agent use `peer_send` (same arguments).

### Letting an agent run its own agents

A dispatched agent gets no agent-hub tools unless you ask for them. When you want a
sub-orchestrator rather than a worker:

```
agent_dispatch(provider: "claude", name: "lead", orchestration: true,
               prompt: "Build X. Dispatch your own workers and review their diffs.")
```

It can then call `agent_dispatch`/`agent_ask` itself, one level deep. The agents it starts
are private to it, never show up in your `agent_status`, and stop when it does — so ask it
to report what they concluded, and don't expect to steer them yourself.

### Long jobs

Don't block on real work. `agent_dispatch(..., wait: false)` returns immediately, then (with the advanced step, `node dist/setup.js advanced`):

```
agent_wake(action: "register", kind: "opencode",
           url: "http://127.0.0.1:4096", session_id: "<this session>")
```

Every finished turn is pushed into the session as a new message. `agent_wake(action:
"list")` shows delivery failures. In Claude Code, use `agent_events` and
`Monitor({ws: {url}, persistent: true})` instead — it has no inbound channel.

### Don't

- Don't write debate transcripts into `AGENTS.md` or `CLAUDE.md`. These are **inputs**,
  read at the start of every session; appending argument to them poisons future context.
  Transcripts live in `agent_transcript` and `~/.agent-hub/runs/`.
- Don't leave agents running. `agent_stop(agent_id)` when done — each holds a live process.
