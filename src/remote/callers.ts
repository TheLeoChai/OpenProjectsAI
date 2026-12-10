import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { normalizeRepoId } from "./repo.js";
import { fileLayers } from "../layer-flags.js";
import { hubDir } from "../names.js";

/**
 * Remote callers (comms-contract.md 4.1): the cloud lanes that reach the hub MCP through the
 * tunnel. One bearer token per caller. Only its SHA-256 is stored, so the config file leaks
 * nothing usable; the token itself is printed once by `scripts/remote-caller.mjs add` and then
 * lives in the cloud environment's secrets.
 */

/** Tools a remote caller may be granted. `agent_dispatch` and `agent_ask` are deliberately absent: not built remotely yet. */
export const REMOTE_TOOLS = ["parent_message", "parent_inbox", "session_whoami", "agent_send", "agent_status", "db_read", "routine_start", "routine_list"] as const;
export type RemoteTool = (typeof REMOTE_TOOLS)[number];

/** Named in the contract (4.1) but not offered by this build; a config that asks for them is refused, not ignored. */
export const NOT_YET_REMOTE_TOOLS = ["agent_dispatch", "agent_ask"] as const;

export interface RemoteCaller {
  id: string;
  label: string;
  /** Lowercase hex SHA-256 of the bearer token. */
  token_sha256: string;
  tools: RemoteTool[];
  /** Repository identities (remote URL or full path, see repo.ts), normalised; never a directory name. Empty means none. */
  projects: string[];
  rate_limit_per_min: number;
  /** ISO timestamp; a caller without one never expires, which `add` does not allow. */
  expires_at?: string;
}

export interface RemoteConfig {
  enabled: boolean;
  callers: RemoteCaller[];
  /** Where the config came from, for error messages. */
  source: string;
  /** Raw secret for the GitHub relay, if configured in the file (the environment variable wins). */
  githubWebhookSecret?: string;
}

export const DEFAULT_RATE_LIMIT_PER_MIN = 60;

export function hubHome(): string {
  return hubDir();
}

export function defaultConfigPath(env: NodeJS.ProcessEnv = process.env): string {
  return env.AGENT_HUB_CONFIG ?? path.join(hubHome(), "config.json");
}

/** The kill switch file (comms-contract.md 4.1). While it exists the daemon refuses every remote request. */
export function defaultKillSwitchPath(env: NodeJS.ProcessEnv = process.env): string {
  return env.AGENT_HUB_REMOTE_OFF_FILE ?? path.join(hubHome(), "remote.off");
}

export function killSwitchActive(file: string): boolean {
  try {
    fs.statSync(file);
    return true;
  } catch (e) {
    // Only "there is no such file" means the switch is off. Any other failure (permissions, a transient I/O error)
    // cannot tell us it is off, so it counts as on: the switch fails closed.
    const code = (e as NodeJS.ErrnoException)?.code;
    return code !== "ENOENT" && code !== "ENOTDIR";
  }
}

/**
 * Whether remote access is switched on, read without validating the callers: a malformed `remote_callers` entry must
 * not stop a daemon that has remote access off. An unreadable file means off; OPENPROJECTS_REMOTE overrides the file.
 */
export function remoteEnabled(configPath = defaultConfigPath(), env: NodeJS.ProcessEnv = process.env): boolean {
  if (env.AGENT_HUB_REMOTE === "0") return false;
  if (env.AGENT_HUB_REMOTE === "1") return true;
  try {
    const raw = JSON.parse(fs.readFileSync(configPath, "utf8")) as unknown;
    return !!raw && typeof raw === "object" && fileLayers(raw as Record<string, unknown>, env).cloud;
  } catch {
    return false;
  }
}

export function hashToken(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex");
}

/** A fresh 256-bit token. The `ahr_` prefix lets a secret scanner and a human recognise it. */
export function generateToken(): string {
  return `ahr_${randomBytes(32).toString("hex")}`;
}

/**
 * The caller whose token this is, or null. Every caller's hash is compared, with a constant-time
 * compare on equal-length digests, and the loop never exits early, so the time taken does not
 * reveal how many callers exist or which prefix matched. Expiry is checked after the match.
 */
export function verifyBearer(
  token: string,
  callers: readonly RemoteCaller[],
  now = Date.now(),
): { caller: RemoteCaller } | { error: "invalid" | "expired" } {
  const presented = Buffer.from(hashToken(token), "hex");
  let found: RemoteCaller | null = null;
  for (const c of callers) {
    const stored = Buffer.from(c.token_sha256, "hex");
    const same = stored.length === presented.length && timingSafeEqual(stored, presented);
    if (same && found === null) found = c;
  }
  if (!found) return { error: "invalid" };
  if (found.expires_at && Date.parse(found.expires_at) <= now) return { error: "expired" };
  return { caller: found };
}

/** Parse `Authorization: Bearer <token>`; anything else is no token. */
export function bearerFrom(header: string | undefined): string | null {
  if (!header) return null;
  const m = /^Bearer[ \t]+(\S+)$/i.exec(header.trim());
  return m ? m[1] : null;
}

/** `90d`, `12h`, `30m`, or an ISO date. Returns an ISO timestamp. */
export function parseExpiry(spec: string, now = Date.now()): string {
  const m = /^(\d+)([dhm])$/.exec(spec.trim());
  if (m) {
    const unit = m[2] === "d" ? 86_400_000 : m[2] === "h" ? 3_600_000 : 60_000;
    return new Date(now + Number(m[1]) * unit).toISOString();
  }
  const t = Date.parse(spec);
  if (Number.isNaN(t)) throw new Error(`expiry must look like 90d, 12h, 30m or an ISO date, got "${spec}"`);
  return new Date(t).toISOString();
}

/** Reject a caller row that would be silently weaker or stronger than its author meant. */
export function validateCaller(raw: unknown): RemoteCaller {
  const c = raw as Partial<RemoteCaller> | null;
  if (!c || typeof c !== "object") throw new Error("remote caller must be an object");
  if (typeof c.id !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(c.id)) {
    throw new Error("remote caller id must be 1-64 characters of letters, digits, '.', '_' or '-'");
  }
  const where = `remote caller "${c.id}"`;
  if (typeof c.token_sha256 !== "string" || !/^[0-9a-f]{64}$/.test(c.token_sha256)) {
    throw new Error(`${where}: token_sha256 must be 64 lowercase hex characters`);
  }
  if (!Array.isArray(c.tools) || c.tools.length === 0) throw new Error(`${where}: tools must be a non-empty list`);
  for (const t of c.tools) {
    if ((NOT_YET_REMOTE_TOOLS as readonly string[]).includes(t)) {
      throw new Error(`${where}: tool "${t}" is not available remotely in this build (planned with the hub tool surface)`);
    }
    if (!(REMOTE_TOOLS as readonly string[]).includes(t)) {
      throw new Error(`${where}: unknown tool "${t}"; remote tools are ${REMOTE_TOOLS.join(", ")}`);
    }
  }
  if (!Array.isArray(c.projects) || c.projects.some((p) => typeof p !== "string" || !p)) {
    throw new Error(`${where}: projects must be a list of repository URLs or absolute paths`);
  }
  if (c.projects.includes("*")) throw new Error(`${where}: a wildcard project is not allowed; name each repository`);
  let projects: string[];
  try {
    projects = c.projects.map(normalizeRepoId);
  } catch (e) {
    throw new Error(`${where}: ${e instanceof Error ? e.message : e}`);
  }
  const rate = c.rate_limit_per_min ?? DEFAULT_RATE_LIMIT_PER_MIN;
  if (!Number.isInteger(rate) || rate < 1 || rate > 6000) throw new Error(`${where}: rate_limit_per_min must be an integer from 1 to 6000`);
  if (c.expires_at !== undefined && Number.isNaN(Date.parse(c.expires_at))) throw new Error(`${where}: expires_at is not a date`);
  return {
    id: c.id,
    label: typeof c.label === "string" ? c.label : c.id,
    token_sha256: c.token_sha256,
    tools: [...new Set(c.tools)] as RemoteTool[],
    projects: [...new Set(projects)],
    rate_limit_per_min: rate,
    ...(c.expires_at ? { expires_at: new Date(c.expires_at).toISOString() } : {}),
  };
}

/**
 * The remote section of `config.json`, as the daemon reads it. The switch is off unless the file
 * says `remoteMcp.enabled: true` or `OPENPROJECTS_REMOTE=1`; `OPENPROJECTS_REMOTE=0` forces it off.
 * A malformed caller fails loudly: the daemon must not start with a half-understood allowlist.
 */
export function loadRemoteConfig(configPath = defaultConfigPath(), env: NodeJS.ProcessEnv = process.env): RemoteConfig {
  let raw: Record<string, unknown> = {};
  if (fs.existsSync(configPath)) raw = JSON.parse(fs.readFileSync(configPath, "utf8")) as Record<string, unknown>;
  // Audit round 15, F2: only when setup.js recorded it (src/setup-stamp.ts); a nested hub takes it from its parent.
  let enabled = fileLayers(raw, env).cloud;
  if (env.AGENT_HUB_REMOTE === "1") enabled = true;
  if (env.AGENT_HUB_REMOTE === "0") enabled = false;
  const list = Array.isArray(raw.remote_callers) ? raw.remote_callers : [];
  const callers = list.map(validateCaller);
  const ids = new Set<string>();
  for (const c of callers) {
    if (ids.has(c.id)) throw new Error(`remote caller id "${c.id}" appears twice`);
    ids.add(c.id);
  }
  const secret = typeof raw.github_webhook_secret === "string" && raw.github_webhook_secret ? raw.github_webhook_secret : undefined;
  return { enabled, callers, source: configPath, githubWebhookSecret: secret };
}

/** The relay's shared secret: the environment first, then the file. Never logged. */
export function githubSecret(cfg: RemoteConfig, env: NodeJS.ProcessEnv = process.env): string | null {
  return env.AGENT_HUB_GITHUB_WEBHOOK_SECRET || cfg.githubWebhookSecret || null;
}

/**
 * A sliding window per key, pruned when it is read, so there is no timer. `take` answers whether
 * one more event fits and, if not, how many seconds until one would.
 */
export class RateLimiter {
  private readonly hits = new Map<string, number[]>();

  constructor(private readonly windowMs = 60_000) {}

  take(key: string, limit: number, now = Date.now()): { ok: true } | { ok: false; retryAfterS: number } {
    const recent = (this.hits.get(key) ?? []).filter((t) => now - t < this.windowMs);
    if (recent.length >= limit) {
      this.hits.set(key, recent);
      return { ok: false, retryAfterS: Math.max(1, Math.ceil((recent[0] + this.windowMs - now) / 1000)) };
    }
    recent.push(now);
    this.hits.set(key, recent);
    if (this.hits.size > 10_000) this.sweep(now);
    return { ok: true };
  }

  /** Count without recording: used for failed-auth throttling, where only failures are recorded. */
  blocked(key: string, limit: number, now = Date.now()): { blocked: false } | { blocked: true; retryAfterS: number } {
    const recent = (this.hits.get(key) ?? []).filter((t) => now - t < this.windowMs);
    if (recent.length < limit) return { blocked: false };
    return { blocked: true, retryAfterS: Math.max(1, Math.ceil((recent[0] + this.windowMs - now) / 1000)) };
  }

  record(key: string, now = Date.now()): void {
    const recent = (this.hits.get(key) ?? []).filter((t) => now - t < this.windowMs);
    recent.push(now);
    this.hits.set(key, recent);
    if (this.hits.size > 10_000) this.sweep(now);
  }

  private sweep(now: number): void {
    for (const [k, v] of this.hits) if (v.every((t) => now - t >= this.windowMs)) this.hits.delete(k);
  }
}

/** Read-modify-write the config file, keeping every key this module does not own, with owner-only permissions. */
export function updateConfigFile(configPath: string, mutate: (raw: Record<string, unknown>) => void): void {
  let raw: Record<string, unknown> = {};
  if (fs.existsSync(configPath)) raw = JSON.parse(fs.readFileSync(configPath, "utf8")) as Record<string, unknown>;
  mutate(raw);
  fs.mkdirSync(path.dirname(configPath), { recursive: true });
  const tmp = `${configPath}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(raw, null, 2) + "\n", { mode: 0o600 });
  fs.renameSync(tmp, configPath);
}

/**
 * The callers as of now. The file is re-read when its modification time changes, so
 * `remote-caller.mjs revoke` takes effect on the next request without a restart. A file that
 * cannot be read or fails validation yields no callers: closed, not stale.
 */
export class CallerStore {
  private cfg: RemoteConfig;
  private mtimeMs = -1;

  constructor(
    private readonly configPath: string,
    private readonly env: NodeJS.ProcessEnv = process.env,
  ) {
    this.cfg = loadRemoteConfig(configPath, env); // a bad file stops the daemon at start, loudly
    this.mtimeMs = this.stamp();
  }

  private stamp(): number {
    try {
      return fs.statSync(this.configPath).mtimeMs;
    } catch {
      return 0;
    }
  }

  current(): RemoteConfig {
    const m = this.stamp();
    if (m !== this.mtimeMs) {
      this.mtimeMs = m;
      try {
        this.cfg = loadRemoteConfig(this.configPath, this.env);
      } catch (e) {
        console.error(`[remote] ${this.configPath} is unreadable, refusing every remote caller: ${e instanceof Error ? e.message : e}`);
        this.cfg = { ...this.cfg, callers: [] };
      }
    }
    return this.cfg;
  }
}
