#!/usr/bin/env node
// PreToolUse policy hook for codex (hooks/policy/pre-tool-use.mjs). Installed by `node dist/setup.js enable guardrails`.
import { run } from "../policy/pre-tool-use.mjs";

await run("codex");
