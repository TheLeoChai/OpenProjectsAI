# Demo script: the README GIF

Goal: a GIF of about 25 seconds, 100 columns by 28 rows, that shows one CLI asking a second vendor for a review. Save it as `docs/demo.gif`.

## Setup (off camera)

1. A scratch repository with a small branch that has a real bug in the diff (for example an off-by-one in a loop).
2. Claude Code signed in, and `codex login` done.
3. The hub registered: `claude mcp add openprojects --scope user -- npx -y openprojects`. Restart Claude Code so the tools are loaded.
4. A clean terminal with a large font and no personal paths, prompts or account names on screen. Use a throwaway folder such as `~/demo`.

## Recording

Use a terminal recorder such as asciinema with `agg`, or VHS. Cap idle time at 1 second.

1. Show the prompt in the repository. Type `claude`.
2. Type: `Ask Codex to review my diff and show me its three biggest concerns.`
3. Let Claude call `agent_dispatch` or `agent_ask`, then `agent_wait`. Do not cut this part: it is the point.
4. When Codex's answer appears, pause for 3 seconds so it can be read.
5. Type "which agents are running?", show the list, then type "stop it". The hub stops the agent.

Optional second take for the plugin: run `/openprojects:ask-agent codex what could break in this diff?`.

## After recording

- Keep it under 2 MB; reduce the frame rate or the palette if it is larger.
- Look at every frame for tokens, emails, home paths and account names. Re-record if any appear.
- Commit `docs/demo.gif`. The README already links to it.
