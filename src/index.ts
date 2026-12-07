#!/usr/bin/env node
// Bootstrap: bring dist/ up to date, then load the hub from it. Import nothing else here — any
// module this file imports stays cached at its old version once dist/ has been replaced.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { startupUpdate } from "./self-update.js";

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
if (isUplink) {
  await import("./uplink.js");
} else {
  const update = await startupUpdate(path.dirname(fileURLToPath(import.meta.url)));
  try {
    await import("./hub.js");
  } finally {
    update.loaded();
  }
}
