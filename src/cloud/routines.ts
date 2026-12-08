import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { CLAUDE_API_BASE, apiHeaders } from "./claude-sessions-api.js";

/**
 * example's example 11: the cloud manager may start Routines (Claude Code cloud scheduled tasks) through the hub, with no
 * daily cap unless one is set (`cloud.routines.daily_cap` in config.json, or AGENT_HUB_ROUTINE_DAILY_CAP).
 *
 * UNDOCUMENTED API: the triggers API that Claude Code's own scheduled-task tool calls (`/v1/code/triggers`), with the
 * account's OAuth token, as the cloud reply poller reads sessions. The request and response fields below are those seen
 * in that API's list answer on 7 December 2026 (`name`, `cron_expression`, `enabled`, `job_config.ccr.environment_id`,
 * `job_config.ccr.session_context.{model,sources[].git_repository.url,allowed_tools}`, `job_config.ccr.events[].data`
 * as a user message, `next_run_at`, `last_run`). Everything that depends on them is in this file.
 *
 * A start is one create or one run-now; a Routine's later scheduled fires are Anthropic's and are not counted. The hub
 * records the Routines it created, and `routine_list` shows only those, never the account's other Routines.
 */

/** Without this beta header the triggers API answers 404 (checked live on 7 December 2026: 404 without it, 200 with it). */
export const TRIGGERS_BETA = "ccr-triggers-2026-01-30";

export interface RoutineSettings {
  /** Starts allowed per local day; null means no cap (the default). */
  dailyCap: number | null;
  /** The Claude account whose token starts them (an account name of the hub config, default `main`). */
  account: string;
  environmentId?: string;
  model?: string;
}

export function readRoutineSettings(configPath: string, env: NodeJS.ProcessEnv = process.env): RoutineSettings {
  let cloud: Record<string, any> = {};
  try {
    cloud = (JSON.parse(fs.readFileSync(configPath, "utf8")) as { cloud?: Record<string, any> }).cloud ?? {};
  } catch {
    // No config file: the defaults, no cap.
  }
  const r = (cloud.routines ?? {}) as Record<string, unknown>;
  const capRaw = env.AGENT_HUB_ROUTINE_DAILY_CAP ?? r.daily_cap;
  let dailyCap: number | null = null;
  if (capRaw !== undefined && capRaw !== null && capRaw !== "" && capRaw !== "0" && capRaw !== 0) {
    const n = Number(capRaw);
    if (!Number.isInteger(n) || n < 1) throw new Error(`cloud.routines.daily_cap must be a whole number of at least 1 (or absent for no cap), got ${JSON.stringify(capRaw)}`);
    dailyCap = n;
  }
  const str = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : undefined);
  return {
    dailyCap,
    account: str(r.account) ?? "main",
    environmentId: str(r.environment_id) ?? str(env.AGENT_HUB_CLAUDE_CLOUD_ENV) ?? str(cloud.claude?.environment_id),
    model: str(r.model),
  };
}

export interface RoutineRequest {
  name: string;
  prompt: string;
  /** Repository URLs to check out (https://github.com/<owner>/<repo>). */
  repos: string[];
  /** A cron expression for a recurring Routine; absent starts it once now. */
  cron?: string;
  environmentId?: string;
  model?: string;
}

export interface RoutineRecord {
  id: string;
  name: string;
  created_at: string;
  caller: string;
  lane: string;
}

export type FetchFn = typeof fetch;

export interface RoutineDeps {
  stateDir: string;
  settings: () => RoutineSettings;
  /** The account's token and organisation, read when needed and never kept or logged. */
  credentials: (account: string) => { token: string; org: string | null } | null;
  fetchFn?: FetchFn;
  base?: string;
  now?: () => Date;
}

const localDay = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;

export class RoutineService {
  constructor(private readonly deps: RoutineDeps) {}

  private get countFile() {
    return path.join(this.deps.stateDir, "routine-starts.json");
  }
  private get recordFile() {
    return path.join(this.deps.stateDir, "routines.json");
  }

  startsToday(): number {
    try {
      const c = JSON.parse(fs.readFileSync(this.countFile, "utf8")) as { day?: string; count?: number };
      return c.day === localDay(this.now()) && Number.isInteger(c.count) ? c.count! : 0;
    } catch {
      return 0;
    }
  }

  private now(): Date {
    return this.deps.now?.() ?? new Date();
  }

  private countStart(): void {
    fs.mkdirSync(this.deps.stateDir, { recursive: true });
    fs.writeFileSync(this.countFile, JSON.stringify({ day: localDay(this.now()), count: this.startsToday() + 1 }));
  }

  /** Null when another start is allowed today, else the refusal. */
  capRefusal(): string | null {
    const cap = this.deps.settings().dailyCap;
    if (cap === null) return null;
    const used = this.startsToday();
    if (used < cap) return null;
    return (
      `daily Routine cap reached: ${used} of ${cap} Routine starts used today (the count resets at local midnight). ` +
      'Nothing was started. example can raise or remove "cloud.routines.daily_cap" in the hub config.'
    );
  }

  records(): RoutineRecord[] {
    try {
      const r = JSON.parse(fs.readFileSync(this.recordFile, "utf8")) as unknown;
      return Array.isArray(r) ? (r as RoutineRecord[]) : [];
    } catch {
      return [];
    }
  }

  private saveRecords(list: RoutineRecord[]): void {
    fs.mkdirSync(this.deps.stateDir, { recursive: true });
    const tmp = `${this.recordFile}.${randomUUID()}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(list, null, 2));
    fs.renameSync(tmp, this.recordFile);
  }

  private async api(method: string, route: string, body?: unknown): Promise<{ status: number; json: any }> {
    const s = this.deps.settings();
    const cred = this.deps.credentials(s.account);
    if (!cred) throw new Error(`no Claude sign-in for account "${s.account}" (run claude once on that account)`);
    const res = await (this.deps.fetchFn ?? fetch)(`${this.deps.base ?? CLAUDE_API_BASE}${route}`, {
      method,
      headers: { ...apiHeaders(cred.token, cred.org), "anthropic-beta": TRIGGERS_BETA, ...(body !== undefined ? { "content-type": "application/json" } : {}) },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(30_000),
    });
    const text = await res.text();
    let json: any = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = { raw: text.slice(0, 300) };
    }
    return { status: res.status, json };
  }

  private static brief(t: any) {
    return {
      id: t?.id,
      name: t?.name,
      enabled: t?.enabled,
      cron_expression: t?.cron_expression || null,
      next_run_at: t?.next_run_at || null,
      last_run: t?.last_run ? { status: t.last_run.status, session_id: t.last_run.session_id, fired_at: t.last_run.fired_at } : null,
    };
  }

  /** The trigger in an answer: at the top level, or one level down (a create answered 200 with it wrapped, seen live). */
  private static triggerOf(json: any): any | null {
    if (typeof json?.id === "string" && json.id.startsWith("trig_")) return json;
    for (const v of Object.values(json ?? {})) if (v && typeof v === "object" && typeof (v as any).id === "string" && (v as any).id.startsWith("trig_")) return v;
    return null;
  }

  private static apiError(what: string, r: { status: number; json: any }): Error {
    const msg = r.json?.error?.message ?? r.json?.message ?? (typeof r.json?.raw === "string" ? r.json.raw : "");
    return new Error(`${what}: HTTP ${r.status}${msg ? ` (${String(msg).slice(0, 300)})` : ""}`);
  }

  /** Create a Routine and, when it has no schedule, run it once now. Either way it counts as one start. */
  async start(req: RoutineRequest, who: { caller: string; lane: string }): Promise<Record<string, unknown>> {
    const refusal = this.capRefusal();
    if (refusal) throw new CapReached(refusal);
    const s = this.deps.settings();
    const environmentId = req.environmentId ?? s.environmentId;
    if (!environmentId) throw new Error('no cloud environment for Routines: set "cloud.routines.environment_id" (or "cloud.claude.environment_id") in the hub config');
    const model = req.model ?? s.model ?? "claude-sonnet-5-5";
    const body = {
      name: req.name,
      cron_expression: req.cron ?? "",
      enabled: !!req.cron,
      // No connectors unless asked: the server would otherwise attach every connector of the account.
      clear_mcp_connections: true,
      job_config: {
        ccr: {
          environment_id: environmentId,
          session_context: { model, sources: req.repos.map((url) => ({ git_repository: { url } })), allowed_tools: ["Bash", "Read", "Write", "Edit", "Glob", "Grep"] },
          events: [{ data: { uuid: randomUUID(), session_id: "", type: "user", parent_tool_use_id: null, message: { content: req.prompt, role: "user" } } }],
        },
      },
    };
    const created = await this.api("POST", "/v1/code/triggers", body);
    const t = RoutineService.triggerOf(created.json);
    if (created.status >= 300 || !t) throw RoutineService.apiError("creating the Routine failed", created);
    this.countStart();
    this.saveRecords([...this.records(), { id: t.id, name: req.name, created_at: this.now().toISOString(), caller: who.caller, lane: who.lane }]);
    let run: unknown = null;
    if (!req.cron) {
      const r = await this.api("POST", `/v1/code/triggers/${encodeURIComponent(t.id)}/run`, {});
      if (r.status >= 300) throw RoutineService.apiError(`the Routine ${t.id} was created but running it failed`, r);
      run = r.json;
    }
    return { routine: RoutineService.brief(t), ran_now: !req.cron, run, starts_today: this.startsToday(), daily_cap: s.dailyCap };
  }

  /** Run one of the hub's own Routines again now. Counts one start. */
  async runNow(id: string): Promise<Record<string, unknown>> {
    if (!this.records().some((r) => r.id === id)) throw new Error(`no Routine ${id} started through the hub`);
    const refusal = this.capRefusal();
    if (refusal) throw new CapReached(refusal);
    const r = await this.api("POST", `/v1/code/triggers/${encodeURIComponent(id)}/run`, {});
    if (r.status >= 300) throw RoutineService.apiError(`running the Routine ${id} failed`, r);
    this.countStart();
    return { id, run: r.json, starts_today: this.startsToday(), daily_cap: this.deps.settings().dailyCap };
  }

  /** The Routines the hub started, with their current state. */
  async list(): Promise<Record<string, unknown>> {
    const out = [];
    for (const rec of this.records()) {
      const r = await this.api("GET", `/v1/code/triggers/${encodeURIComponent(rec.id)}`);
      out.push(r.status === 200 ? { ...RoutineService.brief(RoutineService.triggerOf(r.json) ?? r.json), started_by: rec.caller } : { id: rec.id, name: rec.name, started_by: rec.caller, state: r.status === 404 ? "deleted" : `unreadable (HTTP ${r.status})` });
    }
    return { routines: out, starts_today: this.startsToday(), daily_cap: this.deps.settings().dailyCap };
  }

  /** Delete one of the hub's Routines (cleanup; not offered to cloud lanes). Falls back to disabling it when the API has no delete. */
  async remove(id: string): Promise<string> {
    const del = await this.api("DELETE", `/v1/code/triggers/${encodeURIComponent(id)}`);
    let how: string;
    if (del.status < 300 || del.status === 404) how = del.status === 404 ? "already gone" : "deleted";
    else {
      const off = await this.api("POST", `/v1/code/triggers/${encodeURIComponent(id)}`, { enabled: false });
      if (off.status >= 300) throw RoutineService.apiError(`deleting the Routine ${id} failed (HTTP ${del.status}) and disabling it failed`, off);
      how = `disabled (the API refused DELETE with HTTP ${del.status})`;
    }
    this.saveRecords(this.records().filter((r) => r.id !== id));
    return how;
  }
}

export class CapReached extends Error {}
