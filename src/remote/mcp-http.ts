import http from "node:http";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { z } from "zod";
import { timingSafeEqual } from "node:crypto";
import { HUB_VERSION } from "../build-info.js";
import { fenceUntrustedBody } from "../delivery/envelope-text.js";
import type { SessionRecord } from "../session-db.js";
import { BodyTooLargeError, clientKey, readRawBody, sendJson, type ExtensionContext } from "./http.js";
import { RateLimiter, bearerFrom, hashToken, verifyBearer, type RemoteCaller, type RemoteConfig } from "./callers.js";
import type { AuditLog } from "./audit.js";
import type { InFlight } from "./kill.js";
import { tryNormalizeRepoId } from "./repo.js";

/**
 * The hub MCP for cloud lanes: Streamable HTTP, stateless, JSON responses. Every request is one
 * short request and response (Cloudflare's proxy gives up at 125 s), so no stream is ever held
 * open and there is nothing to heartbeat. Each request builds a server holding only the tools
 * its caller was granted; a tool that is not granted does not exist for that caller.
 */

export const MCP_PATH = "/mcp";
const MAX_BODY_BYTES = 1024 * 1024;
const FAILED_AUTH_PER_MIN = 20;
/** Failures across every address: the backstop for a client that rotates addresses to get fresh budgets. */
const GLOBAL_FAILED_AUTH_PER_MIN = 300;

export interface RemoteMcpOptions {
  config: () => RemoteConfig;
  killSwitch: () => boolean;
  audit: AuditLog;
  inFlight?: InFlight;
}

/** The repository a lane belongs to, as recorded when it was summoned (a full identity, never a directory name). Unknown = none = never allowed. */
export function projectOf(s: SessionRecord): string | null {
  return tryNormalizeRepoId(s.channel_endpoint?.project);
}

const text = (value: unknown) => ({ content: [{ type: "text" as const, text: JSON.stringify(value, null, 2) }] });
const fail = (message: string) => ({ isError: true, content: [{ type: "text" as const, text: message }] });
/** One answer for "no such lane" and "not your lane": a caller learns nothing about sessions outside its allowlist. */
const NO_LANE = "no such cloud lane for this token; pass the lane id from your dispatch prompt";
const NOT_ALLOWED = "that address is unknown, or it is not your parent session or a sibling lane under this token's repositories";
const SWITCHED_OFF = "remote access is switched off";

export class RemoteMcp {
  private readonly rates = new RateLimiter();
  private readonly authFailures = new RateLimiter();
  private readonly globalFailures = new RateLimiter();

  constructor(
    private readonly ctx: ExtensionContext,
    private readonly opts: RemoteMcpOptions,
  ) {}

  async handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const who = clientKey(req);
    const refuse = (status: number, error: string, headers: Record<string, string> = {}, caller?: string) => {
      this.opts.audit.write({ caller: caller ?? "unauthenticated", tool: "mcp", project: null, outcome: "denied", detail: `${status} ${error}`, source: who });
      sendJson(res, status, { error }, headers);
    };

    if (this.opts.killSwitch()) return refuse(503, SWITCHED_OFF);

    // Authenticate first. A valid token is never held back by failures from the same address (a shared
    // egress IP must not lock out a legitimate lane); only failed attempts are throttled.
    const cfg = this.opts.config();
    const token = bearerFrom(req.headers.authorization);
    const verdict = token ? verifyBearer(token, cfg.callers) : ({ error: "invalid" } as const);
    if ("error" in verdict) {
      const perKey = this.authFailures.blocked(who, FAILED_AUTH_PER_MIN);
      const global = this.globalFailures.blocked("all", GLOBAL_FAILED_AUTH_PER_MIN);
      if (perKey.blocked || global.blocked) {
        const retry = Math.max(perKey.blocked ? perKey.retryAfterS : 1, global.blocked ? global.retryAfterS : 1);
        return refuse(429, "too many failed attempts", { "retry-after": String(retry) });
      }
      this.authFailures.record(who);
      this.globalFailures.record("all");
      return refuse(401, verdict.error === "expired" ? "token expired" : "unauthorized", { "www-authenticate": 'Bearer realm="agent-hub"' });
    }
    const caller = verdict.caller;

    const rate = this.rates.take(caller.id, caller.rate_limit_per_min);
    if (!rate.ok) return refuse(429, "rate limit exceeded", { "retry-after": String(rate.retryAfterS) }, caller.id);

    if (req.method !== "POST") return refuse(405, "stateless endpoint: POST only", { allow: "POST" }, caller.id);

    let parsed: unknown;
    try {
      const raw = await readRawBody(req, MAX_BODY_BYTES);
      parsed = JSON.parse(raw.toString("utf8"));
    } catch (e) {
      if (e instanceof BodyTooLargeError) return refuse(413, "request too large", {}, caller.id);
      return refuse(400, "body is not JSON", {}, caller.id);
    }
    if (this.opts.killSwitch()) return refuse(503, SWITCHED_OFF, {}, caller.id);

    const server = this.buildServer(caller);
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    const forget = this.opts.inFlight?.add(res, () => {
      void transport.close();
      void server.close();
    });
    res.on("close", () => {
      forget?.();
      void transport.close();
      void server.close();
    });
    try {
      await server.connect(transport);
      await transport.handleRequest(req, res, parsed);
    } catch (e) {
      this.opts.audit.write({ caller: caller.id, tool: "mcp", project: null, outcome: "error", detail: e instanceof Error ? e.message.slice(0, 120) : "transport error" });
      sendJson(res, 500, { error: "internal error" });
    }
  }

  /**
   * The lane a caller names. The id the dispatch prompt hands out is `<agent id>.<lane key>`: the key is a random
   * secret minted when the lane was summoned, known to that lane (and its parent) and stored only as a hash. One
   * token covers many lanes, so the token alone cannot say which lane is calling; the key does. A lane that does
   * not know another lane's key cannot read its inbox or speak as it. The lane must also be a cloud lane in one
   * of the caller's repositories. Bare agent ids, session ids and names do not select a lane.
   */
  private lane(caller: RemoteCaller, address: string | undefined): SessionRecord | null {
    if (!address) return null;
    const dot = address.indexOf(".");
    if (dot < 1 || dot === address.length - 1) return null;
    const found = this.ctx.db.findByAgentId(address.slice(0, dot));
    if (!found || found.channel_endpoint?.cloud !== true) return null;
    const stored = found.channel_endpoint?.lane_key_sha256;
    if (typeof stored !== "string" || !/^[0-9a-f]{64}$/.test(stored)) return null;
    const given = Buffer.from(hashToken(address.slice(dot + 1)), "hex");
    const want = Buffer.from(stored, "hex");
    if (given.length !== want.length || !timingSafeEqual(given, want)) return null;
    const project = projectOf(found);
    return project && caller.projects.includes(project) ? found : null;
  }

  /** Who a lane may message: the session that dispatched it, and sibling lanes (same parent, in the caller's repositories). Nothing else. */
  private target(caller: RemoteCaller, lane: SessionRecord, address: string): SessionRecord | null {
    const found = this.ctx.db.resolveAddress(address).session;
    if (!found || !lane.parent_session_id) return null;
    if (found.session_id === lane.parent_session_id) return found;
    if (found.channel_endpoint?.cloud === true && found.parent_session_id === lane.parent_session_id) {
      const project = projectOf(found);
      if (project && caller.projects.includes(project)) return found;
    }
    return null;
  }

  private buildServer(caller: RemoteCaller): McpServer {
    const server = new McpServer({ name: "agent-hub-remote", version: HUB_VERSION });
    const allowed = new Set<string>(caller.tools);
    const laneArg = z.string().min(1).max(200).describe("Your lane id, exactly as your dispatch prompt gives it (it contains a secret; never put it in a message).");

    /** Run one tool call with its audit line, whatever it returns. The kill switch is checked before the call and handed to it to check again before any side effect. */
    const run = async (tool: string, lane: SessionRecord | null, body: (killed: () => boolean) => Promise<ReturnType<typeof text>>) => {
      const project = lane ? projectOf(lane) : null;
      const killed = () => this.opts.killSwitch();
      try {
        if (killed()) {
          this.opts.audit.write({ caller: caller.id, tool, project, lane: lane?.session_id ?? null, outcome: "denied", detail: "kill switch" });
          return fail(SWITCHED_OFF);
        }
        const out = await body(killed);
        const denied = "isError" in out && out.isError === true;
        this.opts.audit.write({ caller: caller.id, tool, project, lane: lane?.session_id ?? null, outcome: denied ? "denied" : "ok" });
        return out;
      } catch (e) {
        this.opts.audit.write({ caller: caller.id, tool, project, lane: lane?.session_id ?? null, outcome: "error", detail: e instanceof Error ? e.message.slice(0, 120) : "failed" });
        return fail("the hub could not complete that call");
      }
    };

    if (allowed.has("session_whoami")) {
      server.registerTool(
        "session_whoami",
        {
          title: "Who am I",
          description: "Returns this token's identity and, when you pass your lane id, your lane's place in the hub. Call it first; stop if it fails.",
          inputSchema: { lane: laneArg.optional() },
        },
        async (args) =>
          run("session_whoami", this.lane(caller, args.lane), async () => {
            const lane = this.lane(caller, args.lane);
            if (args.lane && !lane) return fail(NO_LANE);
            return text({
              connected: true,
              caller: { id: caller.id, label: caller.label, tools: caller.tools, projects: caller.projects },
              lane: lane && {
                session_id: lane.session_id,
                agent_id: lane.agent_id,
                name: lane.name,
                provider: lane.provider,
                project: projectOf(lane),
                parent_session_id: lane.parent_session_id,
                status: lane.status,
              },
            });
          }),
      );
    }

    if (allowed.has("parent_message")) {
      server.registerTool(
        "parent_message",
        {
          title: "Message your parent session",
          description:
            "Send an update, question, blocker or final result to the session that dispatched you. It returns at once; read replies with parent_inbox.",
          inputSchema: {
            lane: laneArg,
            kind: z.enum(["progress", "question", "blocker", "result"]).default("progress"),
            message: z.string().min(1).max(20_000),
          },
        },
        async (args) =>
          run("parent_message", this.lane(caller, args.lane), async (killed) => {
            const lane = this.lane(caller, args.lane);
            if (!lane) return fail(NO_LANE);
            if (!lane.parent_session_id) return fail("this lane has no parent session to message");
            if (killed()) return fail(SWITCHED_OFF);
            // notify: [] on purpose. A callback must never subscribe the lane to the parent's turn ends: the
            // notice would wake the lane, whose next message would notify again. `untrusted` makes the receiving
            // envelope say the text came from a remote cloud session.
            const sent = await this.ctx.client().sendMessage({
              from_session_id: lane.session_id,
              to_session_id: lane.parent_session_id,
              kind: args.kind,
              body: fenceUntrustedBody(args.message),
              metadata: { remote_caller: caller.id, untrusted: true, fenced: true },
              notify: [],
            });
            return text({ ok: true, msg_id: sent.message.msg_id, delivered: sent.delivered, detail: sent.detail });
          }),
      );
    }

    if (allowed.has("parent_inbox")) {
      server.registerTool(
        "parent_inbox",
        {
          title: "Read messages sent to your lane",
          description: "Messages your parent or a sibling sent to this lane. Set ack to mark the returned ones read.",
          inputSchema: { lane: laneArg, unread_only: z.boolean().default(true), ack: z.boolean().default(false) },
        },
        async (args) =>
          run("parent_inbox", this.lane(caller, args.lane), async () => {
            const lane = this.lane(caller, args.lane);
            if (!lane) return fail(NO_LANE);
            const messages = this.ctx.db.getInbox(lane.session_id, { unreadOnly: args.unread_only, limit: 50 });
            if (args.ack) for (const m of messages) this.ctx.db.markMessageStatus(m.msg_id, "acked");
            return text({
              lane: lane.session_id,
              messages: messages.map((m) => ({ msg_id: m.msg_id, from: m.from_session_id, kind: m.kind, body: m.body, created_at: m.created_at })),
            });
          }),
      );
    }

    if (allowed.has("agent_send")) {
      server.registerTool(
        "agent_send",
        {
          title: "Send a message to your parent or a sibling lane",
          description: "Send to the session that dispatched you, or to another lane of the same parent. No other session can be reached remotely.",
          inputSchema: {
            lane: laneArg,
            to: z.string().min(1).max(200),
            message: z.string().min(1).max(20_000),
            kind: z.enum(["progress", "question", "blocker", "result", "reply"]).default("progress"),
          },
        },
        async (args) =>
          run("agent_send", this.lane(caller, args.lane), async (killed) => {
            const lane = this.lane(caller, args.lane);
            if (!lane) return fail(NO_LANE);
            const target = this.target(caller, lane, args.to);
            if (!target) return fail(NOT_ALLOWED);
            if (killed()) return fail(SWITCHED_OFF);
            // notify: [] as for parent_message: a remote send never opens a notice loop.
            const sent = await this.ctx.client().sendMessage({
              from_session_id: lane.session_id,
              to_session_id: target.session_id,
              kind: args.kind,
              body: fenceUntrustedBody(args.message),
              metadata: { remote_caller: caller.id, untrusted: true, fenced: true },
              notify: [],
            });
            return text({ ok: true, msg_id: sent.message.msg_id, to: target.session_id, delivered: sent.delivered, detail: sent.detail });
          }),
      );
    }

    if (allowed.has("agent_status")) {
      server.registerTool(
        "agent_status",
        {
          title: "Status of your own lane",
          description: "State of this lane and how many messages wait for it. Other sessions are not visible.",
          inputSchema: { lane: laneArg },
        },
        async (args) =>
          run("agent_status", this.lane(caller, args.lane), async () => {
            const lane = this.lane(caller, args.lane);
            if (!lane) return fail(NO_LANE);
            return text({
              session_id: lane.session_id,
              name: lane.name,
              provider: lane.provider,
              status: lane.status,
              cloud_url: lane.channel_endpoint?.url ?? null,
              waiting_messages: this.ctx.db.queuedFor(lane.session_id).length,
            });
          }),
      );
    }

    return server;
  }
}
