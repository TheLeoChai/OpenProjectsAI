// `npm test`: every test/*.test.mjs under node:test, bounded so a hang fails instead of
// blocking forever. A script rather than `node --test test/*.test.mjs` because Windows shells
// do not expand that glob. Pass file paths to run just those.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { killTree, treeSpawnOptions } from "../dist/process-tree.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const perTestMs = Number(process.env.AGENT_HUB_TEST_TIMEOUT_MS ?? 120_000);
const overallMs = Number(process.env.AGENT_HUB_TEST_DEADLINE_MS ?? 15 * 60_000);
/**
 * How many test files run at once.
 *
 * `node --test` defaults to one worker per core, which is the wrong measure here: these tests
 * spend their time spawning hub and adapter *processes*, not CPU. On a 20-core developer
 * machine that meant twenty files starting hubs simultaneously — a hundred-odd processes — and
 * the heavier files then failed on starvation rather than on anything they assert: an adapter
 * that never finished its handshake, a worktree command that timed out. A hosted CI runner has
 * two to four cores and never saw most of it, which is exactly how a suite ends up passing in
 * CI and flaking on the machine it is meant to protect. Capped rather than fixed, so a small
 * runner keeps the parallelism it already had and only a big machine is held back. Raise it
 * with AGENT_HUB_TEST_CONCURRENCY if yours can take it.
 */
const concurrency = Number(
  process.env.AGENT_HUB_TEST_CONCURRENCY ?? Math.max(1, Math.min(4, os.availableParallelism?.() ?? os.cpus().length)),
);
const files = process.argv.slice(2).length
  ? process.argv.slice(2)
  : fs.readdirSync(here).filter((f) => f.endsWith(".test.mjs")).sort().map((f) => path.join(here, f));

const child = spawn(
  process.execPath,
  // --import settle-exit: a file ends in process.exit() right after its last test, which on Windows (Node 24) can abort a file
  // whose tests all passed when it used `fetch` shortly before; the helper delays the exit. It showed under load
  // (session-daemon.test.mjs). Details in test/helpers/settle-exit.mjs.
  // --test-force-exit: a file whose tests all passed but left a handle open (a socket, an interval, a child process) must not
  // keep the whole run waiting for the overall deadline. A hung *test* is still caught by --test-timeout.
  ["--import", pathToFileURL(path.join(here, "helpers", "settle-exit.mjs")).href, "--test", "--test-force-exit", `--test-concurrency=${concurrency}`, `--test-timeout=${perTestMs}`, ...files],
  // Its own process group, so the deadline can take the per-file test processes with it.
  { stdio: "inherit", ...treeSpawnOptions },
);

const stop = async (why) => {
  console.error(`[run-tests] ${why}; stopping the test run`);
  await killTree(child, 2000);
  process.exit(1);
};
const deadline = setTimeout(() => void stop(`still running after ${overallMs} ms`), overallMs);
// The child no longer shares the terminal's process group, so Ctrl+C has to be passed on.
for (const sig of ["SIGINT", "SIGTERM"]) process.on(sig, () => void stop(`got ${sig}`));

child.on("exit", (code, signal) => {
  clearTimeout(deadline);
  process.exit(code ?? (signal ? 1 : 0));
});
