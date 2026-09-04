import { randomUUID } from "node:crypto";
import type { AgentEvent } from "./events.js";

/**
 * Where to push a completed turn so the orchestrator starts thinking again.
 *
 * Claude Code has no inbound channel — it can only listen outward, which is what
 * the websocket in `events.ts` is for. OpenCode does have one: `opencode serve`
 * exposes `POST /session/:id/prompt_async`, so a finished agent turn can be
 * injected straight into a live session and wake it. Registering a target here
 * is what turns "poll for the reply" into "be told about the reply".
 */
export interface WakeTarget {
  kind: "opencode" | "webhook";
  /** Base URL of the orchestrator's server, e.g. http://127.0.0.1:4096 */
  url: string;
  /** OpenCode session to inject into. Required for kind "opencode". */
  sessionId?: string;
  /** Optional OpenCode agent/model overrides for the injected message. */
  agent?: string;
  model?: string;
  /** Only wake for this agent. Omit to wake on every agent's turn. */
  onlyAgentId?: string;
  /** Bearer token, if the orchestrator's server wants one. */
  token?: string;
  registeredAt: string;
}

export interface WakeResult {
  ok: boolean;
  status?: number;
  detail?: string;
}

/** How a turn-end reads when it lands in the orchestrator's session. */
function renderPrompt(event: AgentEvent): string {
  const who = event.name ? `"${event.name}" (${event.agent_id})` : String(event.agent_id ?? "an agent");
  if (event.type !== "turn_end") {
    return `[agent-hub] ${event.type}: ${JSON.stringify(event.message ?? event)}`;
  }
  const lines = [
    `[agent-hub] Agent ${who} finished turn ${event.turn_index} (${event.stop_reason ?? "done"}).`,
  ];
  if (event.error) lines.push(`It errored: ${event.error}`);
  if (event.preview) lines.push("", "Reply preview:", String(event.preview));
  lines.push(
    "",
    `Read the full reply with agent_transcript(agent_id: "${event.agent_id}", mode: "latest"), ` +
      "then decide what to do next.",
  );
  return lines.join("\n");
}

export async function deliverWake(target: WakeTarget, event: AgentEvent): Promise<WakeResult> {
  if (target.onlyAgentId && event.agent_id !== target.onlyAgentId) {
    return { ok: true, detail: "skipped (different agent)" };
  }

  const headers: Record<string, string> = { "content-type": "application/json" };
  if (target.token) headers.authorization = `Bearer ${target.token}`;

  let url: string;
  let body: unknown;

  if (target.kind === "opencode") {
    if (!target.sessionId) return { ok: false, detail: "opencode target has no session_id" };
    url = `${target.url.replace(/\/$/, "")}/session/${encodeURIComponent(target.sessionId)}/prompt_async`;
    body = {
      messageID: randomUUID(),
      ...(target.agent ? { agent: target.agent } : {}),
      ...(target.model ? { model: target.model } : {}),
      parts: [{ type: "text", text: renderPrompt(event) }],
    };
  } else {
    url = target.url;
    body = { ...event, prompt: renderPrompt(event) };
  }

  try {
    const res = await fetch(url, { method: "POST", headers, body: JSON.stringify(body) });
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      return { ok: false, status: res.status, detail: text.slice(0, 300) };
    }
    return { ok: true, status: res.status };
  } catch (e) {
    return { ok: false, detail: e instanceof Error ? e.message : String(e) };
  }
}
