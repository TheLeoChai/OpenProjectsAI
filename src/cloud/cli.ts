import fs from "node:fs";
import { SessionClient } from "../session-client.js";
import { cloudProviders, startCloudLane, type LaneSpec } from "./index.js";
import { cloudDoctor } from "./doctor.js";
import { loadRemoteConfig } from "../remote/callers.js";

/**
 * `node dist/cloud/cli.js summon ...` and `doctor`. Off unless remote access is switched on (config
 * `remoteMcp.enabled` or AGENT_HUB_REMOTE=1): a summon costs money on someone's account.
 * It talks to a daemon only if AGENT_HUB_DAEMON_URL and AGENT_HUB_DAEMON_TOKEN are set; it never guesses a port.
 */
const [command, ...rest] = process.argv.slice(2);
const flags: Record<string, string> = {};
for (let i = 0; i < rest.length; i++) if (rest[i].startsWith("--")) flags[rest[i].slice(2)] = rest[i + 1]?.startsWith("--") || rest[i + 1] === undefined ? "true" : rest[++i];

function usage(code: number): never {
  console.error(
    "usage:\n" +
      "  cloud/cli.js summon --provider claude|antigravity --task <text> [--account main|second] [--cwd <checkout>]\n" +
      "                      [--env <environment id>] [--branch <b>] [--callback mcp|relay|none] [--project <name>] [--parent <session id>] [--dry-run]\n" +
      "  cloud/cli.js doctor [--read-only]   (--read-only: starts no CLI and writes no file; the install runs it this way)",
  );
  process.exit(code);
}

if (command === "doctor") {
  const lines = await cloudDoctor(process.env, { readOnly: flags["read-only"] === "true" });
  for (const l of lines) console.log(`${l.status.padEnd(10)} ${l.name}: ${l.detail}`);
  process.exit(lines.some((l) => l.status === "FAIL") ? 1 : 0);
}

if (command !== "summon" || !flags.provider || !flags.task) usage(command ? 2 : 0);

if (!loadRemoteConfig().enabled) {
  console.error("cloud is not enabled. Enable it with `node dist/setup.js enable cloud` (it records remoteMcp.enabled and comms in the config file; AGENT_HUB_REMOTE=1 overrides) before summoning cloud sessions (agy needs `enable labs` too).");
  process.exit(3);
}
const cwd = flags.cwd ?? process.cwd();
if (!fs.existsSync(cwd)) {
  console.error(`cwd does not exist: ${cwd}`);
  process.exit(2);
}
const url = process.env.AGENT_HUB_DAEMON_URL;
const token = process.env.AGENT_HUB_DAEMON_TOKEN;
const client = url && token ? new SessionClient(url, token) : undefined;
const spec: LaneSpec = {
  provider: flags.provider,
  account: flags.account,
  task: flags.task,
  cwd,
  environmentId: flags.env,
  branch: flags.branch,
  project: flags.project,
  parentSessionId: flags.parent,
  callback: flags.callback as LaneSpec["callback"],
  dryRun: flags["dry-run"] === "true",
};
const result = await startCloudLane({ client, providers: cloudProviders() }, spec);
console.log(JSON.stringify(result, null, 2));
process.exit(result.ok ? 0 : 1);
