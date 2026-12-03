# Exposing the hub to cloud agents with Cloudflare Tunnel

Status: in progress. The Cloudflare side (steps 1 to 5) can be done today by anyone with a Cloudflare account. The hub side (steps 6 to 8) depends on work package WP5 in [docs/design/comms-contract.md](design/comms-contract.md); where a command or config key does not exist yet it is marked **(WP5)**, and the manual stand-in is given.

What this gives you: a cloud agent (a Claude Code cloud session, later a Codex Cloud task or an Antigravity Remote Agent) can call the hub's MCP on your machine, so it can message the session that dispatched it and be messaged back, without your machine accepting any inbound connection. `cloudflared` opens an outbound connection to Cloudflare; Cloudflare Access checks a service token on every request; the hub checks its own bearer token inside.

Placeholders used below: `example.com` is a zone on your Cloudflare account, `hub.example.com` is the hostname the tunnel publishes, `agent-hub` is the tunnel name.

## 1. Prerequisites

- A Cloudflare account with one zone (domain) whose DNS is on Cloudflare. The Zero Trust free plan is enough for one user and a handful of service tokens; check [Cloudflare's current pricing](https://www.cloudflare.com/plans/zero-trust-services/) before relying on that.
- The hub installed and its daemon reachable at `http://127.0.0.1:8786/v1/health` (start any CLI with the hub registered; the first hub starts the daemon).
- Windows: PowerShell 7 as Administrator for the service install. Linux and macOS: `sudo` for the same step.

## 2. Install cloudflared

Windows:

```powershell
winget install --id Cloudflare.cloudflared
cloudflared --version
```

macOS: `brew install cloudflared`. Linux: the package for your distribution from [the cloudflared downloads page](https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/downloads/).

## 3. Create the named tunnel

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
    service: http://127.0.0.1:8786
    originRequest:
      noTLSVerify: true
  - service: http_status:404
```

Everything on `hub.example.com` goes to the daemon. The daemon's own paths are `/v1/*` (registry, notify) and `/mcp` **(WP5)**; the catch-all 404 stops anything else.

## 4. Publish the hostname

```powershell
cloudflared tunnel route dns agent-hub hub.example.com
```

This creates a proxied CNAME `hub.example.com` pointing at `<UUID>.cfargotunnel.com`. Confirm in the Cloudflare dashboard under DNS, or with `nslookup hub.example.com`.

Run it once in the foreground to check:

```powershell
cloudflared tunnel run agent-hub
```

From another machine or your phone, `https://hub.example.com/v1/health` should return the daemon's JSON (`{"ok":true,...}`). At this point the hostname is public and only the daemon's bearer token protects the rest of it, so go straight to step 5.

Install it as a service so it survives logouts and reboots:

```powershell
# Administrator PowerShell
cloudflared service install
Get-Service cloudflared
```

On Linux and macOS: `sudo cloudflared service install`. The service reads the same `config.yml`.

## 5. Put Cloudflare Access in front of it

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

Check it:

```powershell
curl -s -o NUL -w "%{http_code}`n" https://hub.example.com/v1/health              # expect 403 (Access block page)
curl -s https://hub.example.com/v1/health -H "CF-Access-Client-Id: <id>" -H "CF-Access-Client-Secret: <secret>"   # expect the daemon JSON
```

Two limits worth knowing from the verification notes: Cloudflare's proxy read timeout is 125 s, so the hub keeps every tunnelled exchange short and heartbeats any stream under 100 s **(WP5)**; and a client that can only do OAuth (ChatGPT custom connectors, possibly Jules) cannot send service-token headers and would need Cloudflare's MCP portal with managed OAuth in front of the same tunnel instead. Not built; only needed if a ChatGPT-side agent is wanted.

## 6. Hub side: a token per remote caller

The daemon trusts Cloudflare to prove the request came through Access, and its own bearer token to say which lane it is.

**(WP5)** `node scripts/remote-caller.mjs add claude-cloud --tools parent_message,parent_inbox,session_whoami,agent_send --projects mcp-agent-hub --expires 90d` prints a token and writes a `remote_callers` entry to `~/.agent-hub/config.json`:

```json
{
  "remoteMcp": { "enabled": true, "path": "/mcp" },
  "remote_callers": [
    {
      "id": "claude-cloud",
      "label": "Claude cloud lanes, example",
      "token_sha256": "<hash>",
      "tools": ["parent_message", "parent_inbox", "session_whoami", "agent_send"],
      "projects": ["mcp-agent-hub"],
      "rate_limit_per_min": 60,
      "expires_at": "2027-03-02T00:00:00Z"
    }
  ]
}
```

Until WP5 lands, generate a token by hand (`node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"`) and keep the entry above ready; the daemon ignores unknown keys today.

Kill switch: create the file `~/.agent-hub/remote.off` and the daemon refuses every remote request until it is removed **(WP5)**. Rotating the service token in step 5 has the same effect at the edge and works today.

## 7. How cloud lanes get the hub MCP

### Claude Code cloud sessions (verified path)

A cloud session loads the repository's committed `.mcp.json` when the session has one repository (not inside a claude.ai "project" thread). Commit this file to every repository cloud lanes work in, from [templates/mcp.json](../templates/mcp.json) **(WP5; copy the block below until then)**:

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
3. Note the environment id; the hub passes it with `claude --cloud --environment <id>` **(WP5)**.

The dispatch prompt's first line tells the lane to run `session_whoami` and stop if it cannot reach the hub.

Sources: [Cloud environments](https://code.claude.com/docs/en/cloud-environments) ("Your repo's `.mcp.json` MCP servers | Yes, in a session with one repository"; allowed domains; network secrets) and [MCP](https://code.claude.com/docs/en/mcp) (`.mcp.json` `headers` with `${VAR}` expansion).

### Codex Cloud tasks (relay path)

MCP inside Codex Cloud tasks is undocumented and a community report says a configured server was not exposed, so Codex lanes report back through GitHub instead **(WP5)**: add a webhook on each repository (Settings → Webhooks) with payload URL `https://hub.example.com/v1/notify`, content type `application/json`, a secret you also put in `~/.agent-hub/config.json` as `github_webhook_secret`, events `Pull requests`, `Issue comments`, `Check runs`. The webhook must carry the Access headers; GitHub cannot add custom headers, so for the relay either add a second Access policy on the path `/v1/notify` that allows GitHub's published IP ranges with **Bypass**, or use a Cloudflare Worker in front that adds the headers. The daemon checks `X-Hub-Signature-256` either way.

If you try MCP in a Codex Cloud environment anyway: allow `hub.example.com` in the environment's internet allowlist with all methods (a GET/HEAD/OPTIONS-only allowlist blocks MCP's POSTs) and record the result in the capability matrix.

### Antigravity Remote Agents (test first)

Antigravity's MCP config supports remote Streamable HTTP servers with `headers`. Whether that applies on the Remote Agents surface is unverified; test with the same `.mcp.json`-style entry in the Antigravity MCP config and a prompt that calls `session_whoami`. If it fails, Antigravity lanes use the GitHub relay above.

## 8. Verification, end to end

Run in order; each step names what it proves.

1. `cloudflared tunnel info agent-hub` shows a connected connector: the tunnel is up.
2. `curl https://hub.example.com/v1/health` without headers is 403; with the two Access headers it returns the daemon JSON: Access and the tunnel work.
3. `curl -X POST https://hub.example.com/v1/sessions/register -H <Access headers> -H "Authorization: Bearer <wrong>"` is 401: the daemon's own check holds behind Access.
4. **(WP5)** With a real remote token, an MCP `initialize` against `https://hub.example.com/mcp` lists only the remote tool set.
5. From a pushed branch of a repository with the `.mcp.json`: `claude --cloud "Call session_whoami and reply with the JSON it returns, then stop."` on the account whose environment has the secrets. In the local daemon, `session_inbox` (or `sqlite3 ~/.agent-hub/sessions.db "select * from messages order by created_at desc limit 1"`) shows the lane's message: cloud to local works.
6. **(WP5)** `agent_send(to: "<lane name>", message: "reply DONE")` from a local session, then the lane's transcript at claude.ai/code shows the message: local to cloud works.
7. Create `~/.agent-hub/remote.off`, repeat step 2 with headers: 503 **(WP5)**. Remove the file.

## 9. Teardown

In this order, so nothing is left reachable:

1. Remove the Access application and the service token (Zero Trust → Access → Applications; Service Auth → Service Tokens).
2. `cloudflared service uninstall` (Administrator), then delete `~/.cloudflared/config.yml` and `<UUID>.json`.
3. `cloudflared tunnel delete agent-hub` (fails while the service still runs; stop it first).
4. Delete the `hub` CNAME in the zone's DNS.
5. Remove `remote_callers`, `remoteMcp` and `github_webhook_secret` from `~/.agent-hub/config.json`; delete the GitHub webhooks.
6. Remove the cloud environment's allowed domain and secrets, and the `.mcp.json` from the repositories (or leave it; without the secrets it fails to connect and the lane reports that and stops).

## Security notes

- Nothing listens on the public internet from your machine; `cloudflared` only connects out.
- Two independent checks, Access service token at the edge and the hub token inside; either alone is not enough, since a leaked service token would otherwise reach the daemon's registry.
- Remote callers get the narrow tool set only; `agent_dispatch` and `agent_ask` are not offered remotely unless a caller's row allows them, and then only with `permission_mode: ask`. Every remote call is logged with caller, tool and project.
- Rotate the service token and the remote tokens together; both have an expiry.
- The hub's `/v1/health` is unauthenticated by design (it is behind Access) and reveals only the pid and the session count.
