import type {
  EnqueueMessageInput,
  RegisterSessionInput,
  SessionMessage,
  SessionRecord,
  SessionTreeResult,
  UpdateSessionPatch,
} from "./session-db.js";

/**
 * HTTP client for the local cross-CLI SessionDaemon.
 * Used by mcp-agent-hub stdio servers and agent-hub-uplink child servers.
 */
export class SessionClient {
  private readonly baseUrl: string;

  constructor(
    url: string,
    private readonly token: string,
  ) {
    this.baseUrl = url.replace(/\/$/, "");
  }

  get url(): string {
    return this.baseUrl;
  }

  get authToken(): string {
    return this.token;
  }

  private async request<T>(method: string, route: string, body?: unknown, timeoutMs = 10_000): Promise<T> {
    const headers: Record<string, string> = {
      authorization: `Bearer ${this.token}`,
    };
    if (body !== undefined) headers["content-type"] = "application/json";

    const res = await fetch(`${this.baseUrl}${route}`, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(timeoutMs),
    });
    const text = await res.text();
    let parsed: unknown = null;
    if (text) {
      try {
        parsed = JSON.parse(text);
      } catch {
        parsed = text;
      }
    }
    if (!res.ok) {
      const msg =
        typeof parsed === "object" && parsed && "error" in parsed
          ? String((parsed as { error: unknown }).error)
          : `${res.status} ${text.slice(0, 200)}`;
      throw new Error(`session-daemon ${method} ${route}: ${msg}`);
    }
    return parsed as T;
  }

  async health(): Promise<{ ok: boolean; pid: number; sessions: number }> {
    const res = await fetch(`${this.baseUrl}/v1/health`, { signal: AbortSignal.timeout(2000) });
    if (!res.ok) throw new Error(`health HTTP ${res.status}`);
    return (await res.json()) as { ok: boolean; pid: number; sessions: number };
  }

  registerSession(input: RegisterSessionInput): Promise<SessionRecord> {
    return this.request<SessionRecord>("POST", "/v1/sessions/register", input);
  }

  updateSession(sessionId: string, patch: UpdateSessionPatch): Promise<SessionRecord> {
    return this.request<SessionRecord>("PATCH", `/v1/sessions/${encodeURIComponent(sessionId)}`, patch);
  }

  getSession(sessionId: string): Promise<SessionRecord> {
    return this.request<SessionRecord>("GET", `/v1/sessions/${encodeURIComponent(sessionId)}`);
  }

  getTree(sessionId: string): Promise<SessionTreeResult> {
    return this.request<SessionTreeResult>("GET", `/v1/sessions/${encodeURIComponent(sessionId)}/tree`);
  }

  listSessions(
    filter: {
      status?: string;
      cli_type?: string;
      root_only?: boolean;
      parent_session_id?: string;
      run_id?: string;
      limit?: number;
    } = {},
  ): Promise<{ sessions: SessionRecord[] }> {
    const qs = new URLSearchParams();
    if (filter.status) qs.set("status", filter.status);
    if (filter.cli_type) qs.set("cli_type", filter.cli_type);
    if (filter.root_only) qs.set("root_only", "1");
    if (filter.parent_session_id) qs.set("parent_session_id", filter.parent_session_id);
    if (filter.run_id) qs.set("run_id", filter.run_id);
    if (filter.limit) qs.set("limit", String(filter.limit));
    const q = qs.toString();
    return this.request<{ sessions: SessionRecord[] }>("GET", `/v1/sessions${q ? `?${q}` : ""}`);
  }

  sendMessage(input: EnqueueMessageInput): Promise<{ message: SessionMessage; delivered: boolean; detail?: string }> {
    return this.request("POST", "/v1/messages", input);
  }

  getInbox(sessionId: string, unreadOnly = true): Promise<{ messages: SessionMessage[] }> {
    const qs = new URLSearchParams({ session_id: sessionId });
    if (unreadOnly) qs.set("unread", "1");
    return this.request("GET", `/v1/messages/inbox?${qs.toString()}`);
  }

  ackMessage(msgId: string): Promise<SessionMessage> {
    return this.request("POST", `/v1/messages/${encodeURIComponent(msgId)}/ack`);
  }

  waitForReply(msgId: string, timeoutS = 300): Promise<{ timed_out: boolean; reply: SessionMessage | null }> {
    return this.request(
      "GET",
      `/v1/messages/${encodeURIComponent(msgId)}/reply?timeout_s=${encodeURIComponent(String(timeoutS))}`,
      undefined,
      Math.max(5_000, (timeoutS + 10) * 1000),
    );
  }
}
