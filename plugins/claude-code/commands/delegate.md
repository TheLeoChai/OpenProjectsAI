---
description: Hand a task to another vendor's agent in its own git worktree and report back
argument-hint: <provider> <task>
---

Use the OpenProjects MCP tools to delegate a task.

Arguments: $ARGUMENTS

The first word is the provider (`codex`, `claude`, `antigravity`, `cursor`, `gemini`, or a provider the user added). Everything after it is the task. If either is missing, ask the user for it and stop.

1. Call `agent_dispatch` with `provider` set to the provider, a short `name`, `isolation: "worktree"` so it cannot touch this checkout, and a `prompt` that states the task, the repository path and what a finished answer looks like. The agent cannot see this conversation.
2. Call `agent_wait` on it and show the user the reply, including the worktree branch if it changed files.
3. Call `agent_stop` on the agent when done, and tell the user the branch to review. Do not merge or push anything.
