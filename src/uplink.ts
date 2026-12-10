import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { HUB_VERSION } from "./build-info.js";
import { SessionClient } from "./session-client.js";
import { SEND_NOTIFY, requireComms, sendByName } from "./comms.js";

/**
 * Lightweight MCP server injected into every spawned subagent (`OPENPROJECTS_MODE=uplink`).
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
        // Failure only: a delivery receipt or a turn-end notice would each wake this agent for another turn.
        notify: ["failed"],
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

// Only with the communication contract on: without it the daemon would refuse every call.
if (process.env.AGENT_HUB_COMMS === "1") {
  server.registerTool(
    "peer_send",
    {
      title: "Send a message to any other agent by name",
      description:
        "Message any registered agent, on any provider, by name (name, name@provider, name@provider:account, " +
        "or session:<id>). An idle agent is woken, a running one gets it at its next turn end. Unknown or " +
        "ambiguous names are refused with the names to use instead; nothing is queued for them. The answer " +
        "arrives later as a message to you (read it with parent_inbox, or it wakes you if your CLI can be woken), " +
        "so do not wait for it here. reply_to answers a message by its msg_id. notify_on (turn_end, done, failure) " +
        "chooses which of the recipient's events are delivered back to you. For your parent, parent_message is simpler. " +
        "Needs the hub's daemon to run with AGENT_HUB_COMMS=1.",
      inputSchema: {
        to: z.string().min(1).describe("Who to message: a name, name@provider[:account], or session:<id>."),
        message: z.string().min(1).describe("The message."),
        reply_to: z.string().optional().describe("msg_id of the message this answers."),
        notify_on: z.array(z.enum(SEND_NOTIFY)).optional().describe("Events of the recipient to be told about. Default: failure only; the reply arrives as a message anyway. turn_end and done are opt-in."),
        msg_id: z.string().min(8).optional().describe("This send's idempotency key. Made for you if omitted. If a send ends 'unknown, msg_id X', send again with that id: it is stored once."),
      },
    },
    async (args) => {
      if (!client || !selfSessionId) return fail("uplink not configured: missing the daemon address or AGENT_HUB_SELF_SESSION_ID");
      try {
        await requireComms(client);
        return json(
          await sendByName(client, {
            from: selfSessionId,
            to: args.to,
            message: args.message,
            replyTo: args.reply_to,
            notifyOn: args.notify_on,
            msgId: args.msg_id,
          }),
        );
      } catch (e) {
        return fail(e instanceof Error ? e.message : String(e));
      }
    },
  );
}

server.registerTool(
  "parent_inbox",
  {
    title: process.env.AGENT_HUB_COMMS === "1" ? "Read messages sent to you" : "Read messages from your parent session",
    description:
      process.env.AGENT_HUB_COMMS === "1"
        ? "Read messages addressed to this session: replies and instructions from your parent, and messages " +
          "or event notices from other agents (peer_send). Unread only by default."
        : "Check for replies or new instructions sent by your parent session.",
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
