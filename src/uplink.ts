import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { HUB_VERSION } from "./build-info.js";
import { SessionClient } from "./session-client.js";

/**
 * Lightweight MCP server injected into every spawned subagent (`AGENT_HUB_MODE=uplink`).
 * Exposes ONLY safe upward-communication tools so any subagent — regardless of provider
 * or CLI — can message back to its parent session, check parent replies, and inspect its
 * own place in the cross-CLI session tree.
 */
const selfSessionId = process.env.AGENT_HUB_SELF_SESSION_ID ?? "";
const parentSessionId = process.env.AGENT_HUB_PARENT_SESSION_ID ?? "";
const daemonUrl = process.env.AGENT_HUB_DAEMON_URL ?? "";
const daemonToken = process.env.AGENT_HUB_DAEMON_TOKEN ?? "";

const client = daemonUrl && daemonToken ? new SessionClient(daemonUrl, daemonToken) : null;
const server = new McpServer({ name: "agent-hub-uplink", version: HUB_VERSION });

function json(value: unknown) {
  return { content: [{ type: "text" as const, text: JSON.stringify(value, null, 2) }] };
}
function fail(message: string) {
  return { isError: true, content: [{ type: "text" as const, text: message }] };
}

server.registerTool(
  "parent_message",
  {
    title: "Send a message to your parent session",
    description:
      "Send a structured update, question, blocker, or final result back to the parent session " +
      "that spawned you. Set wait_for_reply: true to pause until your parent replies.",
    inputSchema: {
      kind: z
        .enum(["progress", "question", "blocker", "result"])
        .default("progress")
        .describe("Message type: progress, question, blocker, or result."),
      message: z.string().min(1).describe("Message content to deliver to your parent session."),
      wait_for_reply: z
        .boolean()
        .optional()
        .describe("When true, wait until the parent responds via child_reply (up to timeout_s)."),
      timeout_s: z
        .number()
        .int()
        .min(1)
        .max(1800)
        .optional()
        .describe("Max seconds to wait for a reply when wait_for_reply is true (default 120)."),
    },
  },
  async (args) => {
    if (!client) return fail("uplink not configured: missing AGENT_HUB_DAEMON_URL or AGENT_HUB_DAEMON_TOKEN");
    if (!selfSessionId || !parentSessionId) {
      return fail("uplink missing session identity (AGENT_HUB_SELF_SESSION_ID / AGENT_HUB_PARENT_SESSION_ID)");
    }
    try {
      const sent = await client.sendMessage({
        from_session_id: selfSessionId,
        to_session_id: parentSessionId,
        kind: args.kind,
        body: args.message,
      });
      if (!args.wait_for_reply) {
        return json({
          ok: true,
          msg_id: sent.message.msg_id,
          to_session_id: parentSessionId,
          delivered: sent.delivered,
          detail: sent.detail,
        });
      }
      await client.updateSession(selfSessionId, { status: "awaiting_reply" }).catch(() => undefined);
      const waited = await client.waitForReply(sent.message.msg_id, args.timeout_s ?? 120);
      await client.updateSession(selfSessionId, { status: "active" }).catch(() => undefined);
      return json({
        ok: true,
        msg_id: sent.message.msg_id,
        to_session_id: parentSessionId,
        delivered: sent.delivered,
        timed_out: waited.timed_out,
        reply: waited.reply,
      });
    } catch (e) {
      return fail(e instanceof Error ? e.message : String(e));
    }
  },
);

server.registerTool(
  "parent_inbox",
  {
    title: "Read messages from your parent session",
    description: "Check for replies or new instructions sent by your parent session.",
    inputSchema: {
      unread_only: z.boolean().optional().describe("Default true: return only unacknowledged messages."),
      ack: z.boolean().optional().describe("When true, acknowledge returned messages."),
    },
  },
  async (args) => {
    if (!client || !selfSessionId) return fail("uplink not configured");
    try {
      const unreadOnly = args.unread_only ?? true;
      const { messages } = await client.getInbox(selfSessionId, unreadOnly);
      if (args.ack) {
        await Promise.allSettled(messages.map((m) => client.ackMessage(m.msg_id)));
      }
      return json({ session_id: selfSessionId, messages });
    } catch (e) {
      return fail(e instanceof Error ? e.message : String(e));
    }
  },
);

server.registerTool(
  "session_whoami",
  {
    title: "Inspect this subagent's session identity and parent hierarchy",
    description: "Returns this subagent's session_id, parent_session_id, and ancestor chain.",
    inputSchema: {},
  },
  async () => {
    if (!client || !selfSessionId) {
      return json({
        session_id: selfSessionId || null,
        parent_session_id: parentSessionId || null,
        connected: false,
      });
    }
    try {
      const tree = await client.getTree(selfSessionId);
      return json({ connected: true, ...tree });
    } catch (e) {
      return fail(e instanceof Error ? e.message : String(e));
    }
  },
);

const transport = new StdioServerTransport();
const exit = () => process.exit(0);
process.stdin.on("close", exit);
process.stdin.on("end", exit);
transport.onclose = exit;
await server.connect(transport);
