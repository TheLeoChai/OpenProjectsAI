import fs from "node:fs";
import path from "node:path";
import type { SessionClient } from "../session-client.js";
import type { SessionRecord } from "../session-db.js";
import { claudeAccountDirs, claudeStateFile } from "./claude-cloud.js";
import { apiHeaders, CLAUDE_API_BASE, eventsPath, lastAssistantText, parseSession, sessionPath, ShapeError, turnsSince, type EndedTurn, type TurnState } from "./claude-sessions-api.js";
import {
  AGY_API_BASE,
  agyConversationPath,
  agyHeaders,
  agyNextPage,
  agyTurnsSince,
  agyCallWithRecovery,
  agyUserAgentProvider,
  findAgyConversationId,
  parseAgyConversation,
  readAgyToken,
  AGY_MAX_STEP_PAGES,
  type AgyToken,
  type AgyTokenResult,
  type AgyTurnState,
  type AgyUserAgentProvider,
} from "./agy-remote-api.js";
import { agyCommand } from "./antigravity-remote.js";
import { runCliOffThread } from "./exec.js";
import { defaultConfigPath, remoteEnabled } from "../remote/callers.js";
import { processSetup, setupState } from "../setup-state.js";

/**
 * The no-tunnel reply path for Claude cloud lanes (see the cloud design). A cloud session cannot reach a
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
 * `cloud_failed`) and lanes stopped or ended any other way are not polled. OPENPROJECTS_CLOUD_POLL=0 turns it off.
 *
 * Antigravity lanes (provider `antigravity`) are read the same way from agy's own, undocumented, remote-agent API
 * (agy-remote-api.ts) with agy's token from the Windows Credential Manager. The id agy logs is not the backend id, so
 * the first read finds the backend conversation whose first prompt carries `[agent-hub] lane=<id>` and keeps it in
 * `channel_endpoint.remote_conversation_id`. Each planner response completed since the last one delivered is a
 * `turn_end` notice, with the same `event_id` and `last_turn_ended_at` bookkeeping. A 401 runs `agy usage` once (it
 * refreshes agy's token) and retries; a 403 builds the User-Agent again (agyUserAgentProvider, shared with the sender)
 * and retries once.
 */

/** What the agy reader needs; tests replace each part. */
export interface AgyPollerOptions {
  baseUrl?: string;
  readToken?: () => Promise<AgyTokenResult>;
  /** Refresh agy's token after a 401. Default: run `agy usage` once. */
  refresh?: () => Promise<void>;
  /** The installed agy version, for the User-Agent. Default: `agy --version`. */
  version?: () => Promise<string | null>;
}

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
  agy?: AgyPollerOptions;
  /** Read agy lanes too (labs). Default: whether labs is enabled in this process. */
  labs?: boolean;
}

interface RowState {
  nextAt: number;
  warned: Set<string>;
  /** agy: backend conversations already read and found not to be this lane's. */
  notMine?: Set<string>;
}

/** How long before a lane's backend conversation not being found is worth a warning (agy creates it at once). */
const AGY_FIND_WARN_MS = 10 * 60_000;
/** At most this many pages of one conversation's steps are read. */
const AGY_MAX_PAGES = AGY_MAX_STEP_PAGES;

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
  private readonly agyBase: string;
  /** agy cloud lanes are a labs feature: they are read only when labs is enabled. */
  private readonly agyOn: boolean;
  /** agy's token, held in memory only (never logged), re-read when it expires or is refused. */
  private agyToken: AgyToken | null = null;
  private readonly agyUa: AgyUserAgentProvider;
  /** Reply-path notes being written (unavailable); a pass waits for them. */
  private readonly saves = new Set<Promise<unknown>>();

  constructor(private readonly opts: PollerOptions) {
    this.agyOn = opts.labs ?? processSetup().labs.on;
    this.agyBase = (opts.agy?.baseUrl ?? AGY_API_BASE).replace(/\/$/, "");
    this.agyUa = opts.agy?.version ? agyUserAgentProvider(opts.agy.version) : defaultAgyUserAgents();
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
      const provider = row.provider ?? row.cli_type;
      if (row.status !== "cloud" || row.ended_at || (provider !== "claude" && !(provider === "antigravity" && this.agyOn))) continue;
      const ep = (row.channel_endpoint ?? {}) as Record<string, unknown>;
      const cloudId = typeof ep.cloud_session_id === "string" ? ep.cloud_session_id : row.provider_session_id;
      if (!cloudId) continue;
      live.add(row.session_id);
      const st = this.rows.get(row.session_id) ?? { nextAt: 0, warned: new Set<string>() };
      this.rows.set(row.session_id, st);
      if (this.now() < st.nextAt) continue;
      try {
        if (provider === "antigravity") await this.pollAgyRow(row, ep, st);
        else await this.pollRow(row, cloudId, ep, st);
      } catch (e) {
        this.once(row, st, "error", `lane ${row.session_id}: ${e instanceof Error ? e.message : String(e)}`);
        st.nextAt = this.passAt + this.idleInterval;
      }
    }
    // Notes written during the pass are on the lane before the pass counts as done.
    await Promise.all(this.saves);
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
    await this.deliver(row, ep, state, turns);
  }

  /**
   * agy lanes: find the backend conversation once, read it (every page of steps), and deliver each planner response
   * completed since the last one delivered, through the same `deliver` as Claude lanes.
   */
  private async pollAgyRow(row: SessionRecord, ep: Record<string, unknown>, st: RowState): Promise<void> {
    let remoteId = typeof ep.remote_conversation_id === "string" && ep.remote_conversation_id ? ep.remote_conversation_id : null;
    if (!remoteId) {
      const found = await this.findAgyConversation(row, st);
      if (found === undefined) return; // the API could not be read; already reported
      if (found === null) {
        // The list was read, so an earlier failed read's note no longer holds.
        if (noted(ep, st)) await this.recovered(row, st);
        st.nextAt = this.passAt + this.interval;
        const age = this.now() - (Date.parse(row.created_at ?? "") || this.now());
        if (age > AGY_FIND_WARN_MS) this.once(row, st, "agy-not-found", `lane ${row.session_id}: no remote agy conversation carries [agent-hub] lane=${agentIdOf(row)} yet; still looking`);
        return;
      }
      remoteId = found;
      const fresh = await this.opts.client.getSession(row.session_id).catch(() => row);
      ep = { ...((fresh.channel_endpoint ?? ep) as Record<string, unknown>), remote_conversation_id: remoteId };
      await this.saveEndpoint(row.session_id, ep);
      // A failed read later in this pass writes its note onto this endpoint, not the one read before the id was saved.
      row = { ...row, channel_endpoint: ep };
    }
    const pages = await this.agyPages(row, remoteId, st);
    if (!pages) return;
    let state: AgyTurnState;
    let turns: EndedTurn[];
    const last = typeof ep.last_turn_ended_at === "number" ? ep.last_turn_ended_at : 0;
    try {
      state = parseAgyConversation(pages);
      turns = agyTurnsSince(pages, last);
    } catch (e) {
      return this.unavailable(row, st, e);
    }
    // Read and understood: a note or warning from an earlier failed pass no longer holds, whichever lane's 403 retry
    // (or which other change) fixed it.
    if (noted(ep, st)) await this.recovered(row, st);
    const quietSince = Math.max(state.turnEndedAt ?? 0, state.lastEventAt ?? 0, Date.parse(row.created_at ?? "") || 0);
    st.nextAt = this.passAt + (this.now() - quietSince > this.idleAfter ? this.idleInterval : this.interval);
    if (!state.idle || state.turnEndedAt === null || state.turnEndedAt <= last || !turns.length) return;
    await this.deliver(row, ep, state, turns);
  }

  /**
   * The backend id of the lane's conversation (findAgyConversationId). Null when none carries the lane's tag yet;
   * undefined when the API could not be read (already reported).
   */
  private async findAgyConversation(row: SessionRecord, st: RowState): Promise<string | null | undefined> {
    try {
      return await findAgyConversationId((route) => this.agyGet(row, route, st), agentIdOf(row), Date.parse(row.created_at ?? "") || 0, (st.notMine ??= new Set<string>()));
    } catch (e) {
      if (!(e instanceof ShapeError)) throw e;
      this.unavailable(row, st, e);
      return undefined;
    }
  }

  /** Every page of one conversation's steps (page order is UNVERIFIED, so the reader sorts by time). Null when not read. */
  private async agyPages(row: SessionRecord, remoteId: string, st: RowState): Promise<unknown[] | null> {
    const pages: unknown[] = [];
    let pageToken: string | undefined;
    for (let i = 0; i < AGY_MAX_PAGES; i++) {
      const body = await this.agyGet(row, agyConversationPath(remoteId, pageToken), st);
      if (body === null) return null;
      pages.push(body);
      let next: string | null;
      try {
        next = agyNextPage(body);
      } catch (e) {
        this.unavailable(row, st, e);
        return null;
      }
      if (!next) return pages;
      pageToken = next;
    }
    // Stopping silently could leave the newest replies unread (page order is UNVERIFIED).
    this.unavailable(row, st, new Error(`the conversation has more than ${AGY_MAX_PAGES} pages of steps; not all were read`));
    return null;
  }

  /**
   * GET from agy's API with agy's token and User-Agent. A 401 runs `agy usage` once (it refreshes the token in the
   * Credential Manager), re-reads the token and retries. A 403 builds the User-Agent again from `agy --version` (agy
   * may have been upgraded) and retries once if it changed; each at most once, in either order (agyCallWithRecovery).
   * Null when it did not work (reported once on the lane).
   */
  private async agyGet(row: SessionRecord, route: string, st: RowState): Promise<unknown | null> {
    const label = route.replace(/conversationId=[^&]+/, "conversationId=<id>").replace(/pageToken=[^&]+/, "pageToken=<t>");
    const token = await this.agyCurrentToken(false);
    if (!token.ok) {
      this.unavailable(row, st, new Error(token.why));
      return null;
    }
    const ua = await this.agyUa.get(token.token.authMethod);
    if (!ua) {
      this.unavailable(row, st, new Error("could not read the installed agy version (agy --version), which the API's User-Agent must name"));
      return null;
    }
    let r: Outcome;
    try {
      const got = await agyCallWithRecovery<Outcome>({
        token: token.token,
        ua,
        send: (accessToken, userAgent) => this.request(this.agyBase + route, agyHeaders(accessToken, userAgent), label),
        status: (o) => (o.kind === "status" ? o.status : null),
        refreshToken: async () => {
          await (this.opts.agy?.refresh ?? defaultAgyRefresh)().catch(() => undefined);
          return this.agyCurrentToken(true);
        },
        userAgents: this.agyUa,
      });
      if ("why" in got) {
        this.unavailable(row, st, new Error(got.why));
        return null;
      }
      r = got;
    } catch (e) {
      if (!(e instanceof ShapeError)) throw e;
      this.unavailable(row, st, e);
      return null;
    }
    if (r.kind === "status") {
      const why =
        r.status === 401
          ? "agy's token was refused (401) even after `agy usage` refreshed it; sign agy in again (agy acp --login)"
          : r.status === 403
            ? `HTTP 403 from ${label}: Google may have changed the User-Agent or version gate on this undocumented API`
            : `HTTP ${r.status} from ${label}`;
      this.unavailable(row, st, new Error(why));
      return null;
    }
    return r.json;
  }

  private async agyCurrentToken(force: boolean): Promise<AgyTokenResult> {
    const t = this.agyToken;
    if (!force && t && (t.expiresAt === null || t.expiresAt - 60_000 > Date.now())) return { ok: true, token: t };
    const got = await (this.opts.agy?.readToken ?? readAgyToken)().catch((e): AgyTokenResult => ({ ok: false, why: `could not read agy's token: ${e instanceof Error ? e.message : String(e)}` }));
    this.agyToken = got.ok ? got.token : null;
    return got;
  }

  /**
   * An agy lane was read and understood again after a failed pass (for example once a 403 retry with a rebuilt
   * User-Agent worked): drop its reply-path note now, not only at the next delivered turn, and forget the reasons
   * already warned so a later failure is reported again. A lane stopped or ended meanwhile is left alone.
   */
  private async recovered(row: SessionRecord, st: RowState): Promise<void> {
    const fresh = await this.opts.client.getSession(row.session_id).catch(() => null);
    if (!fresh || fresh.status !== "cloud" || fresh.ended_at) return;
    const ep = fresh.channel_endpoint as Record<string, unknown> | undefined;
    if (ep && ep.reply_path_note !== undefined) {
      const endpoint = { ...ep };
      delete endpoint.reply_path_note;
      if (!(await this.saveEndpoint(row.session_id, endpoint).then(() => true, () => false))) return;
    }
    for (const k of [...st.warned]) if (k.startsWith("unavailable:")) st.warned.delete(k);
  }

  /** Post each turn as a notice (once, by `event_id`), then save the latest turn's time and clear any reply-path note. */
  private async deliver(row: SessionRecord, ep: Record<string, unknown>, state: { turnEndedAt: number | null; outcome: string; detail: string | null }, turns: EndedTurn[]): Promise<void> {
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
    const label = route.replace(/session_[A-Za-z0-9]+/, "<id>");
    try {
      r = await this.request(this.base + route, apiHeaders(token, org), label);
      if (r.kind === "status" && r.status === 401) {
        // The CLI refreshes the token in that file; it may have done so since it was read.
        token = readToken(dir);
        r = token ? await this.request(this.base + route, apiHeaders(token, org), label) : r;
      }
    } catch (e) {
      if (!(e instanceof ShapeError)) throw e;
      this.unavailable(row, st, e);
      return null;
    }
    if (r.kind === "status") {
      const why = r.status === 401 ? `the account ${account} token was refused (401) twice; run claude once on that account so it refreshes the token` : `HTTP ${r.status} from ${label}`;
      this.unavailable(row, st, new Error(why));
      return null;
    }
    return r.json;
  }

  /** One GET. `label` names the route in messages without ids; the headers (and the token in them) are never logged. */
  private async request(url: string, headers: Record<string, string>, label: string): Promise<Outcome> {
    const res = await this.fetchFn(url, { headers, signal: AbortSignal.timeout(20_000) });
    if (!res.ok) return { kind: "status", status: res.status };
    const text = await res.text();
    try {
      return { kind: "ok", json: JSON.parse(text) };
    } catch {
      throw new ShapeError(`the response from ${label} is not JSON`);
    }
  }

  /**
   * One warning per lane and reason, a note on the lane, and a slower poll. Never throws. `key` names the reason when
   * its wording carries text that may change from run to run (a CLI's own output); by default the wording is the key.
   */
  private unavailable(row: SessionRecord, st: RowState, e: unknown, key?: string): void {
    const why = e instanceof Error ? e.message : String(e);
    st.nextAt = this.passAt + this.idleInterval;
    if (!this.once(row, st, `unavailable:${key ?? why}`,`lane ${row.session_id}: ${POLL_NOTE_UNAVAILABLE}: ${why}`)) return;
    const ep = { ...((row.channel_endpoint ?? {}) as Record<string, unknown>), reply_path_note: `${POLL_NOTE_UNAVAILABLE}: ${why}` };
    const save = this.saveEndpoint(row.session_id, ep).catch(() => undefined);
    this.saves.add(save);
    void save.finally(() => this.saves.delete(save));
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

/** Whether a lane carries a reply-path note or a warned failure that a good read should clear. */
function noted(ep: Record<string, unknown>, st: RowState): boolean {
  return ep.cloud === true && (ep.reply_path_note !== undefined || [...st.warned].some((k) => k.startsWith("unavailable:")));
}

export function readToken(dir: string): string | null {
  try {
    const t = (JSON.parse(fs.readFileSync(path.join(dir, ".credentials.json"), "utf8")) as { claudeAiOauth?: { accessToken?: unknown } }).claudeAiOauth?.accessToken;
    return typeof t === "string" && t ? t : null;
  } catch {
    return null;
  }
}

export function readOrg(dir: string): string | null {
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

/**
 * Whether the daemon's poller reads Antigravity lanes: labs is enabled, it runs (cloudPollEnabled, decided the way daemon-entry.ts does)
 * and agy's token source exists here (the Windows Credential Manager), judged from this process's environment. `doctor`
 * uses it; a summon asks the daemon instead (`cloud_poll` on /v1/health), since the daemon is what polls.
 */
export function agyPollerActive(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): boolean {
  const st = setupState(defaultConfigPath(env), env);
  return platform === "win32" && st.labs.on && cloudPollEnabled(remoteEnabled(defaultConfigPath(env), env), st.comms.on, env);
}

/** The providers the poller reads on this platform; the daemon reports them on /v1/health as `cloud_poll`. agy is a labs feature. */
export function polledProviders(platform: NodeJS.Platform = process.platform, labs = processSetup().labs.on): string[] {
  return platform === "win32" && labs ? ["claude", "antigravity"] : ["claude"];
}

/** The lane's short id, which the hub writes into the prompt as `[agent-hub] lane=<id>`. */
export function agentIdOf(row: SessionRecord): string {
  return row.agent_id ?? row.session_id.replace(/^cloud-/, "");
}

/** `agy usage`: read-only, and it refreshes agy's stored token (audit agy-pull). Its output is not read or logged. */
export async function defaultAgyRefresh(): Promise<void> {
  await runCliOffThread(agyCommand(), ["usage"], { timeoutMs: 30_000 });
}

export async function defaultAgyVersion(): Promise<string | null> {
  const r = await runCliOffThread(agyCommand(), ["--version"], { timeoutMs: 15_000 });
  return /\d+\.\d+\.\d+/.exec(r.stdout)?.[0] ?? null;
}

let sharedUserAgents: AgyUserAgentProvider | null = null;
/**
 * The one User-Agent provider for the real `agy --version`, shared by the poller and every sender in this process, so
 * a 403 rebuild by one reaches the others. Callers that inject `version` (tests) get their own.
 */
export function defaultAgyUserAgents(): AgyUserAgentProvider {
  return (sharedUserAgents ??= agyUserAgentProvider(defaultAgyVersion));
}
