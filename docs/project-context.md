# Project context

A project is a folder with an instructions file and, if you want, a knowledge folder. Any CLI the hub starts there gets both, with no setup and no per-vendor files. This is core, not a layer.

## The convention

- Instructions: `.agent-hub/project.md`, else `AGENTS.md`, in the project root. The root is the nearest folder at or above the agent's `cwd` that has one of them. The search stops at a git root, so a nested repository is not part of the outer project.
- Knowledge: the `.agent-hub/knowledge/` folder, else `knowledge/`, in the same root. Any files, in any subfolders. Folders starting with a dot and `node_modules` are skipped.

## What the agent receives

When `agent_dispatch` creates an agent, or `agent_ask` creates one, the hub puts a block before the first prompt, through the same `context` prefix for every provider (Claude, Codex, agy and generic ACP):

1. the instructions file, cut at 16 KB;
2. an index of the knowledge folder: path and size per file, sorted, with the absolute folder path;
3. the knowledge files themselves, only if all of them together are 16 KB or less. Above that, the index goes alone and the agent reads the files it needs.

The block is a pure function of the files: sorted paths, no timestamps, no absolute paths other than the project root. The same project gives the same bytes every time, so a provider's prompt cache stays valid. A later `agent_send` or `agent_ask` round adds nothing.

Pass `project_context: false` to a dispatch or ask to skip it.

## Seeing what was applied

`agent_dispatch`, `agent_ask` (on creation) and `agent_status` for the agent show `project_context`: the root, the instructions file with its bytes and bytes sent, and for the knowledge folder the file count, total bytes and whether the contents were inlined. It is absent when no project was found.

## Example

```
my-project/
  AGENTS.md                 # "Answer in plain English. Ask before changing the schema."
  knowledge/
    glossary.md
    decisions/2026-03-launch.md
```

Dispatch an agent with `cwd` anywhere under `my-project/` and it knows the rules and can quote `glossary.md`.

## Limits

- Not memory: nothing is written back. Release 2 adds learned memory next to this static half.
- The instructions are also read by CLIs that load `AGENTS.md` themselves (Codex does). The agent then sees it twice; this is harmless.
- The block is added when an agent is created. A resumed agent keeps its own history.

# First-run sign-in check

`agent_status` (without an agent id) lists `signin` for each provider that has a CLI check: whether the CLI is installed and signed in, and one plain fix line such as `run: claude auth login`. `agent_dispatch` and `agent_ask` add `signin_warning` when they start an agent on a provider that is missing or signed out; the start is not blocked, since a status command can be wrong. The check runs the CLI's own status command (`claude auth status`, `codex login status`, `cursor-agent status`) and reads only its exit code and words. It never opens a credential file. Antigravity is checked for installation only. A result is cached for a minute.
