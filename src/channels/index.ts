import type { ProviderChannels } from "../wake.js";
import { createClaudeChannels } from "./claude-channel.js";

/**
 * Every provider's channels, loaded by the daemon when AGENT_HUB_COMMS=1 (src/delivery/channels.ts).
 * One line per provider work package.
 */
export const channels: ProviderChannels[] = [createClaudeChannels()];
