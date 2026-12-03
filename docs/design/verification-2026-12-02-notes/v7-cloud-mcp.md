# v7 cloud MCP research (2026-12-02)

Verdicts: CONFIRMED / FALSE / PARTIAL / UNVERIFIED. Docs only; nothing modified.

## 1. Claude Code cloud sessions

1a. Cloud sessions can use a remote HTTP MCP server, via repo `.mcp.json` (single-repo session) or a claude.ai connector. CONFIRMED.
- https://code.claude.com/docs/en/cloud-environments (config table): "Your repo's `.mcp.json` MCP servers | Yes, in a session with one repository | Part of the clone, found from the session's working directory."
- Same page: "MCP servers you added with `claude mcp add` at the default local scope or the user scope | No ... Run `claude mcp add --scope project` ... and commit that file."
- A cloud thread inside a Claude "project" starts WITHOUT `.mcp.json` servers: "It starts without `.mcp.json` servers or `.claude/settings.json` hooks and permission rules."
- https://code.claude.com/docs/en/mcp: "In cloud sessions, servers from `.mcp.json` or a plugin get no tasks ... Add a remote server as a connector instead." (only matters for task-style tools)
- Cloud env is also valid for `claude --cloud` (`--remote` is a deprecated alias): https://code.claude.com/docs/en/claude-code-on-the-web ("The older `--remote` spelling still works as a deprecated alias for `--cloud`.")

1b. Custom headers (not only OAuth). CONFIRMED for `.mcp.json`/CLI; PARTIAL for connectors.
- https://code.claude.com/docs/en/mcp: `claude mcp add --transport http secure-api https://api.example.com/mcp --header "Authorization: Bearer your-token"`; `.mcp.json` supports `"headers": {"Authorization": "Bearer ${API_KEY}"}` with env expansion in `url` and `headers`.
- `claude mcp add --help` (local, v installed): `-H, --header <header...> Set headers for HTTP/SSE servers, repeat for more (e.g. -H "X-Api-Key: abc123")`; `-t, --transport (stdio, sse, http)`.
- Caveat: "In a remote server's `url` and `headers`, Claude Code reads credential variables from your environment as empty rather than expanding them" (Claude Code/cloud-provider credential names only; "A name outside this set, such as `API_KEY`, expands as written.").
- Cloud env variables are readable by everyone using the environment ("Anyone who uses the environment can read its environment variables"), so prefer network secrets (below).
- claude.ai custom connector: https://claude.com/docs/connectors/custom/add-unlisted: "Request header authentication is in beta and available to a limited set of organizations." Up to four headers; "Anthropic reviews and approves each custom header name before Claude sends it ... If you enter a header name that isn't approved, Claude rejects the save." Whether `CF-Access-Client-Id/Secret` are approved names: UNVERIFIED (settle by trying to save in Organization settings > Connectors, or Claude support). Also: "Claude connects to the server from Anthropic's infrastructure, so make sure that Claude can reach it from the public internet on port 443"; firewall option = Anthropic IP ranges (https://platform.claude.com/docs/en/api/ip-addresses); private networks = "MCP tunnels" (Enterprise).

1c. Egress allowlist for cloud sessions. CONFIRMED.
- cloud-environments: three levels: "None | No outbound network access"; "Limited | The default allowlist ... plus any domains you list"; "Full | Any domain". New env starts at Limited.
- "list one domain per line in the Allowed domains field. A leading `*.` matches every subdomain." So a tunnel hostname (e.g. mcp.example.com) can be added, or use Full.
- "Each environment has its own allowed-domains list; there's no organization-level allowlist that admins can push."
- Connectors bypass the allowlist: "the MCP connectors you enable work without adding their hosts to the Allowed domains field, because connector traffic travels through Anthropic's servers." (A `.mcp.json` server is NOT a connector, so its host must be allowed or Full.)
- Network secrets (useful for CF Access headers): "Anthropic's agent proxy adds the key to requests for the hosts you list, after each request leaves the session's VM"; "Custom headers: one row for the header that carries the key ... For a header like `X-Api-Key` that takes the bare value, change the name and clear the prefix"; "Sessions can reach those hosts even when the environment's network access level wouldn't otherwise allow them." This means CF-Access-Client-Id / CF-Access-Client-Secret can be injected without being in the repo or readable env vars. Whether one secret may carry TWO custom header rows: UNVERIFIED (the admin form shows "one row for the header"; non-admin form is "one secret for one host", token + single Header field). Settle by trying in Edit cloud environment > Network secrets, or put the values in `.mcp.json` headers via `${CF_ID}`/`${CF_SECRET}` env vars (readable by environment users).

## 2. OpenAI Codex cloud / ChatGPT

2a. Codex cloud tasks and MCP. UNVERIFIED (no official statement that cloud tasks load MCP servers).
- https://learn.chatgpt.com/docs/extend/mcp (redirect of developers.openai.com/codex/mcp): "Local MCP servers and transports may not be available in the cloud; check connectivity and authentication separately." "ChatGPT web uses remote MCP tools through plugins." "ChatGPT web doesn't read local Codex configuration files." "A remote MCP server alone doesn't make a plugin web-compatible."
- Community report (unofficial): MCP entry written to /opt/codex/config.toml in Codex Web setup not exposed in session: https://community.openai.com/t/custom-mcp-server-in-codex-web/1378356
- Settling source: Codex cloud environment settings UI / OpenAI support.

2b. Internet access / custom hosts in Codex cloud. CONFIRMED.
- https://learn.chatgpt.com/codex/cloud/agent-internet: "By default, Codex blocks internet access during the agent phase." Presets None / Common dependencies / "All (unrestricted)"; "When you select None or Common dependencies, you can add additional domains to the allowlist."; recommended "restrict network requests to GET, HEAD, and OPTIONS" (other methods blocked when restricted; MCP Streamable HTTP uses POST, so method restriction would break it).
- https://learn.chatgpt.com/docs/cloud: "Use network secrets for allowed HTTPS services"; "Saving an HTTP secret also allows access to its domains"; "Additional allowed domains".
- "Setup scripts still run with internet access" (agent-internet / old developers.openai.com page).

2c. Codex CLI HTTP MCP with headers. CONFIRMED (local CLI/IDE only).
- Docs: `[mcp_servers.x]` with `url`, `bearer_token_env_var` ("Environment variable name for a bearer token to send in `Authorization`"), `http_headers` ("Map of header names to static values"), `env_http_headers` ("Map of header names to environment variable names (values pulled from the environment)"), `http_headers_helper`.
- `codex mcp add --help` (codex-cli 0.165.0): `--url <URL>  URL for a streamable HTTP MCP server`; `--bearer-token-env-var <ENV_VAR>`; `--oauth-client-id`, `--oauth-client-secret`. No `--header` flag on `add`; use config.toml for `http_headers`/`env_http_headers`.
- `http_headers_helper`: "Supported for HTTP MCP connections made from the local environment, not for stdio servers or connections made through a remote execution environment."

2d. ChatGPT custom connectors/MCP. PARTIAL.
- Developer mode supports OAuth / No Authentication / Mixed (https://developers.openai.com/api/docs/guides/developer-mode, https://help.openai.com/en/articles/12584461). No official doc found for custom headers; third-party (zuplo) says "Custom headers - No" (UNVERIFIED officially). So CF Access service-token headers cannot be assumed to work; an OAuth wrapper or no-auth + Access bypass is needed.

## 3. Google

- Jules: MCP exists since 2026-02-02 (https://jules.google/docs/changelog/2026-02-02): "Jules launches MCP Server support with Linear, Stitch, Neon, Tinybird, Context7, and Supabase"; "Our MCP server integration uses API key authentication." Configured on Settings page, MCP section. Custom remote URL / arbitrary headers: UNVERIFIED (docs show only a fixed partner list). Network egress controls: UNVERIFIED (https://jules.google/docs/environment/ does not mention networking). Settle via Jules Settings UI/support.
- Gemini CLI: remote MCP with headers CONFIRMED (settings.json `httpUrl`/`url` + `headers`; `gemini mcp add --transport http --header`; sources: https://geminicli.com/docs/tools/mcp-server/ and vendor docs). It is a local CLI, not a cloud agent; GitHub Actions wrapper (google-github-actions/run-gemini-cli) MCP config: UNVERIFIED.
- Gemini Code Assist agent mode: IDE (VS Code/IntelliJ), supports MCP; "you specify authentication tokens for remote servers using the HTTP Authorization header" (https://developers.google.com/gemini-code-assist/docs/use-agentic-chat-pair-programmer). Runs in IDE, not a cloud agent. CONFIRMED / not cloud.
- Antigravity: https://antigravity.google/docs/mcp: "Remote MCP servers must use the Streamable HTTP transport"; `serverUrl`; `headers`: "Custom HTTP request headers sent with remote `serverUrl` connections (for example, `Authorization` or API key headers)"; "Antigravity uses different OAuth redirect URIs and DCR client names on local surfaces versus Remote Agents." So a "Remote Agents" surface exists and uses MCP (OAuth wording), but whether static headers and egress allowlist apply on Remote Agents: UNVERIFIED (settle via Antigravity Remote Agents docs/UI). Conflicting search snippets also claimed legacy SSE and url alias handling; fetched page says SSE unsupported.

## 4. Cloudflare

4a. Service token headers. CONFIRMED.
- https://developers.cloudflare.com/cloudflare-one/access-controls/service-credentials/service-tokens/ : "To authenticate to an Access application using your service token, add the following to the headers of any HTTP request:" `CF-Access-Client-Id: <CLIENT_ID>` and `CF-Access-Client-Secret: <CLIENT_SECRET>`; "Make sure to set the policy action to Service Auth; otherwise, Access will prompt for an identity provider login." (Note the doc path moved from /identity/service-tokens/.)

4b. Tunnel publishes local service. CONFIRMED.
- https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/routing-to-tunnel/ : "Cloudflare Tunnel allows you to publish local applications to the Internet via a public hostname."; "You do not need a paid Cloudflare Access plan to publish an application via Cloudflare Tunnel." (Access seats only needed to secure it with Access policies; free tier of Zero Trust applies to small teams - pricing not verified.)
- https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/ : "`cloudflared` initiates an outbound connection through your firewall from the origin to the Cloudflare global network. You can then configure your firewall to allow only these outbound connections and block all inbound traffic."

4c. MCP behind Access. CONFIRMED.
- MCP server portals (GA 2026-09-24 per changelog link https://developers.cloudflare.com/changelog/post/2026-09-24-mcp-portals-ga/, not fetched): https://developers.cloudflare.com/cloudflare-one/access-controls/ai-controls/mcp-portals/ : "The portal connects to upstream MCP servers using Streamable HTTP or SSE transport."; "You can connect to an MCP portal using an Access service token for machine-to-machine access."; "Service tokens do not support per-user OAuth with upstream MCP servers."
- https://developers.cloudflare.com/changelog/post/2026-06-26-mcp-portal-service-tokens/ : "The bot connects with `CF-Access-Client-Id` and `CF-Access-Client-Secret` headers"; requires Service Auth policy on portal app and on each linked server's Access app.
- A single MCP server on its own tunnel hostname behind a Service Auth policy: general Access doc above applies (any HTTP request with the two headers); no MCP-specific official quote fetched for this (secondary source only).
- Clients that can only do OAuth (ChatGPT dev mode; likely Jules) cannot send service-token headers; the portal's managed-OAuth route is the alternative.

4d. Long-lived Streamable HTTP/SSE through tunnels. PARTIAL.
- https://developers.cloudflare.com/fundamentals/reference/connection-limits/ : Proxy Read Timeout 125 s -> HTTP 524 (Enterprise-configurable); Proxy Idle Timeout 900 s; for Tunnel "When both layers apply, the shorter timeout takes precedence." (Official page does not mention SSE or the "100 s" folklore.) Practical mitigation = send SSE comment/heartbeat well under 100 s (community guidance; unofficial). Streamable HTTP request/response (POST, short) is unaffected. No official Cloudflare quote that SSE works through Tunnel: UNVERIFIED; settle with a live test through cloudflared.

## Net for the design question
- Claude Code cloud + `.mcp.json` over HTTP with CF-Access headers: feasible. Needs hostname in env Allowed domains (Limited) or Full; secrets via network secret (attached by Anthropic proxy) or `.mcp.json` `${VAR}` headers (env vars visible to env users). Not a connector, so not on Anthropic-IP path.
- claude.ai custom connector path: Anthropic infra must reach public host on 443; request headers beta + header-name approval (CF-Access-* approval UNVERIFIED); or use an Access policy allowing Anthropic IP ranges / bypass.
- Codex cloud: internet allowlist works; MCP in cloud tasks UNVERIFIED/unlikely; Codex CLI local is fine.
- ChatGPT: OAuth/no-auth only (headers unverified).
- Google: Antigravity/Gemini CLI support headers locally; Jules MCP = fixed partner list + API key; Remote Agents header support UNVERIFIED.
