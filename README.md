# OpenProjects

**An open, cross-vendor alternative to Claude Projects for coding agents.**

[![CI](https://github.com/TheLeoChai/openprojects/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/TheLeoChai/openprojects/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/openprojects)](https://www.npmjs.com/package/openprojects)
[![license: MIT](https://img.shields.io/badge/license-MIT-blue)](LICENSE)
[![status: Anthropic, please hire me](https://img.shields.io/badge/status-Anthropic%2C%20please%20hire%20me-blueviolet)](#)

Not affiliated with or endorsed by Anthropic, OpenAI or Google. The last badge is a joke.

## The 30-second pitch

You already live in one coding CLI. OpenProjects lets that CLI **ask or delegate to Claude, Codex, agy (Antigravity) or any ACP agent**, each on its own login, and lets every agent start from the same **project context**: one `AGENTS.md` and a `knowledge/` folder, no per-vendor copies. One MCP entry, no hosted service, no credentials stored: transcripts and state stay under `~/.openprojects` on your machine.

```text
You (in Claude Code):  Ask Codex to review my diff.
Claude Code:           calls agent_ask on the OpenProjects MCP server
OpenProjects:          starts Codex on its own login, in your project, with AGENTS.md and knowledge/
Codex:                 "Two concerns: the loop in parse() is off by one, and ..."
```

<!-- The demo GIF is not recorded yet. Record docs/demo.gif by following docs/demo-script.md, then show it here:
![Demo: asking Codex to review a diff from inside Claude Code](docs/demo.gif)
-->

## Names

| Name | What it is |
|---|---|
| OpenProjects | The project |
| `openprojects` | The npm package and its command (`npx openprojects`), the MCP server id you register in your CLI, the Claude Code plugin, and the `~/.openprojects` state folder. The docs call it "the hub" |
| [`TheLeoChai/openprojects`](https://github.com/TheLeoChai/openprojects) | The repository |

## Status

| Part | Status |
|---|---|
| Hub: core tools | Released: `openprojects` 1.0 on npm |
| Portable project context (`AGENTS.md` plus `knowledge/`) | Released in 1.0, part of core |
| Claude Code, Codex, agy (Antigravity) | Tested live, as host and as worker |
| Cursor CLI (`cursor-agent`), Gemini CLI | Code paths exist, **not tested yet** |
| Opt-in layers: comms, guardrails, cloud, extras | Built, see [Layers](#layers) |
| labs layer | No support promise |
| Memory layer | Release 2, in progress on `main` (`src/memory`, `bench`), not supported yet |
| Templates, routing | Release 2, planned: see the [roadmap](docs/roadmap/release-2.md) |

Tested versions are in the [vendor matrix](docs/vendor-matrix.md).

## Quickstart (under five minutes)

Requirements:

- **Node.js 22+** on Windows, Linux or macOS (CI runs Node 22 and 24 on all three).
- One CLI as your host, and a second vendor's CLI installed and signed in (for example `codex login`).

Claude Code:

```bash
claude mcp add openprojects --scope user -- npx -y openprojects
```

Codex:

```bash
codex mcp add openprojects -- npx -y openprojects
```

agy (Antigravity): add the same command to its MCP config, see the [reference](docs/reference.md#connecting-it-to-antigravity).

```json
{ "mcpServers": { "openprojects": { "command": "npx", "args": ["-y", "openprojects"] } } }
```

Restart the CLI, then say: **"Ask Codex to review my diff."** The hub starts Codex on its own login, returns the answer and keeps no credentials. If a CLI is missing or signed out, `agent_status` says which command to run.

Claude Code users can also install the [plugin](plugins/claude-code/README.md) (`/plugin marketplace add TheLeoChai/openprojects`, then `/plugin install openprojects@openprojects`) for `/openprojects:ask-agent`, `/openprojects:delegate` and a debate skill.

Renamed from `agent-hub`: the old MCP server id, `~/.agent-hub` folder and `AGENT_HUB_*` variables still work (the folder is moved to `~/.openprojects` on first start).

## Project context

Put an `AGENTS.md` and a `knowledge/` folder in your project. Any agent the hub starts there, on any vendor, begins with them. No setup and no per-vendor files: [project context](docs/project-context.md).

## Layers

Core is always on. Everything else is opt in, one command each. Status is stated plainly.

| Layer | What it gives you | Status |
|---|---|---|
| core | `agent_ask`, `agent_dispatch`, `agent_wait`, `agent_status`, `agent_stop`, `agent_send`, `agent_transcript`, `agent_models`, `hub_version`; worktree isolation; idle reaper and cleanup; project context; sign-in check | Built, checked live on Claude, Codex and agy |
| comms | Agents message each other by name, wake and resume | Built, checked live for agents the hub started |
| guardrails | Push, merge and credential rules for agents that approve their own calls | Built. Guardrails, not a sandbox: determined evasion is possible |
| cloud | `cloud_summon`: start a Claude cloud session and read its replies | Built, Claude only. Uses undocumented Anthropic APIs that may change |
| extras | Presets, resume, permissions, housekeeping tools | Built |
| labs | agy cloud, remote MCP and tunnel, Azure gate, DB proxy, dsh | No support promise |

Enable a layer with `npx openprojects enable <layer>` (`disable` takes it back out, `status` lists them). From a source checkout the same commands run as `node dist/index.js enable <layer>`. The [guide](docs/guide.md) has the details.

## Docs

- [Guide](docs/guide.md): install, layers, providers, settings.
- [Learn](docs/learn): first agent, two agents talking, a cloud session, troubleshooting.
- [Project context](docs/project-context.md), [Reference](docs/reference.md), [Vendor matrix](docs/vendor-matrix.md).
- [Roadmap: release 2](docs/roadmap/release-2.md), [Design notes](docs/design).
- [Contributing](CONTRIBUTING.md), [Security](SECURITY.md), [Code of conduct](CODE_OF_CONDUCT.md), [AGENTS.md](AGENTS.md).

## License

MIT.
