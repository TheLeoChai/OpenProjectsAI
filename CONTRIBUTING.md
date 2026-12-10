# Contributing

Thanks for helping. This file covers how to build, test and send a change.

## Before you start

- For a bug, open an issue with the steps, what you expected and what happened. The bug report template asks for the versions that matter.
- For a new feature, or anything in the "Not finished, and how to help" table in [docs/guide.md](docs/guide.md) marked "needs a decision", open an issue first so we can agree on the shape before you write code.
- Small fixes (typos, docs, an obvious bug with a test) can go straight to a pull request.

## Build and test

You need Node.js 22 or later and git.

```bash
git clone https://github.com/TheLeoChai/OpenProjectsAI.git
cd OpenProjectsAI
npm ci
npm run typecheck
npm run build
npm test
```

`npm test` runs the token-free suites (`test/*.test.mjs`) against fake ACP agents. It needs no accounts and costs nothing. CI runs it on Windows, Linux and macOS with Node 22 and 24, and every pull request must pass it.

The other scripts in `test/` (`node test/<name>.mjs`) drive real vendor CLIs, so they need you to be signed in and they spend tokens. Run them only when your change touches a provider, and say in the pull request which ones you ran.

Test harnesses must pass `env: process.env` to `StdioClientTransport`; its default passes only a short allowlist of variables and the adapters then fail with an opaque `Internal error`.

## Code guidelines

- `src/index.ts` only loads the hub or the uplink; the server is `src/hub.ts`. The hub never updates itself: releases come from npm, and `hub_version` only reports whether a newer one exists.
- Never commit `dist/`.
- The hub spawns each vendor's own harness over ACP and owns only the orchestration layer. Do not reimplement what a vendor already ships; adding a provider should be a config entry, not code.
- Comments explain why, not what, and only where the reason is not obvious.
- Add or update a test for every behaviour change.
- Keep the docs in step: a user-visible change updates the [README](README.md), [docs/guide.md](docs/guide.md) or [docs/reference.md](docs/reference.md).

[AGENTS.md](AGENTS.md) has the same rules in the form AI coding agents read.

## Pull requests

- One topic per pull request, branched from `main`.
- Fill in the pull request template: what changed, why, and how you tested it.
- Keep secrets, personal paths and account names out of code, tests, docs and commit messages. Use placeholders such as `/home/you` or `C:\Users\you`.
- By sending a pull request you agree that your contribution is licensed under the [MIT License](LICENSE).

## Keeping the repository general purpose

This repository is for everyone who runs the hub. Text and code in it must not name a person's machine, employer, accounts or private projects. Write the technical reason for a choice in neutral terms ("a second Claude account", "a path under the user's home folder"), and use placeholders in examples (`C:\Users\someone`, `example.com`, `session_01EXAMPLE`).

`scripts/check-leaks.mjs` enforces the generic part. It fails on:

- an absolute user home path (`C:\Users\<name>`, `/Users/<name>`, `/home/<name>`) unless the name is a placeholder such as `someone` or `user`;
- an email address outside example domains;
- a path that starts with a drive letter other than `C:`;
- a Claude session id (`session_01` followed by 8 or more characters) or environment id (`cse_01...`); an id containing `EXAMPLE` is a placeholder;
- an Azure subscription id in a `/subscriptions/` path (any letter case), or an `AccountKey=` or `SharedAccessKey=` value;
- a token shape (GitHub, Anthropic, AWS, Slack, npm, Google, a JWT or a private key header).

A bare UUID is only a warning. A file over 2 MB is not scanned and is listed as a warning. `package-lock.json`, `.leak-allow`, `dist`, `node_modules` and `.git` are skipped at the repository root only.

Run it with `npm run check-leaks`. CI runs it on every push and pull request.

### Private terms

Names, hosts and ids that are specific to you are not listed in the repository. Put them, one per line, in a file outside the repository and point `LEAK_TERMS_FILE` at it, or put them in the `LEAK_TERMS` environment variable. A git client that does not pass your shell's environment can use `git config leakcheck.termsfile <path>` instead. A line is a case-insensitive substring; a line starting with `re:` is a regular expression; `#` starts a comment. The checker prints the file and line of a hit and the number of the term, never the term. For CI, store the same lines in a repository secret named `LEAK_TERMS`; pull requests from forks do not receive it and get the generic checks only.

### Deliberate fakes

A test that needs a leak-shaped fixture (a fake token for a redaction test) can say so in one of these ways:

- put `leak-check:allow` in a comment on the same line or on the line above;
- list the exact fake value in `.leak-allow` as `value: <text>`;
- list one fixture file in `.leak-allow` as `file: <exact path>`, which skips the generic shapes in that file but still checks private terms. A directory or a prefix is rejected;
- list one line as `line: <exact path>:<number>` when its text is the public record, such as the copyright holder in the licence. The whole line is skipped, private terms included.

CI reads `.leak-allow` from the base branch, so a pull request cannot widen the list for itself.

Prefer building the fake at run time (`"gh" + "p_" + "a1B2".repeat(9)`), which needs no allowance.

### Pre-commit hook (optional)

`node scripts/install-hooks.mjs` installs a git `pre-commit` hook that runs the checker on the staged files. It is opt-in and refuses to replace a hook it did not write unless you pass `--force`. `node scripts/install-hooks.mjs --uninstall` removes it. Set `LEAK_TERMS_FILE` in your shell profile, or `git config leakcheck.termsfile <path>`, so the hook sees your private terms. The installer refuses when `core.hooksPath` comes from your global git config, because the hook would then run in every repository; the hook itself does nothing when a checkout has no `scripts/check-leaks.mjs`.

## Conduct

Everyone taking part follows the [Code of Conduct](CODE_OF_CONDUCT.md).
