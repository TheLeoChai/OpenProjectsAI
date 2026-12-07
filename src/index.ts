#!/usr/bin/env node
// Bootstrap: bring dist/ up to date, then load the hub from it. Import nothing else here — any
// module this file imports stays cached at its old version once dist/ has been replaced.
import path from "node:path";
import { fileURLToPath } from "node:url";
import { startupUpdate } from "./self-update.js";

const isUplink = process.env.AGENT_HUB_MODE === "uplink";
// Set by the daemon on a headless agy resume of a hub-started agent (src/profile-mcp.ts NO_PROFILE_HUB_ENV): agy starts
// every MCP server of the profile, and this hub is one the live worker never had. Its calls are also denied there.
if (!isUplink && process.env.AGENT_HUB_NO_PROFILE_HUB === "1") {
  console.error("[agent-hub] not started: this process is a profile agent-hub inside a resumed agent (AGENT_HUB_NO_PROFILE_HUB=1)");
  process.exit(0);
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
