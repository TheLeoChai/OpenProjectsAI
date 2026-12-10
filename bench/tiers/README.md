# bench/tiers: three-tier memory prototype

A prototype of the three-tier memory design for one agent, owned by a benchmark driver rather than the hub.
This is the shared interface for the benchmark harness; keep the signatures below stable. All modules are ES modules under `bench/tiers/`.

## Store (`store.mjs`)

One JSON file per agent:

```
{ version: 1, agent, harness, high: string, mid: string,
  turns: [{ n, prompt, reply, tokens }], compacted_through: number, session: string | null }
```

- `high` is capped at `HIGH_CAP` (2048 bytes), `mid` at `MID_CAP` (8192 bytes). Caps are UTF-8 bytes; truncation keeps the head and never splits a character.
- `turns` is the raw low tier, numbered from 1. Live turns are those with `n > compacted_through`. `tokens` is an estimate: `ceil(bytes(prompt + reply) / 4)`.
- `session` is the current harness session id, or `null` when the next step must start a fresh session.

```
emptyStore(agent, harness) -> store
loadStore(file, agent, harness) -> store            // empty store when the file is missing
saveStore(file, store, caps?) -> store              // enforces caps, writes atomically
enforceCaps(store, caps?) -> store                  // caps = { high?, mid? } in bytes
liveTurns(store) -> turn[]      lowTokens(store) -> number
```

## Worker (`worker.mjs`)

```
worker({ high, mid, turns, caps?, role?, step? }) -> Promise<{ high, mid, ok }>
```

`turns` is one turn after each agent turn, or the folded turns during compaction (`role: "compaction"`). `ok: false` means the worker failed after one retry and the tiers are unchanged. Any function with this shape is a worker, so tests and other harnesses can supply their own.

```
makeCliWorker(call) -> worker     // call({ role, step, prompt, injectedBytes }) -> Promise<{ text }>; fixed prompt, JSON out, one retry
ruleWorker                        // control worker: appends "decision: ..." lines to mid by pattern, no model
```

## Renderer (`render.mjs`)

```
render(store, { budget = 16384 }) -> string
```

High, then mid, then as many of the newest live turns as fit in `budget` bytes, oldest first. The output depends only on `high`, `mid` and the live turns: no timestamps, session ids or harness name, so it is byte-identical on every harness and across renders of an unchanged store.

## Compaction (`compact.mjs`)

```
needsCompaction(store, cap) -> boolean                              // live tokens > cap
compact(store, worker, { cap, keep = cap / 2, caps?, step? }) -> Promise<store>
```

Folds the oldest live turns through the worker (role `compaction`) until the live tokens are at or under `keep`, advances `compacted_through`, and sets `session` to `null`. The newest turn always stays live.

## Driver (`driver.mjs`) and CLI calls (`cli.mjs`)

```
runTask({ storeFile, agent, harness, steps, call, worker, compactCap, caps?, budget?, onStep? }) -> Promise<store>
makeCaller({ harness: "claude" | "codex", models: { agent, worker }, cwd, logger, effort? }) -> call
call({ role, prompt, injectedBytes?, step?, resume? }) -> Promise<{ text, sessionId }>
```

`runTask` runs one prompt per step. Before a step it compacts if the low tier is over `compactCap`; if there is no session it starts one with a `restore` call whose prompt is the rendered block; then it runs the agent call and the worker. The store is saved after the turn and after the worker, so a killed run resumes from the store file: step `turns.length + 1` runs next, in a fresh session restored from the rendered block. `call` is injected, so unit tests use a stub. `makeCaller` runs the CLIs in print mode with the prompt on stdin and writes one logger row per call.

`node bench/tiers/run.mjs --harness claude|codex [--out dir] [--cap tokens] [--worker model|rule]` runs the 12 step acceptance task. Run it again with the same `--out` to resume.

## Logger row schema (`logger.mjs`)

One JSONL row per model call, appended as it happens (`createLogger(file, base) -> { log(row) }`, `readRows(file)`). Every row has all of these fields:

| field | meaning |
|---|---|
| `run_id`, `ts` | run label and ISO time |
| `step` | task step the call belongs to (null if none) |
| `role` | `agent`, `worker`, `compaction` or `restore` |
| `harness`, `model`, `cli_version` | which CLI, model and CLI version ran the call |
| `ok` | false when the call failed (token fields are then 0) |
| `input_tokens` | uncached input tokens |
| `output_tokens` | output tokens |
| `cache_read_tokens`, `cache_write_tokens` | prompt-cache reads and writes |
| `cost_usd` | priced cost as the CLI reports it, or `null` when it reports none (Codex) |
| `wall_ms` | wall time of the call |
| `injected_bytes` | memory text delivered in the call: the rendered block for `restore`; the current high and mid sent for `worker` and `compaction`; 0 for `agent` |

Rows carry no credentials, account ids, session ids or paths.
