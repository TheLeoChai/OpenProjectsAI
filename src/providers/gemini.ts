import { defineProvider, no, ok, type ProviderDescriptor } from "./descriptor.js";

/** Gemini CLI. Contract section 2.4. Not installed on this machine, so nothing here was run. */
export const geminiDescriptor: ProviderDescriptor = defineProvider({
  key: "gemini",
  label: "Google Gemini CLI",
  ops: {
    start_local: ok("ACP: npx @google/gemini-cli --experimental-acp, session/new", "confirmed", {
      evidence: "config.ts",
      alternatives: [{ mechanism: "gemini -p", verified: "unverified", test: "find an official page for headless -p, or run it once installed" }],
    }),
    start_cloud: no("none", "no cloud session; Jules is a separate product with a fixed MCP partner list", { evidence: "contract 2.4" }),
    resume: ok("gemini --resume <uuid|n>; --list-sessions", "confirmed", { evidence: "notes/v134 C docs" }),
    wake_idle: ok("ACP session/prompt on the hub-held session", "unverified", {
      evidence: "ACP spec",
      test: "agent_ask(provider: \"gemini\") then a second agent_send, once installed",
      scope: "hub_started",
      elsewhere: { fallback: "deliver_running", reason: "no way documented to start a turn in an idle interactive session; queue with the hook, then resume" },
    }),
    deliver_running: ok("AfterAgent hook decision: deny with reason as the new prompt (the Stop equivalent)", "confirmed", {
      evidence: "docs",
      steer: { supported: false, fallback: "queue", reason: "no mid-turn injection documented", verified: "unverified", test: "read _meta.steering.supported from the ACP initialize once installed" },
    }),
    notify: ok("AfterAgent, Notification and SessionEnd hooks", "confirmed", { evidence: "docs" }),
    status: ok("process table: is the pid alive", "unverified", {
      evidence: "process-table.ts",
      test: "no provider listing known; check gemini --help for a sessions status command once installed",
    }),
    stop: ok("process-tree kill", "confirmed", { evidence: "agent-run.ts:425" }),
  },
  register: {
    hooks: [
      { event: "AfterAgent", file: "~/.gemini/settings.json", purpose: "post the turn end; drain unread messages as the queue fallback", verified: "unverified", test: "confirm the hooks file location against the Gemini CLI hooks docs" },
      { event: "Notification", file: "~/.gemini/settings.json", purpose: "post waiting_input", verified: "unverified", test: "same" },
      { event: "SessionEnd", file: "~/.gemini/settings.json", purpose: "post completed", verified: "unverified", test: "same" },
    ],
  },
});
