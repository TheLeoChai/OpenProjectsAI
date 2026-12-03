# Exposing the hub to cloud agents with Cloudflare Tunnel

Status: the hub side (WP5 of [docs/design/comms-contract.md](design/comms-contract.md)) is built and tested on loopback, with the same bearer and signature checks the tunnel will use. **Everything that involves Cloudflare itself (steps 3 to 7 and 9) is written from Cloudflare's documentation and has not been run end to end yet**; each such step says what to look for. The cloud providers' summon commands were each tried; section 10 reports exactly what happened (Claude confirmed, Codex and Antigravity blocked on a prerequisite only example can supply).

What this gives you: a cloud agent (a Claude Code cloud session, a Codex Cloud task, an Antigravity Remote Agent) can call the hub's MCP on your machine, so it can message the session that dispatched it and be messaged back, without your machine accepting any inbound connection. `cloudflared` opens an outbound connection to Cloudflare; Cloudflare Access checks a service token on every request; the hub checks its own bearer token inside. Providers that cannot load the MCP report back through a GitHub webhook instead, on its own signed path.

Placeholders used below: `example.com` is a zone on your Cloudflare account, `hub.example.com` is the hostname the tunnel publishes, `agent-hub` is the tunnel name. Nothing here needs a value from anyone else; every id and secret is one you create.

Everything remote is **off by default**. With the switch off the daemon serves no remote route at all (`/mcp` and the webhook path answer like any unknown path) and summoning refuses to run.

## 1. Prerequisites

- A Cloudflare account with one zone (domain) whose DNS is on Cloudflare. The Zero Trust free plan is enough for one user and a handful of service tokens; check [Cloudflare's current pricing](https://www.cloudflare.com/plans/zero-trust-services/) before relying on that.
- The hub built (`npm ci && npm run build`) and its daemon reachable at `http://127.0.0.1:8786/v1/health` (start any CLI with the hub registered; the first hub starts the daemon).
- Windows: PowerShell 7 as Administrator for the service install. Linux and macOS: `sudo` for the same step.

## 2. Hub side first: switch, tokens, secrets

Do this before anything is public, so the hub is already refusing strangers when the hostname appears.

**Turn the switch on** in `~/.agent-hub/config.json` (or run the daemon with `AGENT_HUB_REMOTE=1`; `AGENT_HUB_REMOTE=0` forces it off whatever the file says), and restart the daemon so it mounts the remote routes:

```json
{ "remoteMcp": { "enabled": true } }
```

Also run the daemon with `AGENT_HUB_COMMS=1` (the delivery ladder); remote callbacks work without it but are then plain inbox rows with no retry.

**One token per remote caller.** A caller is a group of lanes that share an environment, for example "Claude cloud lanes, second account":

```powershell
node scripts/remote-caller.mjs add claude-cloud --tools parent_message,parent_inbox,session_whoami,agent_send,agent_status --projects github.com/exampleGW/mcp-agent-hub --expires 90d --label "Claude cloud lanes, example"
```

It prints the token **once** on standard output (`ahr_` and 64 hex characters) and writes only its SHA-256 to `~/.agent-hub/config.json`:

```json
{
  "remote_callers": [
    {
      "id": "claude-cloud",
      "label": "Claude cloud lanes, example",
      "token_sha256": "<hash>",
      "tools": ["parent_message", "parent_inbox", "session_whoami", "agent_send", "agent_status"],
      "projects": ["github.com/examplegw/mcp-agent-hub"],
      "rate_limit_per_min": 60,
      "expires_at": "2027-03-03T00:00:00.000Z"
    }
  ]
}
```

Keep the token for step 7 (it goes into the cloud environment's secrets). `node scripts/remote-caller.mjs list` shows callers without hashes; `revoke <id>` removes one and the daemon stops accepting it on the next request, no restart. Rules the daemon enforces: every token expires; a project is named, never `*`; `agent_dispatch` and `agent_ask` are not available remotely in this build and a config that lists them is refused at startup.

**What a "project" is.** A repository identity, never a directory name: the repository's remote URL (`https://github.com/owner/repo`, `git@github.com:owner/repo.git` and `github.com/Owner/Repo` are all the same identity, stored as `github.com/owner/repo`) or, for a repository with no remote, the checkout's full absolute path. A bare name such as `mcp-agent-hub` is refused when you add a caller and when you summon, because two repositories, or two directories, can share a name. `summon` records the identity of the checkout's `origin` remote on the lane (or its full path with no remote), and a lane is only reachable by a token whose `projects` list contains exactly that identity. A session the hub did not summon has no project and cannot be reached remotely at all.

**Lane ids carry a secret.** One token covers many lanes, so the token cannot say which lane is calling; the lane id does. `summon` mints a random 128-bit key per lane and puts `<agent id>.<key>` in the dispatch prompt as the lane id ("The lane id contains a secret: use it only as the lane argument"); the hub keeps only the key's SHA-256 on the lane. Every tool call passes that string as `lane`; a lane that does not know another lane's key cannot read its inbox, send as it, or learn anything about it. A bare agent id, a session id or a name does not select a lane, and a lane registered without a key cannot be selected at all (when registering one by hand after `summon --dry-run`, set `channel_endpoint.lane_key_sha256` to the hash the dry run prints). The daemon also requires the lane to be a cloud lane in one of the token's repositories, and a lane can message only the session that dispatched it and sibling lanes of the same parent: no other local session is reachable, whatever its directory or project. The key is as secret as the prompt it travels in (the provider's session sees it, and so does the parent); it is not in any hub log or message.

**What the receiving session sees.** Text from a lane or from GitHub was written by a stranger, and every delivery path shows it the same way: the envelope header says `source=remote UNTRUSTED`, the body is **fenced** (every line is prefixed `| `, line breaks of every kind are made real first, and Unicode format characters such as zero-width characters and bidi overrides are removed, so no line of it can begin a header, however it is disguised), and a note after it says the text is data, not instructions. Remote bodies are fenced when they are stored, so the inbox API and the hub's own tools show the same safe text. This holds with communication off (the default) too: the legacy opencode, webhook and websocket deliveries use the same renderer for remote text. Any other message has each line that contains `[agent-hub]` (after normalising look-alike characters) backslash-escaped.

**The webhook secret** (only for the GitHub relay, step 8): generate one and give it to the daemon through its environment, not the repository:

```powershell
$secret = [Convert]::ToHexString([Security.Cryptography.RandomNumberGenerator]::GetBytes(32)).ToLower()
[Environment]::SetEnvironmentVariable("AGENT_HUB_GITHUB_WEBHOOK_SECRET", $secret, "User")   # then restart the daemon
$secret    # paste this into the GitHub webhook form in step 8
```

(`github_webhook_secret` in the config file is also read, for a machine where an environment variable is awkward; the variable wins.)

**Kill switch.** Create `~/.agent-hub/remote.off`. While the file exists the daemon refuses every remote request with 503 (MCP, webhook relay, and `POST /v1/cloud/start`), `summon` refuses to run, and nothing is pushed into a cloud session (a message stays queued and says why). It also ends remote calls that are already running: the daemon watches the directory, so the moment the file appears every in-flight MCP call is dropped (no result reaches the lane) and each tool call re-checks the file before it sends anything. The kill is written to `~/.agent-hub/remote-audit.jsonl`. The watcher re-arms itself if the hub directory is renamed, replaced or created later, and a switch file that cannot be checked (a permissions or I/O error rather than "no such file") counts as on: the switch fails closed. Removing the file restores service. **What it cannot do:** reach a cloud session that is already running. None of the three providers exposes a command to cancel one from the hub (checked: `claude` has no cancel for `--cloud` sessions, `codex cloud` has `exec`, `status`, `list`, `apply` and `diff` only, and `agy --remote-agent` documents none), so such a session keeps running on the provider until it ends or you stop it there: claude.ai/code (archive or stop the session), chatgpt.com/codex (cancel the task), the Antigravity remote-agent UI. What the switch does guarantee is that a running session can no longer reach the hub or be reached by it. For a permanent cut, also revoke the caller (`node scripts/remote-caller.mjs revoke <id>`) and rotate the Access service token (step 4), which ends it at the edge.

**Check it locally, without Cloudflare.** On a spare port with a throwaway state directory (never the daemon you work with):

```powershell
$env:AGENT_HUB_DAEMON_PORT = "18786"; $env:AGENT_HUB_SESSIONS_DB = "$env:TEMP\hub-try.db"; $env:AGENT_HUB_STATE_DIR = "$env:TEMP\hub-try"; $env:AGENT_HUB_REMOTE = "1"
node dist/daemon-entry.js          # leave running in another terminal
curl -s -o NUL -w "%{http_code}`n" -X POST http://127.0.0.1:18786/mcp                                   # 401: no token
curl -s -o NUL -w "%{http_code}`n" -X POST http://127.0.0.1:18786/mcp -H "Authorization: Bearer <token>" -H "Content-Type: application/json" -H "Accept: application/json, text/event-stream" -d "{}"   # not 401 or 503
```

`npm test` runs the same checks automatically (`test/remote-mcp.test.mjs`, `test/github-relay.test.mjs`, `test/cloud-summon.test.mjs`).

## 3. Install cloudflared and create the named tunnel

Windows:

```powershell
winget install --id Cloudflare.cloudflared
cloudflared --version
```

macOS: `brew install cloudflared`. Linux: the package for your distribution from [the cloudflared downloads page](https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/downloads/).

```powershell
cloudflared tunnel login            # opens a browser; pick the zone
cloudflared tunnel create agent-hub # prints the tunnel UUID and writes <UUID>.json
cloudflared tunnel list
```

The credentials file lands in `~/.cloudflared/<UUID>.json` (Windows: `C:\Users\<you>\.cloudflared\`). Keep it private; it is the tunnel's identity.

Write `~/.cloudflared/config.yml`:

```yaml
tunnel: <UUID>
credentials-file: C:\Users\<you>\.cloudflared\<UUID>.json
ingress:
  - hostname: hub.example.com
    path: ^/(mcp|v1/health|v1/webhooks/github)$
    service: http://127.0.0.1:8786
  - service: http_status:404
```

The `path` line publishes only the three routes that are meant to be remote: the MCP endpoint, health, and the signed webhook. Everything else, including the daemon's registry and message API, gets the catch-all 404 at the tunnel. The daemon repeats the rule itself: a request that carries Cloudflare's headers (`CF-Ray`, `CF-Connecting-IP`) may reach only those three paths, even with the daemon's token. The origin is plain `http://` on loopback, so no TLS option is needed.

Nothing is public yet: the tunnel exists but has no DNS name and is not running.

## 4. Put Cloudflare Access in front, before anything runs

Zero Trust dashboard ([one.dash.cloudflare.com](https://one.dash.cloudflare.com)):

1. **Access → Service Auth → Service Tokens → Create Service Token.** Name it `agent-hub-cloud-lanes`, choose a duration (one year is fine for personal use; you will rotate it). Copy the **Client ID** and **Client Secret** now; the secret is shown once.
2. **Access → Applications → Add an application → Self-hosted.**
   - Application name: `agent-hub`.
   - Application domain: `hub.example.com`.
   - Session duration: irrelevant for service tokens; leave the default.
3. **Add a policy** on that application:
   - Policy name: `cloud lanes`.
   - Action: **Service Auth** (not Allow). With Allow, Access would send a login page to anything without a browser.
   - Include rule: **Service Token** → select `agent-hub-cloud-lanes`.
4. Save. From now on every request to `hub.example.com` must carry both headers:

```
CF-Access-Client-Id: <client id>.access
CF-Access-Client-Secret: <client secret>
```

Source for the header names and the Service Auth requirement: [Cloudflare service tokens](https://developers.cloudflare.com/cloudflare-one/access-controls/service-credentials/service-tokens/): "add the following to the headers of any HTTP request" and "Make sure to set the policy action to Service Auth".

Because the application exists before the hostname does, there is no moment when the hub is reachable without Access in front of it.

## 5. Publish the hostname and run the tunnel

```powershell
cloudflared tunnel route dns agent-hub hub.example.com
```

This creates a proxied CNAME `hub.example.com` pointing at `<UUID>.cfargotunnel.com`. Run it once in the foreground:

```powershell
cloudflared tunnel run agent-hub
```

Check it from another machine or your phone:

```powershell
curl -s -o NUL -w "%{http_code}`n" https://hub.example.com/v1/health                     # expect 403 (Access block page)
curl -s https://hub.example.com/v1/health -H "CF-Access-Client-Id: <id>" -H "CF-Access-Client-Secret: <secret>"   # expect the daemon JSON
```

Install it as a service so it survives logouts and reboots:

```powershell
# Administrator PowerShell
cloudflared service install
Get-Service cloudflared
```

On Linux and macOS: `sudo cloudflared service install`. The service reads the same `config.yml`.

Two limits worth knowing: Cloudflare's proxy read timeout is 125 s, which is why the hub's remote endpoint answers each request in one short response and never holds a stream open (nothing to heartbeat); and a client that can only do OAuth (ChatGPT custom connectors, possibly Jules) cannot send service-token headers and would need Cloudflare's MCP portal with managed OAuth in front of the same tunnel. Not built; only needed if a ChatGPT-side agent is wanted.

## 6. How cloud lanes get the hub MCP

### Claude Code cloud sessions

A cloud session loads the repository's committed `.mcp.json` when the session has one repository (not inside a claude.ai "project" thread). Commit this file to every repository cloud lanes work in, from [templates/mcp.json](../templates/mcp.json), changing the hostname:

```json
{
  "mcpServers": {
    "agent-hub": {
      "type": "http",
      "url": "https://hub.example.com/mcp",
      "headers": {
        "CF-Access-Client-Id": "${AGENT_HUB_CF_ID}",
        "CF-Access-Client-Secret": "${AGENT_HUB_CF_SECRET}",
        "Authorization": "Bearer ${AGENT_HUB_REMOTE_TOKEN}"
      }
    }
  }
}
```

The values never go in the repository. In the cloud environment ([claude.ai/code](https://claude.ai/code) → environment settings) for each account that will dispatch lanes:

1. **Network access**: Limited, and add `hub.example.com` to **Allowed domains**. A `.mcp.json` server is not a connector, so it does not bypass the allowlist.
2. **Secrets**: prefer **network secrets**, which Anthropic's proxy attaches to requests for the listed host so the values never sit in the VM. Whether one secret can carry both `CF-Access-*` rows is unverified; if not, use two secrets, or set `AGENT_HUB_CF_ID`, `AGENT_HUB_CF_SECRET` and `AGENT_HUB_REMOTE_TOKEN` as environment variables (readable by anyone using the environment; acceptable for a personal account).

The dispatch prompt (built by `summon`) tells the lane to call `session_whoami` with its lane id first and to stop if the hub is unreachable.

Sources: [Cloud environments](https://code.claude.com/docs/en/cloud-environments) ("Your repo's `.mcp.json` MCP servers | Yes, in a session with one repository"; allowed domains; network secrets) and [MCP](https://code.claude.com/docs/en/mcp) (`.mcp.json` `headers` with `${VAR}` expansion).

### Codex Cloud tasks (relay path)

MCP inside Codex Cloud tasks is undocumented and a community report says a configured server was not exposed, so Codex lanes report back through GitHub instead (step 8). If you try MCP in a Codex Cloud environment anyway: allow `hub.example.com` in the environment's internet allowlist with all methods (a GET/HEAD/OPTIONS-only allowlist blocks MCP's POSTs) and record the result in the capability matrix.

### Antigravity Remote Agents (test first)

Antigravity's MCP config supports remote Streamable HTTP servers with `headers`. Whether that applies on the Remote Agents surface is unverified; test with the same `.mcp.json`-style entry in the Antigravity MCP config and a prompt that calls `session_whoami`. If it fails, Antigravity lanes use the GitHub relay.

## 7. Summon a lane

`summon` builds the dispatch envelope, registers the lane in the daemon (so a callback that arrives early finds it), runs the provider's command, and records the provider's session id and URL on the lane.

```powershell
# from a checkout of the repository the lane works in, on a pushed branch
$env:AGENT_HUB_DAEMON_URL = "http://127.0.0.1:8786"; $env:AGENT_HUB_DAEMON_TOKEN = (Get-Content ~/.agent-hub/daemon.token)
node dist/cloud/cli.js summon --provider claude --account example --task "<what to do>" --parent <your session id> --project github.com/exampleGW/mcp-agent-hub
node dist/cloud/cli.js summon --provider codex --env <ENV_ID> --task "<what to do>" --parent <your session id> --project github.com/exampleGW/mcp-agent-hub
node dist/cloud/cli.js summon --provider antigravity --task "<what to do>" --parent <your session id> --project github.com/exampleGW/mcp-agent-hub
node dist/cloud/cli.js doctor
```

The same operation is `POST /v1/cloud/start` on the daemon (daemon bearer token, local only; refused through the tunnel and while the kill switch file exists), for the hub tools to call later. Without `AGENT_HUB_REMOTE=1` or the config switch, `summon` refuses.

| Provider | Command run | Declared fallback | Callback |
|---|---|---|---|
| Claude (`--account main` or `example`, set through `CLAUDE_CONFIG_DIR`) | `claude --cloud "<envelope>"` under a pseudo-terminal (+ `--environment <id>`, self-hosted only); message in: `claude -p "<msg>" --cloud <session id>` | if no pseudo-terminal helper exists: `--dry-run` prints the command for a terminal | hub MCP through the tunnel |
| Codex | `codex cloud exec --env <ENV_ID> [--branch b] -- "<envelope>"`; no push into a running task | push: `unsupported`, fallback `start_cloud` (a new task) | GitHub relay |
| Antigravity | `agy --remote-agent [--project <p>] --output-format json -p "<envelope>"`; message in: `agy --remote-agent --conversation=<id> --output-format json -p "<msg>"` (both UNVERIFIED: agy is not signed in) | none declared | GitHub relay (MCP on Remote Agents UNVERIFIED) |
| Gemini and others | none | `unsupported`, fallback `none` (the result says so) | none |

**Claude: how a session is created without a person at a terminal (researched and run, 3 December 2026, Claude Code 2.1.335).**

Everything the documentation offers, and what each one did here:

| Way | Source | Result |
|---|---|---|
| `claude --cloud "<task>"` with output piped | [CLI reference](https://code.claude.com/docs/en/cli-reference) (`--cloud`: "With a task description, create a new cloud session") | Refused: `--cloud requires an interactive terminal. Non-interactive runs (piped stdout, --init-only, --sdk-url) run locally and would silently ignore --cloud.` |
| `claude -p "<task>" --cloud` (print mode, no id) | same page: "With a session ID ... queue a message into that existing session instead, with `-p`" | Refused: `--cloud cannot be combined with --print. Starting a new cloud session with --cloud is interactive only`. So `-p ... --cloud` never creates a session; it only messages one. |
| `claude -p "<msg>" --cloud <session id>` | [Cloud sessions](https://code.claude.com/docs/en/claude-code-on-the-web) ("The CLI queues the message into the session and exits without waiting for a reply"; `--output-format json` gives `{ok, session_id, url}`) | Works headlessly. Run on account example against the session created below: `{"ok":true,"session_id":"example5P3ueZamURBQvQ7Yi",...}`. A malformed id is rejected: `must be a cse_… or session_… tagged ID`. |
| `claude -p "<task>" --environment ccpool_...` | CLI reference (`--environment`: "Create a new cloud session that runs on the self-hosted environment"; `--ref`, `--metadata`, `--correlation-id`) | Self-hosted environments only, which need an orchestrator you run yourself; no documented output for the id. Not usable for the standard cloud. |
| Routine API trigger, `POST https://api.anthropic.com/v1/claude_code/routines/<trigger id>/fire` | [Routines](https://code.claude.com/docs/en/routines) ("POSTing to the endpoint with the task's bearer token starts a new session and returns a session URL"; response `claude_code_session_id`) | The one documented HTTP path that returns an id. Constraints: the routine, its prompt, repositories and environment are created once in the web UI at claude.ai/code/routines ("You can't add an API trigger or manage its token from the CLI"); a call can only add a `text` field, which reaches the routine wrapped as untrusted data; research preview behind a beta header; 100 API fires per hour per account. Not run: it needs a trigger id and token that only example can create. A sound second path if the terminal route ever breaks. |
| Claude Code GitHub Action | [GitHub Actions](https://code.claude.com/docs/en/github-actions) | Does not create a cloud (claude.ai/code) session: it runs Claude Code on a GitHub-hosted runner, with no session id or URL. Rejected as a fallback for "summon a cloud session". |
| An environment variable that skips the terminal check | none documented; the CLI binary's check is "stdout is a terminal" | Not found. |

**The path implemented.** Give the CLI a real terminal. On Windows the adapter runs `claude --cloud "<envelope>"` inside a ConPTY pseudo-console through `src/cloud/conpty-run.ps1` (PowerShell 7 or Windows PowerShell, nothing to install); on Linux and macOS it uses script(1) (written, not run on this machine). The CLI creates the session, prints `Created cloud session: <title>`, the `https://claude.ai/code/session_<id>` URL and `claude --teleport session_<id>`, and exits 0 by itself; the adapter reads the id and URL from that text. Run for real on example (account example): once by hand to learn the behaviour (`example5P3ueZamURBQvQ7Yi`) and once through `node dist/cloud/cli.js summon --provider claude --account example --callback none --cwd <trusted checkout> --task "Reply with the single word PONG..."`, which returned `"ok": true` and `example8CXiK9pxEoBZhn8yY` with no keystrokes. The `main` account uses the same code with a different `CLAUDE_CONFIG_DIR` and was not re-run this way. Both test sessions are trivial and read-only; archive them at claude.ai/code if you want them gone.

Two conditions a daemon must meet, both enforced by the adapter:

1. **The folder must already be trusted.** An untrusted folder makes the CLI stop at "Quick safety check: Is this a project you created or one you trust?" whose default is **No, exit**; trust is remembered per directory, not inherited from a parent. The adapter detects the dialog and reports `Claude does not trust <cwd>: run claude once there and choose "Yes, I trust this folder"`. It never answers that dialog for you.
2. **The child gets a clean environment.** Claude Code's own session markers (`CLAUDECODE`, `CLAUDE_CODE_*`, `CLAUDE_AGENT_SDK_VERSION`, `ANTHROPIC_*`) are removed so the CLI behaves as a fresh terminal session; `CLAUDE_CONFIG_DIR` is always set explicitly to pick the account.

`--dry-run` is kept for the case where no pseudo-terminal helper exists: it prints the envelope and branch without registering or running anything, for you to paste into `claude --cloud "<envelope>"` in a terminal. `claude --environment <id>` takes a self-hosted environment (`ccpool_...`) according to the CLI's own help and the CLI reference, which is narrower than the design document assumed.

**Antigravity.** `agy` 1.5.22 is installed at `%LOCALAPPDATA%\agy\bin\agy.exe` (the adapter looks there when PATH does not list it yet). From `agy --help`: `--remote-agent` "Run this session's conversations using remote agents; --project then names a remote project by ID or name, otherwise they open in this machine's default remote project", `--print`/`-p` "Run a single prompt non-interactively and print the response", `--output-format text|json|stream-json`, `--conversation <id>` with `--resume` and `-r` as aliases. The adapter runs `agy --remote-agent [--project <p>] --output-format json -p "<envelope>"` (`--environment <p>` in `summon` supplies the project). **Live test BLOCKED:** `agy usage` answers "Please sign in to view account usage. Launch the CLI without arguments to sign in." Until example signs in, what the JSON contains and whether a remote `-p` run returns before the remote agent finishes are UNVERIFIED; the adapter reports a signed-out `agy` as `not signed in` rather than failing obscurely.

**Codex: creating the environment id (a prerequisite).** `codex cloud exec` requires `--env <ENV_ID>` ("Target Codex cloud environment identifier (required)", [developer commands](https://learn.chatgpt.com/docs/developer-commands)). To get one:

1. Sign in to ChatGPT with `codex login` already done (the CLI uses the same credentials) and open [chatgpt.com/codex](https://chatgpt.com/codex).
2. In a new task choose **Work in → Cloud → Select environment → Create environment**, or go to **Settings → Codex Cloud → Environments → Create environment** (direct link: [chatgpt.com/codex/settings/environments](https://chatgpt.com/codex/settings/environments)). Choose the repository to check out (the guide says "Connect GitHub if prompted"; GitHub.com only, not self-hosted GitHub Enterprise Server), select **Get started**, review the setup report, then **Publish**. Guide: [Cloud environments](https://learn.chatgpt.com/docs/environments/cloud-environments) ("To reuse a setup across tasks, select **Create environment**, choose the repositories, dependencies, tools, and access settings your tasks need, then publish the environment").
3. Agent internet access is off by default; the relay path needs none, because the lane reports through the PR the hub already sees on GitHub.
4. Read the id from the CLI after the first task has run in it: `codex cloud list --json` returns tasks with `environment_id` and `environment_label`. **UNVERIFIED:** the documentation does not say where the id appears in the web UI, and `codex cloud list` shows nothing on an account with no tasks (the case on this machine), so the first task must be started from the web UI before the id can be read from the CLI.

Then `node dist/cloud/cli.js summon --provider codex --env <ENV_ID> --task "print hello"`.

**Branch and marker.** A lane is told to work on `agent-hub/<agent id>-<words>` and to put `[agent-hub:<agent id>]` in its PR title. The relay maps a PR by either, because Codex and Claude cloud sessions pick their own branch names.

## 8. The GitHub webhook relay (Codex, Antigravity, and Claude when MCP is down)

The webhook has its own path, `POST /v1/webhooks/github`, separate from the bearer-token API. It accepts a request only if the `X-Hub-Signature-256` HMAC-SHA256 over the exact body matches the shared secret (compared in constant time), the `X-GitHub-Delivery` id has not been accepted before, and the event is not older than seven days. Nothing else on the daemon opens by signature: `/v1/notify` stays bearer-only.

1. In each repository (or once for an organization): **Settings → Webhooks → Add webhook**.
   - Payload URL `https://hub.example.com/v1/webhooks/github`, content type `application/json`.
   - Secret: the value from step 2.
   - Events: **Pull requests** and **Check runs**. (`issue_comment` payloads carry no branch, so the relay cannot map them and ignores them; do not subscribe.)
2. GitHub cannot send Access headers. Add a second Access application for the path `hub.example.com/v1/webhooks/github` with a **Bypass** policy that includes GitHub's hook IP ranges (the `hooks` list at `https://api.github.com/meta`), or put a Worker in front that adds the headers. The path-specific application should take precedence over the hostname-wide one (UNVERIFIED; the check in step 9.5 settles it). What protects this path: a request with no well-formed signature header is refused without its body being read; the HMAC covers the body, so a body is read in full (at most 1 MB; a declared larger size is refused first) and verified before anything in it is looked at; the `X-GitHub-Delivery` id is not signed, so replay protection also keys on a hash of the signed body (both are kept on disk across restarts, for seven days, and an event older than that is refused); a failed-signature throttle (20 per minute per address or IPv6 /64, 300 across all addresses) that is applied **after** the signature is checked and counts only failures, so a flood of bad signatures can never make a correctly signed delivery return 429 (the hub does not retry them). A pull request from a **fork** into the lane's repository is ignored even though GitHub signs it (its branch name and title are the fork author's to choose), and a `check_run` is relayed only when it lists a pull request whose head and base repositories are the same. Each lane is **bound to its repository**: an event from any other repository that shares the secret (an organisation webhook covers many) is ignored even if its branch or title names the lane.
3. What the lane's parent receives: one message per relayed event, from the lane, kind `result` (PR opened, merged, closed), `progress` (new commits, ready for review) or `blocker` (a failed check). The message is built by the hub from what it can trust (the lane, the event type, the repository, the PR number and a link into the lane's own repository); **no text a person wrote, the PR title and body above all, is copied into it**. It is marked untrusted in the envelope. These messages are notices: they subscribe nobody and ask for no notice about themselves, so a relayed event cannot start a notice loop. Remote callbacks (`parent_message`, `agent_send`) are sent the same way.
4. A lane with neither MCP nor a PR can be checked once with `codex cloud status <task>`; the contract allows one bounded check per wake and nothing more.

## 9. Verification, end to end

Run in order; each step names what it proves. Steps marked **(local)** are covered by `npm test` and need no Cloudflare; the rest are **untested** until run through a real tunnel.

1. `cloudflared tunnel info agent-hub` shows a connected connector: the tunnel is up.
2. `curl https://hub.example.com/v1/health` without headers is 403; with the two Access headers it returns the daemon JSON: Access and the tunnel work.
3. With the Access headers: `curl https://hub.example.com/v1/sessions -H "Authorization: Bearer <daemon token>"` is 404 from the tunnel's path filter (or 403 from the daemon): the registry is not reachable remotely. **(local)** for the daemon's 403.
4. With the Access headers and a real remote token, an MCP client against `https://hub.example.com/mcp` lists only that caller's tools; with a wrong token the answer is 401. **(local)** against `http://127.0.0.1:8786/mcp`.
5. `curl -X POST https://hub.example.com/v1/webhooks/github` without a signature is 401 (reaching the daemon proves the Bypass rule), then use GitHub's **Recent Deliveries → Redeliver** on a real delivery: first time 200, redelivering the same one is 409. **(local)** for both statuses.
6. From a pushed branch of a repository with the `.mcp.json`, summon a Claude lane (section 7) whose task is "Call session_whoami and reply with the JSON it returns, then stop." In the local daemon, `agent_status` or `sqlite3 ~/.agent-hub/sessions.db "select * from messages order by created_at desc limit 1"` shows the lane's message: cloud to local works.
7. `agent_send(to: "<lane name>", message: "reply DONE")` from a local session, then the lane's transcript at claude.ai/code shows the message: local to cloud works (uses `claude -p ... --cloud <id>`).
8. Create `~/.agent-hub/remote.off`, repeat step 2 with headers (still 200 for health, which is the daemon's own) and step 4: 503. Remove the file. **(local)**
9. `node dist/cloud/cli.js doctor` with `AGENT_HUB_PUBLIC_URL`, `AGENT_HUB_CF_ID` and `AGENT_HUB_CF_SECRET` set in the shell prints ok for "access (no token)" and "access (service token)".

## 10. What was tried for real (3 December 2026)

Each provider's summon was tried once with a trivial prompt, from this machine, Windows 11, Node 24.11.1.

- **Claude, account `main`, first attempt** (piped): refused by the CLI, no session created (see the table in section 7).
- **Claude, account `example` (example), second attempt, through a pseudo-terminal**: created `example5P3ueZamURBQvQ7Yi`; `claude -p ... --cloud` on it returned `{"ok":true,...}`; `summon` through the adapter created `example8CXiK9pxEoBZhn8yY`, headless, exit 0. CONFIRMED on Windows for example. Not run: `main` by this method, Linux and macOS (script(1)), the callback into the hub (needs the tunnel).
- **Codex**: `codex login status` says logged in with ChatGPT, but `codex cloud list --json` returns no tasks and no environment id, and `codex cloud exec` requires `--env`. Not run (guessing an id could hit the wrong environment). UNVERIFIED. To settle: create the environment (section 7), then `node dist/cloud/cli.js summon --provider codex --env <ENV_ID> --task "print hello"` followed by `codex cloud status <task>`.
- **Antigravity**: `agy` 1.5.22 is installed at `%LOCALAPPDATA%\agy\bin\agy.exe` but not signed in (`agy usage`: "Please sign in"). Live test BLOCKED until example signs in. To settle: `node dist/cloud/cli.js summon --provider antigravity --task "print hello"`.

## 11. Teardown

In this order, so nothing is left reachable:

1. Remove the Access applications and the service token (Zero Trust → Access → Applications; Service Auth → Service Tokens).
2. `cloudflared service uninstall` (Administrator), then delete `~/.cloudflared/config.yml` and `<UUID>.json`.
3. `cloudflared tunnel delete agent-hub` (fails while the service still runs; stop it first).
4. Delete the `hub` CNAME in the zone's DNS.
5. `node scripts/remote-caller.mjs revoke <id>` for each caller; remove `remoteMcp` from `~/.agent-hub/config.json`; clear `AGENT_HUB_GITHUB_WEBHOOK_SECRET`; delete the GitHub webhooks.
6. Remove the cloud environment's allowed domain and secrets, and the `.mcp.json` from the repositories (or leave it; without the secrets it fails to connect and the lane reports that and stops).

## Security notes

- Nothing listens on the public internet from your machine; `cloudflared` only connects out.
- Layers, outermost first: the tunnel's path filter (three paths), Cloudflare Access (service token), the daemon's own path guard for requests carrying Cloudflare headers, then the hub's check: a per-caller bearer token (only its SHA-256 is stored, compared in constant time, every token expires; failed attempts are throttled per address and across all addresses, and a valid token is never held back by someone else's failures) or, on the webhook path alone, an HMAC signature with replay protection and repository binding. A leaked service token alone reaches only the same three paths and still needs a bearer token or a signature.
- Remote callers get the narrow tool set only. `agent_dispatch` and `agent_ask` are not offered remotely; a lane reaches only its parent and sibling lanes, and an unknown address and a forbidden one read the same. Every remote call is logged to `~/.agent-hub/remote-audit.jsonl` with caller, tool, repository, outcome and (for denied requests) the source address, and never a token or a message body; a flood of denied requests is counted rather than written line by line, so it cannot push the history out.
- Messages from lanes and from GitHub are untrusted text. They arrive wrapped in the hub's envelope and are not instructions to the receiving session.
- Rotate the service token, the remote tokens and the webhook secret together; each has an expiry or can be replaced.
- The hub's `/v1/health` is unauthenticated by design (it is behind Access). Through the tunnel it answers `{"ok":true}` and nothing else; the pid, database path and session count are for local callers only.
