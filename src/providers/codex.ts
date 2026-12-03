import { defineProvider, no, ok, type ProviderDescriptor } from "./descriptor.js";

/** Codex CLI. Contract section 2.2. */
export const codexDescriptor: ProviderDescriptor = defineProvider({
  key: "codex",
  label: "OpenAI Codex CLI",
  ops: {
    start_local: ok("ACP: codex-acp spawned by the hub, session/new", "confirmed", {
      evidence: "config.ts, production use",
      alternatives: [{ mechanism: "codex exec \"<prompt>\" --json", verified: "confirmed", evidence: "--help" }],
    }),
    start_cloud: ok("codex cloud exec --env <ENV_ID> [--branch <b>] \"<query>\"; codex cloud list, status, diff, apply", "unverified", {
      evidence: "subcommands exist in --help 0.165.0, marked experimental",
      test: "codex cloud exec --env <id> \"print hello\" then codex cloud status (needs a Codex Cloud environment on the ChatGPT account)",
    }),
    resume: ok("ACP session/resume or session/load on a hub-held adapter", "confirmed", {
      evidence: "agent-run.ts reattach(), production use",
      scope: "hub_started",
      elsewhere: { fallback: "none", reason: "see the alternatives: a thread the hub does not hold is resumed through the CLI" },
      alternatives: [
        { mechanism: "codex exec resume <SESSION_ID|thread name> \"<prompt>\"; --last", verified: "confirmed", evidence: "VR 3, --help", scope: "any" },
        { mechanism: "codex queue --thread <uuid|name> --message \"<text>\" --resume; needs the local app-server daemon", verified: "confirmed", evidence: "VR 3 docs", scope: "any" },
        { mechanism: "codex fork <id> / codex exec fork", verified: "confirmed", evidence: "VR 3", scope: "any", note: "a new thread, not the same session" },
      ],
    }),
    wake_idle: ok("codex queue --thread <uuid|name> --message \"<text>\"; queued items start when the thread is idle", "unverified", {
      evidence: "source PR #28267",
      test: "start codex in a throwaway dir, let it go idle, run codex queue --thread <id> --message \"reply KIWI\", watch the TUI (0.165.0's app-server schema has thread/queue/changed but no thread/queue/add)",
      alternatives: [
        { mechanism: "app-server turn/start with threadId on a loaded thread", verified: "unverified", test: "same test over the app-server websocket", scope: "any" },
        { mechanism: "ACP session/prompt", verified: "confirmed", evidence: "production use", scope: "hub_started" },
      ],
    }),
    deliver_running: ok("codex queue: queues behind the current turn", "confirmed", {
      evidence: "VR 3 docs",
      steer: {
        supported: true,
        mechanism: "ACP _session/steering (the adapter advertises _meta.steering.supported); app-server turn/steer",
        verified: "confirmed",
        evidence: "code, schema, reference.md Limits",
        scope: "hub_started",
      },
      alternatives: [
        { mechanism: "Stop hook decision: block with reason as the new prompt", verified: "confirmed", evidence: "VR 3 docs" },
      ],
    }),
    notify: ok("notify = [node, <hook>.mjs] in config.toml, event agent-turn-complete with thread-id, turn-id, cwd, last-assistant-message", "confirmed", {
      evidence: "VR 3 docs and schema; not yet exercised live",
      alternatives: [
        { mechanism: "Stop hook", verified: "confirmed", evidence: "VR 3 docs" },
        { mechanism: "app-server turn/completed notification on a hub-held connection", verified: "confirmed", evidence: "schema", scope: "hub_started" },
        { mechanism: "PermissionRequest hook for waiting_input", verified: "confirmed", evidence: "notes/v134 B" },
      ],
    }),
    status: ok("app-server thread/loaded/list, thread/list, ThreadStatus (notLoaded, idle, ...)", "confirmed", {
      evidence: "schema; codex agents is a TUI with no --json",
    }),
    stop: ok("app-server turn/interrupt", "confirmed", {
      evidence: "schema",
      alternatives: [{ mechanism: "process-tree kill for an ACP adapter", verified: "confirmed", evidence: "agent-run.ts:425", scope: "hub_started" }],
    }),
  },
  register: {
    hooks: [
      { event: "agent-turn-complete (notify)", file: "~/.codex/config.toml", purpose: "post thread-id and last-assistant-message to the daemon", verified: "confirmed" },
      { event: "SessionStart", file: "~/.codex/hooks.json", purpose: "register thread-id, cwd and pid with channel codex_queue", verified: "confirmed" },
      { event: "Stop", file: "~/.codex/hooks.json", purpose: "drain unread messages as the queue fallback", verified: "confirmed" },
      { event: "PermissionRequest", file: "~/.codex/hooks.json", purpose: "post waiting_input", verified: "confirmed" },
    ],
  },
  cloud: {
    callback: "webhook_relay",
    callbackVerified: "unverified",
    callbackTest: "notes/v7 2a: whether MCP servers are exposed in Codex cloud tasks; until then the relay, last resort one bounded codex cloud status per wake",
    deliver: no("start_cloud", "no documented way to message a running cloud task; a follow-up is a new task", {
      verified: "unverified",
      test: "read codex cloud --help for a send or follow-up subcommand",
    }),
    needs: ["a Codex Cloud environment on the ChatGPT account", "the GitHub webhook relay (contract 4.3)"],
  },
});
