# Host handoff: moving a session to the cloud before the host goes off

Status: design only, 3 December 2026, against main at 4377b27. Nothing here is built.

Copied on 6 December 2026 from PR #41 in exampleGW/mcp-agent-hub (branch `design/host-handoff`, commit 1582c3c), where its open questions in section 10 wait for example. Some vendor facts have moved since it was written: the hub now reads agy remote conversations and sends follow ups to them (PRs #51 to #53), and Codex Cloud follow ups are declined because `codex cloud` has no command for them (PR #54).

example's requirement, verbatim:

> "idea is if someone wants to turn the host machine off, then they can do a slash command to migrate to cloud session (i.e. if I was on claude for manager I can do slash command in claude and manager would now be a claude cloud session, where the context and transcript and such will be migrated there. This should also work for GPT and Gemini (pending future work we only support claude right now becuase that is how I work). I will personally keep my laptop always on but will need to occasinoally do restarts and windows update so we need to plan for that and for other people who dont want to keep their laptop on when using our repo"

The short answer, explained below:

1. example's case (restarts and Windows updates) does not need the cloud. A `restart` command drains the agents, writes a snapshot to disk, registers a one-shot logon task, restarts, and brings the manager and the interrupted workers back after login. The hub already survives a kill; this makes a planned restart clean.
2. A user who switches the laptop off gets a cloud manager plus a small always-on relay (a Cloudflare Worker with a Durable Object). The relay holds the message queue, the handoff bundle and a narrow copy of the hub's MCP while the host is off.
3. No vendor carries a local CLI transcript into a cloud session. The hub builds its own bundle (memory tiers, directives, agent list, pending messages, a redacted transcript tail, pushed WIP branches) and starts the cloud session with a prompt that tells it to load the bundle first.
4. Coming home uses Claude's own `--teleport`, which does bring the cloud conversation into the terminal.

## 1. What the vendors support today

Every claim has its source. Quotes were read on 3 December 2026. Local CLI facts are from Claude Code 2.1.336 `claude --help` on this machine, and from the hub's own runs recorded in `src/cloud/`.

### 1.1 Claude Code

| Question | Answer | Source |
|---|---|---|
| Can a terminal session be pushed to the cloud with its conversation? | No. A cloud session starts from a prompt and the repository. | https://code.claude.com/docs/en/claude-code-on-the-web: "From the CLI, session handoff is one-way: you can pull cloud sessions into your terminal with `--teleport`, but you can't push an existing terminal session to the cloud." |
| Any path that carries the conversation? | Only the Desktop app, and only as a summary, by a person clicking a button. | https://code.claude.com/docs/en/desktop: "Select **Continue in cloud** to start a cloud session with your conversation carried over as a summary." |
| `--cloud` (formerly `--remote`) | Creates a cloud session from a description, or attaches to one by id. Interactive only; the hub already runs it under a pseudo terminal (`src/cloud/claude-cloud.ts`, run for real on 3 Dec 2026). | `claude --help`: "Create a cloud session with the given description, or attach to an existing one by session ID or claude.ai/code URL". https://code.claude.com/docs/en/cli-reference on `--remote`: "Deprecated alias for `--cloud`, including the existing-session form." |
| What the cloud session clones | The GitHub remote at the current branch, so local commits must be pushed first. | claude-code-on-the-web: "The cloud VM clones your current directory's GitHub remote at your current branch, not your local checkout, so push first if you have local commits." |
| The `&` prompt prefix | Mentioned only in an old changelog entry. Whether it still exists is UNVERIFIED; the interactive-mode page would settle it. The design does not use it. | CHANGELOG 2.0.45: "Send background tasks to Claude Code on the web by starting a message with `&`" |
| `--teleport`, `/teleport`, `/tp` | Brings the cloud conversation and its branch into the terminal. The local copy is independent from then on. | claude-code-on-the-web: "When you teleport a session, Claude verifies you're in the correct repository and loads the conversation into your terminal." and "The terminal gets its own copy of the session: new work there stays local and doesn't appear in the cloud session." |
| Teleport requirements | Clean git state, same repository (not a fork), branch pushed, same claude.ai account, subscription login. A compacted session brings only its summary. | Same page, requirements table: "Clean git state", "You must run `--teleport` from a checkout of the same repository, not a fork.", "You must be authenticated to the same claude.ai account used in the cloud session.", "Teleport requires claude.ai subscription authentication." |
| `--bg`, `claude agents`, Remote Control | All run on the local machine, so none survives a shutdown. | https://code.claude.com/docs/en/agent-view: "Shutting down or restarting your machine stops running background sessions." https://code.claude.com/docs/en/remote-control: "your computer has to stay on and the `claude` process has to keep running." |
| What a cloud session starts from | An environment: network level, environment variables, setup script. | https://code.claude.com/docs/en/cloud-environments: "the saved configuration that controls network access, environment variables, and setup scripts." |
| Network | None, Limited (default, includes `api.anthropic.com`), or Full; extra domains can be listed. | cloud-environments: "A new environment starts at **Limited** with **Allow package managers** checked"; the default list includes "`api.anthropic.com`". |
| Repo config in the cloud | The repo's `CLAUDE.md`, `.claude/settings.json` hooks, `.mcp.json` servers and `.claude/skills/` load in a single-repository session. The user's `~/.claude/CLAUDE.md` and user-scope MCP servers do not. | cloud-environments table: "Your repo's `.mcp.json` MCP servers \| Yes, in a session with one repository"; "Your user `~/.claude/CLAUDE.md` \| No". |
| Pushing | Any branch may be pushed; branch deletion is refused. | cloud-environments: "the proxy rejects branch deletions and pushes of anything other than a branch ... It doesn't limit which branches a push can update." |
| Idle lifetime | The VM pauses after a few minutes idle and can be reclaimed; reopening provisions a fresh VM with the conversation. The exact time is not documented (UNVERIFIED). | cloud-environments: "after a few minutes without activity, a session's VM pauses with its files saved, and a paused VM can later be reclaimed." |
| Messaging a running cloud session | `claude -p "<msg>" --cloud <id>` queues a message (confirmed by the hub on 18 Nov and 3 Dec 2026). A person can also steer from web or mobile. No public REST endpoint for this was found (UNVERIFIED). | claude-code-on-the-web: the CLI "queues the message into the session and exits without waiting for a reply". |
| Creating a session from a script without a terminal | Routines: POST to a routine's fire endpoint with its bearer token starts a new session. Research preview, claude.ai users only. | https://code.claude.com/docs/en/routines: "POSTing to the endpoint with the task's bearer token starts a new session and returns a session URL." |
| CI login | `claude setup-token` makes a subscription OAuth token for CI. Whether `--cloud` accepts it is UNVERIFIED. | https://code.claude.com/docs/en/github-actions: "Generate one by running `claude setup-token` locally." |
| Plans | Pro, Max, Ultra, Team, and Enterprise with eligible seats; GitHub needed for cloning. | claude-code-on-the-web: "Cloud sessions are available on Pro, Max, Ultra, and Team plans, and for Enterprise users with premium seats or Chat + Claude Code seats." |

### 1.2 Codex cloud (for the provider interface later)

OpenAI's Codex pages now redirect from developers.openai.com to learn.chatgpt.com.

| Question | Answer | Source |
|---|---|---|
| Local chat to cloud with context | No. Handoff exists only between Local and Worktree in the Desktop app. | https://learn.chatgpt.com/codex/glossary: "Moving a chat and its work between Local and Worktree." |
| Back to local | The diff, with `codex apply`. No documented way to resume a cloud transcript locally. | https://learn.chatgpt.com/docs/developer-commands.md?surface=cli: "Apply the most recent diff from a Codex cloud chat to your local repository." |
| Start point | The environment's prepared filesystem, setup script, environment variables, network secrets, allowlist or full internet. | https://learn.chatgpt.com/docs/environments/cloud-environments: "starts from the environment's prepared filesystem" |
| Branch flag | The current CLI reference lists QUERY, `--env` and `--attempts`, and no `--branch`. `src/cloud/codex-cloud.ts` passes `--branch`; that needs checking against `codex cloud exec --help` (a finding; this PR leaves the code as it is). | https://learn.chatgpt.com/docs/cli/reference.md |
| MCP and hooks | Listed for Desktop app, CLI and IDE only; Cloud is absent from the list. So no hub MCP from a Codex cloud task (UNVERIFIED as an explicit statement). | glossary |
| Lifetime and follow-ups | VM state kept up to seven days; follow-ups from web, app or mobile; CLI follow-ups UNVERIFIED. | cloud-environments: "a task's saved VM state is recoverable for up to seven days after you last start a turn or resume the task" |

### 1.3 Antigravity remote agents

All from https://antigravity.google/docs/remote-agents.md.

| Question | Answer | Quote |
|---|---|---|
| Local to remote with context | No; a remote conversation starts from a prompt and a remote project. | "A remote agent works in its own remote environment, not in the directory where you start the CLI" |
| Back to local | Not documented (UNVERIFIED). | "Remote agent conversations are stored with your remote projects rather than on your machine." |
| MCP | Local MCP servers are not available. Remote MCP over HTTP on the remote surface is UNVERIFIED. | lists "MCP servers, plugins, and agent skills installed on your machine" as unavailable |
| Survives the host | Yes. | "it keeps working on a task even if your machine goes to sleep or loses its connection." |
| Follow-ups | From the CLI, app or web; `--print` is unavailable, so only the pseudo terminal path the hub already uses. | "you can continue the conversation later from the CLI, the Antigravity App, or the web" |
| Plans | Not on free, AI Plus, Workspace or Google Cloud accounts. | "It isn't available on the free plan, on Google AI Plus, or for business accounts (Google Workspace or Google Cloud)." |

### 1.4 What this means

The transcript has to travel as the hub's own bundle on every provider. That matches the stance in `~/.agent-hub/audit/transcripts-research.md`: a fresh session seeded from the tiers is the portable default, and native formats are an optimization. Coming home is native only on Claude (`--teleport`); Codex brings back a diff, and Antigravity brings back nothing documented, so for both the way home is the same bundle in reverse.

## 2. The commands

Two slash commands, shipped as Claude Code skills in `skills/` and installed by `sync-cli-configs`, each a thin wrapper over a hub MCP tool so any CLI with the hub can run them. The same operations are on the command line for scripts and for the restart path.

| Slash command | Hub tool | CLI | Does |
|---|---|---|---|
| `/hub-cloud [--workers park\|finish\|migrate] [--account main\|example]` | `handoff_out` | `node dist/handoff/cli.js out` | Moves this session to a cloud session of the same provider. |
| `/hub-home [<handoff id>]` | `handoff_in` | `node dist/handoff/cli.js in` | Brings the cloud session back to this machine. |
| `/hub-restart [--in 10m] [--now]` | `handoff_restart` | `node dist/handoff/cli.js restart` | Planned restart: drain, snapshot, auto resume at logon (section 5). |

`/hub-cloud` is the last turn of the local session. When it returns it prints the cloud URL and the line "this session is now read-only; close it", and the hub has already moved the session's name (say `manager`) to the cloud session, so messages to `manager` go there.

### 2.1 Provider interface

`src/cloud/types.ts` already has `CloudProvider` with `start_cloud` and `cloud_deliver`. Handoff adds one interface next to it, so Codex and Antigravity slot in without touching the flow.

```ts
interface HandoffProvider {
  key: string;                                   // "claude", later "codex", "antigravity"
  // Read the local session's recent turns as plain user and assistant text.
  exportTail(sessionId: string, maxTokens: number): Promise<TailTurn[]>;
  // Start the cloud session from the bundle reference (wraps CloudProvider.start_cloud).
  startFromBundle: CloudOp<{ bundleRef: BundleRef; spec: StartCloudSpec }, CloudStarted>;
  // Bring the cloud session home.
  comeHome: CloudOp<{ cloudSessionId: string; cwd: string }, { localSessionId: string | null; how: "native" | "seeded" }>;
}
```

| Provider | `exportTail` | `startFromBundle` | `comeHome` |
|---|---|---|---|
| Claude (both accounts) | JSONL walk by `parentUuid` (transcripts-research section 1) | `claude --cloud` under ConPTY, existing code | `claude --teleport <id>` (native); fallback seeded local session |
| Codex | rollout `response_item`s | `codex cloud exec --env <id>` with the bundle id in the prompt | `codex apply` for the diff, then a seeded local session from the bundle the task wrote back |
| Antigravity | `steps` table, read only | `agy --remote-agent -i` under a pseudo terminal | Seeded local session; the diff comes back as a pushed branch if the remote agent pushes (UNVERIFIED) |

Only Claude is built first. The other two rows are declared `supported: false` with a reason until someone needs them, which is how `CloudOp` already handles gaps.

## 3. What is migrated, and where it lives

### 3.1 The bundle

One JSON document, built by the hub from allowlisted fields only, with a manifest of sha256 per part.

| Part | Content | Source |
|---|---|---|
| Identity | session name, provider, account, the handoff id, the host it left, time | session row |
| High and mid memory | the two tier rows for this agent | `agent_memory` (long-memory design section 4); until that table exists, the memory worker writes both from the tail at handoff time |
| Standing directives | example's opinion document (core tier), the user-level `CLAUDE.md`, and the session's auto-memory files (`<config>/projects/<slug>/memory/*.md`). These do not reach a cloud session any other way, because user-level config is not carried over (section 1.1). | `opinions` rows, files |
| Open agents | every agent the session manages: name, provider, account, state, run id, worktree path and branch, last turn summary, and what was done to it at handoff (finished, parked, migrated) | registry, `agents.json`, daemon sessions |
| Pending messages | every message to or from this session or its agents that is `queued`, leased, `pending_confirmation` or parked, with its `msg_id` | daemon `messages` |
| Transcript tail | the newest user and assistant text turns up to a cap (default 40k tokens), plus a one-page summary of everything older written by the memory worker | `exportTail` |
| Git state | for each repo the session or its agents touched: repo URL, the `handoff/<id>/<name>` branch it was pushed to, the base commit, and whether anything was left unpushed | git |

Tool calls and tool results are dropped from the tail. They are where file contents, command output and accidental secrets live, and the cloud session can re-read any file from the pushed branch.

### 3.2 Git state

Before the bundle is written, the hub commits work in progress in every worktree it knows about to a branch `handoff/<handoff id>/<agent name>`, from the current HEAD, with the message `agent-hub handoff <id>: WIP`, and pushes it. It never commits to the branch the worktree is on, never pushes to `main` or the default branch, and never force pushes. A repo with no remote, or a push that fails, is listed in the bundle as "left on the host" and the slash command says so before going ahead; the user can stop there. Files matched by the repo's `.gitignore` stay out, so `.env` files that are ignored are never pushed. A tracked file that looks like a secret (section 7) stops the handoff for that repo.

### 3.3 Where the bundle lives

The cloud session needs a place it can read and the host does not need to be on for. Two places fit, and the choice is open question 1.

1. The relay (recommended, and required anyway for users who switch off). The hub uploads the bundle to the relay, which stores it in the Durable Object's storage (Cloudflare: "Since this storage lives together with the object, it is strongly consistent yet fast to access.", https://developers.cloudflare.com/durable-objects/). The cloud session reads it through the relay's MCP tool `handoff_read(id)`, authenticated as section 7 describes. Nothing lands in git history.
2. A private home repository. The bundle is committed as `.agent-hub/handoff/<id>.json` on the branch `handoff/<id>` and read from the clone. Simple, needs no relay, but the redacted tail stays in git history until the branch is deleted, and the cloud proxy forbids branch deletion, so the host deletes it after coming home.

### 3.4 Which repository the cloud manager runs in

A cloud session needs one GitHub repository, and example's manager runs in `example`, which is not a repository. The manager therefore gets a small private home repository (working name `example`) holding:

- `CLAUDE.md` telling the session it is a handed-off manager: first call `handoff_read`, then confirm `session_whoami`, then answer the person;
- `.mcp.json` naming the relay's MCP URL with headers from environment variables, as `templates/mcp.json` does for lanes today;
- `.claude/settings.json` hooks that post turn ends to the relay (cloud sessions run repo hooks in a single-repository session);
- a setup script that installs nothing beyond what the hooks need.

The cloud environment for each account lists the relay hostname in its allowed domains and carries the relay tokens as network secrets. Project work happens in project repositories through cloud workers, never in the home repository.

## 4. Who runs the hub while the host is off

Today everything that routes, wakes and remembers is on the host: the daemon on 127.0.0.1:8786, its SQLite database, the provider CLIs it calls to resume or push, and the Cloudflare Tunnel, which answers Error 1033 (HTTP 530) when `cloudflared` is not running (https://developers.cloudflare.com/support/troubleshooting/http-status-codes/cloudflare-1xxx-errors/error-1033/: "Cloudflare is currently unable to resolve it", with the Down status "because the `cloudflared` process has stopped."). So a cloud manager whose `.mcp.json` points at the tunnel loses the hub the moment the host shuts down.

### 4.1 The three options

| | (a) Planned restart | (b) Cloud manager plus always-on relay | (c) Hub on an always-on host |
|---|---|---|---|
| What runs while the host is off | Nothing. Work pauses. | The cloud manager (when a person talks to it), cloud workers, and the relay. | Everything, on the other host. |
| Who holds messages | Nobody needs to: senders are local and also paused; the daemon's queue is on disk and delivered at start. | The relay's Durable Object queue. | The other host's daemon. |
| Who wakes agents | The resume task at logon. | Nobody can wake a paused Claude cloud session without a CLI (`claude -p --cloud` is the only push, section 1.1). The person talking to the manager is the waker; cloud workers report into the relay queue and the manager reads it on its next turn. Routines can start a new cloud worker from the relay (UNVERIFIED that a Worker may call the fire endpoint; it is plain HTTPS with a bearer token). | The other host, as today. |
| Local workers | Finish or park, resume after boot. | Park, or migrate as cloud workers. | Run on the other host. |
| New infrastructure | A scheduled task. | One Worker, one Durable Object, the home repo, two cloud environments. | A machine or VM that stays on, with every provider CLI signed in there. |
| Cost | None. | Workers Free covers it ("a daily request limit of 100,000 requests", https://developers.cloudflare.com/workers/platform/limits/); Durable Objects on the free plan UNVERIFIED. | A machine, and a second place holding every provider login. |
| Downtime it covers | Minutes. | Hours to days. | All. |

### 4.2 Recommendation per user type

- example, who keeps the laptop on and restarts for updates: (a). A restart is minutes long, the hub already resumes after a kill, and moving the manager to the cloud for ten minutes and back costs more context than it saves. `/hub-cloud` stays available to him for a long trip.
- A user who switches the laptop off at night or for days: (b). The relay is the smallest always-on piece that makes the cloud manager useful: it holds messages, the bundle and a narrow MCP, and it needs no provider login.
- A team, or anyone who wants local workers running while their laptop is off: (c). It is a documented deployment and needs no new code. The hub already runs anywhere Node 22 runs; the work is signing each CLI in on that host.

### 4.3 The relay, kept small

The relay is a Cloudflare Worker with one Durable Object per user. It does five things and nothing else:

1. Serves a remote MCP with the remote tool set of comms-contract 4.1 plus `handoff_read`, `memory_read`, `memory_update`: `session_whoami`, `parent_message`, `parent_inbox`, `agent_send`, `agent_status` (own run). It runs no agents.
2. Stores messages addressed to sessions that are in the cloud or whose host is off, with the same `msg_id`, order and ack rules as the daemon (at least once, dedupe on `msg_id`).
3. Stores handoff bundles, each with a single-use read token and a 7-day expiry.
4. Forwards to the host's tunnel when the host is up, and queues when the tunnel answers 530. The host daemon, on start, pulls everything queued for its sessions and becomes the router again; the relay then forwards only.
5. Optionally fires a Routine to start a cloud worker the cloud manager asked for (behind a per-user switch, off by default).

The daemon stays the source of truth whenever it is up. The relay never resumes a CLI and never holds a provider credential.

## 5. Local workers when the host goes off

Each agent the hub runs is handled by its state at the moment of `/hub-cloud` or `/hub-restart`. The default is `--workers finish`.

| State | finish (default) | park | migrate |
|---|---|---|---|
| running a turn | Let the turn end, up to a deadline (default 10 minutes), then interrupt. | Interrupt now. | Interrupt now, then as for idle. |
| idle or waiting for input | Leave it. It is a saved provider session and is resumed when messaged (design rule: "Agents are meant to be off until something wakes them"). | same | Start a cloud worker of the same provider from the agent's tiers and its pushed branch, give it the agent's name, mark the local one retired. |
| stopped | nothing | nothing | as idle |

Every agent's worktree is pushed to `handoff/<id>/<name>` first (section 3.2), so nothing is lost if the host does not come back. A Claude `--bg` session is stopped by a restart (section 1.1), so the hub stops it cleanly and records it as parked instead of leaving it to be killed. An interrupted turn is recorded in the bundle and in `agents.json` as "interrupted at handoff", and on resume the agent gets one message: "Your turn was interrupted by a host restart at <time>. Continue from where you stopped."

Migrating workers costs a new provider session per worker and loses provider-side state, so it is opt-in per handoff, or per agent with `--migrate <name>`.

## 6. The Windows restart and update path

### 6.1 `/hub-restart`

1. Announce. The hub posts "host restarting at <time>" to every session it manages and refuses new dispatches.
2. Drain. Workers are handled as `--workers finish` (section 5). `--now` uses park.
3. Snapshot. The bundle of section 3, for the manager and every interactive session registered with the daemon, written to `~/.agent-hub/handoff/<id>/` on the host only. Nothing is uploaded and nothing goes to the cloud.
4. Register a one-shot task. `AgentHub-Resume-<id>`, trigger at logon for this user only (Microsoft: `-AtLogOn` "Indicates that a trigger starts a task when a user logs on." and `-User` "Specifies the identifier of the user for a trigger that starts a task when a user logs on.", https://learn.microsoft.com/en-us/powershell/module/scheduledtasks/new-scheduledtasktrigger). It runs `node dist/handoff/cli.js resume <id>`, and deletes itself after it runs.
5. Restart, if asked. With `--restart`, the hub runs `shutdown /r /t 60`, and says that `shutdown /a` cancels it (Microsoft: "Aborts a pending system shutdown.", https://learn.microsoft.com/en-us/windows-server/administration/windows-commands/shutdown). A `/t` above zero implies `/f`, which closes open apps, so the hub only does this after step 3 reports success. Without `--restart` it prints "ready to restart" and the person clicks Restart or Update and restart.

### 6.2 Resume at logon

`resume <id>` starts the daemon (the first hub start would anyway), waits for it to answer `/v1/health`, then:

- reopens the manager in a new Windows Terminal tab on the same account and folder with `claude --resume <manager session id>`, so example is back in the same conversation; the snapshot is not needed for that because the transcript is on disk, and it is kept as the fallback if resume fails;
- resumes the workers recorded as interrupted with the message in section 5, through the daemon's ladder, which already guards against a second session;
- leaves parked idle workers stopped until something messages them;
- delivers any messages still queued, which the daemon already does at start;
- writes a one-line report to the manager: what resumed, what failed, and why.

### 6.3 Restarts the hub does not plan

Windows Update restarts on its own outside active hours, and Microsoft documents no warning for that restart (https://learn.microsoft.com/en-us/windows/deployment/update/waas-restart: "After Windows installs an update, it attempts to automatically restart outside of active hours unless blocked by your configurations."). Only a deadline restart gets a warning: "the user receives a restart notification 15 minutes ahead of a forced restart that can't be rescheduled or delayed." So the hub cannot rely on catching an update restart. Two things cover it:

- The existing recovery: the registry and daemon database are on disk, agents read as `resumable`, queued messages are delivered at start. An unplanned restart loses the turns that were running, as it does today.
- A standing logon task, `AgentHub-Recover`, installed once by `sync-cli-configs --recover-task`. At logon it checks whether the last shutdown was unplanned (no `/hub-restart` snapshot newer than the last daemon heartbeat) and, if so, runs the same resume as 6.2 from the registry alone, telling the manager which turns were lost.

example can also use "Schedule the restart" in Windows Update ("Users can schedule their own restart throughout the grace period.", same page) at a time he picks, and run `/hub-restart` before it.

## 7. Security

### 7.1 Nothing secret in the bundle

- The bundle is built from the allowlisted parts of section 3.1. It never reads `~/.agent-hub/config.json`, token files, the daemon token, provider credential stores, environment variables, `.env` files, or any `.claude.json`.
- Tool calls and tool results are dropped from the tail (section 3.1).
- Every text field goes through `src/redact.ts` (secret-named values and high-entropy tokens become `[redacted]`), and the hub then scans the finished bundle again for known token shapes (GitHub, Anthropic, OpenAI, Cloudflare, AWS, JWT). Any hit stops the handoff and names the field; it does not silently mask and go on.
- Auto-memory and directive files are included as written. They should not hold secrets, and the same scan applies to them.
- A bundle is readable once, by the session it was made for, with a token that expires after 7 days or on first read; it is deleted after the session comes home.

### 7.2 What the cloud session may do

- Through the relay: the remote tool set of section 4.3. It can message sessions in its own run and read its own bundle. It cannot start local agents, because there is no host to start them on, and the relay holds no provider login.
- Starting cloud workers: only through a Routine fire, off by default, with a per-day cap.
- Git: it may push `handoff/*` and work branches. The cloud proxy does not limit which branch a push updates (section 1.1), so `main` on each repository is protected by GitHub branch protection, which the setup checks.
- Secrets in the cloud environment are network secrets for the relay hostname, which the proxy attaches outside the VM, so the session cannot read them. Environment variables are readable by anyone who uses the environment (cloud-environments: "Anyone who uses the environment can read its environment variables"), so they hold nothing that matters.
- The kill switch: a relay flag, settable from the host or the Cloudflare dashboard, that refuses every remote call, like `~/.agent-hub/remote.off` does for the daemon.

## 8. Coming home

`/hub-home`, run either in the cloud session (it writes its tiers and a tail back to the relay and pushes its branches, then says "ready to come home") or on the host (it asks the cloud session to do that with `claude -p --cloud <id>` and waits for the ready message).

On the host, for Claude:

1. The daemon pulls the relay queue and becomes the router.
2. In the home checkout, with a clean tree, the hub opens a new terminal tab with `claude --teleport <cloud session id>` on the same account. Teleport brings the conversation (its summary, if it compacted) and the branch.
3. The new local session registers through its SessionStart hook, and the hub moves the name `manager` to it.
4. Parked and migrated workers: migrated cloud workers that are still running stay in the cloud and report through the relay; parked local ones wake when messaged.
5. If teleport fails (account mismatch, dirty tree, compaction lost too much), the hub starts a fresh local session seeded from the returned bundle, which is the same path as Codex and Antigravity.

The old local transcript from before the handoff stays on disk; the hub links the three sessions (local before, cloud, local after) under one agent id, so the nightly review sees one history.

## 9. Acceptance tests

Each test names what example looks at.

1. Restart, planned. With a manager and two workers (one mid-turn, one idle), run `/hub-restart --restart`. After login: the manager tab is back in the same conversation; the mid-turn worker got the "interrupted" message and continued; the idle worker is still stopped and resumes when messaged; a message sent to it during the shutdown is delivered once.
2. Restart, unplanned. Kill power (or `shutdown /r /t 0 /f`) with a worker mid-turn. After login `AgentHub-Recover` reports which turn was lost and resumes the rest.
3. Snapshot stays local. During test 1, the relay and GitHub receive nothing (relay request log empty, no new branches except `handoff/*` WIP pushes when there was WIP).
4. Out to cloud. `/hub-cloud` from the manager. The cloud session's first reply states the current goal, the open agents and the last decision from the local conversation, without being told. `agent_send(to: "manager")` from another session lands in the cloud session.
5. Host off. Shut the host down. From a phone, ask the cloud manager for the agent list and the pending messages; it answers from the relay. A cloud worker's report arrives in the relay queue and the manager sees it on the next turn.
6. Secret guard. Plant a fake GitHub token in a turn and in a tracked file. `/hub-cloud` refuses, names the turn and the file, and uploads nothing.
7. Home. Boot the host and run `/hub-home`. The local session has the cloud conversation (teleport), the name `manager` resolves to it, the relay queue is empty, and messages flow through the daemon again.
8. Fallback home. Run test 7 with a dirty tree. The hub reports why teleport cannot run and offers the seeded session, which answers test 4's question correctly.
9. No duplicates. Through tests 1 to 8, no agent ever has two live sessions (daemon claim log) and no message is acted on twice (`msg_id` dedupe).
10. Provider gap. `/hub-cloud` from a Codex session reports "not supported yet for codex" and changes nothing.

## 10. Open questions for example

Only choices with no external answer.

1. Where the bundle lives: in the relay (recommended), or committed to a branch of a private home repository (no relay needed, but the redacted tail sits in git history until the branch is deleted).
2. The manager's home repository: create a private `example` (recommended), or use an existing repository.
3. Build order: ship `/hub-restart` (option a) first for you, and build the relay and `/hub-cloud` after (recommended); or build both together.
4. Whether `/hub-restart --restart` may restart the machine itself after a successful snapshot, or should always stop at "ready to restart" and leave the click to you.
5. Whether the cloud manager may start cloud workers through a Routine while the host is off (off by default), and if yes, the daily cap.

## 11. UNVERIFIED claims, with what settles each

| Claim | Settles it |
|---|---|
| The `&` prompt prefix still sends a task to the cloud | https://code.claude.com/docs/en/interactive-mode, or trying it once |
| Exact idle time before a Claude cloud VM pauses or is reclaimed | cloud-environments "Time limits"; observing one session |
| A public API to message a running Claude cloud session | Agent SDK docs; Anthropic support |
| `claude --cloud` working with a `setup-token` OAuth token on a headless runner | One run in a GitHub Actions job |
| A Cloudflare Worker may call the Routines fire endpoint | One fire from a Worker |
| Durable Objects available on the Workers Free plan | Cloudflare Durable Objects pricing page |
| Codex `cloud exec --branch` exists in 0.165.0 | `codex cloud exec --help` |
| Codex cloud tasks cannot load MCP | Codex cloud environment settings or OpenAI support |
| Codex CLI can send follow-ups to a cloud task | `codex cloud --help` |
| Antigravity remote agents can push a branch, or load a remote MCP over HTTP | One remote agent session |
| Windows Update settings labels "Notify me when a restart is required" and "Schedule the restart" | Microsoft Support "Manage updates in Windows" |
