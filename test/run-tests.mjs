// `npm test`: every test/*.test.mjs under node:test, bounded so a hang fails instead of
// blocking forever. A script rather than `node --test test/*.test.mjs` because Node 20
// does not expand that glob itself and Windows shells don't either, and because
// --test-timeout only exists from Node 20.11 / 21.2 — older runtimes get the overall
// deadline alone. Pass file paths to run just those.
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { killTree, treeSpawnOptions } from "../dist/process-tree.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const perTestMs = Number(process.env.AGENT_HUB_TEST_TIMEOUT_MS ?? 120_000);
const overallMs = Number(process.env.AGENT_HUB_TEST_DEADLINE_MS ?? 15 * 60_000);

const files = process.argv.slice(2).length
  ? process.argv.slice(2)
  : fs.readdirSync(here).filter((f) => f.endsWith(".test.mjs")).sort().map((f) => path.join(here, f));
const [major, minor] = process.versions.node.split(".").map(Number);
const hasTestTimeout = major > 21 || (major === 21 && minor >= 2) || (major === 20 && minor >= 11);

const child = spawn(
  process.execPath,
  ["--test", ...(hasTestTimeout ? [`--test-timeout=${perTestMs}`] : []), ...files],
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
