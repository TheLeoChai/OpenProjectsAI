#!/usr/bin/env node
/**
 * The hub's housekeeping by hand.
 *
 *   node dist/cleanup.js [--dry-run] [--json] [--retention-days N]   the file cleanup (src/housekeeping.ts)
 *   node dist/cleanup.js --keep-alive <agent> [--off]                 never reap this agent (or allow it again)
 *
 * The cleanup is the same pass the session daemon runs at start and on its timer. `--dry-run` lists what would be
 * removed and what is kept, with the reason for each, and changes nothing. keep_alive is written to the agent table,
 * which every hub's idle reaper reads again before each pass.
 */
import path from "node:path";
import { loadConfig } from "./config.js";
import { describeCleanup, hubHomeFor, runCleanup } from "./housekeeping.js";
import { AgentStore } from "./store.js";

const USAGE = "usage: node dist/cleanup.js [--dry-run] [--json] [--retention-days N]\n       node dist/cleanup.js --keep-alive <agent name or id> [--off]";
const argv = process.argv.slice(2);
const valued = new Set(["--retention-days", "--keep-alive"]);
const flags = new Set(["--dry-run", "--json", "--off", ...valued]);
const unknown = argv.filter((a, i) => !flags.has(a) && !valued.has(argv[i - 1] ?? ""));
const value = (flag: string) => {
  const at = argv.indexOf(flag);
  return at >= 0 ? argv[at + 1] : undefined;
};
if (unknown.length || argv.includes("--help") || argv.includes("-h") || [...valued].some((f) => argv.includes(f) && !value(f))) {
  console.error(USAGE);
  process.exit(argv.includes("--help") || argv.includes("-h") ? 0 : 2);
}

const config = loadConfig();

const keep = value("--keep-alive");
if (keep !== undefined) {
  const store = new AgentStore(path.join(config.stateDir, "agents.json"));
  const record = store.find(keep, { includeStopped: true });
  if (!record) {
    console.error(`no recorded agent "${keep}" in ${config.stateDir}`);
    process.exit(1);
  }
  const on = !argv.includes("--off");
  store.setKeepAlive(record.agent_id, on);
  console.log(`${record.name ?? record.agent_id} (${record.agent_id}): keep_alive ${on ? "on" : "off"}`);
  process.exit(store.persistFailure() ? 1 : 0);
}

const retentionText = value("--retention-days");
const retention = retentionText !== undefined ? Number(retentionText) : undefined;
if (retention !== undefined && !(Number.isFinite(retention) && retention >= 0)) {
  console.error("--retention-days needs a number of days, 0 or more");
  process.exit(2);
}
const report = await runCleanup({
  stateDir: config.stateDir,
  dryRun: argv.includes("--dry-run"),
  retentionDays: retention ?? config.fileRetentionDays,
  hubHome: hubHomeFor(config.stateDir),
  spillDir: process.env.AGENT_HUB_SPILL_DIR,
});
if (argv.includes("--json")) console.log(JSON.stringify(report, null, 2));
else for (const line of describeCleanup(report)) console.log(line);
process.exit(report.errors.length ? 1 : 0);
