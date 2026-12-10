import "./start-migrate.js";
import { hubDir } from "./names.js";
import fs from "node:fs";
import path from "node:path";
import { cloudChannels, withCloudPush } from "./cloud/index.js";
import { CloudPoller, cloudPollEnabled, polledProviders } from "./cloud/poller.js";
import { SessionClient } from "./session-client.js";
import { remoteEnabled } from "./remote/callers.js";
import { setupState } from "./setup-state.js";
import { createGateway } from "./remote/gateway.js";
import { DEFAULT_DAEMON_PORT, loadOrCreateDaemonToken, SessionDaemon } from "./session-daemon.js";
import { loadChannels } from "./delivery/channels.js";
import { processIdentity } from "./process-table.js";
import { sweepAgyResumeHomes } from "./profile-mcp.js";
import { describeCleanup, hubHomeFor, runCleanup } from "./housekeeping.js";
import { DEFAULT_CLEANUP_INTERVAL_MS, DEFAULT_FILE_RETENTION_DAYS, loadConfig } from "./config.js";
import { defaultPolicyPath } from "./policy/evaluate.js";

const baseDir = hubDir();
const port = Number(process.env.AGENT_HUB_DAEMON_PORT ?? DEFAULT_DAEMON_PORT);
const host = process.env.AGENT_HUB_DAEMON_HOST ?? "127.0.0.1";
const dbPath = process.env.AGENT_HUB_SESSIONS_DB ?? path.join(baseDir, "sessions.db");
const tokenFile = process.env.AGENT_HUB_DAEMON_TOKEN_FILE ?? path.join(baseDir, "daemon.token");
// The communication contract (delivery ladder, liveness, the bus on this port) is off until comms is set up: `comms: true`
// in the config file (`node dist/setup.js enable comms`), with OPENPROJECTS_COMMS as the override, the same rule as the hub.
const comms = setupState().comms.on;
// Resume claims and the embedded bus's wake targets live here; the same state dir the hub uses.
const stateDir = process.env.AGENT_HUB_STATE_DIR ?? path.join(baseDir, "runs");

// The homes an earlier version built to resume agy with USERPROFILE moved (no longer used): removed, links as links.
for (const dir of sweepAgyResumeHomes(path.join(stateDir, "profiles"))) console.error(`[session-daemon] removed the unused agy resume home ${dir}`);
const token = loadOrCreateDaemonToken(tokenFile);
// Remote access (the MCP endpoint, the GitHub relay, cloud summon) is off unless the config file or
// OPENPROJECTS_REMOTE=1 turns it on. A malformed remote section stops the daemon rather than starting half-configured.
// Read without validating the callers: with remote access off, a malformed callers list must not stop the daemon.
// With it on, createGateway validates them and a bad entry stops the daemon.
const remote = remoteEnabled();
const loaded = comms ? await loadChannels() : [];
// One registry: the cloud_push rung joins whatever the provider modules loaded for the same provider key.
const channels = remote ? withCloudPush(loaded, cloudChannels()) : loaded;
// Loop limits for messages caused by notices or replies (docs/reference.md, "Agents talking to each other").
const maxChainHops = Number(process.env.AGENT_HUB_MAX_CHAIN_HOPS ?? 8);
const maxChainMessages = Number(process.env.AGENT_HUB_MAX_CHAIN_MESSAGES ?? 24);
const pairRateMax = Number(process.env.AGENT_HUB_PAIR_RATE_MAX ?? 6);
const pairRateHourly = Number(process.env.AGENT_HUB_PAIR_RATE_HOURLY ?? 60);
const pairRateDaily = Number(process.env.AGENT_HUB_PAIR_RATE_DAILY ?? 200);
// Hosts or origins (comma separated) a session credential may point a channel URL at, besides the hub's own inbox.
const webhookAllow = (process.env.AGENT_HUB_WEBHOOK_ALLOW ?? "").split(",").map((x) => x.trim()).filter(Boolean);
const daemon = new SessionDaemon({
  port,
  host,
  dbPath,
  token,
  comms,
  stateDir,
  channels,
  // The pid-reuse check needs the real thing: the start time of a pid, from the OS (the process table the
  // hub's orphan recovery reads). Without it a resumed session's pid could never be told from a stranger's.
  liveness: { pidIdentity: processIdentity },
  ...(remote ? { extension: createGateway() } : {}),
  ...(maxChainHops > 0 ? { maxChainHops } : {}),
  ...(maxChainMessages > 0 ? { maxChainMessages } : {}),
  ...(pairRateMax > 0 ? { pairRate: { max: pairRateMax, windowMs: 60_000, hourly: pairRateHourly > 0 ? pairRateHourly : Infinity, daily: pairRateDaily > 0 ? pairRateDaily : Infinity } } : {}),
  webhookAllow,
  // POST /v1/hooks/decide answers only once the policy step is set up (design rule 3).
  policyFile: setupState().guardrails.on ? defaultPolicyPath() : null,
});

/**
 * Why the daemon ends, written at once to stderr (a log file when it is started detached), so an exit is never silent
 * (audit rounds 17 and 18, O1: a daemon looked dead to a client after one failed request, with an empty log).
 */
let exitReason = "the event loop ran empty";
const note = (line: string) => {
  try {
    fs.writeSync(2, `[session-daemon] ${new Date().toISOString()} pid ${process.pid}: ${line}\n`);
  } catch {
    // stderr closed: nothing more can be said.
  }
};
process.on("exit", (code) => note(`exit code ${code} (${exitReason})`));
process.on("uncaughtException", (e) => {
  exitReason = "uncaught exception";
  note(`uncaught exception: ${e instanceof Error ? (e.stack ?? e.message) : String(e)}`);
  process.exit(1);
});
// Node's default for an unhandled rejection is to exit 1; a listener would replace that, so it logs and exits the same way.
process.on("unhandledRejection", (e) => {
  exitReason = "unhandled rejection";
  note(`unhandled rejection: ${e instanceof Error ? (e.stack ?? e.message) : String(e)}`);
  process.exit(1);
});
// A request a client gives up on while the loop is blocked looks like a dead daemon from outside: say so when it happens.
let tick = Date.now();
setInterval(() => {
  const late = Date.now() - tick - 500;
  if (late > 1000) note(`event loop blocked for about ${late} ms`);
  tick = Date.now();
}, 500).unref();

let poller: CloudPoller | null = null;
const stop = (signal: string) => {
  exitReason = `stopped by ${signal}`;
  note(`${signal} received, stopping`);
  void (poller?.stop() ?? Promise.resolve()).finally(() => void daemon.stop().finally(() => process.exit(0)));
};
process.on("SIGINT", () => stop("SIGINT"));
process.on("SIGTERM", () => stop("SIGTERM"));
if (process.platform === "win32") process.on("SIGBREAK", () => stop("SIGBREAK"));

/**
 * File cleanup (src/housekeeping.ts): once at start, then every cleanupIntervalMs. The daemon is the one process every
 * hub on this machine shares, so the pass runs once here rather than once per hub. One pass at a time; a failure is
 * logged and the next pass tries again.
 */
let cleanupRunning = false;
const housekeeping = (() => {
  try {
    const c = loadConfig();
    return { interval: c.cleanupIntervalMs ?? DEFAULT_CLEANUP_INTERVAL_MS, retention: c.fileRetentionDays ?? DEFAULT_FILE_RETENTION_DAYS };
  } catch (e) {
    note(`config unreadable, cleanup uses its defaults: ${e instanceof Error ? e.message : String(e)}`);
    return { interval: DEFAULT_CLEANUP_INTERVAL_MS, retention: DEFAULT_FILE_RETENTION_DAYS };
  }
})();
async function cleanupPass(): Promise<void> {
  if (cleanupRunning) return;
  cleanupRunning = true;
  try {
    const report = await runCleanup({ stateDir, retentionDays: housekeeping.retention, hubHome: hubHomeFor(stateDir), spillDir: process.env.AGENT_HUB_SPILL_DIR });
    const lines = describeCleanup(report);
    // The summary always; each removal and failure too. What was kept is for the dry run, not the log.
    note(`cleanup: ${lines[0]}`);
    for (const line of lines.slice(1)) if (!line.startsWith("kept ")) note(`cleanup: ${line}`);
  } catch (e) {
    note(`cleanup failed: ${e instanceof Error ? (e.stack ?? e.message) : String(e)}`);
  } finally {
    cleanupRunning = false;
  }
}

daemon
  .start()
  .then(() => {
    void cleanupPass();
    if (housekeeping.interval > 0) setInterval(() => void cleanupPass(), housekeeping.interval).unref();
    // The no-tunnel reply path for Claude cloud lanes (src/cloud/poller.ts). It also runs with a tunnel: lanes a webhook
    // already ended are not polled, and a turn is delivered once (channel_endpoint.last_turn_ended_at).
    if (cloudPollEnabled(remote, comms)) {
      poller = new CloudPoller({ client: new SessionClient(daemon.address, token) }).start();
      // A summon asks /v1/health whether its lane will be read before it drops the "no reply path" note.
      daemon.cloudPoll = polledProviders();
    }
  })
  .catch((e) => {
    if ((e as NodeJS.ErrnoException)?.code === "EADDRINUSE") {
      // Another hub won the race to start the singleton daemon.
      exitReason = "another daemon already listens on this port";
      process.exit(0);
    }
    exitReason = "fatal error at start";
    console.error("[session-daemon] fatal:", e);
    process.exit(1);
  });
