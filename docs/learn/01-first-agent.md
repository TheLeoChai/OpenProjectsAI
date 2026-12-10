# 1. Your first agent

Goal: from your own CLI, start one worker agent, wait for its answer, and stop it. About 5 minutes.

This guide uses simple mode: the hub as installed, with nothing set up. It gives nine tools: `agent_dispatch`, `agent_wait`, `agent_status`, `agent_stop`, `agent_ask`, `agent_send`, `agent_transcript`, `agent_models` and `hub_version`. The other tools appear after you enable a layer (`npx openprojects enable comms`, `cloud` or `extras`), which guides 2 and 3 walk through. `agent_status()` lists each layer and the command that enables it.

## Prerequisites

- Node.js 22 or newer, and git.
- One CLI to work in: Claude Code, Codex or Antigravity (`agy`).
- One provider you are signed in to for the worker. The default is Codex (`codex login`). Claude (`claude /login`) and Antigravity (`agy`) work too.

## Steps

1. Install the hub. Register it with your CLI, for Claude Code: `claude mcp add openprojects --scope user -- npx -y openprojects`. Codex, agy and the from-source installer (which also sets hooks) are under [Install](../guide.md#install) in the guide.

2. Restart your CLI. CLIs read their MCP servers only when a session starts.

3. Check the hub is connected. Ask your CLI:

   ```
   Call agent_status from OpenProjects and show me the result.
   ```

4. Dispatch a worker and wait for it. Ask your CLI:

   ```
   Use OpenProjects. Call agent_dispatch with name "helper", provider "codex", tools "read-only",
   and the prompt "List the files in this folder and say in two sentences what the project is."
   Then call agent_wait on "helper" and show me the reply.
   ```

   Change `provider` to `claude` or `antigravity` if that is the provider you are signed in to.

5. Stop the worker:

   ```
   Call agent_stop on "helper".
   ```

## What you should see

- Step 3 returns JSON with `default_provider` (`codex` unless you changed it) and a `providers` list.
- Step 4 returns an `agent_id` from `agent_dispatch` at once. `agent_wait` then returns the worker's reply. The first turn takes a few seconds longer while the session starts.
- Step 5 returns `"state": "stopped"`.

## If it does not work

- Your CLI does not know the OpenProjects tools. Restart the CLI. For Claude Code, `claude mcp list` shows whether `openprojects` is registered.
- `failed to start provider "codex": ...`. Usually the provider is not signed in. Run `codex login` (or `claude /login` for Claude) and try again.
- `agent_wait` returns `timed_out: true`. The worker is still running. Call `agent_wait` again.
- `unknown agent "helper". Live agents: ...`. The name is wrong or the agent was already stopped. `agent_status()` lists live agents.

More in [Troubleshooting](04-troubleshooting.md). Next: [Two agents talking](02-two-agents-talking.md).
