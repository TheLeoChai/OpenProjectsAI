import type { ProviderChannels } from "../wake.js";
import { createAntigravityChannels } from "./antigravity.js";
import { createCodexChannels } from "./codex.js";

/**
 * The provider channels the daemon loads (delivery/channels.ts) when the communication contract is
 * on (AGENT_HUB_COMMS=1). Each provider work package adds its entry here; WP4 adds Codex and
 * Antigravity.
 */
export const channels: ProviderChannels[] = [createCodexChannels(), createAntigravityChannels()];
