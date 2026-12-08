#!/usr/bin/env node
// PreToolUse policy hook for claude (hooks/policy/pre-tool-use.mjs). Installed by `node dist/setup.js policy`.
import { run } from "../policy/pre-tool-use.mjs";

await run("claude");
