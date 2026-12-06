import { defineProvider, ok, type ProviderDescriptor } from "./descriptor.js";

/**
 * Antigravity (`agy`). Contract section 2.3. Documentation only until the CLI is signed in on
 * this machine, so most rows are unverified and each names the test to run then.
 */
export const antigravityDescriptor: ProviderDescriptor = defineProvider({
  key: "antigravity",
  label: "Google Antigravity CLI",
  ops: {
    start_local: ok("ACP: agy acp spawned by the hub, session/new", "confirmed", {
      evidence: "docs (acp subcommand) and config.ts",
      alternatives: [{ mechanism: "agy -p \"<prompt>\" --output-format stream-json", verified: "confirmed", evidence: "VR 4 docs" }],
    }),
    start_cloud: ok("agy --remote-agent \"<prompt>\" (CLI 1.4.12+)", "unverified", {
      evidence: "VR 4 docs",
      test: "agy --remote-agent -p \"print hello\" after sign-in",
    }),
    resume: ok("agy --conversation <id> (--resume is an alias of it in 1.5.22); -c continues the latest", "confirmed", {
      evidence: "VR 4 docs; agy 1.5.22 --help lists --resume as an alias of --conversation",
      alternatives: [
        {
          mechanism: "ACP session/load",
          verified: "confirmed",
          evidence: "agy 1.5.22 acp initialize (WP4 test, no sign-in needed): loadSession true; sessionCapabilities resume, load, list, close",
          scope: "hub_started",
        },
      ],
    }),
    wake_idle: ok("ACP session/prompt on the hub-held session", "unverified", {
      evidence: "ACP spec",
      test: "agent_ask(provider: \"antigravity\") then a second agent_send, once signed in",
      scope: "hub_started",
      elsewhere: {
        fallback: "deliver_running",
        reason: "no way documented to start a turn in a TUI session; queue with the Stop-hook drain, then resume. Unverified negative: try agy --conversation <id> -p \"<msg>\" with a TUI open",
      },
    }),
    deliver_running: ok("Stop hook \"continue\" with reason injected as a system message; continuationActive guards loops", "unverified", {
      evidence: "VR 4 docs",
      test: "a Stop hook that writes a file, run agy -p \"say APPLE\" (a forum report says hooks did not fire on IDE 1.107.0)",
      steer: {
        supported: false,
        fallback: "queue",
        reason: "agy acp initialize (1.5.22) advertises no _meta.steering, so a running turn cannot be steered; the message waits for the Stop hook",
        verified: "confirmed",
        evidence: "WP4 test reads agentCapabilities from a real agy acp initialize",
      },
    }),
    notify: ok("Stop hook POSTs to the daemon", "unverified", {
      evidence: "docs",
      test: "same Stop hook reliability test as deliver_running",
      alternatives: [
        {
          mechanism: "PreToolUse hook for waiting_input (no PermissionRequest event documented)",
          verified: "unverified",
          test: "run a tool that asks permission under -p and see which hook fires",
        },
      ],
    }),
    status: ok("agy conversations list", "unverified", {
      evidence: "docs",
      test: "run it with a TUI open and see whether it reports loaded or running; liveness otherwise from the hook-reported pid",
    }),
    stop: ok("process-tree kill of the ACP adapter", "unverified", {
      evidence: "agent-run.ts:425",
      test: "agy --help after install for a stop command (none documented for a Remote Agent)",
      scope: "hub_started",
      elsewhere: { fallback: "none", reason: "no documented stop for a session the hub does not hold or for a Remote Agent" },
    }),
  },
  register: {
    hooks: [
      { event: "Stop", file: "~/.gemini/config/hooks.json", purpose: "post the turn end; drain unread messages as the queue fallback", verified: "unverified", test: "Stop hook writes a file under agy -p" },
      { event: "SessionStart", file: "~/.gemini/config/hooks.json", purpose: "register conversation id, cwd and pid", verified: "unverified", test: "hook fires on agy start" },
    ],
  },
  cloud: {
    callback: "mcp_over_tunnel",
    callbackFallback: "webhook_relay",
    callbackVerified: "unverified",
    callbackTest: "notes/v7 3: remote Streamable HTTP MCP with headers on a Remote Agent, and its egress rules",
    deliver: ok("agy --remote-agent --conversation=<id> reattaches to a remote conversation", "unverified", {
      evidence: "docs",
      test: "after sign-in, whether -p \"<msg>\" with it queues a message",
    }),
    needs: ["an Antigravity sign-in with Remote Agents enabled", "cloudflared tunnel, or the GitHub webhook relay (contract 4.3)"],
  },
});
