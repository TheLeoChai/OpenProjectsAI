import type { ProviderChannels } from "../wake.js";
import { createAntigravityChannels } from "./antigravity.js";
import { createClaudeChannels } from "./claude-channel.js";
import { createCodexChannels } from "./codex.js";

/**
 * Every provider's channels, loaded by the daemon when OPENPROJECTS_COMMS=1 (src/delivery/channels.ts).
 * One line per provider work package: WP3 Claude, WP4 Codex and Antigravity.
 */
export const channels: ProviderChannels[] = [createCodexChannels(), createAntigravityChannels(), createClaudeChannels()];
