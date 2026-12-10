# Changelog

## Unreleased

### Changed

- Renamed to OpenProjects everywhere; old names still work.
  - MCP server id: `openprojects` (tools appear as `mcp__openprojects__*`). An existing `agent-hub` entry is still recognised as the hub, so no second hub is started.
  - State folder: `~/.openprojects`. An existing `~/.agent-hub` is moved there once at start; if the move fails the old folder keeps being used.
  - Environment variables: `OPENPROJECTS_*` are read first, `AGENT_HUB_*` still work.
  - Repository, package and docs now use `TheLeoChai/openprojects` / `openprojects`; the Claude Code plugin is `openprojects` (`/openprojects:ask-agent`, `/openprojects:delegate`).
