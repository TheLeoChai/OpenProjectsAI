import { defineProvider, no, ok, type ProviderDescriptor } from "./descriptor.js";

/**
 * OpenCode as a recipient. The hub starts no OpenCode agents; it pushes into an `opencode
 * serve` session (wake.ts, session-daemon.ts). Contract section 2.5.
 */
const promptAsync = "POST /session/:id/prompt_async on opencode serve";

export const opencodeDescriptor: ProviderDescriptor = defineProvider({
  key: "opencode",
  label: "OpenCode",
  ops: {
    start_local: no("none", "the hub has no OpenCode adapter; it only pushes into an existing opencode serve session", { evidence: "config.ts has no opencode provider" }),
    start_cloud: no("none", "no cloud session"),
    resume: no("none", "the hub does not start or hold OpenCode sessions"),
    wake_idle: ok(promptAsync, "confirmed", { evidence: "wake.ts:64, session-daemon.ts:216 and their tests" }),
    deliver_running: ok(promptAsync, "confirmed", {
      evidence: "same call as wake_idle",
      steer: { supported: false, fallback: "queue", reason: "prompt_async has no mid-turn mode; the server decides when it is read" },
    }),
    notify: no("none", "no OpenCode turn-end event reaches the hub; the hub pushes out, nothing comes back"),
    status: no("none", "nothing queries OpenCode session state today"),
    stop: no("none", "the hub does not hold OpenCode processes"),
  },
  register: { hooks: [] },
});
