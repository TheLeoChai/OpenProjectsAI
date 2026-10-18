// `npm test`: every test/*.test.mjs under node:test, bounded so a hang fails instead of
// blocking forever. A script rather than `node --test test/*.test.mjs` because Node 20
// does not expand that glob itself and Windows shells don't either, and because
// --test-timeout only exists from Node 20.11 / 21.2 — older runtimes get the overall
// deadline alone. Pass file paths to run just those.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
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
// Asked rather than inferred from the version: the flag's arrival is not something to guess
// at across the supported range, and an unknown flag makes the whole run exit before a single
// test has started.
const hasConcurrency =
  spawnSync(process.execPath, [`--test-concurrency=${concurrency}`, "--version"], {
    stdio: "ignore",
    windowsHide: true,
  }).status === 0;

const files = process.argv.slice(2).length
  ? process.argv.slice(2)
  : fs.readdirSync(here).filter((f) => f.endsWith(".test.mjs")).sort().map((f) => path.join(here, f));
const [major, minor] = process.versions.node.split(".").map(Number);
const hasTestTimeout = major > 21 || (major === 21 && minor >= 2) || (major === 20 && minor >= 11);

const child = spawn(
  process.execPath,
  [
    "--test",
    ...(hasConcurrency ? [`--test-concurrency=${concurrency}`] : []),
    ...(hasTestTimeout ? [`--test-timeout=${perTestMs}`] : []),
    ...files,
  ],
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
