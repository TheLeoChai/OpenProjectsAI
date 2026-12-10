---
description: Ask another vendor's agent one question and show its answer
argument-hint: <provider> <question>
---

Use the OpenProjects MCP tools to ask another agent a question.

Arguments: $ARGUMENTS

The first word is the provider (`codex`, `claude`, `antigravity`, `cursor`, `gemini`, or a provider the user added). Everything after it is the question. If either is missing, ask the user for it and stop.

1. Call `agent_ask` once with `agent` set to the provider name, `provider` set to the provider, and `message` set to the question. If the question refers to the current branch, diff or files, put the relevant text in the message: the asked agent cannot see this conversation.
2. Show the reply to the user, attributed to the provider. Do not start extra agents.
3. If the call reports the provider's CLI is not installed or not signed in, say so and give the one command it names.
