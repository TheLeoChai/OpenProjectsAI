# Agent Hub plugin for Claude Code

Part of [OpenProjects](../../README.md), an open, cross-vendor alternative to Claude Projects for coding agents. The plugin lets Claude Code ask or delegate to Codex, agy (Antigravity), Claude or any ACP agent.

It bundles:

- the `agent-hub` MCP server, started with `npx -y mcp-agent-hub` (Node.js 22+ required);
- `/agent-hub:ask-agent <provider> <question>`: one question, one answer from another vendor's agent;
- `/agent-hub:delegate <provider> <task>`: hand a task to another agent in its own git worktree, then review its branch;
- the `debate` skill: think a decision through with another model in short exchanges.

Claude Code namespaces plugin commands with the plugin name, so they appear as `/agent-hub:ask-agent` and `/agent-hub:delegate`.

## Install

```
/plugin marketplace add TheLeoChai/OpenProjectsAI
/plugin install agent-hub@openprojects
```

Then restart Claude Code. Sign in to the vendor CLI you want to talk to (for example `codex login`). Each agent keeps its own login; the plugin stores no credentials.

## Check it

```bash
claude plugin validate ./plugins/claude-code
```

The `skills/debate` folder is a copy of the repository's top-level `skills/debate`; keep the two in step.
