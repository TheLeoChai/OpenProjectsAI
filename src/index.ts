#!/usr/bin/env node
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { loadConfig } from "./config.js";
import { AgentRegistry } from "./registry.js";
import type { AgentRun } from "./agent-run.js";
import type { TranscriptEvent } from "./types.js";

const config = loadConfig();
const registry = new AgentRegistry(config);

const server = new McpServer({ name: "mcp-agent-hub", version: "0.1.0" });

/** MCP tool results are text; hand the orchestrator parseable JSON. */
function json(value: unknown) {
  return { content: [{ type: "text" as const, text: JSON.stringify(value, null, 2) }] };
}
function fail(message: string) {
  return { isError: true, content: [{ type: "text" as const, text: message }] };
}

function summary(run: AgentRun) {
  const last = run.turns[run.turns.length - 1];
  return {
    agent_id: run.id,
    name: run.name,
    provider: run.provider,
    model: run.model,
    session_id: run.sessionId,
    state: run.state,
    cwd: run.cwd,
    permission_mode: run.permissionMode,
    turns: run.turns.length,
    created_at: run.createdAt,
    last_activity_at: run.lastActivityAt,
    error: run.error,
    pending_permissions: [...run.pendingPermissions.values()].map((p) => ({
      request_id: p.requestId,
      tool_call: p.toolCall,
      options: p.options,
    })),
    last_turn: last
      ? {
          index: last.index,
          stop_reason: last.stopReason,
          ended: Boolean(last.endedAt),
          chars: last.text.length,
          tool_calls: last.toolCalls.length,
          usage: last.usage,
        }
      : null,
  };
}

/**
 * Keep long blocking calls alive: MCP clients reset their request timeout when
 * they receive a progress notification for the call.
 */
function heartbeat(
  extra: { sendNotification?: (n: unknown) => Promise<void>; _meta?: { progressToken?: string | number } },
  message: () => string,
) {
  const token = extra?._meta?.progressToken;
  if (token === undefined || !extra.sendNotification) return () => undefined;
  let progress = 0;
  const timer = setInterval(() => {
    progress += 1;
    void extra
      .sendNotification!({
        method: "notifications/progress",
        params: { progressToken: token, progress, message: message() },
      })
      .catch(() => undefined);
  }, 10_000);
  return () => clearInterval(timer);
}

function renderTranscript(events: TranscriptEvent[], includeRaw: boolean) {
  return events.map((e) => ({
    seq: e.seq,
    ts: e.ts,
    turn: e.turn,
    kind: e.kind,
    text: e.text,
    ...(includeRaw ? { raw: e.raw } : {}),
  }));
}

// ---------------------------------------------------------------------------
// 1. dispatch
// ---------------------------------------------------------------------------
server.registerTool(
  "agent_dispatch",
  {
    title: "Dispatch an AI agent",
    description:
      "Start a new external AI agent session with an initial prompt and return its agent_id. " +
      "Optionally pick provider (codex | claude | gemini | any configured), model, and reasoning " +
      "variant (e.g. 'gpt-5.6-sol[high]'). By default the call returns immediately and the agent " +
      "runs in the background — poll agent_status, block on agent_wait, or consume the turn-end " +
      "hook. Set wait=true to block until the first reply arrives.",
    inputSchema: {
      prompt: z.string().min(1).describe("Initial instruction for the agent."),
      provider: z.string().optional().describe("Provider key. Defaults to the configured default (codex)."),
      model: z
        .string()
        .optional()
        .describe("Model id including variant, e.g. 'gpt-5.6-sol[high]'. Use agent_models to list."),
      cwd: z.string().optional().describe("Working directory the agent operates in. Defaults to the server cwd."),
      name: z.string().optional().describe("Friendly label, useful when running a debate with several agents."),
      permission_mode: z
        .enum(["auto", "deny", "ask"])
        .optional()
        .describe("auto = approve tool calls, deny = refuse them, ask = park them for agent_permission."),
      mcp_servers: z
        .array(z.record(z.any()))
        .optional()
        .describe("ACP McpServer entries to expose to the spawned agent."),
      wait: z.boolean().optional().describe("Block until the first turn completes."),
      timeout_s: z.number().min(1).max(3600).optional().describe("Timeout when wait=true. Default 300."),
    },
  },
  async (args, extra) => {
    let run: AgentRun;
    try {
      run = await registry.spawn({
        prompt: args.prompt,
        provider: args.provider,
        model: args.model,
        cwd: args.cwd,
        name: args.name,
        permissionMode: args.permission_mode,
        mcpServers: args.mcp_servers,
      });
    } catch (e) {
      return fail(e instanceof Error ? e.message : String(e));
    }

    try {
      run.startTurn(args.prompt);
    } catch (e) {
      return fail(e instanceof Error ? e.message : String(e));
    }

    if (!args.wait) {
      return json({
        ...summary(run),
        available_models: run.availableModels.map((m) => m.modelId),
        note: "Agent is running. Use agent_wait to block for the reply, or agent_status to poll.",
      });
    }

    const stop = heartbeat(extra as never, () => `agent ${run.id.slice(0, 8)} is ${run.state}`);
    try {
      const result = await run.wait((args.timeout_s ?? 300) * 1000);
      return json({
        ...summary(run),
        timed_out: result === null,
        reply: result?.turn.text ?? run.turns[run.turns.length - 1]?.text ?? "",
      });
    } finally {
      stop();
    }
  },
);

// ---------------------------------------------------------------------------
// 2. transcript
// ---------------------------------------------------------------------------
server.registerTool(
  "agent_transcript",
  {
    title: "Read an agent transcript",
    description:
      "Return the conversation of a dispatched agent: the whole transcript, just the latest reply, " +
      "just the turn list, or everything since a sequence number.",
    inputSchema: {
      agent_id: z.string().describe("Agent id (full uuid or unambiguous prefix)."),
      mode: z
        .enum(["latest", "full", "turns", "since"])
        .default("latest")
        .describe("latest = last agent reply; full = every event; turns = per-turn summaries; since = events after since_seq."),
      since_seq: z.number().int().optional().describe("Required when mode='since'."),
      include_raw: z.boolean().optional().describe("Include raw ACP payloads. Verbose."),
      include_thoughts: z.boolean().optional().describe("Include reasoning chunks in 'latest'."),
    },
  },
  async (args) => {
    let run: AgentRun;
    try {
      run = registry.get(args.agent_id);
    } catch (e) {
      return fail(e instanceof Error ? e.message : String(e));
    }

    if (args.mode === "latest") {
      const last = run.turns[run.turns.length - 1];
      if (!last) return json({ agent_id: run.id, state: run.state, reply: null });
      return json({
        agent_id: run.id,
        state: run.state,
        turn_index: last.index,
        complete: Boolean(last.endedAt),
        stop_reason: last.stopReason,
        prompt: last.prompt,
        reply: last.text,
        ...(args.include_thoughts ? { reasoning: last.thought } : {}),
        tool_calls: last.toolCalls,
        usage: last.usage,
        error: last.error,
      });
    }

    if (args.mode === "turns") {
      return json({
        agent_id: run.id,
        state: run.state,
        turns: run.turns.map((t) => ({
          index: t.index,
          prompt: t.prompt,
          reply: t.text,
          stop_reason: t.stopReason,
          started_at: t.startedAt,
          ended_at: t.endedAt,
          tool_calls: t.toolCalls.length,
          usage: t.usage,
          error: t.error,
        })),
      });
    }

    if (args.mode === "since") {
      if (args.since_seq === undefined) return fail("since_seq is required when mode='since'");
      const events = run.events.filter((e) => e.seq > args.since_seq!);
      return json({
        agent_id: run.id,
        state: run.state,
        next_seq: events.length ? events[events.length - 1].seq : args.since_seq,
        events: renderTranscript(events, Boolean(args.include_raw)),
      });
    }

    return json({
      agent_id: run.id,
      state: run.state,
      dropped_events: run.dropped,
      events: renderTranscript(run.events, Boolean(args.include_raw)),
    });
  },
);

// ---------------------------------------------------------------------------
// 3. send / interrupt / steer
// ---------------------------------------------------------------------------
server.registerTool(
  "agent_send",
  {
    title: "Send further instructions to an agent",
    description:
      "Continue the conversation with a running agent. mode='steer' injects the message into the " +
      "in-flight turn without killing it (the agent picks it up at its next step); mode='interrupt' " +
      "cancels the current turn first and then sends the message; mode='turn' requires the agent to " +
      "be idle and starts a fresh turn. This is the tool to use for a back-and-forth debate.",
    inputSchema: {
      agent_id: z.string(),
      message: z.string().min(1),
      mode: z
        .enum(["steer", "interrupt", "turn"])
        .default("steer")
        .describe("steer = inject mid-turn, interrupt = cancel then send, turn = new turn (agent must be idle)."),
      wait: z.boolean().optional().describe("Block until the agent finishes replying."),
      timeout_s: z.number().min(1).max(3600).optional().describe("Timeout when wait=true. Default 300."),
    },
  },
  async (args, extra) => {
    let run: AgentRun;
    try {
      run = registry.get(args.agent_id);
    } catch (e) {
      return fail(e instanceof Error ? e.message : String(e));
    }

    let outcome = "startedNewTurn";
    try {
      if (args.mode === "interrupt") {
        await run.cancel();
        run.startTurn(args.message);
      } else if (args.mode === "turn") {
        run.startTurn(args.message);
      } else {
        outcome = (await run.steer(args.message)).outcome;
      }
    } catch (e) {
      return fail(e instanceof Error ? e.message : String(e));
    }

    if (!args.wait) return json({ ...summary(run), outcome });

    const stop = heartbeat(extra as never, () => `agent ${run.id.slice(0, 8)} is ${run.state}`);
    try {
      const result = await run.wait((args.timeout_s ?? 300) * 1000);
      return json({
        ...summary(run),
        outcome,
        timed_out: result === null,
        reply: result?.turn.text ?? run.turns[run.turns.length - 1]?.text ?? "",
      });
    } finally {
      stop();
    }
  },
);

// ---------------------------------------------------------------------------
// 4. status
// ---------------------------------------------------------------------------
server.registerTool(
  "agent_status",
  {
    title: "Check agent status",
    description:
      "Report the state of one agent, or of every live agent when agent_id is omitted. States: " +
      "starting, idle, running, awaiting_permission, completed, failed, stopped.",
    inputSchema: {
      agent_id: z.string().optional().describe("Omit to list all live agents."),
    },
  },
  async (args) => {
    if (!args.agent_id) {
      return json({
        state_dir: config.stateDir,
        default_provider: config.defaultProvider,
        providers: Object.keys(config.providers),
        agents: registry.list().map(summary),
      });
    }
    try {
      const run = registry.get(args.agent_id);
      return json(summary(run));
    } catch (e) {
      return fail(e instanceof Error ? e.message : String(e));
    }
  },
);

// ---------------------------------------------------------------------------
// 5. wait — the orchestrator's pause
// ---------------------------------------------------------------------------
server.registerTool(
  "agent_wait",
  {
    title: "Wait for an agent to reply",
    description:
      "Block until the agent finishes its current turn, then return the reply. This is how the " +
      "orchestrator pauses and is woken by the agent: the tool call returns the moment the agent " +
      "responds. Returns immediately with the last reply if the agent is already idle. On timeout " +
      "it returns timed_out=true and the agent keeps running — call again to keep waiting.",
    inputSchema: {
      agent_id: z.string(),
      timeout_s: z.number().min(1).max(3600).default(300).describe("Max seconds to block. Default 300."),
      include_thoughts: z.boolean().optional(),
    },
  },
  async (args, extra) => {
    let run: AgentRun;
    try {
      run = registry.get(args.agent_id);
    } catch (e) {
      return fail(e instanceof Error ? e.message : String(e));
    }
    const stop = heartbeat(extra as never, () => `agent ${run.id.slice(0, 8)} is ${run.state}`);
    try {
      const result = await run.wait(args.timeout_s * 1000);
      const last = result?.turn ?? run.turns[run.turns.length - 1];
      return json({
        agent_id: run.id,
        state: run.state,
        timed_out: result === null,
        turn_index: last?.index,
        stop_reason: last?.stopReason,
        reply: last?.text ?? "",
        ...(args.include_thoughts ? { reasoning: last?.thought ?? "" } : {}),
        tool_calls: last?.toolCalls ?? [],
        usage: last?.usage,
        error: last?.error ?? run.error,
        pending_permissions: [...run.pendingPermissions.values()].map((p) => ({
          request_id: p.requestId,
          options: p.options,
        })),
      });
    } finally {
      stop();
    }
  },
);

// ---------------------------------------------------------------------------
// Lifecycle / auth / model helpers
// ---------------------------------------------------------------------------
server.registerTool(
  "agent_stop",
  {
    title: "Stop an agent",
    description: "Cancel any in-flight turn, close the ACP session, and terminate the adapter process.",
    inputSchema: { agent_id: z.string() },
  },
  async (args) => {
    try {
      const run = registry.get(args.agent_id);
      await run.cancel().catch(() => undefined);
      await registry.remove(run.id);
      return json({ agent_id: run.id, state: "stopped" });
    } catch (e) {
      return fail(e instanceof Error ? e.message : String(e));
    }
  },
);

server.registerTool(
  "agent_permission",
  {
    title: "Resolve a parked permission request",
    description:
      "Answer a tool-call permission request that an agent running with permission_mode='ask' is " +
      "blocked on. Pass option_id to allow, or omit it to cancel the tool call.",
    inputSchema: {
      agent_id: z.string(),
      request_id: z.string(),
      option_id: z.string().optional().describe("Omit to deny/cancel."),
    },
  },
  async (args) => {
    try {
      const run = registry.get(args.agent_id);
      const ok = run.resolvePermission(args.request_id, args.option_id ?? null);
      if (!ok) return fail(`no pending permission request "${args.request_id}" on agent ${run.id}`);
      return json(summary(run));
    } catch (e) {
      return fail(e instanceof Error ? e.message : String(e));
    }
  },
);

server.registerTool(
  "agent_models",
  {
    title: "List models and auth methods for a provider",
    description:
      "Start a throwaway session against a provider to report its available models (including " +
      "reasoning variants), its authentication methods, and its capabilities. Also usable on a " +
      "live agent_id without spawning anything.",
    inputSchema: {
      provider: z.string().optional(),
      agent_id: z.string().optional().describe("Inspect an existing agent instead of spawning one."),
      cwd: z.string().optional(),
    },
  },
  async (args) => {
    try {
      if (args.agent_id) {
        const run = registry.get(args.agent_id);
        return json({
          provider: run.provider,
          agent_info: run.agentInfo,
          current_model: run.model,
          models: run.availableModels,
          auth_methods: run.authMethods,
          capabilities: run.agentCapabilities,
        });
      }
      const run = await registry.spawn({ prompt: "", provider: args.provider, cwd: args.cwd });
      const payload = {
        provider: run.provider,
        agent_info: run.agentInfo,
        current_model: run.model,
        models: run.availableModels,
        auth_methods: run.authMethods,
        capabilities: run.agentCapabilities,
        meta: run.agentMeta,
      };
      await registry.remove(run.id);
      return json(payload);
    } catch (e) {
      return fail(e instanceof Error ? e.message : String(e));
    }
  },
);

server.registerTool(
  "agent_auth",
  {
    title: "Authenticate a provider",
    description:
      "Run a provider's ACP authenticate flow. Omit method_id to list what the provider offers " +
      "(e.g. 'chat-gpt' for ChatGPT subscription OAuth, 'api-key' for an API key). Choosing an " +
      "OAuth method opens a browser flow owned by the provider's adapter; credentials are stored " +
      "by that vendor CLI, never by this server.",
    inputSchema: {
      provider: z.string().optional(),
      method_id: z.string().optional(),
      cwd: z.string().optional(),
    },
  },
  async (args) => {
    let run: AgentRun | null = null;
    try {
      run = await registry.spawn({ prompt: "", provider: args.provider, cwd: args.cwd });
      if (!args.method_id) {
        const payload = { provider: run.provider, auth_methods: run.authMethods };
        await registry.remove(run.id);
        return json(payload);
      }
      await run.authenticate(args.method_id);
      const payload = { provider: run.provider, authenticated_with: args.method_id, ok: true };
      await registry.remove(run.id);
      return json(payload);
    } catch (e) {
      if (run) await registry.remove(run.id).catch(() => undefined);
      return fail(e instanceof Error ? e.message : String(e));
    }
  },
);

// ---------------------------------------------------------------------------

async function main() {
  const shutdown = async () => {
    await registry.shutdown().catch(() => undefined);
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);

  await server.connect(new StdioServerTransport());
  console.error(
    `[agent-hub] ready. providers=${Object.keys(config.providers).join(",")} default=${config.defaultProvider} state=${config.stateDir}`,
  );
}

main().catch((e) => {
  console.error("[agent-hub] fatal:", e);
  process.exit(1);
});
