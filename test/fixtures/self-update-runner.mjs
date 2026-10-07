// One hub's self-update, as a separate process, for the lock-contention test.
// Usage: node self-update-runner.mjs <checkout> <builds-log>
import fs from "node:fs";
import { selfUpdate } from "../../dist/self-update.js";
import { fakeBuild } from "./self-update-project.mjs";

const [root, buildsLog] = process.argv.slice(2);
const outcome = await selfUpdate({
  root,
  lockWaitMs: 30_000,
  install: async () => undefined,
  build: async (outDir, r) => {
    fs.appendFileSync(buildsLog, `${process.pid}\n`);
    await new Promise((res) => setTimeout(res, 400));
    await fakeBuild(outDir, r);
  },
  check: async () => undefined,
});
process.stdout.write(JSON.stringify(outcome));
