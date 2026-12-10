import { pathToFileURL } from "node:url";
import type { ProviderChannels } from "../wake.js";

/**
 * Provider channels for the delivery ladder. The provider work packages (Claude, Codex,
 * Antigravity, cloud) put their modules under `src/channels/` and export the lot from
 * `src/channels/index.ts`:
 *
 *     export const channels: ProviderChannels[] = [claudeChannels, codexChannels, ...];
 *
 * `daemon-entry` calls this to load them. Until that file exists the daemon runs with only the
 * channels it provides itself (websocket, OpenCode HTTP, webhook) and the inbox, and says so.
 * A module that exists but fails to load is reported and skipped: a broken provider must not
 * stop the daemon that every other provider's messages go through.
 */
export async function loadChannels(log: (m: string) => void = console.error): Promise<ProviderChannels[]> {
  // The specifier is a variable so the build does not require the file to exist yet.
  // OPENPROJECTS_CHANNELS_MODULE (an absolute path) loads another module instead: how the tests drive the
  // daemon-entry process with a fake provider.
  const override = process.env.AGENT_HUB_CHANNELS_MODULE;
  const specifier = override ? pathToFileURL(override).href : "../channels/index.js";
  let mod: { channels?: unknown; default?: unknown };
  try {
    mod = (await import(specifier)) as typeof mod;
  } catch (e) {
    const code = (e as NodeJS.ErrnoException)?.code;
    if (!override && code === "ERR_MODULE_NOT_FOUND" && String((e as Error).message).includes("channels")) {
      log("[session-daemon] no provider channels installed (src/channels/index.ts); using the built-in channels and the inbox only");
    } else {
      log(`[session-daemon] provider channels failed to load: ${e instanceof Error ? e.message : String(e)}`);
    }
    return [];
  }
  const list = mod.channels ?? mod.default;
  if (!Array.isArray(list)) {
    log("[session-daemon] src/channels/index.ts must export `channels: ProviderChannels[]`");
    return [];
  }
  return list.filter((p): p is ProviderChannels => {
    const ok = typeof p === "object" && p !== null && typeof (p as ProviderChannels).key === "string";
    if (!ok) log("[session-daemon] ignoring a provider channels entry without a key");
    return ok;
  });
}
