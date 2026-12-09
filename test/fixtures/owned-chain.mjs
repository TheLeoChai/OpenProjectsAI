// A real process chain for the ownership proof (review of PR #15, T1 and T2), with no CLI involved:
//
//   adapter  waits for a line on stdin (the test writes the ownership record first), then starts `cli`
//   cli      runs the hook as its child, the way a CLI runs a hook: test (hub) <- adapter <- cli <- hook
//   forger   the review's forgery: writes a record file naming itself (or its parent) as the adapter and its parent as the
//            hub, then runs the hook as its direct child (test <- forger <- hook). Since V1 the daemon reads no such file.
//
// The hook reads HOOK_INPUT on stdin and prints to this process's stdout, which the test reads.
import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { spawn } from "node:child_process";

const role = process.argv[2];
const self = process.argv[1];

function runHook() {
  const h = spawn(process.execPath, [process.env.HOOK_SCRIPT, "--url", process.env.HOOK_URL], { stdio: ["pipe", "inherit", "inherit"], env: process.env });
  h.stdin.end(process.env.HOOK_INPUT);
  h.on("exit", (code) => (process.exitCode = code ?? 1));
}

if (role === "adapter") {
  process.stdin.once("data", () => {
    process.stdin.pause();
    const cli = spawn(process.execPath, [self, "cli"], { stdio: ["ignore", "inherit", "inherit"], env: process.env });
    cli.on("exit", (code) => (process.exitCode = code ?? 1));
  });
} else if (role === "cli") {
  runHook();
} else if (role === "forger") {
  const token = process.env.AGENT_HUB_OWNED_TOKEN;
  const dir = process.env.OWNED_DIR;
  fs.mkdirSync(dir, { recursive: true });
  const name = `${createHash("sha256").update(token).digest("hex").slice(0, 32)}.json`;
  const record =
    process.env.FORGE_SHAPE === "shifted"
      ? { adapter_pid: process.ppid, adapter_started_ms: Date.now(), hub_pid: process.ppid, hub_started_ms: Date.now(), vendor: "codex" } // the re-review's one-level shift
      : process.env.FORGE_SHAPE === "review"
      ? { adapter_pid: process.pid, vendor: "codex" } // the review's one-line record
      : { adapter_pid: process.pid, adapter_started_ms: Math.round(performance.timeOrigin), hub_pid: process.ppid, hub_started_ms: Number(process.env.HUB_STARTED_MS), vendor: "codex" };
  fs.writeFileSync(path.join(dir, name), JSON.stringify(record));
  runHook();
}
