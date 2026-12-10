/**
 * Waking a hub-run agent whose own background work finished after its turn ended.
 *
 * An agent can end a turn saying "I will continue when the background task finishes". Claude Code
 * itself would start a new turn then; through `claude-agent-acp` 0.114.0 over ACP v1 nothing does:
 * the adapter never starts a turn on its own, and the hub saw no sign that work was pending or
 * done. The adapter does report its background work, as `async_task_*` session updates, to a client
 * that advertises the `asyncTasks` capability of its extension (`_meta.jetbrains.air`). The
 * hub's SDK (1.4.0) rejects those updates as invalid params, so a tap on the adapter's stdout reads
 * them and rewrites them into updates the SDK accepts. `AgentRun` then re-prompts the idle agent
 * with the result when a task stops, which is the same wake an interactive session gets.
 *
 * The wake is off unless `OPENPROJECTS_COMMS=1` (or `StartOptions.backgroundWake`), like the rest of the
 * communication contract. Tracking is always on: the hub advertises the capability to every adapter, so it can
 * tell an orchestrator when a turn ended with the agent's background work still running
 * (`background_jobs_running`, src/agent-run.ts). An adapter that does not know the capability ignores it.
 */

/** Client capability that makes the adapter publish its background tasks. */
export const ASYNC_TASKS_CLIENT_META = {
  jetbrains: { air: { version: 1, capabilities: ["asyncTasks"] } },
} as const;

export type AsyncTaskSignal =
  | { kind: "spawned"; id: string; name?: string; description?: string; taskType?: string; outputFilePath?: string }
  | { kind: "state"; id: string; state: string; summary?: string; outputFilePath?: string };

const TERMINAL = new Set(["completed", "failed", "stopped"]);

/**
 * The adapter reports a turn it starts on its own (a finished task's notification reaching an idle
 * session) as an async task with this id prefix. It is the start and end of that turn, not work
 * of the agent's, so the hub records it as a turn instead of tracking it as a task.
 */
export const AUTONOMOUS_TURN_PREFIX = "autonomous-turn-";
export const isAutonomousTurn = (id: string): boolean => id.startsWith(AUTONOMOUS_TURN_PREFIX);
export const isTerminalState = (state: string): boolean => TERMINAL.has(state);

function str(v: unknown): string | undefined {
  return typeof v === "string" && v ? v : undefined;
}

/** The background-task signal a session update carries, or null for any other update. */
export function asyncTaskSignal(update: unknown): AsyncTaskSignal | null {
  const u = update as Record<string, unknown> | null;
  const kind = u?.sessionUpdate;
  const id = str(u?.asyncTaskId);
  if (!id) return null;
  if (kind === "async_task_spawned") {
    return {
      kind: "spawned",
      id,
      name: str(u?.name),
      description: str(u?.description),
      taskType: str(u?.taskType),
      outputFilePath: str(u?.outputFilePath),
    };
  }
  if (kind === "async_task_state_update" && str(u?.state)) {
    return { kind: "state", id, state: String(u?.state), summary: str(u?.summary), outputFilePath: str(u?.outputFilePath) };
  }
  // async_task_progress and any later kind: swallowed by the tap, nothing to track.
  if (typeof kind === "string" && kind.startsWith("async_task_")) return { kind: "state", id, state: "running" };
  return null;
}

/** Where a rewritten task update carries its signal, in a `session_info_update` the SDK accepts. */
export const SIGNAL_META_KEY = "agentHubAsyncTask";

/** The signal a rewritten update carries, or null. */
export function signalOfUpdate(update: unknown): AsyncTaskSignal | null {
  const meta = (update as { _meta?: Record<string, unknown> } | null)?._meta;
  const sig = meta?.[SIGNAL_META_KEY] as AsyncTaskSignal | undefined;
  return sig && typeof sig === "object" && typeof sig.id === "string" ? sig : null;
}

/**
 * Passes the adapter's ndjson stream through, turning every `async_task_*` session update into an
 * ordinary `session_info_update` that carries the signal in `_meta`. The SDK rejects the original
 * kind; the rewrite reaches `AgentRun.handleSessionUpdate` in order with the message chunks around
 * it, which matters because an autonomous turn's end must not be seen before its text.
 * Everything else is forwarded byte for byte, one line at a time.
 */
export function tapAsyncTaskUpdates(source: ReadableStream<Uint8Array>): ReadableStream<Uint8Array> {
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  let buffer = "";

  const handle = (line: string, out: TransformStreamDefaultController<Uint8Array>) => {
    if (line.includes("async_task_")) {
      try {
        const msg = JSON.parse(line) as { method?: string; params?: { sessionId?: string; update?: unknown } };
        if (msg.method === "session/update") {
          const signal = asyncTaskSignal(msg.params?.update);
          if (signal) {
            const rewritten = {
              jsonrpc: "2.0",
              method: "session/update",
              params: {
                sessionId: msg.params?.sessionId,
                update: { sessionUpdate: "session_info_update", _meta: { [SIGNAL_META_KEY]: signal } },
              },
            };
            out.enqueue(encoder.encode(JSON.stringify(rewritten) + "\n"));
            return;
          }
        }
      } catch {
        // Not JSON we understand: let the SDK's own parser decide what to do with it.
      }
    }
    out.enqueue(encoder.encode(line + "\n"));
  };

  return source.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, out) {
        buffer += decoder.decode(chunk, { stream: true });
        let nl: number;
        while ((nl = buffer.indexOf("\n")) >= 0) {
          const line = buffer.slice(0, nl).replace(/\r$/, "");
          buffer = buffer.slice(nl + 1);
          if (line) handle(line, out);
        }
      },
      flush(out) {
        buffer += decoder.decode();
        if (buffer.trim()) handle(buffer.trim(), out);
      },
    }),
  );
}

interface TaskRecord {
  id: string;
  label: string;
  /** `shell`, `agent`, `monitor`...: what the adapter says the task is. */
  taskType?: string;
  outputFilePath?: string;
}

export interface FinishedTask extends TaskRecord {
  state: string;
  summary?: string;
}

/** The background tasks of one agent, and the results nobody has been told about yet. */
export class BackgroundTasks {
  private readonly running = new Map<string, TaskRecord>();
  private pending: FinishedTask[] = [];
  /**
   * Tasks already reported as stopped. The adapter republishes a corrected terminal state on purpose, and a
   * task that stopped inside a turn can be repeated while the agent is idle: neither is a second wake.
   */
  private readonly finished = new Set<string>();

  /** Whether any task is still running. */
  get active(): number {
    return this.running.size;
  }

  /** The tasks still running, oldest first. */
  runningTasks(): { id: string; label: string; taskType?: string; outputFilePath?: string }[] {
    return [...this.running.values()].map((t) => ({ ...t }));
  }

  hasPending(): boolean {
    return this.pending.length > 0;
  }

  /**
   * Record a signal. Returns the task when this signal stopped it. `agentIdle` says whether the
   * agent had no turn in flight: a task that stops mid-turn is reported to the model by the adapter
   * inside that turn, so it is not queued for a wake.
   */
  apply(signal: AsyncTaskSignal, agentIdle: boolean): FinishedTask | null {
    if (isAutonomousTurn(signal.id)) return null;
    if (signal.kind === "spawned") {
      this.running.set(signal.id, {
        id: signal.id,
        label: signal.description ?? signal.name ?? signal.id,
        taskType: signal.taskType,
        outputFilePath: signal.outputFilePath,
      });
      return null;
    }
    const known = this.running.get(signal.id);
    if (!TERMINAL.has(signal.state)) {
      // A late progress update for a task already reported stopped is not a new task: re-adding it would show it as
      // running forever (background_jobs_running on every later turn).
      if (!known && !this.finished.has(signal.id)) this.running.set(signal.id, { id: signal.id, label: signal.id, outputFilePath: signal.outputFilePath });
      return null;
    }
    if (this.finished.has(signal.id)) return null;
    this.finished.add(signal.id);
    if (this.finished.size > 1000) this.finished.delete(this.finished.values().next().value as string);
    this.running.delete(signal.id);
    const finished: FinishedTask = {
      id: signal.id,
      label: known?.label ?? signal.id,
      taskType: known?.taskType,
      outputFilePath: signal.outputFilePath ?? known?.outputFilePath,
      state: signal.state,
      summary: signal.summary,
    };
    if (agentIdle) this.pending.push(finished);
    return finished;
  }

  /** The wake prompt for everything that finished while the agent was idle; clears the queue. */
  takePrompt(): { text: string; done: FinishedTask[] } | null {
    if (!this.pending.length) return null;
    const done = this.pending;
    this.pending = [];
    const lines = [
      done.length === 1
        ? "[agent-hub] A background task of yours finished while you were idle."
        : `[agent-hub] ${done.length} background tasks of yours finished while you were idle.`,
    ];
    for (const t of done) {
      lines.push(`- ${t.taskType === "monitor" ? "monitor " : ""}"${t.label}" ${t.state}${t.summary ? `: ${t.summary}` : ""}${t.outputFilePath ? ` (output: ${t.outputFilePath})` : ""}`);
    }
    lines.push(this.running.size ? `${this.running.size} more still running.` : "", "Continue with what you were waiting for.");
    return { text: lines.filter(Boolean).join("\n"), done };
  }

  /** The agent started a turn on its own and was told about the finished tasks in it. */
  clearPending(): void {
    this.pending = [];
  }

  /** Put results back when the wake could not be sent, so the next turn end tries again. */
  restore(done: FinishedTask[]): void {
    this.pending = [...done, ...this.pending];
  }
}
