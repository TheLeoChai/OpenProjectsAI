# Exposing the hub to cloud agents with Cloudflare Tunnel

This guide lets a cloud agent (a Claude Code cloud session, a Codex Cloud task, or an Antigravity Remote Agent) call the hub on your machine. It can then message the session that dispatched it, and be messaged back, while your machine accepts no inbound connection. The program `cloudflared` opens an outbound connection to Cloudflare, Cloudflare Access checks a service token on every request, and the hub checks its own bearer token inside. A provider that cannot load the hub's MCP reports back through a GitHub webhook instead, on its own signed path.

**Status.** The hub side (work package WP5 of [the communication contract](design/comms-contract.md)) is built and tested on loopback, using the same bearer and signature checks the tunnel will use. The Cloudflare steps (3 to 7 and 9) are written from Cloudflare's documentation and have not been run end to end, so nobody has yet proven that this guide works through a real tunnel from start to finish. Where a step depends on something Cloudflare's documentation does not state, the step says UNVERIFIED and names the page that would settle it. If you follow the guide and something differs, please fix the guide.

Everything remote is **off by default**. While the switch is off, the daemon serves no remote route at all (`/mcp` and the webhook path answer as unknown paths) and the summon command refuses to run.

## How to read the commands

* Every `node scripts/...` and `node dist/...` command is run from the **repository root** (the folder that holds `package.json`) after `npm ci` and `npm run build`. If you are in another folder, `cd` there first.
* Commands are written for PowerShell on Windows. Where Linux or macOS differs, the guide says so.
* `~` means your home folder, which is `%USERPROFILE%` on Windows. The hub keeps its files in `~/.agent-hub`.
* Placeholders you replace with your own values: `example.com` is a domain (a zone) on your Cloudflare account, `hub.example.com` is the hostname the tunnel will publish, `agent-hub` is the tunnel name, `owner/repo` is a GitHub repository, `<you>` is your operating system user name, and `<UUID>` is the tunnel id Cloudflare prints.
* Nothing here needs a value from anyone else. Every id and secret is one you create yourself.

## 1. Prerequisites

* A Cloudflare account with one domain whose DNS is on Cloudflare. The Zero Trust free plan is enough for one user and a handful of service tokens, but check [Cloudflare's current pricing](https://www.cloudflare.com/plans/zero-trust-services/) before relying on that.
* Node 22 or newer, and a clone of this repository built with `npm ci` and `npm run build`.
* A running hub daemon. The daemon is one background Node process that every CLI with the hub registered shares. The first hub to find no daemon on port 8786 starts it. You can check with `curl http://127.0.0.1:8786/v1/health`, which prints a small JSON object when it is up.
* On Windows, PowerShell 7 started as Administrator for the service install in step 5. On Linux and macOS, `sudo` for the same step.

## 2. The hub side first: switch, tokens and secrets

Do this before anything is public, so the hub is already refusing strangers when the hostname appears.

### How the daemon is started, restarted, and given settings

Several settings below say "restart the daemon", so here is what that means. The daemon is started automatically, detached from any terminal, by the first hub process that cannot reach one. It inherits the environment of the CLI that started that hub. An environment variable you set later, in a terminal or in Windows settings, only reaches processes that start afterwards, so a daemon that is already running never sees it until it is restarted.

To restart it, stop the running process and let a new one start with the right environment.

```powershell
# Find and stop the daemon (Windows)
Get-CimInstance Win32_Process -Filter "Name='node.exe'" | Where-Object { $_.CommandLine -match 'daemon-entry' } | ForEach-Object { Stop-Process -Id $_.ProcessId }
```

On Linux and macOS, `pkill -f daemon-entry` does the same. Then start it again in one of two ways. The first is to open a **new** terminal, which now has the new environment, and start any CLI that uses the hub, which starts a fresh daemon. The second is to run it yourself, in the foreground of a terminal, so that you see its log:

```powershell
node dist/daemon-entry.js
```

If a CLI or an editor launches your hubs, it passes on the environment it was started with, so quit and reopen that application after changing an environment variable. Opening a new terminal inside it is not enough.

**Making a setting persist on Windows.** `$env:NAME = "value"` lasts only for that PowerShell window. To keep a variable for every future process of your account, set it at user level, then open a new terminal (and restart the application that launches your CLIs):

```powershell
[Environment]::SetEnvironmentVariable("AGENT_HUB_COMMS", "1", "User")
```

The same call, with another name and value, persists any other setting below. On Linux and macOS, add an `export NAME=value` line to your shell profile. Settings that live in `~/.agent-hub/config.json` need no environment at all, which makes the file the simplest place for the remote switch.

**Checking the result.** Ask the daemon with its own token, which is in `~/.agent-hub/daemon.token`:

```powershell
$t = (Get-Content ~/.agent-hub/daemon.token).Trim()
(Invoke-RestMethod http://127.0.0.1:8786/v1/health).comms                    # True once AGENT_HUB_COMMS=1 reached the daemon
curl.exe -s -o NUL -w "%{http_code}`n" -X POST http://127.0.0.1:8786/mcp -H "Authorization: Bearer $t"
```

The last command answers **404** while remote access is off, and **401** once it is on, because the remote endpoint then exists and rejects the daemon's own token (a remote caller needs its own).

### The switch

Turn remote access on in `~/.agent-hub/config.json`, then restart the daemon as described above:

```json
{ "remoteMcp": { "enabled": true } }
```

You can also set `AGENT_HUB_REMOTE=1` in the daemon's environment. `AGENT_HUB_REMOTE=0` forces it off whatever the file says. Also run the daemon with `AGENT_HUB_COMMS=1`, which turns on the delivery ladder. Remote callbacks work without it, but they are then plain inbox rows with no retry.

### One token per remote caller

A remote caller is a group of lanes (cloud sessions) that share a cloud environment, for example "Claude cloud lanes on my second account". Create one:

```powershell
node scripts/remote-caller.mjs add claude-cloud --tools parent_message,parent_inbox,session_whoami,agent_send,agent_status --projects github.com/owner/repo --expires 90d --label "Claude cloud lanes"
```

A cloud manager can also be granted `db_read` (the read-only mcp-db tools), `routine_start` and `routine_list`; see "What a cloud lane can call" in [reference.md](reference.md).

The command prints the token once on standard output (it starts with `ahr_`, followed by 64 hex characters) and stores only its SHA-256 in `~/.agent-hub/config.json`:

```json
{
  "remote_callers": [
    {
      "id": "claude-cloud",
      "label": "Claude cloud lanes",
      "token_sha256": "<hash>",
      "tools": ["parent_message", "parent_inbox", "session_whoami", "agent_send", "agent_status"],
      "projects": ["github.com/owner/repo"],
      "rate_limit_per_min": 60,
      "expires_at": "2027-03-03T00:00:00.000Z"
    }
  ]
}
```

Keep the printed token somewhere safe for now. You will paste it into the cloud environment's secrets in step 6 as `AGENT_HUB_REMOTE_TOKEN`. It cannot be shown again. `node scripts/remote-caller.mjs list` shows the callers without their hashes, and `revoke <id>` removes one, which the daemon notices on the next request with no restart. The daemon enforces a few rules. Every token expires. A project is always named, never `*`. The tools `agent_dispatch` and `agent_ask` are not available remotely in this build, and a config that lists them is refused at startup.

### What a project is

A project is a repository identity, never a directory name. It is either the repository's remote URL or, for a repository with no remote, the checkout's full absolute path. The forms `https://github.com/owner/repo`, `git@github.com:owner/repo.git` and `github.com/Owner/Repo` are all the same identity, stored as `github.com/owner/repo`. A bare name such as `repo` is refused when you add a caller and when you summon, because two repositories, or two directories, can share a name. The summon command records the identity of the checkout's `origin` remote on the lane, or its full path when there is no remote. A lane is reachable only by a token whose `projects` list contains exactly that identity. A session the hub did not summon has no project and cannot be reached remotely at all.

### Lane ids carry a secret

One token covers many lanes, so the token alone cannot say which lane is calling. The lane id does. The summon command makes a random 128 bit key for every lane and puts `<agent id>.<key>` in the dispatch prompt as the lane id, with the instruction that it is a secret to be used only as the lane argument. The hub keeps only the SHA-256 of the key. Every tool call passes that string as `lane`, so a lane that does not know another lane's key cannot read its inbox, send as it, or learn anything about it. A bare agent id, a session id or a name does not select a lane.

The daemon also requires the lane to be a cloud lane in one of the token's repositories, and a lane can message only the session that dispatched it and sibling lanes of the same parent. No other local session is reachable, whatever its directory or project. The key is as secret as the prompt it travels in: the provider's session sees it, and it appears in no hub log or message. The parent never receives it either. If a failed launch prints provider output that contains the prompt, the summon command replaces the key with `[redacted]` before showing it.

**Migration.** A lane registered before lane keys existed has no key on record and can no longer be selected over MCP. Summon it again, or register it again by hand with `channel_endpoint.lane_key_sha256` set. To register one by hand, run `summon --dry-run`, which prints the dispatch prompt and the matching `lane_key_sha256`, give the lane that prompt, and store that hash on the lane's row.

### What the receiving session sees

Text from a lane or from GitHub was written by a stranger, and every delivery path shows it the same way. The envelope header says `source=remote UNTRUSTED`. The body is fenced: every line is prefixed with `| `, line breaks of every kind are made real first, and Unicode format characters (zero width characters, bidirectional overrides and similar) are removed, so no line of it can begin a header however it is disguised. A note after it says the text is data and not instructions. Remote bodies are fenced when they are stored, so the inbox API and the hub's own tools show the same safe text. This holds with communication off too, because the older opencode, webhook and websocket deliveries use the same renderer for remote text.

One side effect is worth knowing. Removing every Unicode format character also removes the zero width joiner inside emoji sequences and the zero width non-joiner that some Persian and Indic words need, and because the text is fenced when it is stored, that loss is permanent for lane messages. Any other message keeps its text, and has each line that contains `[agent-hub]` (after look-alike characters are normalised) escaped with a backslash.

### The webhook secret

You need this only for the GitHub relay in step 8. Generate a secret and give it to the daemon through its environment, never through the repository:

```powershell
$secret = [Convert]::ToHexString([Security.Cryptography.RandomNumberGenerator]::GetBytes(32)).ToLower()
[Environment]::SetEnvironmentVariable("AGENT_HUB_GITHUB_WEBHOOK_SECRET", $secret, "User")
$secret
```

Restart the daemon as described above so it picks the variable up, and keep the value that the last line prints, because you paste it into the GitHub webhook form in step 8. The config file key `github_webhook_secret` is also read, for a machine where an environment variable is awkward, but the variable wins.

### The kill switch

Create the file `~/.agent-hub/remote.off`. While it exists, the daemon refuses every remote request with 503 (the MCP endpoint, the webhook relay, and `POST /v1/cloud/start`), the summon command refuses to run, and nothing is pushed into a cloud session, so a message waits in the queue and says why. It also ends remote calls that are already running. The daemon watches the directory, so the moment the file appears every in-flight MCP call is dropped and no result reaches the lane, and each tool call checks the file again before it sends anything. The kill is written to `~/.agent-hub/remote-audit.jsonl`.

The watcher arms itself again if the hub directory is renamed, replaced or created later. A switch file that cannot be checked, because of a permissions or input and output error rather than "no such file", counts as on, so the switch fails closed. Deleting the file restores service.

**What it cannot do** is reach a cloud session that is already running. None of the three providers offers a command to cancel one from the hub. The `claude` CLI has no cancel for `--cloud` sessions, `codex cloud` offers only `exec`, `status`, `list`, `apply` and `diff`, and `agy --remote-agent` documents none. Such a session keeps running on the provider until it ends or you stop it there: at claude.ai/code (archive or stop the session), at chatgpt.com/codex (cancel the task), or in the Antigravity remote agent interface. What the switch does guarantee is that a running session can no longer reach the hub, and the hub no longer pushes to it. For a permanent cut, also revoke the caller with `node scripts/remote-caller.mjs revoke <id>` and rotate the Access service token (step 4), which ends access at Cloudflare's edge.

### Check it locally without Cloudflare

Use a spare port and a throwaway state folder, never the daemon you work with:

```powershell
$env:AGENT_HUB_DAEMON_PORT = "18786"; $env:AGENT_HUB_SESSIONS_DB = "$env:TEMP\hub-try.db"; $env:AGENT_HUB_STATE_DIR = "$env:TEMP\hub-try"; $env:AGENT_HUB_REMOTE = "1"
node dist/daemon-entry.js          # leave this running and use a second terminal for the next lines
curl.exe -s -o NUL -w "%{http_code}`n" -X POST http://127.0.0.1:18786/mcp
curl.exe -s -o NUL -w "%{http_code}`n" -X POST http://127.0.0.1:18786/mcp -H "Authorization: Bearer <token>" -H "Content-Type: application/json" -H "Accept: application/json, text/event-stream" -d "{}"
```

The first call answers 401 because there is no token. The second, with a real remote token, must answer something other than 401 or 503. `npm test` runs the same checks automatically in `test/remote-mcp.test.mjs`, `test/github-relay.test.mjs` and the files that start with `pr34`.

## 3. Install cloudflared and create the named tunnel

On Windows:

```powershell
winget install --id Cloudflare.cloudflared
cloudflared --version
```

On macOS use `brew install cloudflared`. On Linux use the package for your distribution from [the cloudflared downloads page](https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/downloads/). Then:

```powershell
cloudflared tunnel login             # opens a browser; pick the domain
cloudflared tunnel create agent-hub  # prints the tunnel UUID and writes <UUID>.json
cloudflared tunnel list
```

The credentials file lands in `~/.cloudflared/<UUID>.json` (on Windows `C:\Users\<you>\.cloudflared\`), and `login` also leaves a `cert.pem` there. Keep both private. The credentials file is the tunnel's identity.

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

The `path` line publishes only the three routes meant to be remote: the MCP endpoint, health, and the signed webhook. Everything else, including the daemon's registry and message API, gets the catch all 404 at the tunnel. The daemon repeats the rule itself, so a request that carries Cloudflare's headers can reach only those three paths, even with the daemon's token. The origin is plain `http://` on loopback, so no TLS option is needed. Check the file with:

```powershell
cloudflared tunnel ingress validate
```

Nothing is public yet. The tunnel exists, but it has no DNS name and is not running.

## 4. Put Cloudflare Access in front, before anything runs

In the Zero Trust dashboard at [one.dash.cloudflare.com](https://one.dash.cloudflare.com):

1. Go to Access, then Service Auth, then Service Tokens, and choose Create Service Token. Name it `agent-hub-cloud-lanes` and pick a duration (one year is fine for personal use, and you will rotate it). Copy the **Client ID** and the **Client Secret** now, because the secret is shown only once. The Client ID already ends in `.access`, for example `88bf3b6d86161464f6509f7219099e57.access` (that is the shape Cloudflare's own documentation shows). Use it exactly as shown, with that ending.
2. Go to Access, then Applications, choose Add an application, and pick Self-hosted. Name it `agent-hub`, set the application domain to `hub.example.com`, and leave the session duration alone, because it does not matter for service tokens.
3. Add a policy to that application. Name it `cloud lanes`, set the action to **Service Auth** (not Allow), and include the rule Service Token with `agent-hub-cloud-lanes` selected. With Allow, Access would send a login page to anything that has no browser.
4. Save. From now on every request to `hub.example.com` must carry both headers. Paste the Client ID as shown, and do not add `.access` a second time:

```
CF-Access-Client-Id: <the Client ID exactly as shown>
CF-Access-Client-Secret: <the Client Secret>
```

Cloudflare's [service token page](https://developers.cloudflare.com/cloudflare-one/access-controls/service-credentials/service-tokens/) documents the header names and the requirement: "Make sure to set the policy action to Service Auth; otherwise, Access will prompt for an identity provider login."

Because the application exists before the hostname does, there is never a moment when the hub is reachable without Access in front of it.

## 5. Publish the hostname and run the tunnel

```powershell
cloudflared tunnel route dns agent-hub hub.example.com
```

This creates a proxied CNAME record named `hub.example.com` that points at `<UUID>.cfargotunnel.com`. Run the tunnel once in the foreground to see that it works:

```powershell
cloudflared tunnel run agent-hub
```

Check it from another machine or from your phone:

```powershell
curl.exe -s -o NUL -w "%{http_code}`n" https://hub.example.com/v1/health
curl.exe -s https://hub.example.com/v1/health -H "CF-Access-Client-Id: <Client ID>" -H "CF-Access-Client-Secret: <Client Secret>"
```

The first command, with no headers, must **not** print the daemon's JSON. Any other answer shows that Access is in the way. Cloudflare's documentation does not state one status for it. A 403 or a redirect to a login page are both plausible, and Cloudflare notes that Access answers 401 or 403 instead of redirecting when a request carries service token headers that fail. The second command must print `{"ok":true}`, which is all that health reveals through the tunnel.

### Run it as a service

So that the tunnel survives logouts and reboots, install it as a service from an Administrator PowerShell (on Linux and macOS use `sudo cloudflared service install`):

```powershell
cloudflared service install
Get-Service cloudflared
```

**Windows needs one more step.** The service does not run as you, so it does not read your `~/.cloudflared` folder. Cloudflare's [Windows service page](https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/do-more-with-tunnels/local-management/as-a-service/windows/) says that by default "Cloudflare Tunnel expects all of the configuration to exist in the `%USERPROFILE%\.cloudflared\config.yml` configuration file", and its procedure creates `C:\Windows\System32\config\systemprofile\.cloudflared` and copies the files there. Do the same:

```powershell
$dst = "C:\Windows\System32\config\systemprofile\.cloudflared"
New-Item -ItemType Directory -Force $dst | Out-Null
Copy-Item "$env:USERPROFILE\.cloudflared\config.yml", "$env:USERPROFILE\.cloudflared\<UUID>.json", "$env:USERPROFILE\.cloudflared\cert.pem" $dst
```

Then open the copy of `config.yml` in that folder and change `credentials-file:` to `C:\Windows\System32\config\systemprofile\.cloudflared\<UUID>.json`. The same page also describes pointing the service's `ImagePath` registry entry at a `--config=` path instead, if you prefer to keep the files where they are. Restart the service so it loads the configuration, as that page describes:

```powershell
sc stop cloudflared
sc start cloudflared
Get-Service cloudflared
cloudflared tunnel info agent-hub
```

`Get-Service` should show Running, and `tunnel info` should list a connected connector. I have taken the folder and the restart commands from Cloudflare's page and have **not run them end to end**, so treat the exact service account and folder as UNVERIFIED until that page's steps work for you. If the service stops at once, the usual cause is that it cannot find `config.yml` or the credentials file, so check the two paths first. On Linux and macOS the service reads its configuration from a different folder, which this guide has not checked: read the service page for your platform in Cloudflare's [tunnel documentation](https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/).

Two limits are worth knowing. Cloudflare's proxy read timeout is 125 seconds, which is why the hub's remote endpoint answers each request in one short response and never holds a stream open, so there is nothing to keep alive. And a client that can only do OAuth (ChatGPT custom connectors, possibly Jules) cannot send service token headers, and would need Cloudflare's MCP portal with managed OAuth in front of the same tunnel. That is not built, and it is needed only if you want a ChatGPT side agent.

## 6. How cloud lanes get the hub MCP

### Claude Code cloud sessions

A cloud session loads the repository's committed `.mcp.json` when the session has one repository (not inside a claude.ai "project" thread). Commit this file to every repository your cloud lanes work in. Start from [templates/mcp.json](../templates/mcp.json) and change the hostname:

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

The values never go in the repository. In the cloud environment settings at [claude.ai/code](https://claude.ai/code), for each account that will dispatch lanes:

1. Set network access to Limited, and add `hub.example.com` to the allowed domains. A `.mcp.json` server is not a connector, so it does not bypass the allowlist.
2. Add the three secrets: `AGENT_HUB_CF_ID` (the Client ID from step 4, with its `.access` ending), `AGENT_HUB_CF_SECRET` (the Client Secret from step 4), and `AGENT_HUB_REMOTE_TOKEN` (the token printed in step 2). The safe order is to set all three as plain environment variables first and confirm that a lane can call `session_whoami`. Environment variables are readable by anyone who can use that environment, which is acceptable for a personal account. You can then try the stricter network secrets feature, which attaches the values to requests for the listed host so they never sit in the machine. Whether one network secret can carry both `CF-Access-*` headers is UNVERIFIED, so if it does not work, use two secrets or go back to environment variables.

The dispatch prompt that `summon` builds tells the lane to call `session_whoami` with its lane id first, and to stop if the hub is unreachable.

Sources: [Cloud environments](https://code.claude.com/docs/en/cloud-environments) ("Your repo's `.mcp.json` MCP servers | Yes, in a session with one repository", plus allowed domains and network secrets) and [MCP](https://code.claude.com/docs/en/mcp) (`.mcp.json` `headers` with `${VAR}` expansion).

### Codex Cloud tasks (the relay path)

MCP inside Codex Cloud tasks is undocumented, and a community report says a configured server was not exposed, so Codex lanes report back through GitHub instead (step 8). With or without a tunnel, the daemon's cloud reply poller also reads each Codex lane's task with `codex cloud list --json` and `codex cloud status`, and tells the parent once when it finishes (see "Replies without a tunnel" in [reference.md](reference.md)); `doctor` shows it as "codex reply path". A Codex Cloud task takes no follow-ups, so a message to a running Codex lane is declined with a note to summon a new lane. If you try MCP in a Codex Cloud environment anyway, allow `hub.example.com` in the environment's internet allowlist with all methods (an allowlist limited to GET, HEAD and OPTIONS blocks MCP's POST requests), and record what happens.

### Antigravity Remote Agents (test first)

Antigravity's MCP configuration supports remote Streamable HTTP servers with `headers`. Whether that applies on the Remote Agents surface is UNVERIFIED. Test with the same kind of entry in the Antigravity MCP configuration and a prompt that calls `session_whoami`. If it fails, Antigravity lanes use the GitHub relay.

## 7. Summon a lane

The summon command builds the dispatch envelope, registers the lane in the daemon so that a callback arriving early finds it, runs the provider's command, and records the provider's session id and URL on the lane. Run it from the repository root, with the daemon's address and token in the environment, and with `--cwd` pointing at a checkout of the repository the lane will work in (on a pushed branch):

```powershell
$env:AGENT_HUB_DAEMON_URL = "http://127.0.0.1:8786"
$env:AGENT_HUB_DAEMON_TOKEN = (Get-Content ~/.agent-hub/daemon.token).Trim()
node dist/cloud/cli.js summon --provider claude --account main --cwd C:\path\to\checkout --task "<what to do>" --parent <session id> --project github.com/owner/repo
node dist/cloud/cli.js summon --provider codex --cwd C:\path\to\checkout --task "<what to do>" --parent <session id> --project github.com/owner/repo
node dist/cloud/cli.js summon --provider antigravity --cwd C:\path\to\checkout --task "<what to do>" --parent <session id> --project github.com/owner/repo
node dist/cloud/cli.js doctor
```

**Where the parent session id comes from.** `--parent` is the hub session id of the session that should receive the lane's messages, usually the one you are working in. List the sessions the daemon knows and copy the `session_id` of yours (its `name` and `cwd` help you pick it):

```powershell
(Invoke-RestMethod http://127.0.0.1:8786/v1/sessions -Headers @{ Authorization = "Bearer $env:AGENT_HUB_DAEMON_TOKEN" }).sessions | Select-Object session_id, name, provider, cwd
```

The hub tools `session_list` and `session_tree` show the same ids from inside a CLI.

**Account ids for Claude.** `--account main` means the default Claude configuration folder `~/.claude`. Any other account is a folder named `~/.claude-<id>`, and `<id>` is what you pass: for `~/.claude-work` it is `--account work`. Accounts that a provider entry in `~/.agent-hub/config.json` points at through `CLAUDE_CONFIG_DIR` are found the same way.

The same operation is available as `POST /v1/cloud/start` on the daemon (the daemon's bearer token, local only, refused through the tunnel and while the kill switch file exists), for the hub tools to call later. Without `AGENT_HUB_REMOTE=1` or the config switch, `summon` refuses to run.

| Provider | Command run | Declared fallback | Callback |
|---|---|---|---|
| Claude | `claude --cloud "<envelope>"` under a pseudo terminal (plus `--environment <id>`, which takes self-hosted environments only). A message in: `claude -p --cloud <session id>` with the message on stdin (never on the command line, which Windows caps at 32,767 characters). Creating a session takes the task only as an argument (no stdin form), so a task too long for the command line is refused before anything starts, with the reason. A push whose `claude` cannot be started is final only when the binary is refused (a `.cmd` or `.bat` that is not an npm shim); otherwise (missing part way through an upgrade, an npm shim whose script is not there yet) it is retried for up to 60 s (`unresumableMs`), then failed with one notice. | If no pseudo terminal helper exists, `--dry-run` prints the command for you to run in a terminal. | The hub MCP through the tunnel. |
| Codex | `codex cloud exec --env <ENV_ID> [--branch b] -` with the envelope on stdin (codex reads the task from stdin when the task is `-`: `resolve_query_input` in `codex-rs/cloud-tasks/src/lib.rs`, codex-cli 0.165.0), so a long task is not limited by the command line, where the id comes from `cloud.codex.environment_id` in the config file, `AGENT_HUB_CODEX_CLOUD_ENV`, or `--env`. A running task cannot be messaged. | Pushing a message is declared unsupported, with `start_cloud` (a new task) as the fallback. | The GitHub relay. |
| Antigravity | `agy --remote-agent [--project <p>] -i "<envelope>"` under a pseudo terminal, because agy rejects `--print` together with `--remote-agent`. The task goes only as an argument: agy's stdin form, `--input-format stream-json`, is for print mode, and agy rejects `--print` with `--remote-agent`. So a task too long for the command line (32,767 characters on Windows) is refused before anything starts, with the reason. A message in does not use the CLI: it is sent with agy's undocumented remote-agent API (`POST remote:sendUserCascadeMessage`, Windows only, agy's own token), in the request body, so it has no length limit, and it counts as delivered once the conversation shows it (see the reference, "Replies without a tunnel"). Both are UNVERIFIED: no real remote start has been run. Before the start the summon runs `agy usage` and stops if agy is not signed in. | None declared. | The GitHub relay (MCP on Remote Agents is UNVERIFIED). |
| Gemini and others | None. | Declared unsupported, with no fallback; the result says so. | None. |

### Claude: how a session is created without a person at a terminal

This was researched and run on 3 December 2026 with Claude Code 2.1.335. Here is everything the documentation offers, and what each option did.

| Way | Source | Result |
|---|---|---|
| `claude --cloud "<task>"` with output piped | [CLI reference](https://code.claude.com/docs/en/cli-reference) (`--cloud`: "With a task description, create a new cloud session") | Refused: `--cloud requires an interactive terminal. Non-interactive runs (piped stdout, --init-only, --sdk-url) run locally and would silently ignore --cloud.` |
| `claude -p "<task>" --cloud` (print mode, no id) | Same page: with a session id, "queue a message into that existing session instead, with `-p`" | Refused: `--cloud cannot be combined with --print. Starting a new cloud session with --cloud is interactive only`. So `-p` with `--cloud` never creates a session, it only messages one. |
| `claude -p "<msg>" --cloud <session id>` | [Cloud sessions](https://code.claude.com/docs/en/claude-code-on-the-web) ("The CLI queues the message into the session and exits without waiting for a reply"; `--output-format json` gives `{ok, session_id, url}`) | Works headlessly. It was run against a session created as described below and returned `{"ok":true,"session_id":"example5P3ueZamURBQvQ7Yi",...}`. A malformed id is rejected with `must be a cse_… or session_… tagged ID`. |
| `claude -p "<task>" --environment ccpool_...` | CLI reference (`--environment`: "Create a new cloud session that runs on the self-hosted environment"; also `--ref`, `--metadata`, `--correlation-id`) | Self-hosted environments only, which need an orchestrator you run yourself, and no documented output for the id. Not usable for the standard cloud. |
| Routine API trigger, `POST https://api.anthropic.com/v1/claude_code/routines/<trigger id>/fire` | [Routines](https://code.claude.com/docs/en/routines) ("POSTing to the endpoint with the task's bearer token starts a new session and returns a session URL"; the response has `claude_code_session_id`) | The one documented HTTP path that returns an id. The routine, its prompt, repositories and environment are created once in the web interface at claude.ai/code/routines ("You can't add an API trigger or manage its token from the CLI"). A call can only add a `text` field, which reaches the routine wrapped as untrusted data. It is a research preview behind a beta header, with 100 API fires per hour per account. Not run, because it needs a trigger id and token that only the account owner can create. A sound second path if the terminal route ever breaks. |
| Claude Code GitHub Action | [GitHub Actions](https://code.claude.com/docs/en/github-actions) | Does not create a cloud (claude.ai/code) session. It runs Claude Code on a GitHub hosted runner, with no session id or URL, so it is rejected as a fallback for "summon a cloud session". |
| An environment variable that skips the terminal check | None documented. The CLI's check is "stdout is a terminal". | Not found. |

**The path implemented** is to give the CLI a real terminal. On Windows the adapter runs `claude --cloud "<envelope>"` inside a ConPTY pseudo console through `src/cloud/conpty-run.ps1`, which needs PowerShell 7 or Windows PowerShell and nothing else to install. On Linux and macOS it uses script(1), which was written but not run. The CLI creates the session, prints `Created cloud session: <title>`, the `https://claude.ai/code/session_<id>` URL and `claude --teleport session_<id>`, and exits 0 by itself, and the adapter reads the id and URL from that text. See section 10 for the runs.

Three conditions apply to a daemon, and the adapter checks all of them before and during a summon.

1. **The folder must already be trusted by that account.** Claude asks "Quick safety check: Is this a project you created or one you trust?" the first time it starts in a folder, and the default answer is No. Trust is a decision that only you make, and it is remembered per account. The adapter reads the account's own state file and applies the same rule Claude applies when it starts, checked live against Claude Code 2.1.336 with throwaway profiles. The folder counts as trusted when the state file trusts the folder itself, or a folder above it, except that inside a git checkout the search stops at the checkout's root, so trusting `example` does not cover a repository inside it. It also counts when the state file trusts the main checkout's root of the repository the folder is in, which covers every worktree of that repository and every folder inside them. A sibling folder never counts. Claude stores each folder with forward slashes and compares the case exactly, so the adapter does the same and checks the folder string it will start Claude in. For the default account that file is `~/.claude.json`, and for any other account it is `.claude.json` inside that account's config folder. The adapter only reads the file and never changes it. If the folder does not count as trusted, the summon fails in under a second, before anything is started, with a message that carries the exact command that fixes it, for example `cd "C:\path\to\checkout"; claude` for the default account, or `cd "C:\path\to\checkout"; $env:CLAUDE_CONFIG_DIR = "C:\Users\<you>\.claude-work"; claude` for the account `work`. Run that command once, choose "Yes, I trust this folder", exit with `/exit`, and summon again. The hub never answers the dialog for you. A summon from a folder the account already trusts needs no keystroke at all.
2. **A repository with a `.mcp.json` asks one more question.** The first time Claude starts in a folder whose repository contains a `.mcp.json` (the lane template from step 6 is one), it asks whether to use the MCP servers in that file. That is also a one time choice per account and folder, and the adapter reports it the same way: it names the question and gives the same command to run once. If a summon stops at a screen the adapter does not recognise, the error quotes the last lines of that screen, so you see what Claude was asking.
3. **The child gets a clean environment.** Claude Code's own session markers (`CLAUDECODE`, `CLAUDE_CODE_*`, `CLAUDE_AGENT_SDK_VERSION`, `ANTHROPIC_*`) are removed so the CLI behaves like a fresh terminal session, and `CLAUDE_CONFIG_DIR` is always set explicitly to pick the account. Setting it to `~/.claude` for the default account is safe: it reads the same `~/.claude.json` as an unset variable does.

**A summon cannot hang.** Claude stays silent while it waits for a person, so the adapter treats 25 seconds with nothing new on the terminal as "waiting for a person", stops it, reads what was on the screen, and says what it was waiting for. The old behaviour was to wait out the full 120 second timeout and return only the startup banner, because the text of a full screen program was being cut up before it could be read. The terminal helper now keeps a small virtual screen, so text that Claude draws piece by piece reads as the words a person would see.

The `--dry-run` option is kept for machines with no pseudo terminal helper. It prints the envelope, the branch and the lane key hash without registering or running anything, and so without checking any precondition: it does not run `agy usage` and exits 0 for a signed-out agy (its note says the sign-in was not checked); `doctor` checks the sign-in. It is there so you can paste the envelope into `claude --cloud "<envelope>"` in a terminal yourself.

### Antigravity

`agy` installs to `%LOCALAPPDATA%\agy\bin\agy.exe` on Windows, and the adapter looks there when your PATH does not list it yet. From `agy --help` (version 1.5.22): `--remote-agent` "Run this session's conversations using remote agents; --project then names a remote project by ID or name, otherwise they open in this machine's default remote project", `--print` or `-p` "Run a single prompt non-interactively and print the response", `-i` or `--prompt-interactive` "Run an initial prompt interactively and continue the session", `--output-format` for print mode, and `--conversation <id>` with `--resume` and `-r` as aliases.

**What failed, and the fix.** The first version ran `agy --remote-agent --output-format json -p "<envelope>"`, and a real run answered `--remote-agent does not support --print yet`. The remote agent cannot be started in print mode, so the adapter now runs the interactive form, `agy --remote-agent [--project <p>] -i "<envelope>"`, inside a pseudo terminal exactly as it does for Claude, with no `-p` and no `--output-format`. Sending a message into an existing remote conversation no longer uses the CLI (`agy --remote-agent --conversation <id> --input-format stream-json` answers the same "does not support --print yet"); it goes through agy's remote-agent API instead. A remote project id or name goes in `cloud.antigravity.project` in `~/.agent-hub/config.json`, in `AGENT_HUB_ANTIGRAVITY_PROJECT`, or in `--env` on the summon command, and without one agy uses the default remote project of the signed in account.

**The precondition, and what is still not run.** Before it starts anything the summon runs `agy usage`. Signed in, it lists quotas (agy 1.5.23 on this machine is signed in, and the check passes in about 5 seconds); signed out, it answers "Please sign in to view account usage. Launch the CLI without arguments to sign in", and the summon stops with "agy is not signed in" without starting a remote agent. Only an answer that asks for a sign-in counts as signed out: a check that does not answer in 30 s, prints nothing, exits non-zero without asking for a sign-in, or that the hub refused to run (an `agy.cmd` first on PATH) stops the summon with "could not check the agy sign-in (...)" or "agy usage did not answer within 30 s" instead. `node dist/cloud/cli.js doctor` shows the same check as `agy sign-in`. A real remote start has not been run, because it creates a remote agent on the account. So the command line is tested as built (the tests assert that `--remote-agent` is never combined with `-p`, `--print` or `--output-format`), and everything after that is UNVERIFIED: what the interactive remote run prints, how a conversation id shows on its screen, and whether closing the local terminal leaves the remote agent running. The adapter treats a conversation UUID on the screen as the only proof that a remote agent started. A screen that names none is reported as a failure with the last lines of the screen, a sign in screen is reported as "agy is not signed in", and nothing is guessed. To finish the check, sign in with `agy acp --login` (the advice every agy path gives: summon, doctor and resume; agy's own message suggests launching `agy` without arguments, which also works where a browser can open), then run `node dist/cloud/cli.js summon --provider antigravity --cwd C:\path\to\checkout --task "print hello"` and look at the result.

### Codex: creating the environment id (a prerequisite)

`codex cloud exec` requires `--env <ENV_ID>` ("Target Codex cloud environment identifier (required)", from the [developer commands page](https://learn.chatgpt.com/docs/developer-commands)). To get one:

1. Run `codex login` first (the CLI and the web use the same sign in) and open [chatgpt.com/codex](https://chatgpt.com/codex).
2. In a new task choose Work in, then Cloud, then Select environment, then Create environment. Or go to Settings, then Codex Cloud, then Environments, then Create environment (direct link: [chatgpt.com/codex/settings/environments](https://chatgpt.com/codex/settings/environments)). Choose the repository to check out. The guide says "Connect GitHub if prompted", and it supports GitHub.com but not self-hosted GitHub Enterprise Server. Select Get started, review the setup report, then Publish. The guide is [Cloud environments](https://learn.chatgpt.com/docs/environments/cloud-environments): "To reuse a setup across tasks, select **Create environment**, choose the repositories, dependencies, tools, and access settings your tasks need, then publish the environment."
3. Agent internet access is off by default. The relay path does not need it, because the lane reports through the pull request that the hub already sees on GitHub.
4. Read the id from the CLI after the first task has run in the new environment. `codex cloud list --json` returns tasks with `environment_id` and `environment_label`. **UNVERIFIED:** the documentation does not say where the id appears in the web interface, and `codex cloud list` shows nothing on an account with no tasks, so you must start a first task from the web interface before the id can be read from the CLI. Without it you cannot finish setting up Codex lanes.

5. Give the id to the hub. A missing id is a configuration error that names the key, and it is reported before any lane is registered. The hub reads the id from `cloud.codex.environment_id` in `~/.agent-hub/config.json`, or from the `AGENT_HUB_CODEX_CLOUD_ENV` environment variable, which wins, and the `--env` option of the summon command wins over both:

```json
{ "cloud": { "codex": { "environment_id": "<the id from step 4>" } } }
```

`node dist/cloud/cli.js doctor` shows a line named "codex environment" that says whether the key is set. Then run `node dist/cloud/cli.js summon --provider codex --cwd C:\path\to\checkout --task "print hello"`.

**Where this stands on the machine this was written on.** The Codex CLI is signed in and answers normally, but the account has no Codex Cloud environment yet. `codex cloud list --json` returns no tasks, and the environment picker inside `codex cloud` (press `o`) lists only "All Environments (Global)", so there was no id to use and no Codex task was started. Without the key the summon stops at once with the message above. A real Codex run stays blocked until someone creates the environment and sets the key.

### Branch and marker

A lane is told to work on a branch named `agent-hub/<agent id>-<words>` and to put `[agent-hub:<agent id>]` in the title of its pull request. The relay maps a pull request by either, because Codex and Claude cloud sessions choose their own branch names.

## 8. The GitHub webhook relay (Codex, Antigravity, and Claude when MCP is down)

The webhook has its own path, `POST /v1/webhooks/github`, separate from the bearer token API. The daemon accepts a request only when the `X-Hub-Signature-256` HMAC (SHA-256, over the exact body) matches the shared secret, compared in constant time, when neither the `X-GitHub-Delivery` id nor the body has been accepted before, and when the event is not older than seven days. Nothing else on the daemon opens by signature, and `/v1/notify` stays bearer only.

1. In each repository, or once for an organization, open Settings, then Webhooks, then Add webhook. Set the payload URL to `https://hub.example.com/v1/webhooks/github`, the content type to `application/json`, the secret to the value from step 2, and the events to **Pull requests** and **Check runs**. Do not subscribe to issue comments, because their payloads carry no branch and the relay would ignore them.
2. GitHub cannot send Access headers, so the webhook path needs an exception in Cloudflare. In the Zero Trust dashboard go to Access, then Applications, then Add an application, then Self-hosted. Name it `agent-hub-webhook`, set the domain to `hub.example.com` and the path to `v1/webhooks/github`, add a policy whose action is **Bypass**, and under Include choose the selector for IP ranges and paste the ranges from the `hooks` list at `https://api.github.com/meta`. Bypass turns Access off for that traffic and, in Cloudflare's words, "requests are not logged", so the daemon's own checks described below are what protect this path. Cloudflare's [policies page](https://developers.cloudflare.com/cloudflare-one/access-controls/policies/) describes the Bypass action and the IP ranges selector. GitHub changes those ranges from time to time and tells you to query the endpoint for the current values ([the meta endpoint](https://docs.github.com/en/rest/meta/meta)), so repeat this lookup every few weeks and update the policy. The alternative is a Cloudflare Worker in front that adds the Access headers.

   The more specific path application should win over the hostname wide one. Cloudflare's [application paths page](https://developers.cloudflare.com/cloudflare-one/access-controls/policies/app-paths/) says "When multiple rules are set for a common root path, the more specific rule takes precedence", but it does not name this exact case of a path application next to a hostname application, so treat it as UNVERIFIED until step 9.5 passes. If the check in 9.5 is blocked by Access, the Bypass application is not taking precedence.

What protects the path, whatever Cloudflare does:

* A request with no well formed signature header is refused without its body being read, and a declared size over 1 MB is refused first. The HMAC covers the whole body, so a body that passes both checks is read in full (at most 1 MB) and verified before anything in it is looked at.
* The delivery id is not signed, so replay protection also keys on a hash of the signed body. Both are kept on disk across restarts for seven days, and an event older than that is refused.
* A failed signature throttle allows 20 per minute for an address (or an IPv6 /64) and 300 across all addresses. It is applied after the signature is checked and counts only failures, so a flood of bad signatures can never make a correctly signed delivery return 429, which matters because the hub does not retry them.
* A pull request from a fork into the lane's repository is ignored even though GitHub signs it, because its branch name and title are the fork author's to choose.
* A check run is relayed only when it lists a pull request whose head and base repositories are the same, and the pull request's own head branch decides which lane it belongs to, not the branch name the check suite reports. **A consequence to know about:** a check that fails on a lane's branch before the lane has opened a pull request is dropped, so a lane's early test failure is not relayed. The lane reports through the pull request, so the first notice the parent gets is the pull request itself.
* Each lane is bound to its repository. An event from any other repository that shares the secret (an organization webhook covers many) is ignored even if its branch or title names the lane.

What the lane's parent receives is one message per relayed event, from the lane. Its kind is `result` for a pull request opened, merged or closed, `progress` for new commits or ready for review, and `blocker` for a failed check. The hub builds the message itself from what it can trust: the lane, the event type, the repository, the pull request number and a link into the lane's own repository. No text a person wrote, above all the pull request title and body, is copied into it, and it is marked untrusted in the envelope. These messages are notices. They subscribe nobody and ask for no notice about themselves, so a relayed event cannot start a notice loop, and remote callbacks (`parent_message` and `agent_send`) are sent the same way.

A lane that has neither MCP nor a pull request can be checked once with `codex cloud status <task>`. The contract allows one bounded check per wake and nothing more.

## 9. Verification, end to end

Run these in order. Each says what it proves. Steps marked **(local)** are covered by `npm test` and need no Cloudflare. The rest are untested until someone runs them through a real tunnel.

1. `cloudflared tunnel info agent-hub` shows a connected connector, so the tunnel is up.
2. `curl.exe https://hub.example.com/v1/health` without headers never prints the daemon's JSON (any other answer is fine), and with the two Access headers it prints `{"ok":true}`. This shows that Access and the tunnel work.
3. With the Access headers, `curl.exe https://hub.example.com/v1/sessions -H "Authorization: Bearer <daemon token>"` is answered 404 by the tunnel's path filter, or 403 by the daemon. Either way the registry is not reachable remotely. **(local)** for the daemon's 403.
4. With the Access headers and a real remote token, an MCP client against `https://hub.example.com/mcp` lists only that caller's tools, and with a wrong token the answer is 401. **(local)** against `http://127.0.0.1:8786/mcp`.
5. `curl.exe -X POST https://hub.example.com/v1/webhooks/github` with no signature answers 401, which means the request reached the daemon and so the Bypass rule works. Then use GitHub's Recent Deliveries and Redeliver on a real delivery: the first time it answers 200, and redelivering the same one answers 409. **(local)** for both statuses.
6. From a pushed branch of a repository that has the `.mcp.json`, summon a Claude lane (section 7) whose task is "Call session_whoami and reply with the JSON it returns, then stop." In the local daemon, `sqlite3 ~/.agent-hub/sessions.db "select * from messages order by created_at desc limit 1"` shows the lane's message, which shows that cloud to local works.
7. `agent_send(to: "<lane name>", message: "reply DONE")` from a local session, then the lane's transcript at claude.ai/code shows the message, which shows that local to cloud works (it uses `claude -p ... --cloud <id>`).
8. Create `~/.agent-hub/remote.off` and repeat step 2 with headers (health still answers, because it is the daemon's own) and step 4, which now answers 503. Remove the file. **(local)**
9. `node dist/cloud/cli.js doctor`, with `AGENT_HUB_PUBLIC_URL`, `AGENT_HUB_CF_ID` and `AGENT_HUB_CF_SECRET` set in the shell, prints ok for "access (no token)" and "access (service token)".

## 10. What was tried for real (3 and 4 December 2026)

Each provider's summon was tried with a trivial prompt, on Windows 11 with Node 24.11.1. An independent audit then ran every provider's summon from a fresh checkout, found all four failing, and the causes and fixes are recorded here too.

* **Claude, default account.** The audit's summon waited 120 seconds and returned only the "Welcome to Claude Code" banner. The cause was the trust dialog: the folder it ran in was not trusted by that account, and the text handling of the time cut the dialog up so that it was never recognised. Now the adapter reads the trust state first and fails in under a second with the exact command to run once (checked live against the same folder: 0.7 seconds, nothing started), and a dialog it did not foresee is stopped as idle after 25 seconds and quoted from the real screen. A first theory, that setting `CLAUDE_CONFIG_DIR` explicitly for the default account made Claude start as a fresh install, was tested and is false: both settings behaved the same. No session was created on this account by this method.
* **Claude, a second account, from a trusted folder.** Created `example88ugQrtJXCxtjvbWE`, headless, with exit code 0, through `node dist/cloud/cli.js summon`. Earlier runs created `example5P3ueZamURBQvQ7Yi` and `example8CXiK9pxEoBZhn8yY`, and a `claude -p ... --cloud` call on the first returned `{"ok":true,...}`. CONFIRMED on Windows for that account. The same account in an untrusted folder fails in 0.7 seconds with its own command, which includes the `CLAUDE_CONFIG_DIR` line. Not run: the default account by this method, Linux and macOS (script(1)), and the callback into the hub, which needs the tunnel. The test sessions are trivial and read only, and you can archive them at claude.ai/code.
* **Codex.** The audit's summon failed because it needed `--env`. That is now a configuration error naming `cloud.codex.environment_id`, `AGENT_HUB_CODEX_CLOUD_ENV` and `--env`, checked live: it answers at once and starts nothing. A real task could not be tried, because the account has no Codex Cloud environment (see section 7). BLOCKED on creating one.
* **Antigravity.** The audit found `--remote-agent does not support --print yet`, because the adapter always passed `-p`. The adapter now uses `-i` under a pseudo terminal, and the tests assert the built command line. agy is signed in now and the `agy usage` precondition passes live, but a real remote start has not been run, so nothing about what the remote run prints is verified.

## 11. Teardown

Do these in this order, so that nothing is left reachable:

1. Remove the Access applications and the service token (Zero Trust, Access, Applications, and then Service Auth, Service Tokens).
2. Run `cloudflared service uninstall` from an Administrator shell, then delete `~/.cloudflared/config.yml` and `<UUID>.json`. On Windows also delete the copies in `C:\Windows\System32\config\systemprofile\.cloudflared`.
3. Run `cloudflared tunnel delete agent-hub`. It fails while the service still runs, so stop the service first.
4. Delete the `hub` CNAME record in the domain's DNS.
5. Run `node scripts/remote-caller.mjs revoke <id>` for each caller, remove `remoteMcp` from `~/.agent-hub/config.json`, clear `AGENT_HUB_GITHUB_WEBHOOK_SECRET`, and delete the GitHub webhooks.
6. Remove the cloud environment's allowed domain and secrets, and remove the `.mcp.json` from the repositories. You can also leave the file, because without the secrets it fails to connect and the lane reports that and stops.

## Security notes

* Nothing listens on the public internet from your machine, because `cloudflared` only connects out.
* The layers, outermost first, are the tunnel's path filter (three paths), Cloudflare Access with its service token, the daemon's own path guard for requests that carry Cloudflare headers, and then the hub's check. The hub's check is a per caller bearer token (only its SHA-256 is stored, it is compared in constant time, every token expires, failed attempts are throttled per address and across all addresses, and a valid token is never held back by someone else's failures) or, on the webhook path alone, an HMAC signature with replay protection and repository binding. A leaked service token alone reaches only the same three paths and still needs a bearer token or a signature.
* Remote callers get the narrow tool set only. The tools `agent_dispatch` and `agent_ask` are not offered remotely, a lane reaches only its parent and sibling lanes, and an unknown address and a forbidden one read the same. Every remote call is logged to `~/.agent-hub/remote-audit.jsonl` with the caller, tool, repository, outcome and, for denied requests, the source address, and never a token or a message body. A flood of anonymous denied requests is counted instead of written line by line, so it cannot push the history out, while a denied call from a real caller is always written.
* The hub never passes a prompt, an id or any other argument through cmd.exe. On Windows, npm installs some CLIs (Codex among them) as `.cmd` shims, and cmd.exe re-reads `&`, `|`, `<`, `>`, `^`, `%VAR%`, `!` and quotes in what it is given, so a hostile prompt could run commands whatever the quoting. The hub reads the shim to find the node script it launches and starts `node` with that script and the arguments as an argv array. A `.cmd` or `.bat` that is not an npm shim is refused with an error instead of being run.
* Messages from lanes and from GitHub are untrusted text. They arrive wrapped in the hub's envelope and are not instructions to the receiving session.
* Rotate the service token, the remote tokens and the webhook secret together. Each has an expiry or can be replaced.
* The hub's `/v1/health` is unauthenticated by design, because it sits behind Access. Through the tunnel it answers `{"ok":true}` and nothing else. The process id, database path and session count are for local callers only.
