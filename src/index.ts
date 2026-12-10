#!/usr/bin/env node
// Entry point: load the hub, or the uplink when OPENPROJECTS_MODE=uplink (AGENT_HUB_MODE still works).
import fs from "node:fs";
// First: makes the AGENT_HUB_* names mirror OPENPROJECTS_* before anything reads the environment, then moves ~/.agent-hub once.
import "./start-migrate.js";

const isUplink = process.env.AGENT_HUB_MODE === "uplink";
// Set by the daemon on a headless agy resume of a hub-started agent (src/profile-mcp.ts NO_PROFILE_HUB_ENV) to a marker
// file holding that agy's pid: agy starts every MCP server of the profile, and this hub is one the live worker never had
// (its calls are also denied there). Everything the resumed turn starts inherits the variable, so only a hub whose
// direct parent is that agy exits; any other hub says it ignored the marker and starts as usual.
const marker = process.env.AGENT_HUB_NO_PROFILE_HUB;
if (!isUplink && marker) {
  let agyPid: number | undefined;
  try {
    agyPid = Number((JSON.parse(fs.readFileSync(marker, "utf8")) as { pid?: unknown }).pid);
  } catch {
    // No readable marker: not a resume's own server.
  }
  if (agyPid && agyPid === process.ppid) {
    console.error(`[agent-hub] not started: this is the profile's agent-hub server of a resumed agy turn (agy pid ${agyPid}, AGENT_HUB_NO_PROFILE_HUB); the resumed agent must not reach a second hub`);
    process.exit(0);
  }
  console.error(`[agent-hub] AGENT_HUB_NO_PROFILE_HUB is set but this process's parent (pid ${process.ppid}) is not the resumed agy it names; starting as usual`);
}
// `npx openprojects enable|disable <layer>` and `status` run the layer setup (src/setup.ts reads process.argv) and exit.
if (!isUplink && ["enable", "disable", "status"].includes(process.argv[2] ?? "")) {
  await import("./setup.js");
} else if (isUplink) {
  await import("./uplink.js");
} else {
  await import("./hub.js");
}
