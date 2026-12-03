import type { ListingReport } from "../wake.js";
import type { SessionRecord } from "../session-db.js";

/**
 * What the daemon believes about a recipient before it picks a channel (comms-contract.md 1.2, 1.6).
 * `uncertain` is a real answer: a pid proves a process, not that it still holds the session.
 */
export type LiveState = "stopped" | "idle" | "running" | "waiting_input" | "cloud" | "cloud_ended" | "uncertain" | "unknown";

export interface Evidence {
  source: "provider_listing" | "pid" | "last_event" | "channel";
  detail: string;
}

export interface Liveness {
  state: LiveState;
  evidence: Evidence[];
  /** The provider listing the state came from, when it decided it (carries the pid and what a waiting session waits for). */
  report?: ListingReport;
  /** The hub that held this session is gone: the row is a ghost and the engine marks it detached. */
  hubGone?: boolean;
}

export interface LivenessDeps {
  /** The provider's own listing (`claude agents --json`, the Codex app-server...). null = none or unreadable. */
  listing?: (session: SessionRecord) => Promise<ListingReport | null>;
  /** Whether a pid is a live process. Defaults to signal 0. */
  pidAlive?: (pid: number) => boolean;
  /**
   * The start-time identity of a pid right now, compared with the one recorded at
   * registration (`channel_endpoint.pid_identity`), so a reused pid is not mistaken for the session.
   */
  pidIdentity?: (pid: number, opts?: { fresh?: boolean }) => Promise<string | null>;
  /**
   * The engine's own record of a resume it carried out whose process is still running and that no
   * provider listing has shown yet. While it stands, a listing of `notLoaded` is a lagging view, not
   * proof the session stopped (it would be resumed a second time). Null when there is none.
   */
  /** Whether the hub process that holds this session has exited (or its pid was reused). */
  hubGone?: (session: SessionRecord) => Promise<boolean> | boolean;
  recentResume?: (session: SessionRecord) => Promise<{ pid: number } | null | "unverified"> | { pid: number } | null | "unverified";
  /** Called when a provider listing shows the session loaded: the listing is current again, so the resume record ends. */
  listingConfirmed?: (session: SessionRecord) => void;
}

/** Channels where the hub itself holds the process, so the last event it reported is first-hand. */
const HUB_HELD = new Set(["acp_prompt", "acp_steer"]);

function defaultPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

function sessionPid(s: SessionRecord): number | null {
  const fromEndpoint = Number(s.channel_endpoint?.pid);
  if (Number.isInteger(fromEndpoint) && fromEndpoint > 0) return fromEndpoint;
  return s.adapter_pid && s.adapter_pid > 0 ? s.adapter_pid : null;
}

/** The state the last reported status implies, or null when it says nothing definite. */
function stateFromStatus(status: SessionRecord["status"]): LiveState | null {
  switch (status) {
    case "idle":
    case "awaiting_reply":
      return "idle";
    case "running":
    case "starting":
      return "running";
    case "waiting_input":
      return "waiting_input";
    case "stopped":
    case "archived":
    case "crashed":
      return "stopped";
    case "cloud":
      return "cloud";
    case "cloud_finished":
    case "cloud_failed":
      return "cloud_ended";
    default:
      return null; // "active" is what registration writes before anyone reports a turn.
  }
}

/**
 * Decide a recipient's state from, in order: the provider's own listing, the hook-reported pid
 * in the process table, the last event (comms-contract.md 1.6). Every source consulted is
 * returned as evidence, so `status` can show why a message is waiting.
 */
export async function probeLiveness(session: SessionRecord, deps: LivenessDeps = {}): Promise<Liveness> {
  const evidence: Evidence[] = [];
  const last = stateFromStatus(session.status);

  if (session.status === "cloud_finished" || session.status === "cloud_failed") {
    return { state: "cloud_ended", evidence: [{ source: "last_event", detail: `status ${session.status}: the cloud task ended` }] };
  }
  if (session.status === "cloud") {
    return { state: "cloud", evidence: [{ source: "last_event", detail: "status cloud: local process state does not apply" }] };
  }

  if (deps.listing) {
    try {
      const listed = await deps.listing(session);
      if (listed) {
        evidence.push({
          source: "provider_listing",
          detail: listed.state + (listed.waitingFor ? ` (waiting for ${listed.waitingFor})` : ""),
        });
        if (listed.state !== "notLoaded") deps.listingConfirmed?.(session);
        const resumed = listed.state === "notLoaded" ? await deps.recentResume?.(session) : null;
        if (resumed === "unverified") {
          // The resumed pid is alive but its identity could not be read (the probe failed or timed out), so
          // it can be neither trusted nor dismissed. Resuming could start a duplicate, delivering could hand the
          // message to a stranger: hold it.
          evidence.push({ source: "pid", detail: "the resumed process's identity could not be verified" });
          return { state: "unknown", evidence, report: listed };
        }
        if (resumed) {
          // The resume this daemon just did is first-hand and its process is alive; the listing has not caught up.
          evidence.push({ source: "channel", detail: `resumed by this daemon, pid ${resumed.pid} is running; the listing does not show it yet` });
          return { state: "running", evidence, report: listed };
        }
        const state: LiveState =
          listed.state === "busy"
            ? "running"
            : listed.state === "waiting"
              ? "waiting_input"
              : listed.state === "idle"
                ? "idle"
                : "stopped";
        return { state, evidence, report: listed };
      }
      evidence.push({ source: "provider_listing", detail: "no entry" });
    } catch (e) {
      evidence.push({ source: "provider_listing", detail: `unreadable: ${e instanceof Error ? e.message : String(e)}` });
    }
  }

  const pid = sessionPid(session);
  if (pid !== null) {
    const alive = (deps.pidAlive ?? defaultPidAlive)(pid);
    let holds = alive;
    const recorded = session.channel_endpoint?.pid_identity;
    if (alive && typeof recorded === "string" && deps.pidIdentity) {
      let now: string | null = null;
      try {
        now = await deps.pidIdentity(pid);
      } catch {
        now = null;
      }
      if (now === null) {
        evidence.push({ source: "pid", detail: `pid ${pid} is running but its identity could not be read, so it is not known to be the session` });
        return { state: "unknown", evidence };
      }
      if (now !== recorded) {
        holds = false;
        evidence.push({ source: "pid", detail: `pid ${pid} was reused by another process` });
      }
    }
    if (!holds) {
      if (!alive) evidence.push({ source: "pid", detail: `pid ${pid} is not running` });
      return { state: "stopped", evidence };
    }
    evidence.push({ source: "pid", detail: `pid ${pid} is running` });
    if (session.channel_type && HUB_HELD.has(session.channel_type) && last && last !== "stopped") {
      evidence.push({ source: "channel", detail: `${session.channel_type}: the hub holds this process, last event is first-hand` });
      evidence.push({ source: "last_event", detail: session.status });
      return { state: last, evidence };
    }
    evidence.push({ source: "last_event", detail: `${session.status}; a pid without a provider listing does not prove the session is loaded` });
    return { state: "uncertain", evidence };
  }

  // No pid of the session's own. A session a hub holds (webhook, hub-held channels) lives and dies with that
  // hub: if the hub process is gone the last report is a ghost's, however recent it was.
  if (last !== "stopped" && session.hub_pid && (await deps.hubGone?.(session))) {
    evidence.push({ source: "pid", detail: `hub pid ${session.hub_pid} is gone; the session it held went with it (last report: ${session.status})` });
    return { state: "stopped", evidence, hubGone: true };
  }

  // A recorded ending is believed; anything else is only the last thing someone said.
  evidence.push({ source: "last_event", detail: session.status });
  if (last === "stopped") return { state: "stopped", evidence };
  if (last && session.channel_endpoint?.url) {
    // HTTP-addressed sessions (OpenCode, webhooks) have no pid to check; their last report stands.
    return { state: last, evidence };
  }
  return { state: "uncertain", evidence };
}
