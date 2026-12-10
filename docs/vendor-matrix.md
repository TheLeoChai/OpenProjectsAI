# Vendor matrix

What this release is tested against. The adapters are pinned to exact versions in `package.json`; a new adapter version
reaches users only through a reviewed pull request (Renovate groups the `@agentclientprotocol/*` bumps into one) and a
new hub release. The weekly [canary](../.github/workflows/canary.yml) checks that the newest published adapters and
vendor CLIs still start, and opens an issue when they do not.

## Pinned adapters

| Package | Pinned version | Brings in |
|---|---|---|
| `@agentclientprotocol/claude-agent-acp` | 0.114.0 | `@anthropic-ai/claude-agent-sdk` 0.3.333 |
| `@agentclientprotocol/codex-acp` | 2.13.0 | `@openai/codex` 0.172.0 |
| `@agentclientprotocol/sdk` | 1.8.0 | |

## Tested CLI versions

| Provider | CLI | Tested version | How it connects |
|---|---|---|---|
| Claude | Claude Code (`claude`) | 2.1.341 | through the Claude adapter, signed in on the machine |
| Codex | Codex CLI (`codex`) | 0.165.0 | through the Codex adapter, signed in on the machine |
| Antigravity | `agy` | 1.5.27 | its own ACP mode |
| Cursor | `cursor-agent` | not tested yet (experimental) | the code path exists; its sign-in check is unverified |
| Gemini | `gemini` | not tested yet (experimental) | the code path exists |

Runtime: Node 22 and 24 on Windows, Linux and macOS (the CI matrix).

## Updating a row

1. Bump the pin (Renovate does this), run `npm test`, and run `node test/bundled-adapters.test.mjs`.
2. Sign in to each CLI you list and run the live scripts in `test/` (`smoke`, `models`) once.
3. Edit the version in the tables above in the same pull request.
