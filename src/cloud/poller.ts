import fs from "node:fs";
import path from "node:path";
import type { SessionClient } from "../session-client.js";
import type { SessionRecord } from "../session-db.js";
import { claudeAccountDirs, claudeStateFile } from "./claude-cloud.js";
import { apiHeaders, CLAUDE_API_BASE, eventsPath, lastAssistantText, parseSession, sessionPath, ShapeError, turnsSince, type EndedTurn, type TurnState } from "./claude-sessions-api.js";

/**
 * The no-tunnel reply path for Claude cloud lanes (audit `cloud-verify`, "Proposal"). A cloud session cannot reach a
 * hub with no public URL, so the daemon asks instead: every 15 s, for each lane with status `cloud` and provider
 * `claude`, it reads the session from Claude's own (undocumented, see claude-sessions-api.ts) API with the lane's
 * account token. A turn that ended since the last one seen is delivered through POST /v1/notify, the path a hook or
 * relay uses, so the parent gets the normal notice with the reply as its preview.
 *
 * What it posts. A Claude cloud session takes more turns after a reply (`claude -p <msg> --cloud <id>`), so a
 * finished turn is `turn_end` (which `done` watchers hear, comms.ts EVENT_OF), never `completed`: `completed` turns the
 * lane into `cloud_finished`, after which the hub refuses messages to it and this poller stops reading it. A turn
 * that asks for input is `waiting_input`; a failed turn is `failed` (which ends the lane).
 *
 * Every turn: two turns can end inside one interval, so each turn the events list closes (a `stop_hook_summary`
 * event) after the last one delivered gets its own notice, oldest first.
 * Exactly once: the session's `turn.ended_at` is saved in the lane's `channel_endpoint.last_turn_ended_at` after the
 * notices, and each notice carries `event_id` `cloud-poll:<lane>:<turn end>`, which the daemon treats as the same notice if it
 * is sent again (a save that failed after the notice went out). Lanes a webhook already ended (`cloud_finished`,
 * `cloud_failed`) and lanes stopped or ended any other way are not polled. AGENT_HUB_CLOUD_POLL=0 turns it off.
 */

export interface PollerOptions {
  client: SessionClient;
  /** Config directory by account id. Default: claudeAccountDirs(). */
  accountDirs?: () => Record<string, string>;
  fetch?: typeof fetch;
  baseUrl?: string;
  intervalMs?: number;
  /** How often a lane idle for more than `idleAfterMs` is read. */
  idleIntervalMs?: number;
  idleAfterMs?: number;
  now?: () => number;
  warn?: (msg: string) => void;
}

interface RowState {
  nextAt: number;
  warned: Set<string>;
}

type Outcome = { kind: "ok"; json: unknown } | { kind: "status"; status: number };

export const POLL_NOTE_UNAVAILABLE = "reply path unavailable";

export class CloudPoller {
  private timer: NodeJS.Timeout | null = null;
  private running: Promise<void> | null = null;
  private readonly rows = new Map<string, RowState>();
  /** When the current pass started: a lane's next read counts from here, so a pass that takes a moment does not push it a whole interval later. */
  private passAt = 0;
  private readonly fetchFn: typeof fetch;
  private readonly base: string;
  private readonly interval: number;
  private readonly idleInterval: number;
  private readonly idleAfter: number;
  private readonly now: () => number;
  private readonly warn: (msg: string) => void;
  private readonly dirs: () => Record<string, string>;

  constructor(private readonly opts: PollerOptions) {
    this.fetchFn = opts.fetch ?? fetch;
    this.base = (opts.baseUrl ?? CLAUDE_API_BASE).replace(/\/$/, "");
    this.interval = opts.intervalMs ?? 15_000;
    this.idleInterval = opts.idleIntervalMs ?? 60_000;
    this.idleAfter = opts.idleAfterMs ?? 3_600_000;
    this.now = opts.now ?? Date.now;
    this.warn = opts.warn ?? ((m) => console.error(`[cloud-poller] ${m}`));
    this.dirs = opts.accountDirs ?? (() => claudeAccountDirs());
  }

  start(): this {
    if (this.timer) return this;
    this.timer = setInterval(() => void this.tick(), this.interval);
    this.timer.unref?.();
    void this.tick();
    return this;
  }

  async stop(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    await this.running;
  }

  /** One pass over the cloud lanes. Never throws, and never runs twice at once. */
  tick(): Promise<void> {
    if (this.running) return this.running;
    this.running = this.pass()
      .catch((e) => this.warn(`pass failed: ${e instanceof Error ? e.message : String(e)}`))
      .finally(() => (this.running = null));
    return this.running;
  }

  private async pass(): Promise<void> {
    this.passAt = this.now();
    const { sessions } = await this.opts.client.listSessions({ status: "cloud", limit: 500 });
    const live = new Set<string>();
    for (const row of sessions) {
      if (row.status !== "cloud" || row.ended_at || (row.provider ?? row.cli_type) !== "claude") continue;
      const ep = (row.channel_endpoint ?? {}) as Record<string, unknown>;
      const cloudId = typeof ep.cloud_session_id === "string" ? ep.cloud_session_id : row.provider_session_id;
      if (!cloudId) continue;
      live.add(row.session_id);
      const st = this.rows.get(row.session_id) ?? { nextAt: 0, warned: new Set<string>() };
      this.rows.set(row.session_id, st);
      if (this.now() < st.nextAt) continue;
      try {
        await this.pollRow(row, cloudId, ep, st);
      } catch (e) {
        this.once(row, st, "error", `lane ${row.session_id}: ${e instanceof Error ? e.message : String(e)}`);
        st.nextAt = this.passAt + this.idleInterval;
      }
    }
    // Lanes that ended or were stopped are forgotten: they are not polled again.
    for (const id of [...this.rows.keys()]) if (!live.has(id)) this.rows.delete(id);
  }

  private async pollRow(row: SessionRecord, cloudId: string, ep: Record<string, unknown>, st: RowState): Promise<void> {
    const got = await this.get(row, sessionPath(cloudId), st);
    if (!got) return;
    let state: TurnState;
    try {
      state = parseSession(got);
    } catch (e) {
      return this.unavailable(row, st, e);
    }
    const last = typeof ep.last_turn_ended_at === "number" ? ep.last_turn_ended_at : 0;
    const quietSince = Math.max(state.turnEndedAt ?? 0, state.lastEventAt ?? 0, Date.parse(row.created_at ?? "") || 0);
    st.nextAt = this.passAt + (this.now() - quietSince > this.idleAfter ? this.idleInterval : this.interval);
    if (state.ended) {
      // The remote session is over: say so once and stop reading it (until the lane changes).
      this.once(row, st, "ended", `lane ${row.session_id}: cloud session ${cloudId} has ended on Claude's side; no longer polled`);
      st.nextAt = Number.POSITIVE_INFINITY;
      return;
    }
    if (!state.idle || state.turnEndedAt === null || state.turnEndedAt <= last) return;
    if (state.unknownBucket) this.once(row, st, `bucket:${state.unknownBucket}`, `lane ${row.session_id}: unknown turn status "${state.unknownBucket}", reported as a finished turn`);

    const events = await this.get(row, eventsPath(cloudId), st);
    if (!events) return;
    let turns: EndedTurn[];
    try {
      // Every turn that ended since the last one delivered; without turn markers, the latest turn alone.
      const found = turnsSince(events, last);
      turns = found && found.length ? found : [{ endedAt: state.turnEndedAt, text: lastAssistantText(events) }];
    } catch (e) {
      return this.unavailable(row, st, e);
    }
    // The lane may have been stopped or ended while the API was read. A notice now would set a stopped lane back to
    // `idle` (postNotify only keeps `cloud`, `cloud_finished` and `cloud_failed`) and tell its parent about a gone lane.
    const current = await this.opts.client.getSession(row.session_id);
    if (current.status !== "cloud" || current.ended_at) return;
    for (const [i, turn] of turns.entries()) {
      // What the session resource says (input wanted, failed) is about its latest turn only; earlier ones finished.
      const latest = i === turns.length - 1;
      const event = !latest ? "turn_end" : state.outcome === "failed" ? "failed" : state.outcome === "waiting_input" ? "waiting_input" : "turn_end";
      await this.opts.client.notify({
        event,
        session_id: row.session_id,
        ...(turn.text ? { last_assistant_message: turn.text } : {}),
        ...(event === "failed" && state.detail ? { error: state.detail } : {}),
        event_id: `cloud-poll:${row.session_id}:${turn.endedAt}`,
      });
    }
    const fresh = await this.opts.client.getSession(row.session_id).catch(() => row);
    const endpoint: Record<string, unknown> = { ...(fresh.channel_endpoint ?? ep), last_turn_ended_at: state.turnEndedAt };
    delete endpoint.reply_path_note;
    await this.saveEndpoint(row.session_id, endpoint);
  }

  /** GET with the account token; a 401 re-reads the credentials file once and retries. Null when it did not work. */
  private async get(row: SessionRecord, route: string, st: RowState): Promise<unknown | null> {
    const account = row.account ?? "main";
    const dir = this.dirs()[account];
    if (!dir) {
      this.unavailable(row, st, new Error(`unknown Claude account "${account}"`));
      return null;
    }
    let token = readToken(dir);
    if (!token) {
      this.unavailable(row, st, new Error(`no OAuth token in ${path.join(dir, ".credentials.json")} (run claude once on account ${account} to sign in)`));
      return null;
    }
    const org = readOrg(dir);
    let r: Outcome;
    try {
      r = await this.request(route, token, org);
      if (r.kind === "status" && r.status === 401) {
        // The CLI refreshes the token in that file; it may have done so since it was read.
        token = readToken(dir);
        r = token ? await this.request(route, token, org) : r;
      }
    } catch (e) {
      if (!(e instanceof ShapeError)) throw e;
      this.unavailable(row, st, e);
      return null;
    }
    if (r.kind === "status") {
      const why = r.status === 401 ? `the account ${account} token was refused (401) twice; run claude once on that account so it refreshes the token` : `HTTP ${r.status} from ${route.replace(/session_[A-Za-z0-9]+/, "<id>")}`;
      this.unavailable(row, st, new Error(why));
      return null;
    }
    return r.json;
  }

  private async request(route: string, token: string, org: string | null): Promise<Outcome> {
    const res = await this.fetchFn(this.base + route, { headers: apiHeaders(token, org), signal: AbortSignal.timeout(20_000) });
    if (!res.ok) return { kind: "status", status: res.status };
    const text = await res.text();
    try {
      return { kind: "ok", json: JSON.parse(text) };
    } catch {
      throw new ShapeError(`the response from ${route.replace(/session_[A-Za-z0-9]+/, "<id>")} is not JSON`);
    }
  }

  /** One warning per lane and reason, a note on the lane, and a slower poll. Never throws. */
  private unavailable(row: SessionRecord, st: RowState, e: unknown): void {
    const why = e instanceof Error ? e.message : String(e);
    st.nextAt = this.passAt + this.idleInterval;
    if (!this.once(row, st, `unavailable:${why}`, `lane ${row.session_id}: ${POLL_NOTE_UNAVAILABLE}: ${why}`)) return;
    const ep = { ...((row.channel_endpoint ?? {}) as Record<string, unknown>), reply_path_note: `${POLL_NOTE_UNAVAILABLE}: ${why}` };
    void this.saveEndpoint(row.session_id, ep).catch(() => undefined);
  }

  /**
   * PATCH replaces the whole endpoint, and the daemon's answers leave out keys named like secrets (publicSession). A
   * cloud lane's endpoint (startCloudLane) holds none, so writing back what was read loses nothing; any other endpoint
   * is left alone rather than risk dropping a key this poller never saw.
   */
  private async saveEndpoint(sessionId: string, endpoint: Record<string, unknown>): Promise<void> {
    if (endpoint.cloud !== true) return;
    await this.opts.client.updateSession(sessionId, { channel_endpoint: endpoint });
  }

  private once(row: SessionRecord, st: RowState, key: string, msg: string): boolean {
    if (st.warned.has(key)) return false;
    st.warned.add(key);
    this.warn(msg);
    return true;
  }
}

function readToken(dir: string): string | null {
  try {
    const t = (JSON.parse(fs.readFileSync(path.join(dir, ".credentials.json"), "utf8")) as { claudeAiOauth?: { accessToken?: unknown } }).claudeAiOauth?.accessToken;
    return typeof t === "string" && t ? t : null;
  } catch {
    return null;
  }
}

function readOrg(dir: string): string | null {
  try {
    const o = (JSON.parse(fs.readFileSync(claudeStateFile(dir), "utf8")) as { oauthAccount?: { organizationUuid?: unknown } }).oauthAccount?.organizationUuid;
    return typeof o === "string" && o ? o : null;
  } catch {
    return null;
  }
}

/** Whether the poller should run: remote access on, the comms contract on (it delivers through /v1/notify), and not switched off. */
export function cloudPollEnabled(remote: boolean, comms: boolean, env: NodeJS.ProcessEnv = process.env): boolean {
  return remote && comms && env.AGENT_HUB_CLOUD_POLL !== "0";
}
