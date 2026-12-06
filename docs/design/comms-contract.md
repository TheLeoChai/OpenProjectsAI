# Communication contract and capability matrix

Status: design, 2 December 2026. Nothing in sections 1 to 4 is built yet unless section 5 says so. example's directive, verbatim:

> Any feature should work for any of the big 3 CLI (agy, cc, codex) and with possible expansions in the future, that means we need a way to actively summon cloud sessions for each, and active way to evoke an agent waiting for input or done or allow them to talk to each other, and each get notified, etc. I want everything to work ... We are just the agent hub, so right now don't worry about the layers but rather worry about having the communication ready between each link and optimizing agent capabilities.

Out of scope here: manager and orchestrator structure, templates, memory tiers, dreaming. Those are in `long-memory-agents.md` on the `agent-hub/hub-vision-fable-ffda5c27` branch; this document is the communication layer they will stand on.

Machine facts used below (checked today): Windows 11, Node 24.11.1, Claude Code 2.1.335 (two accounts: `~/.claude` and `~/.claude-example`, the second reached through `CLAUDE_CONFIG_DIR`), Codex CLI 0.165.0, OpenCode 1.18.19. `agy` is being installed today and example signs it in, so its tests are planned as runnable here. `gemini`, `cloudflared` and the Cursor `agent` binary are not installed. Verification sources: `verification-2026-12-02.md` and its `verification-2026-12-02-notes/` folder (same branch), plus tests run while writing this document, each marked "own test".

---

## 1. The contract

### 1.1 Vocabulary

- **Session**: one conversation held by one provider under one account: a Claude Code session id, a Codex thread id, an Antigravity conversation id, a Gemini session id, a cloud session id. The provider keeps the transcript.
- **Agent**: a hub-level name for a session plus the hub's record of it (provider, account, cwd, worktree, state). An agent has exactly one current session; a resumed agent reuses the same session id. An agent lives in the daemon's `sessions` table.
- **Daemon**: the singleton local process (`session-daemon.ts`, port 8786) that holds the registry and does every delivery. The per-CLI hub (`hub.ts`, stdio MCP) is a thin client of it. The event bus on 8787 folds into the daemon (example in `long-memory-agents.md` section 6; work package WP2 here).
- **Caller**: the session that issues a hub tool call. Often an interactive Claude Code session that example is typing in; the contract treats it as just another registered session.
- **Provider adapter**: the hub-side module for one provider (Claude, Codex, Antigravity, Gemini, OpenCode, future). It implements the operations below or declares them unsupported with a fallback.

### 1.2 Agent and session states

The daemon keeps one state per session, derived from liveness (1.6) and the last event it received:

| State | Meaning | How the daemon learns it |
|---|---|---|
| `stopped` | no process holds the session; transcript on disk | process gone, or the provider's own listing says not loaded |
| `idle` | a process holds the session and is waiting for its next prompt | turn-end event (hook, notify, ACP `stopReason`), or the provider's listing says idle |
| `running` | a turn is in flight | prompt accepted, or the listing says busy |
| `waiting_input` | the session asked a question or a permission and is blocked on a human | `claude agents --json` `status: "waiting"` plus `waitingFor`; ACP `session/request_permission` pending; Codex `PermissionRequest` hook |
| `cloud` | the session runs on the provider's cloud; local process state does not apply | created by `start_cloud`; updated by callbacks over the tunnel or relay |
| `cloud_finished`, `cloud_failed` | the cloud task ended (terminal; stored as the session status, reported as the state `cloud_ended`) | the lane's `completed` or `failed` callback. Turn events (`turn_start`, `turn_end`, `waiting_input`) leave a cloud session in `cloud`; a late event does not reopen an ended task. A new message to an ended task is reported unreachable, and the sender is offered a new task |

### 1.3 Operations every adapter must implement or declare

Each operation is a method on the adapter. If the provider has no mechanism, the adapter declares `{ supported: false, fallback: <operation> }` and the daemon uses the fallback. A declaration is not optional: a missing entry fails the descriptor test (WP1).

| Operation | Input | Effect | Required result |
|---|---|---|---|
| `start_local(spec)` | provider, account, model, cwd, prompt, mcpServers, permission mode, name | a new session with a live process on this machine | session id, pid or handle, channel for later deliveries |
| `start_cloud(spec)` | as above plus repository and branch, environment id | a new session on the provider's cloud | cloud session id, URL, how it reports back (4) |
| `resume(session, message?)` | a `stopped` session | the same session id continues with history, optionally with a message as the first prompt | same session id, live process, channel |
| `wake(session, message)` | an `idle` or `waiting_input` session with a live process | a new turn starts with the message, without creating a second session | accepted or refused with reason |
| `deliver(session, message, mode)` | a `running` session; mode `steer` or `queue` | `steer` splices into the in-flight turn; `queue` is read after the turn ends | accepted, with the mode actually used |
| `send(to, message)` | an address (1.4) | the daemon resolves the address and picks `resume`, `wake` or `deliver` from the state (1.7) | msg id, delivery record |
| `notify(subscriber, session, events)` | events: `reply`, `turn_end`, `completed`, `failed`, `waiting_input` | the subscriber is told, by `send`, when the event happens; no polling | subscription id |
| `status(session)` | | state (1.2), liveness evidence, last turn summary | state plus evidence |
| `stop(session)` | | the process ends; the transcript stays resumable | confirmed stopped |

The hub tools (`agent_send` `notify_on`, `agent_notify` `events`) name these events with the words `turn_end`, `done`, `failure`/`failed` and `waiting_for_input`. `done` means what an orchestrator needs: the worker finished its task, that is, a turn ended normally and the agent is idle and not waiting for input (a turn that errored is `failed`, a turn parked for input is `waiting_input`), or the agent was stopped on purpose. The hub stores it as the daemon events `turn_end` and `completed`; `completed` alone fires only when an agent is stopped, so mapping `done` to it alone never fired at the end of a task.

Default watch of an agent-to-agent send. `agent_send(to)` through the hub tools or the uplink subscribes the sender to `failed` only (a failure notice is the one thing the reply cannot carry); `turn_end` and `done` are opt-in through `notify_on`. The reply to a message arrives as a message, so a `turn_end` watch between two peers only made each one's turn wake the other: round 2 measured one ping between two example workers as 28 messages and 11 orchestrator turns before the chain budget stopped it. An orchestrator keeps its notices by watching the workers it dispatched with `agent_notify` (default `turn_end` and `done`). A raw `POST /v1/messages` with no `notify` keeps the daemon's own default (`delivered`, `failed`, `reply`, `turn_end`), which is for lanes and hooks, not for the tools.

Rules that bind all of them:

1. One session, one process. `resume` is only ever issued to a `stopped` session. The daemon checks liveness first and, when uncertain, uses `deliver(queue)` plus the Stop-hook drain, which cannot duplicate anything. Reason: `claude --bg --resume` against a running session makes a copy (confirmed by live test in the verification report, item 2), which is the duplicate example's example forbids.
2. Every message is a row before it is a delivery (`messages` table, `session-db.ts`). A delivery that fails leaves the row `queued`; nothing is dropped.
3. A turn end anywhere becomes a daemon event. Hub-spawned agents report it in-process (`registry.ts:314`); sessions the hub did not start report it through their provider's hook or notify script, installed by `sync-cli-configs --apply`.
4. Provider-neutral message envelope. What a receiving session sees is the same on every provider:

```
[agent-hub] message from <sender name> (<provider>/<account>) msg_id=<uuid> kind=<kind>
<body>
Reply with agent_send(to: "<sender name>", ...) or, if you have only the uplink, parent_message.
```

### 1.4 Addressing

An address names a session the daemon knows. Three forms, resolved in this order:

1. `name` — the agent name given at dispatch or by the registering hook. The daemon enforces uniqueness among sessions that are not `stopped`; a second live session asking for a taken name gets `name-2`, and the registration result says so. Names are case-insensitive.
2. `name@provider` or `name@provider:account` — the same name qualified, for when a name was reused across providers or accounts (for example `reviewer@claude:example`).
3. `session:<daemon session id>` — exact.

Sessions the hub did not start are registered by provider hooks at session start, with the provider's own id, cwd, pid and the delivery channel. Their default name is the provider's display name for the session (Claude Code names every interactive session; `claude agents --json` returns it) so a human-typed session is addressable without any setup. A registering hook that cannot reach the daemon fails silently and the hourly scan (`long-memory-agents.md` 6, "The scan") registers the session later from the provider's store.

The interactive session a human is typing in is addressable like any other. The daemon marks it `human_attended: true` (Claude exports `CLAUDE_CODE_SESSION_ATTENDED`; Codex and Antigravity interactive sessions are marked by their SessionStart hook), and `send` to it uses only channels that show the message in that session's own transcript, never a resume.

### 1.5 Delivery guarantees

- **At least once.** The daemon retries a `queued` message on every liveness change of the recipient and on a bounded backoff, until `delivered` or the recipient is `stopped` and `resume` is allowed. Delivery is recorded with `delivered_by` naming the channel.
- **Late ack after a lease expires.** A message can reach a session twice when an acknowledgement arrives after its lease has run out. The Stop-hook drain leases the message (60 s by default); if the hook is slow or dies and no ack comes in time, the message is queued again and handed out again, and the first hook's ack may then arrive late. The late ack is accepted and settles the message (`acked`, never un-acked, never handed out a third time), but the second copy has already gone out. This is the at-least-once guarantee, not a bug, and the daemon cannot close the gap: it cannot know whether the first hook showed the message to the model before it died. Receivers dedupe on `msg_id`: every envelope carries `msg_id=<id>` and ends with "If you have already handled this msg_id, ignore this copy.", so a model that already acted on that id ignores the repeat, and a hook or relay that keeps its own state should store the ids it has acted on and skip a repeat. Both copies are the same row with the same `msg_id`, so an action keyed on it (a reply, a file write) is naturally idempotent.
- **An ambiguous result is never retried.** A channel that reports `ambiguous` (it may have carried the message: `codex queue` with no turn within its window, a timeout after a spawn) is treated the same whatever the op (wake, deliver, steer, interrupt, cloud push, resume), and so is an op the engine gave up on at its timeout. The body is not sent again through any rung, the Stop-hook drain included: the message becomes `pending_confirmation`. Evidence settles it as delivered: the recipient's ack, the provider's `confirm(session, message)` check of its own transcript (asked when the recipient reports a turn end and at the deadline), or a late success from the abandoned op. With none within `confirmMs` (60 s) it becomes `failed` with `delivery unconfirmed`, its sender gets a `failed` notice saying it may or may not have arrived and was not sent again, and the sender decides. While a message is pending, that sender's later messages to the same recipient wait behind it (order); other senders' do not. A late ack still settles an unconfirmed message as `acked`.
- **Dedupe at the receiver.** The envelope carries `msg_id`; a provider hook that drains the inbox acks by `msg_id`, and the daemon never re-delivers an `acked` message. A message delivered by two channels in a race (socket and Stop-hook drain) reaches the model twice at most, and the second copy carries the same `msg_id`, which the envelope tells the model to ignore. Idempotent enqueue: a client-supplied `msg_id` that already exists returns the existing row instead of a 500.
- **Trust and formatting flags are the daemon's.** `untrusted`, `fenced`, `remote_caller`, `relay`, `system`, `notice` and every other `metadata` key decide whether the envelope fences a body or shows it as written. A session credential cannot set any of them: `system` is refused (403) and the rest of its `metadata` is dropped before the message is stored, so a forged `[agent-hub] message from ...` line in a body stays escaped. Only the daemon's admin (the remote gateway and the GitHub relay, which know where the text really came from) sends `metadata`.
- **Ordering.** Per recipient and sender, FIFO by `created_at`: a later message from a sender is never delivered while an earlier one from the same sender is waiting for a retry. One message that cannot be delivered does not hold up anyone else's: other senders' messages to the same recipient go through, and the daemon's own notices (failure, turn end and the like) are a separate lane that is tried first. A message that fails is retried on a backoff and then parked (its sender is told); it keeps holding back that sender's later messages, so they arrive in order once the recipient can be reached, and it is retried on every event that may change the recipient's state (a registration, a status or channel update, a turn end, a daemon start), with no timer, and, once its tries have run out, on an unrelated one (a new message, a notice, another sender's retry) only if the recipient's state has changed since it was parked. On a cloud lane only becoming a cloud lane, leaving `cloud` or a daemon start counts as such an event: a cloud push that fails, whether its program could not start or started and then failed, is retried on its backoff for up to 60 s and then failed, with one notice to its sender; nothing the cloud poller reports about the lane tries it sooner. Steer messages bypass the queue by definition and are marked so.
- **No duplicate sessions.** `resume` is guarded by a per-session claim (`claims.ts` already has `TurnGate`); two hubs resuming the same session id at once get one process.
- **No silent loss of a wake.** A turn end whose subscriber cannot be reached is a `queued` message to that subscriber, not a dropped websocket frame.

### 1.6 Liveness

The daemon decides `stopped` / `idle` / `running` / `waiting_input` from, in order: the provider's own listing, the hook-reported pid in the process table, the last event. Provider listings that exist today: `claude agents --json` (status `busy`, `waiting`, `idle`, with `waitingFor`; own test today, see 2.1), Codex app-server `thread/loaded/list` and `ThreadStatus` (`notLoaded`, `idle`, and active variants; own read of the 0.165.0 protocol schema), Antigravity `agy conversations list` (docs; whether it carries a loaded or running flag is UNVERIFIED). A pid alone proves a process, not that it still holds the session, so a pid without a listing yields `uncertain`, which routes to `deliver(queue)` plus the Stop-hook drain.

A listing can lag an action the daemon just took. After a `resume` that returned a pid, the engine keeps its own record of that resume (session and pid) and, while that process is still running and no listing has yet shown the session loaded, treats a listing of `notLoaded` as lagging and the session as `running`, so a second message does not resume it again. The record is tied to events, not to a timer: it ends when a listing shows the session loaded (the listing is current again and decides from then on), when the resumed pid is no longer running, or when the session is stopped through the `stop` op. A `resume` op must therefore return the pid of the process it started and, where it can, the pid's start-time identity (`pid_identity`): a live pid whose identity differs from the recorded one is a reused pid, not the resumed process, and ends the record at once (the session is treated as stopped). When a resume or start returns a pid without an identity, the daemon reads the pid's start time itself and records it (the daemon process wires the real prober, the same start-time source the hub's orphan recovery uses: CIM `CreationDate` on Windows, `/proc/<pid>/stat` on Linux, `ps lstart` on macOS). The probe runs only when the decision depends on identity (no provider listing decides the state; a listing of live or busy never probes), its result is cached per pid for 30 s (`identityTtlMs`; a burst of sends to one live recipient costs one probe, and a pid just returned by a resume is always read fresh), and lookups made at the same moment share one query. On Windows one probe is one PowerShell start reading `Process.StartTime` through .NET (about 0.3 s, against about 1.2 s for the CIM query it replaced; Node has no start-time API), with a CIM fallback inside the same call for a pid .NET cannot open; the value equals the process table's identity. A probe that throws, returns nothing or exceeds its timeout (`identityTimeoutMs`, 10 s) fails closed: the state is `unknown`, the message stays queued and is retried, and nothing is resumed, woken or delivered. A resume that finishes after its timeout is not dropped: its pid and handle are recorded as if it had returned in time, and the resume claim is held until the op has ended one way or the other, so no second resume starts beside a slow one (a resume op that never ends and ignores its AbortSignal blocks further resumes of that session until the daemon restarts). `resume` and `start` ops get a longer engine timeout (180 s by default, `resumeTimeoutMs`) because a cold start can exceed 60 s, and an op may declare its own `timeoutMs`. A resume that returns no pid leaves nothing to trust and the listing decides.

A session a hub holds lives and dies with that hub. When the session has no pid of its own and the hub process recorded on its row (`hub_pid`, with the start-time identity the daemon read when the hub registered) is gone or has been reused by another process, the row is a ghost: the state is `stopped`, the row is marked stopped, everyone subscribed to its `failed` event is told once, and the next message resumes it if its provider can, or is reported unreachable to its sender (a failed notice, not a silent queue). "Its provider" is the vendor behind the name the hub started it under: the hub registers an agent started as `example` with `cli_type: acp-claude` and `account: example` (the account its `CLAUDE_CONFIG_DIR` names), and the daemon resumes it through the Claude channel (`claude --bg --resume <session id>` under that account). Only `resume` is borrowed from the vendor channel while the row still names the hub's webhook; the vendor's listing and wake ops describe CLI-held sessions and would read a live hub-held agent as not loaded. When the resume returns, the session is CLI-held under the same id: its channel becomes the vendor's, its `hub_pid` is cleared and the old webhook url is dropped, so the dead hub is not read as a ghost again. When no provider can resume it, the message is kept for `unresumableMs` (60 s by default, in case a hub starts again and registers the agent), then settled as `failed` with one notice to the sender (`notice:<msg_id>:undeliverable`, sent whether or not the sender asked for notices); a message settled as failed no longer holds back the sender's later messages. The check runs on events, not a timer: when a hub registers, at daemon start, when a message is tried and on a status probe. A hub that started inside an agent (`via_hub` on its registration, set when the parent hub gave it `AGENT_HUB_SELF_SESSION_ID`) is not the agent's owner: it never replaces the owner's channel, status or `hub_pid` on the agent's row, it is only recorded as `channel_endpoint.nested_hub` (it has no channel the daemon could wake a model through), and it does not mark the agent stopped when it exits. The envelope's reply line names a tool the recipient has (`channel_endpoint.tools`, recorded by the hub that started it: every tool the agent really has, so `peer_send` too whenever the contract is on, since the uplink carries it): `agent_send` for an orchestrator, `parent_message` only when the sender is the recipient's parent; a worker with only the uplink is told so plainly.

State changes are ordered by event sequence, not by when a call returns. Every status write bumps a per-session counter. The engine reads it before it calls an op and writes the op's status (`running` after a `wake`, `running` after a `resume`) only if the counter has not moved; if a hook event (`turn_start`, `turn_end`) was recorded while the op ran, that event is newer and stays. The op's other results (pid, channel handle) are still written.

Every op runs under an engine timeout (60 s by default; an op may declare `timeoutMs`) and receives an `AbortSignal` in its request. On timeout, or when the daemon stops, the signal is aborted, the call is treated as failed (ambiguous for `resume`, so the settle rule above holds a second resume back) and the recipient's queue is released; an op that ignores the signal is abandoned and anything it returns later is discarded. A hung op therefore cannot hold a recipient's lock, hang `drain`, or keep `daemon.stop()` waiting.

### 1.7 The delivery ladder

`send(to, message)` picks exactly one first channel:

| Recipient state | Channel | Fallback if the channel is unsupported or fails |
|---|---|---|
| `running` | `deliver(steer)` when the caller asked to steer, else `deliver(queue)` | `queue` is the inbox row plus the Stop-hook drain |
| `idle` or `waiting_input` | `wake` on the live channel (socket, queue command, ACP prompt) | inbox row plus Stop-hook drain; if no hook is installed, the message waits and `status` says why |
| `stopped` | `resume(session, message)` | report `unreachable` with the provider's manual command |
| `cloud` | provider push (`claude -p --cloud <id>`), else the tunnel MCP, else the relay | report |
| `uncertain` | inbox row plus Stop-hook drain | never resume |

### 1.8 Adding a provider later: the capability descriptor

A provider is a module exporting one descriptor. The daemon and the hub never special-case a provider name; they read the descriptor.

```ts
// src/providers/descriptor.ts (WP1)
export interface ProviderDescriptor {
  key: string;                       // "claude", "codex", "antigravity", "gemini", "opencode"
  accounts: () => AccountRef[];      // e.g. claude: [{id:"main", env:{}}, {id:"example", env:{CLAUDE_CONFIG_DIR:...}}]
  ops: {
    start_local: Op<StartLocalSpec>;
    start_cloud: Op<StartCloudSpec>;
    resume: Op<ResumeSpec>;
    wake: Op<WakeSpec>;
    deliver: Op<DeliverSpec>;
    notify: Op<NotifySpec>;          // how turn ends leave this provider (hook, notify script, ACP)
    status: Op<StatusSpec>;
    stop: Op<StopSpec>;
  };
  register: {                        // how sessions the hub did not start become addressable
    hooks: HookInstall[];            // files sync-cli-configs writes, per account
    scan: () => Promise<SessionRecord[]>;   // read the provider's own store
  };
  cloud?: {
    callback: "mcp_over_tunnel" | "provider_push" | "webhook_relay" | "status_poll_bounded";
    needs: string[];                 // what a human must set up, shown by `doctor`
  };
}

export type Op<S> =
  | { supported: true; mechanism: string; run: (s: S) => Promise<OpResult>; verified: "confirmed" | "unverified" }
  | { supported: false; fallback: keyof ProviderDescriptor["ops"] | "none"; reason: string };
```

The descriptor test (WP1) asserts every `ops` key is present, every unsupported op names a fallback, and every supported op names its mechanism. `agent_status` reports the descriptor so a caller can see what a provider can do before dispatching to it.

---

## 2. Capability matrix

Legend: CONFIRMED (cite) or UNVERIFIED (the test that settles it). "VR n" is item n of `verification-2026-12-02.md`; "notes/x" is a file in its notes folder; "own test" is something run while writing this document. "ACP" means the hub-held adapter process; those rows apply only to sessions the hub started.

### 2.1 Claude Code (both accounts)

Account selection is `CLAUDE_CONFIG_DIR` (`~/.agent-hub/config.json` already defines `example` that way). Every row below holds for both accounts; the second account's hooks and `.claude.json` must be installed separately (gap G12).

| Operation | Mechanism | Status |
|---|---|---|
| start_local | ACP: `@agentclientprotocol/claude-agent-acp` spawned by the hub (`config.ts:130`), `session/new` | CONFIRMED, in production use |
| start_local, detached | `claude --bg "<prompt>"` in a trusted workspace; returns a short id and a full session id | CONFIRMED VR 2 (`--bg` refused in an untrusted cwd) |
| start_local, streaming prompts | `claude -p --input-format stream-json --output-format stream-json` | UNVERIFIED (flag exists in `--help`; test: pipe two user messages and see two results) |
| start_cloud | `claude --cloud "<description>"` from a checkout; `--environment <id>` picks the cloud environment; `--output-format json` returns `{ok, session_id, url}` | **Piped form REFUTED by a run on 3 Dec (2.1.335): "--cloud requires an interactive terminal", and `-p` with `--cloud` never creates ("interactive only"). CONFIRMED headless under a pseudo-terminal (ConPTY), account example, returning `session_<id>`; `--environment` takes a self-hosted `ccpool_` id.** Earlier: CONFIRMED docs (claude-code-on-the-web.md, own read today) and example's 18 Nov test on both accounts (design doc 6) |
| resume (stopped) | ACP `session/resume` or `session/load` (`agent-run.ts:356`) for hub agents | CONFIRMED, in production use |
| resume (stopped), detached | `claude --bg --resume <full-id> "<msg>"` continues under the same id with history | CONFIRMED VR 2 (live) |
| resume (stopped), one-shot | `claude -p --resume <id> "<msg>"` | CONFIRMED VR 2 |
| wake (idle, interactive or `-p` or `--bg` session) | inbox socket: named pipe `\\.\pipe\LOCAL\cc-msg-<hex>` on Windows, exported as `CLAUDE_CODE_MESSAGING_SOCKET` with `CLAUDE_CODE_MESSAGING_TOKEN`; first line `{"type":"auth","token":"<token>"}` is required on Windows; an idle receiver starts a new turn | CONFIRMED VR 1 (SendMessage live test) and docs; own test today: this session exports `CLAUDE_CODE_MESSAGING_SOCKET=\\.\pipe\LOCAL\cc-msg-…` and the token. The message line after the auth line is `{"type":"user","message":{"role":"user","content":"<text>"}}` (the recipe in Claude Code's own `--debug` text, confirmed live on 2.1.335 by WP3: an idle `--bg` session started a turn and replied; the session sees it as "Another Claude session sent a message") |
| wake (idle), alternative | an `asyncRewake` hook configured in the session that exits 2 | CONFIRMED docs (hooks.md line "wakes Claude immediately even when the session is idle") |
| wake (idle), ACP | `session/prompt` on the hub-held session | CONFIRMED, in production use |
| wake, never | `claude --bg --resume` on a running session: starts a copy | CONFIRMED VR 2; the ladder forbids it |
| deliver (running, queue) | socket message: "reads the message between tool calls during an active turn" | CONFIRMED docs (cross-session-messaging.md) |
| deliver (running, queue), fallback | Stop hook returning `{"decision":"block","reason":"<envelope>"}` after asking the daemon for unread messages; `stop_hook_active` guards loops; 8-continuation cap | CONFIRMED VR 1 (live, APPLE then PINEAPPLE) |
| deliver (running, steer) | ACP `_session/steering`: the Claude adapter does not advertise `_meta.steering.supported`, so the hub cancels and re-prompts (`agent-run.ts:637`) | CONFIRMED by code; declared `steer: unsupported, fallback: interrupt` |
| notify (turn end) | Stop hook POSTs `{session_id, last_assistant_message, cwd}` to the daemon; hook stdin carries `session_id`, `transcript_path`, `last_assistant_message` | CONFIRMED VR 1 (hook stdin keys listed) |
| notify (waiting for input) | `Notification` hook types `permission_prompt`, `idle_prompt`, `agent_needs_input`; `PermissionRequest` hook fires at once | CONFIRMED docs (hooks.md) |
| notify (Claude to Claude only) | `SendMessage(notify_when_idle)`: one notice when the watched session is next idle, no turn spent | CONFIRMED docs; not usable from other providers |
| status | `claude agents --json`: `pid`, `kind` (`interactive`), `sessionId`, `name`, `status` (`busy`, `waiting`, `idle`), `waitingFor` | CONFIRMED own test today (listed this machine's eight live sessions with those fields) |
| stop | `claude stop <id>` for background sessions; ACP close plus process-tree kill for hub agents (`agent-run.ts:425`) | CONFIRMED `--help` and code |
| cloud: deliver | `claude -p "<msg>" --cloud <session-id>` queues a message into the cloud session and exits; `--output-format json` | CONFIRMED docs; example's 18 Nov test |
| cloud: notify back | repo `.mcp.json` HTTP server reached through the tunnel (4.1) | CONFIRMED that cloud sessions load `.mcp.json` with `headers` (notes/v7 1a, 1b); the round trip is UNVERIFIED (needs the tunnel; test in `cloudflare-setup.md` step 8) |
| cloud: status | none programmatic; `claude --teleport <id>` copies the session locally | CONFIRMED docs; the contract does not use it |
| caveat | a receiver in bypass-permissions mode holds socket messages for approval unless the sender identifies as bypassing too; `--bare` sessions bind no socket; a `-p` worker needs `crossSessionInbound: accept` in `--settings` to take messages unattended | CONFIRMED docs |

### 2.2 Codex CLI

| Operation | Mechanism | Status |
|---|---|---|
| start_local | ACP: `@agentclientprotocol/codex-acp` (`config.ts:123`) | CONFIRMED, in production use |
| start_local, detached | `codex exec "<prompt>" --json` | CONFIRMED `--help` |
| start_cloud | `codex cloud exec --env <ENV_ID> [--branch <b>] "<query>"`; `codex cloud list`, `status`, `diff`, `apply` | CONFIRMED subcommands exist (own `--help` read today, marked EXPERIMENTAL); running one is UNVERIFIED (needs a Codex Cloud environment on example's ChatGPT account; test: `codex cloud exec --env <id> "print hello"` then `codex cloud status`) |
| resume (stopped) | ACP `session/resume` or `session/load` for hub agents | CONFIRMED, in production use |
| resume (stopped), one-shot | `codex exec resume <SESSION_ID|thread name> "<prompt>"`, `--last` | CONFIRMED VR 3 and own `--help` read |
| resume (stopped), fork | `codex fork <id>` / `codex exec fork` | CONFIRMED VR 3 |
| resume (stopped), via queue | `codex queue --thread <uuid|name> --message "<text>" --resume` resumes a thread that is not loaded; needs the local app-server daemon | CONFIRMED docs VR 3; REFUTED by WP4 for codex 0.165.0: `codex queue --help` has no `--resume` flag, so use `exec resume` |
| wake (idle, loaded thread) | `codex queue --thread <uuid|name> --message "<text>"`; queued items start when the thread is idle (sources: the `codex queue` command is openai/codex PR #39092, its routing PR #57232, and the idle-start behaviour PR #28267; see `verification-2026-12-02-notes/v134-docs.md`) | CONFIRMED by WP4 (real codex 0.165.0, sandbox `CODEX_HOME`, mock model): it does wake an idle loaded thread, but about 9 s later (the app-server collects the queue on its own timer), and it exits 0 even when no app-server holds the thread. The schema has no `thread/queue/add` (the CLI writes the queue store), and `queue` has no `--resume` flag in this version, so the row above is wrong for 0.165.0: a thread that is not loaded is resumed with `exec resume` |
| wake (idle), app-server | `turn/start` with `threadId` on a loaded thread over the app-server websocket (`codex app-server`, `--remote ws://`) | CONFIRMED by WP4: starts the turn at once; `turn/steer` with the active turn id (from `thread/turns/list`) puts the text into the running turn |
| wake (idle), ACP | `session/prompt` | CONFIRMED, in production use |
| deliver (running, steer) | ACP `_session/steering` (Codex adapter advertises `_meta.steering.supported`, reference.md "Limits"); app-server `turn/steer` | CONFIRMED code and schema |
| deliver (running, queue) | `codex queue` (queues behind the current turn); Stop hook `decision: "block"` with `reason` continues with the reason as a new prompt | CONFIRMED docs VR 3 |
| notify (turn end) | `notify = ["node", "<hook>.mjs"]` in `config.toml`, event `agent-turn-complete` with `thread-id`, `turn-id`, `cwd`, `last-assistant-message` as one JSON argument; or `Stop` hook; app-server `turn/completed` notification for a hub-held connection | CONFIRMED docs VR 3 and schema, and live in WP4: `notify` fires under `codex exec` with the JSON argument; the Stop hook gets `session_id`, `turn_id`, `stop_hook_active`, `last_assistant_message` on stdin, and `decision: "block"` reruns the turn with the reason wrapped in `<hook_prompt>` |
| notify (waiting for input) | `PermissionRequest` hook | CONFIRMED docs (notes/v134 B) |
| status | app-server `thread/loaded/list`, `thread/list`, `ThreadStatus` (`notLoaded`, `idle`, ...) | CONFIRMED schema; `codex agents` is a TUI with no `--json` (own `--help` read) |
| stop | app-server `turn/interrupt`; process-tree kill for ACP | CONFIRMED schema and code |
| cloud: deliver | none documented for a running cloud task | UNVERIFIED-negative; the contract declares `unsupported, fallback: start_cloud` (a new task) |
| cloud: notify back | MCP in Codex cloud tasks is undocumented and a community report says a configured server was not exposed; allowlist may be GET/HEAD/OPTIONS only | UNVERIFIED (notes/v7 2a); fallback: GitHub webhook relay (4.3), last resort one bounded `codex cloud status <task>` per wake |
| hooks location | `~/.codex/hooks.json` or inline `[hooks]` in `config.toml`; non-managed hooks must be trusted once | CONFIRMED docs |

### 2.3 Antigravity (`agy`)

Being installed on this machine today; every row is docs-only until example signs in, and each UNVERIFIED row names the test to run then.

| Operation | Mechanism | Status |
|---|---|---|
| start_local | ACP: `agy acp` (`config.ts:107`) | CONFIRMED docs (`acp` subcommand) and code; test here: `agent_ask(provider: "antigravity")` |
| start_local, detached | `agy -p "<prompt>" --output-format stream-json` | CONFIRMED docs VR 4 |
| start_cloud | `agy --remote-agent "<prompt>"` runs the session's conversations on Remote Agents (CLI 1.4.12+) | CONFIRMED docs VR 4; UNVERIFIED here (test: `agy --remote-agent -p "print hello"` after sign-in) |
| resume (stopped) | `agy --conversation <id>` (`--resume` is an alias in 1.5.22, per `agy --help`); `-c` continues the latest | CONFIRMED docs VR 4 |
| resume (stopped), ACP | `session/load` | CONFIRMED by WP4 on agy 1.5.22 (unauthenticated `initialize`): `loadSession: true`, `sessionCapabilities` resume, load, list, close |
| wake (idle, interactive TUI) | none documented | UNVERIFIED-negative (test: with a TUI open, try `agy --conversation <id> -p "<msg>"` and see whether it continues in place or starts a second process); declared `unsupported, fallback: deliver(queue)` with the Stop-hook drain, then `resume` |
| wake (idle), ACP | `session/prompt` | CONFIRMED by ACP spec; test here |
| deliver (running, steer) | ACP `_session/steering` | CONFIRMED NEGATIVE by WP4 on agy 1.5.22: `initialize` has no `_meta.steering`; declared `unsupported`, fallback the Stop-hook inbox |
| deliver (running, queue) | Stop hook `"continue"` with `reason` injected as a system message; `continuationActive` guards loops | CONFIRMED docs VR 4; reliability on the CLI UNVERIFIED (forum report of hooks not firing on IDE 1.107.0; test: a Stop hook that writes a file, run `agy -p "say APPLE"`) |
| notify (turn end) | Stop hook POSTs to the daemon; hooks in `~/.gemini/config/hooks.json` or `<workspace>/.agents/hooks.json` (not `settings.json`) | CONFIRMED docs; same reliability test |
| notify (waiting for input) | `PreToolUse` hook (no PermissionRequest event documented) | UNVERIFIED (test: run a tool that asks permission under `-p` and see which hook fires) |
| status | `agy conversations list` | CONFIRMED subcommand (docs); whether it reports loaded or running is UNVERIFIED (test: run it with a TUI open); liveness otherwise from the hook-reported pid |
| stop | process-tree kill for ACP; no documented stop for a Remote Agent | UNVERIFIED (test: `agy --help` after install) |
| cloud: deliver | `agy --remote-agent --conversation=<id>` reattaches to a remote conversation; whether `-p "<msg>"` with it queues a message | UNVERIFIED (test after sign-in) |
| cloud: notify back | Antigravity MCP supports remote Streamable HTTP with `headers`; whether that holds on Remote Agents and what egress is allowed | UNVERIFIED (notes/v7 3); fallback: GitHub webhook relay |
| remote control | `agy remote-control` registers an always-on headless instance driven from example's browser or phone; no programmatic send | CONFIRMED docs; not used by the contract |

### 2.4 Gemini CLI (future)

| Operation | Mechanism | Status |
|---|---|---|
| start_local | ACP: `npx @google/gemini-cli --experimental-acp` (`config.ts:99`); `gemini -p` | CONFIRMED code; `-p` headless UNVERIFIED from an official page |
| start_cloud | none; Jules is a separate product with a fixed MCP partner list | declared `unsupported, fallback: none` |
| resume (stopped) | `gemini --resume <uuid|n>`, `--list-sessions` | CONFIRMED docs (notes/v134 C) |
| wake (idle, interactive) | none documented | declared `unsupported, fallback: deliver(queue)` then `resume` |
| deliver (running, queue) | `AfterAgent` hook `decision: "deny"` with `reason` as the new prompt (the Stop equivalent) | CONFIRMED docs |
| notify | `AfterAgent`, `Notification`, `SessionEnd` hooks | CONFIRMED docs |
| status | process table only | UNVERIFIED |
| stop | process-tree kill | code |

### 2.5 OpenCode (already supported, kept)

`opencode serve` exposes `POST /session/:id/prompt_async`, which the hub already pushes into (`wake.ts:64`, `session-daemon.ts:216`). CONFIRMED by code and existing tests. Its descriptor is the simplest: `wake` and `deliver(queue)` are the same HTTP call.

### 2.6 Compact view

| | Claude (main, example) | Codex | Antigravity | Gemini |
|---|---|---|---|---|
| start_local | ACP, `--bg`, `-p` ✓ | ACP, `exec` ✓ | ACP, `-p` ✓ (docs) | ACP ✓ |
| start_cloud | `--cloud` ✓ | `cloud exec` ✓ exists, run ? | `--remote-agent` ✓ docs, run ? | none |
| resume | ACP, `--bg --resume`, `-p --resume` ✓ | ACP, `exec resume`, `queue --resume` ✓ | `--conversation` ✓ docs; ACP load ? | `--resume` ✓ docs |
| wake idle | socket ✓ (line schema ?), asyncRewake ✓, ACP ✓ | `queue` ?, app-server `turn/start` ?, ACP ✓ | ACP only; TUI none ? | none |
| deliver running | socket ✓, Stop drain ✓; steer = interrupt | ACP steer ✓, `turn/steer` ✓, Stop drain ✓ | Stop drain ✓ docs (reliability ?) | AfterAgent deny ✓ docs |
| notify | Stop hook ✓, Notification hook ✓ | `notify` ✓ docs, Stop hook ✓ docs, `turn/completed` ✓ | Stop hook ✓ docs | hooks ✓ docs |
| status | `claude agents --json` ✓ | `thread/loaded/list` ✓ | `conversations list` ? | pid only |
| cloud deliver | `-p --cloud <id>` ✓ | none | `--remote-agent --conversation` ? | n/a |
| cloud notify back | `.mcp.json` over tunnel ✓ docs, round trip ? | relay (MCP ?) | relay (MCP ?) | n/a |

✓ CONFIRMED, ? UNVERIFIED with a test named above.

---

## 3. Notification without timers: the path for each pair

Every path has the same spine: **event at the source → daemon row → ladder (1.7) → the recipient's live channel**. Nothing sleeps and nothing polls, with exactly these exceptions, each bounded and none of them a wait for an event to happen:

1. the retry backoff on a failed delivery (bounded attempts, then the message stays `queued` for the next liveness change);
2. the 12-hour subscription expiry (checked when an event arrives, so it is a comparison, not a timer);
3. the hourly scan that registers sessions the hooks missed (`long-memory-agents.md` 6, "The scan");
4. one bounded `codex cloud status <task>` per wake, for a cloud lane that has neither MCP nor a PR (4.3).

Below, "caller" is whichever session asked; the first path spells out the interactive Claude session example is typing in.

### 3.1 cc → codex (caller: the interactive Claude Code session example is using)

1. example's session is registered: its `SessionStart` hook posted `session_id`, `cwd`, pid, `CLAUDE_CODE_MESSAGING_SOCKET` and `CLAUDE_CODE_MESSAGING_TOKEN` to `POST /v1/sessions/register` with `channel_type: "claude_socket"`. (Own test today: both variables are present in this session's environment, so a hook can read them.)
2. example's Claude calls `agent_send(to: "gpt", message: ...)` or `agent_dispatch(provider: "codex", ...)`. The hub forwards to the daemon, which writes the message row with `from = example's session`.
3. Target state: hub-spawned Codex agent `idle` → ACP `session/prompt`; `running` → ACP steer or inbox; a Codex thread example opened himself → `codex queue --thread <id> --message` (loaded) or `codex exec resume <id>` (not loaded).
4. Codex finishes its turn. Hub-spawned: `AgentRun.onTurnEnd` (`registry.ts:314`) posts the event. Thread not started by the hub: the `notify` script (`agent-turn-complete`) posts `thread-id` and `last-assistant-message` to `POST /v1/notify`.
5. The daemon turns the event into a message to the subscriber (example's session, which asked for `turn_end` in `notify_on` or with `agent_notify`; the hub tools' default for `agent_send(to)` is `failure` only, see the note after the operations table) and runs the ladder: example's session `idle` → one line on its named pipe → Claude Code starts a new turn with the envelope; `running` → the same line, read between tool calls; `waiting_input` → the line waits in the inbox and the Stop-hook drain delivers it when the human answers.
6. Today's equivalent, until WP3 lands: `Monitor({ws})` on the 8787 bus (`hub.ts:1184`).

### 3.2 codex → cc

1. The caller is a Codex session with the hub MCP (`[mcp_servers.agent-hub]`, tagged `AGENT_HUB_CLIENT_CLI=codex`). Its `SessionStart` hook registered `thread-id`, cwd, pid; channel `codex_queue`. The pid is the Codex process itself, found by walking up from the hook's parent to the nearest process that is `codex` (or `node` running `codex.js`; `AGENT_HUB_CODEX_PID` overrides): the hook's own parent is a short-lived launcher on Windows, and registering it made a live TUI read as `stopped`. When no Codex process is recognised no pid is registered, which reads as unknown (the message waits for the next turn), never as dead.
2. `agent_send(to: "reviewer@claude")`. Target: hub-spawned Claude → ACP prompt or inbox; an interactive Claude session → its named pipe (new turn if idle, read mid-turn if busy; held for approval if that session bypasses permissions and the daemon's sender identity does not).
3. Claude's turn ends: Stop hook posts to the daemon (hub-spawned: `onTurnEnd`).
4. Ladder to the Codex caller: loaded and idle → `codex queue --thread <id> --message "<envelope>"` (or app-server `turn/start` once the daemon holds a websocket to the app-server); running → `codex queue` queues behind the turn, or the Codex `Stop` hook drains the inbox with `decision: "block"`; not loaded → `codex queue --resume` or `codex exec resume <id> "<envelope>"`.

### 3.3 cc → agy

As 3.1 for the caller. Target: hub-spawned `agy acp` session → ACP prompt (idle) or inbox plus Stop-hook `continue` (running); a conversation example opened in the `agy` TUI → no live wake exists, so the daemon writes the inbox row and the Stop hook delivers it at the next turn end; stopped → `agy --conversation <id> -p "<envelope>"`. Turn end: `agy` Stop hook posts to the daemon (ACP: `onTurnEnd`). Back to example's session: named pipe.

### 3.4 agy → cc

Caller: an `agy` session with the hub MCP (`~/.gemini/antigravity-cli/mcp_config.json`, tagged `antigravity`). Target Claude as in 3.2. Claude's Stop hook posts; ladder to the `agy` caller: ACP prompt when hub-spawned and idle; otherwise inbox row plus Stop-hook drain; `agy --conversation <id> -p` when stopped.

### 3.5 codex → agy

Caller as 3.2, target as 3.3, reply ladder as 3.2 step 4. No Claude in the path; the daemon is the only relay, which is why every provider gets the same envelope and the same hooks.

### 3.6 cloud → local

1. A cloud lane (Claude cloud session, Codex cloud task, Antigravity Remote Agent) was started by `start_cloud` with an envelope prompt that carries its agent id and the instruction to call `session_whoami` first.
2. The lane calls `parent_message` or `agent_send` on the hub MCP it reached through the tunnel (4.1). The daemon authenticates (Access service token at the edge, hub bearer token inside), writes the row and runs the ladder to the local recipient exactly as 3.1 step 5.
3. A lane that cannot load the MCP (Codex cloud today) reports back by its branch or PR: the GitHub webhook hits `POST /v1/webhooks/github` through the same tunnel (4.3), the daemon maps the branch (or the `[agent-hub:<id>]` marker in the PR title) to the lane's row and delivers "your lane finished" to the lane's parent. Relayed and remote messages are notices: they subscribe nobody and ask for no notice about themselves, so they cannot start a notice loop.

### 3.7 local → cloud

1. `agent_send(to: "lane-7")` where the recipient is `cloud`.
2. Claude: `claude -p "<envelope>" --cloud <session-id>` (confirmed). The push is `delivered` when the CLI accepts it, which is not proof the lane read it. The lane confirms with an ack (`POST /v1/messages/:id/ack`, or `acked_msg_ids` in a `POST /v1/notify` body when `/v1/notify` is all it can reach); the message is then `acked`. If the task ends (`completed` or `failed`, state `cloud_finished` or `cloud_failed`) with a pushed message still unconfirmed, the sender gets a `failed` notice saying it may not have been read. Codex: unsupported; the daemon reports it and offers `start_cloud` for a new task. Antigravity: `agy --remote-agent --conversation=<id> -p "<envelope>"` once the test in 2.3 confirms it.
3. The cloud lane's reply comes back by 3.6.

---

## 4. Cloud: summoning and reporting back

Full operator steps are in `docs/cloudflare-setup.md`. This section fixes the design.

### 4.1 Exposure: the hub MCP over a Cloudflare tunnel

- The daemon serves the hub's MCP over Streamable HTTP on loopback (`http://127.0.0.1:8786/mcp`, WP5). `cloudflared` runs as a Windows service with a named tunnel to `hub.<example's domain>`; nothing listens on the public internet from this machine (`cloudflared` connects outbound only, CONFIRMED notes/v7 4b).
- Edge authentication: Cloudflare Access self-hosted application on that hostname with a Service Auth policy; callers present `CF-Access-Client-Id` and `CF-Access-Client-Secret` (CONFIRMED notes/v7 4a).
- Hub authentication: `remote_callers` in `~/.agent-hub/config.json`, one bearer token per caller with label, expiry, allowed tools, allowed projects, rate limit. The daemon checks `Authorization: Bearer` on `/mcp`; `/v1/notify` stays bearer-only and local. GitHub cannot send a bearer token, so the relay has its own path, `/v1/webhooks/github`, which accepts only a valid `X-Hub-Signature-256` HMAC with replay protection (4.3). A request that carries Cloudflare's headers may reach only `/mcp`, that path and `/v1/health`.
- Remote tool set: `parent_message`, `parent_inbox`, `session_whoami`, `agent_send` (to the lane's parent or a sibling lane only; a project is a full repository identity, never a directory name), `agent_status` (own run). `agent_dispatch` and `agent_ask` only when the caller's row allows them, and then with `permission_mode: ask`. Every remote call is logged with caller, tool and project.
- Transport: short Streamable HTTP request and response. Cloudflare's proxy read timeout is 125 s (CONFIRMED notes/v7 4d), so any stream the daemon keeps open sends a heartbeat under 100 s; the first live test is SSE through the tunnel.
- Kill switch: a file `~/.agent-hub/remote.off`; the daemon refuses every remote request while it exists, ends remote calls already in flight the moment it appears, refuses summons and pushes into cloud sessions, and logs it. It cannot cancel a cloud session that is already running (no provider command exists for that): such a session keeps running on the provider but can no longer reach the hub (`docs/cloudflare-setup.md`, Kill switch).

### 4.2 Per provider

| Provider | Summon | Push a message in | Report back | Needs example |
|---|---|---|---|---|
| Claude cloud (either account) | `claude --cloud "<envelope>"` (optionally `--environment <id>`) from a checkout whose branch is pushed | `claude -p "<msg>" --cloud <id>` | repo `.mcp.json` HTTP server `https://hub.<domain>/mcp` with headers from `${AGENT_HUB_CF_ID}`, `${AGENT_HUB_CF_SECRET}`, `${AGENT_HUB_REMOTE_TOKEN}`; hostname added to the cloud environment's allowed domains (a `.mcp.json` server is not a connector and does not bypass the allowlist); secrets as environment network secrets or environment variables | Cloudflare account and zone, `cloudflared` install, a cloud environment per account with the hostname allowed and the three secrets, `claude auth login` on both accounts |
| Codex cloud | `codex cloud exec --env <ENV_ID> --branch <b> "<envelope>"` | none | GitHub webhook relay on PR opened/synchronised to `/v1/webhooks/github` (HMAC and replay checked in the daemon); MCP in cloud tasks UNVERIFIED | a Codex Cloud environment on the ChatGPT account, its `ENV_ID`, a GitHub webhook on each repo (or an org webhook) with the secret |
| Antigravity Remote Agents | `agy --remote-agent "<envelope>"` | `agy --remote-agent --conversation=<id> -p "<msg>"` (UNVERIFIED) | Antigravity MCP with `serverUrl` and `headers` if Remote Agents honour them (UNVERIFIED); else the webhook relay | `agy` signed in (today), a Remote Agents test session |
| Gemini | none | none | none | nothing |

### 4.3 The GitHub webhook relay

For any provider whose cloud lane cannot load the MCP: every lane's result is a branch or PR, so a GitHub webhook (`pull_request`, `check_run`) points at `https://hub.<domain>/v1/webhooks/github` through the same tunnel. GitHub cannot send a bearer token or Access headers, so this is a dedicated path, separate from the bearer-token API: it accepts a request only with a valid `X-Hub-Signature-256` over the exact body, an `X-GitHub-Delivery` id not seen before (kept on disk across restarts), and an event newer than the window the ids are kept for. The daemon maps the branch name (lanes are dispatched on `agent-hub/<agent-id>-*` branches) or an `[agent-hub:<agent-id>]` marker in the PR title (Codex and Claude cloud sessions choose their own branch names) to the lane's row and delivers "your lane finished" to its parent as a message. `issue_comment` payloads carry no branch and are ignored. That is a push, not a timer. Only if a provider offers neither MCP nor a PR does the hub fall back to one bounded status check per wake (`codex cloud status <task>`), and it says so in the dispatch result.

---

## 5. Gaps in today's code against the contract

| # | Gap | Where |
|---|---|---|
| G1 | The daemon's delivery has three channels (ws broadcast, OpenCode HTTP, generic webhook) and no ladder; a websocket frame to any subscriber counts as `delivered` even when no Claude session is listening, so a wake can be lost | `src/session-daemon.ts:209-264`, `259-262` |
| G2 | `ChannelType` already names `hook_inbox` and `acp_steer` but nothing writes or reads them; no `claude_socket`, `codex_queue`, `resume` kinds | `src/session-db.ts:15-21` |
| G3 | Enqueue is not idempotent (a repeated client `msg_id` hits the primary key and returns 500), there is no retry of `queued` rows, and no per-recipient ordering | `src/session-daemon.ts:331-343`, `src/session-db.ts:480-501` |
| G4 | No liveness: a registered session's `status` is whatever the last PATCH said; nothing consults `claude agents --json`, the Codex app-server or the process table before choosing a channel | `src/session-daemon.ts` (no such code); `src/process-table.ts` exists but is only used for orphan cleanup |
| G5 | A second event bus with its own retry queue and target file duplicates the daemon; wake targets are only `opencode` or `webhook` | `src/events.ts:74-105`, `317-349`; `src/wake.ts:12-14` |
| G6 | The hub tells Claude Code it "has no inbound channel" and points it at `Monitor`; the inbox socket has existed since Claude Code 2.1.224 (2.1.234 on Windows) | `src/hub.ts:1202-1206`, `1223-1224`; `docs/reference.md:1025`; `README.md:88` |
| G7 | The hub's own session row carries a random `hubSessionId`, `cli_type` from `AGENT_HUB_CLIENT_CLI`, and no provider session id, socket or pid, so the daemon cannot address the interactive session that started the hub | `src/hub.ts:1991-2003` |
| G8 | Hub-spawned agents register as `channel_type: "mcp_poll"` with `status: "active"` forever; turn ends update the bus and the store but not the session row | `src/registry.ts:353-373`, `314-339` |
| G9 | `ProviderConfig` is `command`, `args`, `env`, `unsetEnv`, `label`: no capability descriptor, no cloud commands, no account dimension beyond a separate provider entry | `src/types.ts:58-70`, `src/config.ts:97-137` |
| G10 | No `start_cloud`, no `claude -p --cloud`, no `codex cloud`, no `--remote-agent` anywhere | `src/` (no match for `--cloud`, `cloud exec`, `remote-agent`) |
| G11 | Only parent-to-child and child-to-parent messaging; no send by name to a sibling or to another provider's session; the uplink has no `send` | `src/hub.ts:1772-1846`, `src/uplink.ts:28-139` |
| G12 | The config installer sets `AGENT_HUB_CLIENT_CLI` per CLI and installs no hooks; it knows one Claude profile and not `~/.claude-example`; no Codex `notify`, no Antigravity `hooks.json` | `scripts/sync-cli-configs.mjs:73`, `:97-109`, `:136` |
| G13 | The daemon has no `/v1/notify` for hooks and relays, no Streamable HTTP MCP endpoint, no `remote_callers`, no signature check, no kill switch | `src/session-daemon.ts:266-398` |
| G14 | `agent_send(mode: "steer")` silently becomes cancel-and-reprompt when the adapter has no steering; the contract requires the mode actually used to be declared and returned (it is returned as `outcome`, not declared in advance) | `src/agent-run.ts:605-641` |
| G15 | ACP `session/load` for Antigravity and steering support for Claude and Antigravity are discovered at runtime and never recorded, so `agent_status` cannot say what a provider can do | `src/agent-run.ts:356-373`, `src/hub.ts:963-1052` |

What already matches the contract and is kept: the message and session tables and the HTTP API shape (`session-db.ts`, `session-client.ts`); the uplink server as the narrow remote tool set; `claims.ts` `TurnGate` as the duplicate-resume guard; ACP steer, cancel and resume in `agent-run.ts`; OpenCode push and re-discovery in `wake.ts`; `process-table.ts` for pid evidence; the orphan recovery in `adapter-owners.ts`.

---

## 6. Build plan

Six work packages. Each names the files it owns; a builder stays inside them, and the few shared files are assigned to exactly one package. Dependency order: WP1 → WP2 → {WP3, WP4, WP5 in parallel} → WP6. Every acceptance test runs on this machine with `npm test`; the ones that need a CLI or Cloudflare say so and are skipped, not failed, when the prerequisite is absent (`test/run-tests.mjs` already has that pattern for bundled adapters).

### WP1: Provider descriptors (no dependencies)

Owns: `src/providers/descriptor.ts` (new), `src/providers/claude.ts`, `src/providers/codex.ts`, `src/providers/antigravity.ts`, `src/providers/gemini.ts`, `src/providers/opencode.ts` (new), `src/providers/index.ts` (new), `src/types.ts` (add `capabilities?: ProviderDescriptor` to `ProviderConfig`), `test/providers.test.mjs` (new).

Builds: the `ProviderDescriptor` interface of 1.8 and one descriptor per provider encoding the matrix of section 2 verbatim (mechanism string, `verified`, fallbacks). Accounts: `claude` lists `main` and `example` from `config.json` provider entries whose `env.CLAUDE_CONFIG_DIR` differs. No behaviour change in the hub yet; `agent_status` gains a `capabilities` field read from the descriptor (that one-line edit in `hub.ts` is done by WP6; WP1 exports the function).

Acceptance: `test/providers.test.mjs` asserts every descriptor has all eight ops, every unsupported op names a fallback that is itself supported or `none`, every supported op has a non-empty mechanism and a `verified` value, and the Claude descriptor lists both accounts when `config.json` has `example`. Runs without any CLI.

### WP2: Daemon ladder, guarantees, liveness, bus fold-in (after WP1)

Owns: `src/session-daemon.ts`, `src/session-db.ts`, `src/session-client.ts`, `src/delivery/ladder.ts` (new), `src/delivery/liveness.ts` (new), `src/events.ts` (reduced to types and the `/wait`, `/events`, `/notify` handlers moved into the daemon), `src/wake.ts` (gains `claude_socket`, `codex_queue`, `resume` target kinds; the delivery functions themselves come from WP3 and WP4 behind an interface defined here), `test/session-daemon.test.mjs`, `test/delivery.test.mjs` (new).

Builds: `channel_type` and `status` extended per 1.2 and 2.6; idempotent enqueue by `msg_id`; `queued` retry on recipient liveness change plus bounded backoff; per-recipient FIFO; `delivered_by`; `GET /v1/sessions/:id/status` with evidence; `POST /v1/notify` (authenticated; used by hooks in WP3 and WP4 and by the relay in WP5); `POST /v1/subscriptions` for `notify`; name uniqueness and the `name@provider:account` resolver of 1.4; `/v1/wait` and `/v1/events` websocket moved from port 8787 into 8786 so `agent_events` keeps working; the resume claim via `claims.ts`. Liveness adapters are injected (`liveness.ts` calls `claude agents --json` and the Codex app-server through functions WP3 and WP4 provide; until those land it uses the process table).

Acceptance: duplicate `msg_id` returns the first row; a `queued` message to a session that later registers a channel is delivered once and acked once; three messages to one recipient arrive in order with the middle one failing twice first; `resume` requested twice concurrently yields one claim; the 8787 bus tests in `test/` pass against 8786. Runs without any CLI (channels are stubs).

### WP3: Claude channel and hooks, both accounts (after WP2)

Status: built (PR "WP3: Claude channel and hooks"). The files differ from the list below in two places: the channel is one module, `src/channels/claude-channel.ts` (the CLI wrappers are `claude-cli.ts`, the socket client `claude-socket.ts`), and the live tests are `test/claude-channel.live.test.mjs`, gated by `AGENT_HUB_LIVE_CLAUDE=1`. Usage: `docs/reference.md`, "Claude channel and hooks".

Owns: `src/channels/claude-socket.ts` (new: named pipe and Unix socket client, auth line, message line), `src/channels/claude-cli.ts` (new: `claude agents --json`, `claude --bg`, `--bg --resume`, `-p --resume`, `-p --cloud`, `claude stop`), `hooks/claude/session-start.mjs`, `hooks/claude/stop.mjs`, `hooks/claude/notification.mjs` (new), `scripts/sync-cli-configs.mjs` (Claude part only: install the three hooks into `settings.json` of every profile found, and the MCP entry into every profile's `.claude.json`), `test/claude-channel.test.mjs` (new).

Builds: the first task settles the socket line schema (send to this session's own pipe with its own token; record the result in the descriptor). SessionStart hook registers `session_id`, cwd, pid, socket, token, `CLAUDE_CODE_SESSION_ATTENDED`, account (from `CLAUDE_CONFIG_DIR`), name from `claude agents --json`. Stop hook posts the turn end and drains the inbox with `decision: "block"` when there are unread messages and `stop_hook_active` is false. Notification hook posts `waiting_input`. The daemon's sender identity is configured to match hub-spawned Claude agents' permission class, so socket messages are not held.

Acceptance (needs `claude`, present): start a throwaway `claude -p --settings <accept-inbound> --bg`-style worker in a trusted temp dir, send it a message by socket while idle and see a new turn in its transcript; send one while it is busy and see it read mid-turn; stop the worker, send again and see `--bg --resume` continue the same session id (assert exactly one session id in `claude agents --json --all`); the second account repeats the first case with `CLAUDE_CONFIG_DIR=~/.claude-example`. Each test leaves no session running (`claude stop`).

### WP4: Codex and Antigravity channels and hooks (after WP2; parallel with WP3)

Owns: `src/channels/codex.ts` (new: `codex queue`, `codex exec resume`, app-server websocket client for `thread/loaded/list`, `turn/start`, `turn/steer`, `turn/completed`), `src/channels/antigravity.ts` (new: `agy --conversation`, `agy -p`, `agy conversations list`, `--remote-agent`), `hooks/codex/notify.mjs`, `hooks/codex/hooks.json`, `hooks/antigravity/hooks.json`, `hooks/antigravity/stop.mjs` (new), `scripts/sync-cli-configs.mjs` (Codex and Antigravity parts only: `notify`, `[hooks]`, `~/.gemini/config/hooks.json`), `test/codex-channel.test.mjs`, `test/antigravity-channel.test.mjs` (new).

Builds: the Codex liveness and wake functions WP2's interface expects; the `agy` equivalents; both providers' Stop-hook inbox drain. First tasks are the two UNVERIFIED tests from 2.2 and 2.3 (`codex queue` against an idle loaded thread; `agy acp` `initialize` capabilities), and their results go into the descriptors.

Acceptance (needs `codex`, present; `agy` needs install and sign-in): `codex exec "say APPLE"` under a throwaway `CODEX_HOME` with the `notify` script produces a `/v1/notify` call carrying the thread id; `codex exec resume <id> "<envelope>"` continues the same thread; `codex queue --thread <id>` against an idle loaded thread is asserted one way or the other and the descriptor's `verified` field is set from the result. Antigravity: `agent_ask(provider: "antigravity")` round trip; Stop hook fires under `agy -p`; `agy --conversation <id> -p "<msg>"` continues the same conversation id. Tests skip with a named reason when the CLI or sign-in is absent.

### WP5: Cloud summon, remote MCP, relay (after WP2; parallel with WP3 and WP4)

Owns: `src/cloud/claude-cloud.ts`, `src/cloud/codex-cloud.ts`, `src/cloud/antigravity-remote.ts` (new), `src/remote/mcp-http.ts` (new: Streamable HTTP MCP endpoint mounted in the daemon at `/mcp`, serving the uplink tool set plus `agent_send`), `src/remote/callers.ts` (new: `remote_callers` config, bearer check, rate limit, kill switch file), `src/remote/github-relay.ts` (new: HMAC check, replay protection and branch-to-agent mapping on `/v1/webhooks/github`), `templates/mcp.json` (new: the committed `.mcp.json` for lanes), `scripts/remote-caller.mjs` (new: add, list, revoke tokens), `docs/cloudflare-setup.md` (keep current), `test/remote-mcp.test.mjs`, `test/github-relay.test.mjs` (new).

Builds: `start_cloud` for the three providers through the descriptors; the remote MCP server with the narrowed tool set and per-caller limits; the relay; `doctor` lines for the tunnel, the Access token and each cloud environment's secrets.

Status (3 Dec 2026), branch `agent-hub/comms-wp5-65cf72c9`: built and tested on loopback (`test/remote-mcp.test.mjs`, `test/github-relay.test.mjs`, `test/cloud-summon.test.mjs`); the Cloudflare steps are untested. All of it is behind an off-by-default switch (`remoteMcp.enabled` or `AGENT_HUB_REMOTE=1`). Additions beyond the file list above, all small: `src/remote/{http,audit,gateway}.ts`, `src/cloud/{index,types,exec,doctor,cli}.ts`, and a mount point in `src/session-daemon.ts` and `src/daemon-entry.ts` (the daemon gains an optional extension; with none it is unchanged). `agent_dispatch` and `agent_ask` are not offered remotely yet: a config that lists them is refused. Findings from running the real commands: `claude --cloud` refuses to create a session unless stdout is a terminal (Claude Code 2.1.335) and is proven to work headlessly under a pseudo-terminal on example (the folder must already be trusted; routines `/fire` is the documented HTTP alternative, not run), `claude --environment` takes a self-hosted `ccpool_` id, `codex cloud exec` needs an `--env` id that `codex cloud list` cannot supply on an account with no tasks, and `agy` 1.5.22 is installed but not signed in, so its live test is blocked. Details and the commands that settle each: `docs/cloudflare-setup.md` section 10.

Acceptance: without Cloudflare: an MCP client (`@modelcontextprotocol/sdk` streamable HTTP client in the test) connects to `http://127.0.0.1:8786/mcp` with a valid bearer and calls `session_whoami`; an invalid bearer gets 401; the kill switch file gets 503; a signed `pull_request` payload on `/v1/notify` delivers a message to the agent whose branch it names, and an unsigned one is rejected. With Cloudflare (example's tunnel, tomorrow): `curl https://hub.<domain>/v1/health` without the Access headers is 403 from Cloudflare and with them is the daemon's JSON; `claude --cloud "call session_whoami and reply with the JSON"` on example produces a `parent_message` row in the local daemon. Codex cloud and Antigravity Remote Agents each get one summon test gated on their environment id.

### WP6: Addressing, by-name send, tool surface, docs (after WP3, WP4, WP5)

Owns: `src/hub.ts`, `src/uplink.ts`, `src/nesting.ts`, `src/registry.ts` (session row updates on state change; `channel_type` per provider), `src/agent-run.ts` (report the steer mode that will be used before sending), `src/config.ts` (`remote_callers`, descriptor loading), `README.md`, `docs/reference.md`, `AGENTS.md`, `test/hub-tools.test.mjs`.

Builds: `agent_send` accepts an address (1.4) and a `notify` set; `agent_notify` subscribes; the uplink gains `send`; `agent_events` and `agent_wake` describe the daemon's channels instead of the bus (G6); the hub registers its own session with the caller's provider session id, pid and socket when the environment exposes them (G7); `agent_status` reports descriptors (WP1) and liveness evidence (WP2); `reference.md` and `README.md` rewritten for the new behaviour, with the pairs of section 3 as worked examples.

Acceptance: a hub-spawned Codex agent sends to a hub-spawned Claude agent by name and the reply arrives at the Codex agent without the orchestrator relaying; the interactive session that dispatched both receives one `turn_end` notification per turn on its socket; `agent_send` to an unknown name lists the nearest names; the README tests in `test/bundled-adapters.test.mjs` still pass.

### What needs example, collected

- Cloudflare: an account with a zone, `cloudflared` installed and logged in, the named tunnel, DNS record, Access application, service token (steps in `docs/cloudflare-setup.md`). Tomorrow.
- Claude: `claude auth login` on both accounts for cloud sessions; one cloud environment per account with `hub.<domain>` in allowed domains and the three secrets (`AGENT_HUB_CF_ID`, `AGENT_HUB_CF_SECRET`, `AGENT_HUB_REMOTE_TOKEN`).
- Codex: a Codex Cloud environment id on the ChatGPT account; a GitHub webhook on the repos lanes work in (or one org webhook) with the shared secret.
- Antigravity: finish the install and sign in (today); one Remote Agents session to test headers and egress.
- Trust: `claude` must have trusted every workspace root the daemon will `--bg --resume` in; `codex` hooks must be trusted once per machine.
