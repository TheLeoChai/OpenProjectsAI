# OpenProjects plugin for Claude Code

Part of [OpenProjects](../../README.md), an open, cross-vendor alternative to Claude Projects for coding agents. The plugin lets Claude Code ask or delegate to Codex, agy (Antigravity), Claude or any ACP agent.

It bundles:

- the `openprojects` MCP server, started with `npx -y openprojects` (Node.js 22+ required);
- `/openprojects:ask-agent <provider> <question>`: one question, one answer from another vendor's agent;
- `/openprojects:delegate <provider> <task>`: hand a task to another agent in its own git worktree, then review its branch;
- the `debate` skill: think a decision through with another model in short exchanges.

Claude Code namespaces plugin commands with the plugin name, so they appear as `/openprojects:ask-agent` and `/openprojects:delegate`.

## Install

```
/plugin marketplace add TheLeoChai/openprojects
/plugin install openprojects@openprojects
```

Then restart Claude Code. Sign in to the vendor CLI you want to talk to (for example `codex login`). Each agent keeps its own login; the plugin stores no credentials.

Upgrading from the plugin's earlier name (`agent-hub`): install `openprojects@openprojects`, then remove the old one with `/plugin uninstall`.

## Check it

```bash
claude plugin validate ./plugins/claude-code
```

The `skills/debate` folder is a copy of the repository's top-level `skills/debate`; keep the two in step.
