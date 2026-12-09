# Contributing

Build and test with `npm install`, `npm run build` and `npm test`. `npm run typecheck` checks the types without building.

## Keeping the repository general purpose

This repository is for everyone who runs the hub. Text and code in it must not name a person's machine, employer, accounts or private projects. Write the technical reason for a choice in neutral terms ("a second Claude account", "a path under the user's home folder"), and use placeholders in examples (`C:\Users\someone`, `example.com`, `session_01EXAMPLE`).

`scripts/check-leaks.mjs` enforces the generic part. It fails on:

- an absolute user home path (`C:\Users\<name>`, `/Users/<name>`, `/home/<name>`) unless the name is a placeholder such as `someone` or `user`;
- an email address outside example domains;
- a Claude session id shape (`session_01` followed by 20 or more characters);
- an Azure subscription id in a `/subscriptions/` path;
- a token shape (GitHub, Anthropic, AWS, Slack, npm, Google, a JWT or a private key header).

Run it with `npm run check-leaks`. CI runs it on every push and pull request.

### Private terms

Names, hosts and ids that are specific to you are not listed in the repository. Put them, one per line, in a file outside the repository and point `LEAK_TERMS_FILE` at it, or put them in the `LEAK_TERMS` environment variable. A line is a case-insensitive substring; a line starting with `re:` is a regular expression; `#` starts a comment. The checker prints the file and line of a hit and the number of the term, never the term. For CI, store the same lines in a repository secret named `LEAK_TERMS`; pull requests from forks do not receive it and get the generic checks only.

### Deliberate fakes

A test that needs a leak-shaped fixture (a fake token for a redaction test) can say so in one of three ways:

- put `leak-check:allow` in a comment on the same line or on the line above;
- list the fake value in `.leak-allow` as `value: <text>`;
- list a fixture file in `.leak-allow` as `shapes-in: <path>`, which skips the generic shapes in that file but still checks private terms.

Prefer building the fake at run time (`"gh" + "p_" + "a1B2".repeat(9)`), which needs no allowance.

### Pre-commit hook (optional)

`node scripts/install-hooks.mjs` installs a git `pre-commit` hook that runs the checker on the staged files. It is opt-in and refuses to replace a hook it did not write unless you pass `--force`. `node scripts/install-hooks.mjs --uninstall` removes it. Set `LEAK_TERMS_FILE` in your shell profile so the hook sees your private terms.
