// Imported at the top of a test file whose code reaches the hub's config (src/channels/provider-env.ts reads
// providers.<name>.env from AGENT_HUB_CONFIG): points AGENT_HUB_CONFIG at an empty config in a temp folder for the whole
// test process, so no test reads the person's real ~/.agent-hub/config.json. A test that needs providers sets its own
// file and puts this one back afterwards.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-hub-test-config-"));
export const TEMP_HUB_CONFIG = path.join(dir, "config.json");
fs.writeFileSync(TEMP_HUB_CONFIG, "{}\n");
process.env.AGENT_HUB_CONFIG = TEMP_HUB_CONFIG;
process.on("exit", () => fs.rmSync(dir, { recursive: true, force: true }));
