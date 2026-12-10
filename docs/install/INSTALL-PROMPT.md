# Install agent-hub through an AI session

agent-hub is installed by the AI you already work in: Claude Code, Codex or Antigravity (`agy`). Open a session in that CLI, paste the prompt below, and answer its one question. The AI shows you every config change first, applies them only after you agree, backs up each file it touches, checks the result and tells you how to undo it.

You need Node.js 22 or newer and git. The changes it will ask you to agree to are listed in [cli-settings.md](cli-settings.md).

## The prompt

Copy everything between the lines.

---

You are installing agent-hub, an MCP server, on this machine. Follow these steps in order. Do not change any file except through the script named below, and do not skip the agreement step.

1. **Get the code.** If neither the folder `OpenProjectsAI` nor an older checkout named `mcp-agent-hub` exists where I am working, run `git clone https://github.com/TheLeoChai/OpenProjectsAI.git`. If one does exist, do not pull or reuse it yet: show me its remote (`git remote get-url origin`), its branch (`git branch --show-current`), its last commit (`git log -1 --oneline`) and whether it has local changes (`git status --short`), and ask me whether to pull the latest `main`, use it as it is, or stop. In that folder run `npm install` and then `npm run build`. Stop and show me the error if either fails.

2. **Show me the settings.** Read `docs/install/cli-settings.md` in that folder. Then run `node scripts/sync-cli-configs.mjs --claude-hooks --hooks --compact` (a dry run; it writes nothing). Show me, in plain words:
   - each file it would change, grouped by CLI (Claude Code for each account, Codex, Antigravity), and for each change the key, the value and the one line reason from the settings page;
   - the `diff` lines of each file it would change;
   - then, for each file that has more than one change (a Claude `settings.json` gets the hooks and the compaction trigger; Codex's `config.toml` gets the MCP entry, `notify` and the compaction limit), one short summary of the combined effect on that file. Each diff is against the file as it is now, not after the change before it, so say that they add up; and where a JSON file is rewritten whole (its indentation changes), say that most changed lines are layout, not new settings;
   - anything reported as `not_installed`, `skipped_invalid_json`, `skipped_existing_notify`, `needs_context_window` or `no_setting`, and what that means;
   - the caveats in the page's compaction section, in particular what 70% means in tokens for each CLI.

3. **Ask me once.** Ask: "Apply these changes? A backup is taken of each file first." Wait for my answer. If I say no, stop and change nothing. If I agree to only part of it, rerun the dry run with only the flags I agreed to (`--claude-hooks`, `--hooks`, `--compact`; the MCP entries come with every run) and show me the new list before applying.

4. **Apply.** Run the same command with `--apply` added. Each file is copied to `<file>.bak-<timestamp>` before it is written, and the run records an undo manifest under `~/.agent-hub/install-backups/`, even when it stops on an error part way. If it fails, show me the error and tell me that `--undo --apply` puts back the files it had already changed. Show me each file with its status and its backup path. If Codex reports `needs_context_window`, do not guess: tell me, and tell me to run it again with `--compact --codex-context-window <tokens>` once I know my model's window.

5. **Check.** Run, and show me the result of:
   - `node scripts/sync-cli-configs.mjs --claude-hooks --hooks --compact` again. Every target should now read `unchanged` (or `not_installed` or `no_setting`). Anything else means a change did not take.
   - `node dist/cloud/cli.js doctor --read-only`. With `--read-only` it starts no CLI and writes no file (without it, its `agy usage` check sets up agy's own files on first run, which the undo below would not remove), so the agy sign-in shows as not checked. It reports what cloud sessions still need (remote callers, `cloudflared`, the agy sign in). Missing cloud items do not mean the local install failed; say which of them matter only for cloud sessions.

6. **Offer the layers.** The hub starts with its core tools only (agent_dispatch, agent_wait, agent_status, agent_stop, agent_ask, agent_send, agent_transcript, agent_models, hub_version). Run `node dist/setup.js` and show me its three lines. Then ask me once, as a list I can pick from: "Enable any of these? comms (agents and sessions message each other), guardrails (a tool-call policy, not a sandbox), cloud (Claude cloud sessions; enables comms too), extras (presets, resume, permission prompts, adapter updates)." For each one I pick, run `node dist/setup.js enable <layer>` and show me its output. Each layer only writes one key to `~/.agent-hub/config.json`; `node dist/setup.js disable <layer>` takes it back out. Do not offer labs. If I pick none, change nothing.

7. **Explain the next steps and how to undo.** Tell me:
   - to restart each CLI (Claude Code, Codex, agy), because they read these files only when a session starts, and then to run `agent_status()` in it to see the hub connected;
   - that Codex asks once, in its terminal, to trust each new hook;
   - that the hooks do nothing until comms is set up (`node dist/setup.js enable comms`) and the daemon has been restarted with it;
   - how to undo: `node scripts/sync-cli-configs.mjs --undo` shows what would be put back, and `node scripts/sync-cli-configs.mjs --undo --apply` restores every file of this install from its backup and deletes the files it created. The current files are backed up again before they are restored.

Use plain words. Do not edit any CLI config file by hand, even if the script fails; show me the failure instead.

---

## If you would rather not use an AI

Run the same script yourself, from the checkout, after `npm install` and `npm run build`:

```bash
node scripts/sync-cli-configs.mjs --claude-hooks --hooks --compact            # dry run with diffs
node scripts/sync-cli-configs.mjs --claude-hooks --hooks --compact --apply    # apply, with backups and an undo manifest
node scripts/sync-cli-configs.mjs --undo --apply                              # undo the last applying run
```

What each flag changes is in [cli-settings.md](cli-settings.md).
