# Security policy

## Reporting a vulnerability

Please do not report security problems in public issues, pull requests or discussions.

Report them privately through GitHub: open the repository's **Security** tab and choose **Report a vulnerability** ([direct link](https://github.com/TheLeoChai/OpenProjectsAI/security/advisories/new)). This opens a private advisory that only the maintainer can see.

If that button is missing, private reporting is not switched on yet. Do not post details publicly; open an issue titled "Security contact request" with no details, and the maintainer will give you a private channel.

Include what you can of:

- the version or commit you tested (`agent_status` shows it in its `build` field);
- the operating system, Node.js version, and the host CLI and provider involved;
- the steps to reproduce, and what an attacker gains.

You will get an acknowledgement within 7 days. Once the problem is confirmed, a fix is prepared in the private advisory and released, and you are credited in the advisory unless you ask not to be.

## Supported versions

Only the latest release on npm and the latest commit on `main` are supported. The hub does not update itself: update by running a newer `mcp-agent-hub` (`hub_version` says when one is out).

## Scope

In scope: the hub server, its session daemon, the remote MCP endpoint and webhook relay, the installer and the hooks in this repository.

Out of scope: vulnerabilities in the vendor CLIs and ACP adapters the hub starts (Claude Code, Codex, Antigravity, Cursor, Gemini); report those to their vendors. The hub stores no vendor credentials (only its own local daemon and endpoint tokens), but it does start agents with the permissions you give them, so a report that an agent did what its `permission_mode` allowed is not a vulnerability.
