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
    start_cloud: ok("codex cloud exec --env <ENV_ID> [--branch <b>] - (the query on stdin); codex cloud list, status, diff, apply", "unverified", {
      evidence: "subcommands exist in --help 0.165.0, marked experimental",
      test: "codex cloud exec --env <id> \"print hello\" then codex cloud status (needs a Codex Cloud environment on the ChatGPT account)",
    }),
    resume: ok("ACP session/resume or session/load on a hub-held adapter", "confirmed", {
      evidence: "agent-run.ts reattach(), production use",
      scope: "hub_started",
      elsewhere: { fallback: "none", reason: "see the alternatives: a thread the hub does not hold is resumed through the CLI" },
      alternatives: [
        {
          mechanism: "codex exec resume <SESSION_ID|thread name> \"<prompt>\" (prompt \"-\" reads stdin)",
          verified: "confirmed",
          evidence: "VR 3, --help; WP4 live test continues the same thread id (codex 0.165.0). `codex queue` has no --resume flag in 0.165.0, so a thread that is not loaded is resumed with exec resume, never with queue",
          scope: "any",
        },
        { mechanism: "codex fork <id> / codex exec fork", verified: "confirmed", evidence: "VR 3", scope: "any", note: "a new thread, not the same session" },
      ],
    }),
    wake_idle: ok("app-server turn/start with threadId on a thread the app-server shows loaded and idle (starts the turn at once)", "confirmed", {
      evidence:
        "WP4 live tests, real codex 0.165.0 (test/codex-channel.test.mjs), and a pty run of the real TUI: a TUI launched with `codex --remote ws://127.0.0.1:<port>` against `codex app-server --listen ws://127.0.0.1:<port>` has its threads loaded in that app-server, and a turn/start sent over the same socket woke the idle TUI, which displayed the turn. SessionStart, Stop and notify all fired in that TUI",
      scope: "hub_started",
      elsewhere: {
        fallback: "none",
        reason:
          "a plain hand-started `codex` TUI runs its app-server inside its own process, so there is nothing to start a turn in: it cannot be woken while idle. The channel reports 'cannot wake an idle hand-started Codex TUI', the message waits in the inbox and the thread's Stop hook delivers it on its next turn. Launch it attached (`codex --remote`, see docs/reference.md) to make it wakeable",
      },
      alternatives: [
        {
          mechanism: "codex queue --thread <uuid|name> --message \"<text>\" (the app-server picks it up on its own timer)",
          verified: "confirmed",
          evidence: "WP4 live test: starts a turn on an idle loaded thread about 9 s later, but exits 0 and runs nothing when no app-server holds the thread, so the channel does not use it to wake",
          scope: "any",
        },
        { mechanism: "ACP session/prompt", verified: "confirmed", evidence: "production use", scope: "hub_started" },
      ],
    }),
    deliver_running: ok("codex queue: queues behind the current turn", "confirmed", {
      evidence: "VR 3 docs",
      steer: {
        supported: true,
        mechanism: "ACP _session/steering (the adapter advertises _meta.steering.supported); app-server turn/steer",
        verified: "confirmed",
        evidence: "code, schema, reference.md Limits; app-server turn/steer exercised live in WP4 (the text reaches the model inside the running turn, which still ends once)",
        scope: "hub_started",
      },
      alternatives: [
        { mechanism: "Stop hook decision: block with reason as the new prompt", verified: "confirmed", evidence: "VR 3 docs" },
      ],
    }),
    notify: ok("notify = [node, <hook>.mjs] in config.toml, event agent-turn-complete with thread-id, turn-id, cwd, last-assistant-message", "confirmed", {
      evidence: "VR 3 docs and schema; exercised live in WP4: notify fires under codex exec with thread-id, turn-id and last-assistant-message, and the Stop hook (stdin session_id, stop_hook_active) continues the turn with decision block",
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
