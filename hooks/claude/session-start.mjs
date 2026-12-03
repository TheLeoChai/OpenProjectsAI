#!/usr/bin/env node
// SessionStart hook: makes this Claude Code session addressable by the agent-hub daemon (comms-contract.md 1.4).
// Posts the session id, cwd, pid, inbox socket, token, account (from CLAUDE_CONFIG_DIR) and whether a human
// is attending. Prints nothing: a SessionStart hook's stdout would become context for the model.
import { commsOn, daemonTarget, hubOwned, readStdin, register } from "./lib.mjs";

try {
  const input = await readStdin();
  if (input.session_id && !hubOwned()) {
    const target = daemonTarget();
    if (await commsOn(target)) await register(target, input);
  }
} catch {
  // A hook never fails a session.
}
// Exit by draining, not process.exit(): Node on Windows can crash (0xC0000409) when told to exit with sockets still closing.
process.exitCode = 0;
