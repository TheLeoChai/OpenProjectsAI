#!/usr/bin/env node
// Bootstrap: bring dist/ up to date, then load the hub from it. Import nothing else here — any
// module this file imports stays cached at its old version once dist/ has been replaced.
import path from "node:path";
import { fileURLToPath } from "node:url";
import { startupUpdate } from "./self-update.js";

const isUplink = process.env.AGENT_HUB_MODE === "uplink";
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
