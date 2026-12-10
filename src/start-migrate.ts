// Imported first by the process entry points (src/index.ts, src/daemon-entry.ts): at start, `~/.agent-hub` is moved to
// `~/.openprojects` once. Nothing else moves folders; every other lookup only reads (src/names.ts hubDirIn).
import { migrateHubDir } from "./names.js";

migrateHubDir();
