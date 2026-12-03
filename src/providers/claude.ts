import os from "node:os";
import path from "node:path";
import type { ProviderConfig } from "../types.js";
import { defineProvider, ok, type AccountRef, type ProviderDescriptor } from "./descriptor.js";

/**
 * Claude Code, every account. Contract section 2.1.
 *
 * An account is a Claude config directory, chosen with CLAUDE_CONFIG_DIR. The built-in
 * `claude` provider entry is the main account; any other provider entry that sets
 * CLAUDE_CONFIG_DIR (`example` in ~/.agent-hub/config.json) is another account, and every
 * operation below holds for it. Its hooks have to be installed separately (gap G12), which
 * is why the hook files are per `{configDir}`.
 */
function normDir(dir: string): string {
  // Same directory however it is written: separators and trailing slashes are folded on every
  // OS (a config.json written on Windows is read on Linux in CI); case only where the file
  // system ignores it.
  const expanded = dir.replace(/^~(?=$|[\\/])/, os.homedir()).replace(/\\/g, "/");
  const normal = path.posix.normalize(expanded).replace(/(?<=.)\/+$/, "");
  return process.platform === "win32" ? normal.toLowerCase() : normal;
}

export function claudeAccounts(providers: Record<string, ProviderConfig>): AccountRef[] {
  const defaultDir = path.join(os.homedir(), ".claude");
  const mainDirRaw = providers.claude?.env?.CLAUDE_CONFIG_DIR;
  const mainDir = normDir(mainDirRaw ?? defaultDir);
  const accounts: AccountRef[] = [
    {
      id: "main",
      providerKey: "claude",
      env: mainDirRaw ? { CLAUDE_CONFIG_DIR: mainDirRaw } : {},
      configDir: mainDirRaw ?? defaultDir,
    },
  ];
  const seen = new Set([mainDir]);
  for (const [name, cfg] of Object.entries(providers)) {
    const dir = cfg.env?.CLAUDE_CONFIG_DIR;
    if (name === "claude" || !dir) continue;
    const norm = normDir(dir);
    if (seen.has(norm)) continue;
    seen.add(norm);
    accounts.push({ id: name, providerKey: name, env: { CLAUDE_CONFIG_DIR: dir }, configDir: dir });
  }
  return accounts;
}

export const claudeDescriptor: ProviderDescriptor = defineProvider({
  key: "claude",
  label: "Claude Code",
  accounts: claudeAccounts,
  ops: {
    start_local: ok("ACP: claude-agent-acp spawned by the hub, session/new", "confirmed", {
      evidence: "config.ts, production use",
      alternatives: [
        { mechanism: "claude --bg \"<prompt>\" in a trusted workspace; returns a short id and the full session id", verified: "confirmed", evidence: "VR 2; refused in an untrusted cwd" },
        {
          mechanism: "claude -p --input-format stream-json --output-format stream-json",
          verified: "unverified",
          test: "pipe two user messages and see two results",
        },
      ],
    }),
    start_cloud: ok("claude --cloud \"<description>\" from a checkout; --environment <id>; --output-format json returns {ok, session_id, url}", "confirmed", {
      evidence: "docs claude-code-on-the-web.md; example's 18 Nov test on both accounts",
    }),
    resume: ok("ACP session/resume or session/load on a hub-held adapter", "confirmed", {
      evidence: "agent-run.ts reattach(), production use",
      scope: "hub_started",
      elsewhere: { fallback: "none", reason: "see the alternatives: a session the hub does not hold is resumed through the CLI" },
      alternatives: [
        { mechanism: "claude --bg --resume <full-id> \"<msg>\"; continues under the same id", verified: "confirmed", evidence: "VR 2 live", scope: "any" },
        { mechanism: "claude -p --resume <id> \"<msg>\"", verified: "confirmed", evidence: "VR 2", scope: "any" },
      ],
    }),
    wake_idle: ok("inbox socket: named pipe CLAUDE_CODE_MESSAGING_SOCKET, auth line with CLAUDE_CODE_MESSAGING_TOKEN, then the message; an idle receiver starts a new turn", "unverified", {
      evidence: "VR 1 SendMessage live test; docs cross-session-messaging.md",
      test: "node script connects to its own session's pipe, sends the auth line and one JSON line, sees the message appear (the line schema after auth is the unverified part)",
      alternatives: [
        { mechanism: "ACP session/prompt on the hub-held session", verified: "confirmed", evidence: "production use", scope: "hub_started" },
        { mechanism: "asyncRewake hook in the session that exits 2", verified: "confirmed", evidence: "docs hooks.md" },
      ],
      note: "never claude --bg --resume on a running session: it starts a copy (VR 2)",
    }),
    deliver_running: ok("socket message, read between tool calls during an active turn", "confirmed", {
      evidence: "docs cross-session-messaging.md",
      steer: {
        supported: false,
        fallback: "cancel_and_reprompt",
        reason: "the Claude adapter does not advertise _meta.steering.supported",
        evidence: "agent-run.ts:637",
      },
      alternatives: [
        { mechanism: "Stop hook returning {decision: block, reason: <envelope>} after asking the daemon for unread messages; stop_hook_active guards loops, 8-continuation cap", verified: "confirmed", evidence: "VR 1 live" },
      ],
      note: "a receiver in bypass-permissions mode holds socket messages for approval unless the sender identifies as bypassing; --bare sessions bind no socket; a -p worker needs crossSessionInbound: accept",
    }),
    notify: ok("Stop hook POSTs {session_id, last_assistant_message, cwd} to the daemon", "confirmed", {
      evidence: "VR 1 hook stdin keys",
      alternatives: [
        { mechanism: "Notification hook (permission_prompt, idle_prompt, agent_needs_input) and PermissionRequest hook for waiting_input", verified: "confirmed", evidence: "docs hooks.md" },
        { mechanism: "SendMessage(notify_when_idle), Claude to Claude only", verified: "confirmed", evidence: "docs", note: "unusable from other providers" },
      ],
    }),
    status: ok("claude agents --json: pid, kind, sessionId, name, status (busy, waiting, idle), waitingFor", "confirmed", {
      evidence: "own test 2 Dec 2026, eight live sessions",
    }),
    stop: ok("claude stop <id> for background sessions", "confirmed", {
      evidence: "--help",
      alternatives: [{ mechanism: "ACP close plus process-tree kill for hub agents", verified: "confirmed", evidence: "agent-run.ts:425", scope: "hub_started" }],
    }),
  },
  register: {
    hooks: [
      { event: "SessionStart", file: "{configDir}/settings.json", purpose: "register session_id, cwd, pid and the messaging socket and token", verified: "confirmed" },
      { event: "Stop", file: "{configDir}/settings.json", purpose: "post the turn end; drain unread messages as the queue fallback", verified: "confirmed" },
      { event: "Notification", file: "{configDir}/settings.json", purpose: "post waiting_input", verified: "confirmed" },
    ],
  },
  cloud: {
    callback: "mcp_over_tunnel",
    callbackFallback: "webhook_relay",
    callbackVerified: "unverified",
    callbackTest: "cloudflare-setup.md step 8: a cloud session calls the hub through the tunnel",
    deliver: ok("claude -p \"<msg>\" --cloud <session-id> queues a message into the cloud session and exits", "confirmed", {
      evidence: "docs; example's 18 Nov test",
    }),
    needs: ["cloudflared and a named tunnel to the hub MCP endpoint", "repo .mcp.json entry with headers for the tunnel", "a Claude cloud environment id"],
  },
});
