import os from "node:os";
import path from "node:path";
import { DEFAULT_DAEMON_PORT, loadOrCreateDaemonToken, SessionDaemon } from "./session-daemon.js";
import { loadChannels } from "./delivery/channels.js";

const baseDir = path.join(os.homedir(), ".agent-hub");
const port = Number(process.env.AGENT_HUB_DAEMON_PORT ?? DEFAULT_DAEMON_PORT);
const host = process.env.AGENT_HUB_DAEMON_HOST ?? "127.0.0.1";
const dbPath = process.env.AGENT_HUB_SESSIONS_DB ?? path.join(baseDir, "sessions.db");
const tokenFile = process.env.AGENT_HUB_DAEMON_TOKEN_FILE ?? path.join(baseDir, "daemon.token");
// The communication contract (delivery ladder, liveness, the bus on this port) is off unless asked for.
const comms = process.env.AGENT_HUB_COMMS === "1";
// Resume claims and the embedded bus's wake targets live here; the same state dir the hub uses.
const stateDir = process.env.AGENT_HUB_STATE_DIR ?? path.join(baseDir, "runs");

const token = loadOrCreateDaemonToken(tokenFile);
const channels = comms ? await loadChannels() : [];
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
  ...(maxChainHops > 0 ? { maxChainHops } : {}),
  ...(maxChainMessages > 0 ? { maxChainMessages } : {}),
  ...(pairRateMax > 0 ? { pairRate: { max: pairRateMax, windowMs: 60_000, hourly: pairRateHourly > 0 ? pairRateHourly : Infinity, daily: pairRateDaily > 0 ? pairRateDaily : Infinity } } : {}),
  webhookAllow,
});

const stop = () => {
  void daemon.stop().finally(() => process.exit(0));
};
process.on("SIGINT", stop);
process.on("SIGTERM", stop);
if (process.platform === "win32") process.on("SIGBREAK", stop);

daemon.start().catch((e) => {
  if ((e as NodeJS.ErrnoException)?.code === "EADDRINUSE") {
    // Another hub won the race to start the singleton daemon.
    process.exit(0);
  }
  console.error("[session-daemon] fatal:", e);
  process.exit(1);
});
