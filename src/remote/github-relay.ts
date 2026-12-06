import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import type { SessionRecord } from "../session-db.js";
import { BodyTooLargeError, clientKey, readRawBody, sendJson, type ExtensionContext } from "./http.js";
import { RateLimiter } from "./callers.js";
import { projectOf } from "./mcp-http.js";
import { isGithubId, tryNormalizeRepoId } from "./repo.js";
import type { AuditLog } from "./audit.js";

/**
 * The GitHub webhook relay (comms-contract.md 4.3). A cloud lane that cannot load the hub MCP
 * (Codex cloud today) reports back by its pull request; GitHub tells the hub, the hub tells the
 * lane's parent. GitHub cannot send a bearer token, so this is its own path, not `/v1/notify`:
 * the only way in is a valid HMAC-SHA256 signature over the exact bytes received, plus replay
 * protection. Nothing else on the daemon is reachable by signature.
 */

export const GITHUB_WEBHOOK_PATH = "/v1/webhooks/github";
/** The HMAC covers the whole body, so a body is read in full before it can be verified; this bounds that. A PR or check event is a few hundred KB at most. */
const MAX_BODY_BYTES = 1024 * 1024;
/** How long a delivery id is remembered, and the oldest event we accept. Equal, so no replay falls between the two. */
export const REPLAY_WINDOW_MS = 7 * 24 * 3600 * 1000;
const MAX_REMEMBERED = 10_000;
const FAILURES_PER_MIN = 20;
const GLOBAL_FAILURES_PER_MIN = 300;

/** `X-Hub-Signature-256: sha256=<hex>` over the raw body. Constant-time on equal-length digests. */
export function verifySignature(secret: string, rawBody: Buffer, header: string | undefined): boolean {
  if (!header) return false;
  const m = /^sha256=([0-9a-f]{64})$/i.exec(header.trim());
  if (!m) return false;
  const expected = createHmac("sha256", secret).update(rawBody).digest();
  const given = Buffer.from(m[1], "hex");
  return given.length === expected.length && timingSafeEqual(given, expected);
}

/**
 * Delivery ids already accepted, kept on disk so a daemon restart does not reopen the window.
 * GitHub gives every delivery a GUID in `X-GitHub-Delivery` and a manual redelivery keeps it, so
 * "seen before" is exactly "replayed". Pruned when written: no timer.
 */
export class ReplayStore {
  private readonly seen = new Map<string, number>();

  constructor(
    private readonly file: string | null,
    private readonly windowMs = REPLAY_WINDOW_MS,
  ) {
    if (file && fs.existsSync(file)) {
      try {
        const raw = JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, number>;
        for (const [id, at] of Object.entries(raw)) if (typeof at === "number") this.seen.set(id, at);
      } catch {
        // An unreadable file is treated as empty; the freshness check still bounds any replay.
      }
    }
  }

  /** True the first time an id is claimed within the window, false after. */
  claim(id: string, now = Date.now()): boolean {
    this.prune(now);
    if (this.seen.has(id)) return false;
    this.seen.set(id, now);
    this.persist();
    return true;
  }

  /** Claim every key or none: true only when all were unseen (a delivery id and a body hash together). */
  claimAll(ids: string[], now = Date.now()): boolean {
    this.prune(now);
    if (ids.some((id) => this.seen.has(id))) return false;
    for (const id of ids) this.seen.set(id, now);
    this.persist();
    return true;
  }

  /** Give an id back when delivery failed, so GitHub's redelivery is not refused as a replay. */
  release(id: string): void {
    if (this.seen.delete(id)) this.persist();
  }

  releaseAll(ids: string[]): void {
    let changed = false;
    for (const id of ids) changed = this.seen.delete(id) || changed;
    if (changed) this.persist();
  }

  private prune(now: number): void {
    for (const [id, at] of this.seen) if (now - at > this.windowMs) this.seen.delete(id);
    if (this.seen.size >= MAX_REMEMBERED) {
      const oldest = [...this.seen.entries()].sort((a, b) => a[1] - b[1]).slice(0, this.seen.size - MAX_REMEMBERED + 1);
      for (const [id] of oldest) this.seen.delete(id);
    }
  }

  private persist(): void {
    if (!this.file) return;
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      const tmp = `${this.file}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(Object.fromEntries(this.seen)), { mode: 0o600 });
      fs.renameSync(tmp, this.file);
    } catch (e) {
      console.error("[github-relay] could not persist the delivery ids:", e instanceof Error ? e.message : e);
    }
  }
}

export interface RelayEvent {
  /** Short label, for the audit log. */
  what: string;
  repo: string;
  branch: string | null;
  /** The text a lane's PR title and body are searched for a marker in. */
  searchText: string;
  prNumber: number | null;
  url: string | null;
  title: string | null;
  timestamp: number | null;
  kind: "progress" | "result" | "blocker";
  summary: string;
}

export type ParsedEvent = { event: RelayEvent } | { ignored: string };

/** One line, bounded, control characters out: GitHub text is data from a stranger, never an instruction. */
export function plain(text: unknown, max = 160): string {
  const s = typeof text === "string" ? text : "";
  return s.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim().slice(0, max);
}

const str = (v: unknown): string | null => (typeof v === "string" && v ? v : null);
const time = (v: unknown): number | null => {
  const t = typeof v === "string" ? Date.parse(v) : NaN;
  return Number.isNaN(t) ? null : t;
};

/** Turn a GitHub payload into what the relay needs, or say why it is ignored. */
export function parseGithubEvent(eventName: string, payload: Record<string, any>): ParsedEvent {
  const repo = str(payload.repository?.full_name) ?? "unknown repository";

  if (eventName === "pull_request") {
    const pr = payload.pull_request ?? {};
    const action = String(payload.action ?? "");
    const kinds: Record<string, [RelayEvent["kind"], string]> = {
      opened: ["result", "opened"],
      reopened: ["progress", "reopened"],
      synchronize: ["progress", "received new commits on"],
      ready_for_review: ["progress", "marked ready for review"],
      closed: ["result", pr.merged ? "merged" : "closed without merging"],
    };
    const hit = kinds[action];
    if (!hit) return { ignored: `pull_request action "${action}" is not relayed` };
    // A pull request from a fork into this repository is signed by GitHub like any other, and its branch name and
    // title are the fork author's to choose. Only a branch of the repository itself can be a lane's work.
    const headRepo = str(pr.head?.repo?.full_name);
    if (!headRepo || headRepo.toLowerCase() !== repo.toLowerCase()) {
      return { ignored: "pull request from a fork (or from a deleted repository), which is never a lane's work" };
    }
    const number = typeof pr.number === "number" ? pr.number : null;
    return {
      event: {
        what: `pull_request.${action}`,
        repo,
        branch: str(pr.head?.ref),
        searchText: `${str(pr.title) ?? ""}\n${str(pr.body) ?? ""}`,
        prNumber: number,
        url: str(pr.html_url),
        title: plain(pr.title),
        timestamp: time(pr.updated_at),
        kind: hit[0],
        summary: `${hit[1]} pull request #${number ?? "?"} on ${repo}`,
      },
    };
  }

  if (eventName === "check_run") {
    if (payload.action !== "completed") return { ignored: `check_run action "${String(payload.action)}" is not relayed` };
    const run = payload.check_run ?? {};
    const conclusion = String(run.conclusion ?? "unknown");
    const bad = ["failure", "timed_out", "cancelled", "action_required"].includes(conclusion);
    // A check on a fork's pull request carries no pull_requests; one on a same-repository pull request lists it with
    // matching head and base repositories. Require the latter: anything else could be a fork's branch.
    const pulls: any[] = Array.isArray(run.pull_requests) ? run.pull_requests : [];
    const sameRepo = pulls.length > 0 && pulls.every((p) => p?.head?.repo?.id !== undefined && p.head.repo.id === p.base?.repo?.id);
    if (!sameRepo) return { ignored: "check is not on a pull request from this repository, so it is not relayed" };
    const pr = pulls[0];
    return {
      event: {
        what: `check_run.completed`,
        repo,
        // The same-repository pull request's own head ref decides, not the suite's branch: if the two ever disagreed, the
        // pull request is the one we verified belongs to this repository.
        branch: str(pr?.head?.ref) ?? str(run.check_suite?.head_branch),
        searchText: "",
        prNumber: typeof pr?.number === "number" ? pr.number : null,
        url: str(run.html_url),
        title: plain(run.name),
        timestamp: time(run.completed_at),
        kind: bad ? "blocker" : "progress",
        summary: `had a check finish ${plain(conclusion, 20)} on ${repo}`,
      },
    };
  }

  if (eventName === "issue_comment") {
    return { ignored: "issue_comment payloads carry no branch, so they cannot be mapped to a lane" };
  }
  return { ignored: `event "${eventName}" is not relayed` };
}

/** `agent-hub/<id>-<slug>` (the contract) or `agent-hub/<slug>-<id>` (hub worktrees): both ends are tried. */
export function agentIdsFromBranch(branch: string | null): string[] {
  const m = branch ? /^agent-hub\/(.+)$/.exec(branch) : null;
  if (!m) return [];
  const parts = m[1].split(/[-/]/).filter(Boolean);
  return [...new Set([parts[0], parts[parts.length - 1]].filter(Boolean))];
}

/** A lane is told to put `[agent-hub:<agent id>]` in its PR title; a provider that picks its own branch name still maps. */
export function agentIdsFromMarker(text: string): string[] {
  return [...text.matchAll(/agent-hub:([A-Za-z0-9][A-Za-z0-9_-]{3,63})/g)].map((m) => m[1]);
}

export interface RelayOptions {
  /** The shared secret; null = the relay is not configured and answers 503. */
  secret: string | null;
  killSwitch: () => boolean;
  audit: AuditLog;
  /** Where the delivery ids are kept; null = memory only (tests). */
  replayFile: string | null;
  now?: () => number;
}

export class GithubRelay {
  private readonly replay: ReplayStore;
  private readonly failures = new RateLimiter();
  private readonly globalFailures = new RateLimiter();
  private readonly now: () => number;

  constructor(
    private readonly ctx: ExtensionContext,
    private readonly opts: RelayOptions,
  ) {
    this.replay = new ReplayStore(opts.replayFile);
    this.now = opts.now ?? Date.now;
  }

  private findLane(ids: string[]): SessionRecord | null {
    for (const id of ids) {
      const s = this.ctx.db.findByAgentId(id);
      if (s && s.channel_endpoint?.cloud === true) return s;
    }
    return null;
  }

  async handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const who = clientKey(req);
    const deny = (status: number, error: string, headers: Record<string, string> = {}) => {
      this.opts.audit.write({ caller: "github-relay", tool: "webhook", project: null, outcome: "denied", detail: `${status} ${error}`, source: who });
      sendJson(res, status, { error }, headers);
    };
    const fail = () => {
      this.failures.record(who, this.now());
      this.globalFailures.record("all", this.now());
    };

    if (req.method !== "POST") return deny(405, "method not allowed", { allow: "POST" });
    if (this.opts.killSwitch()) return deny(503, "remote access is switched off");
    if (!this.opts.secret) return deny(503, "github relay is not configured: set AGENT_HUB_GITHUB_WEBHOOK_SECRET");

    // A request that fails verification is throttled; one that passes is never refused for someone else's failures
    // (a flood of bad signatures must not make genuine deliveries return 429: the hub does not retry them). So the
    // order is: verify, then count failures. The body is capped at 1 MB, which keeps verifying cheap.
    const rejectBad = (what: string) => {
      const perKey = this.failures.blocked(who, FAILURES_PER_MIN, this.now());
      const global = this.globalFailures.blocked("all", GLOBAL_FAILURES_PER_MIN, this.now());
      if (perKey.blocked || global.blocked) {
        const retry = Math.max(perKey.blocked ? perKey.retryAfterS : 1, global.blocked ? global.retryAfterS : 1);
        return deny(429, "too many failed attempts", { "retry-after": String(retry) });
      }
      fail();
      return deny(401, what);
    };

    // Refuse what cannot be authentic before reading any of it: a request with no well-formed signature header, and
    // one whose declared size is over the limit. (The HMAC covers the whole body, so a request that passes both
    // still has to be read in full before it can be verified: that is what the 1 MB cap bounds.)
    const sigHeader = header(req, "x-hub-signature-256");
    if (!sigHeader || !/^sha256=[0-9a-f]{64}$/i.test(sigHeader.trim())) return rejectBad("invalid signature");
    const declared = Number(req.headers["content-length"]);
    if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) return deny(413, "payload too large");

    let raw: Buffer;
    try {
      raw = await readRawBody(req, MAX_BODY_BYTES);
    } catch (e) {
      if (e instanceof BodyTooLargeError) return deny(413, "payload too large");
      return deny(400, "could not read the request body");
    }

    // Authenticity first, over the exact bytes received. Nothing in the body is looked at before this passes.
    if (!verifySignature(this.opts.secret, raw, sigHeader)) return rejectBad("invalid signature");

    const deliveryId = header(req, "x-github-delivery")?.trim();
    if (!deliveryId || !/^[A-Za-z0-9-]{8,80}$/.test(deliveryId)) return deny(400, "missing or malformed X-GitHub-Delivery");
    const eventName = header(req, "x-github-event")?.trim();
    if (!eventName) return deny(400, "missing X-GitHub-Event");

    let payload: Record<string, any>;
    try {
      payload = JSON.parse(raw.toString("utf8"));
      if (!payload || typeof payload !== "object") throw new Error("not an object");
    } catch {
      return deny(400, "payload is not JSON");
    }

    // X-GitHub-Delivery is not covered by the signature, so on its own it is no replay protection: a captured
    // body and signature replayed under a fresh id would pass. The body is what the signature covers, so a hash
    // of the body is the other key, and both must be unseen.
    const bodyKey = `b:${createHash("sha256").update(raw).digest("hex")}`;
    const claimKeys = [`d:${deliveryId}`, bodyKey];

    if (eventName === "ping") {
      if (!this.replay.claimAll(claimKeys, this.now())) return deny(409, "replayed delivery");
      this.opts.audit.write({ caller: "github-relay", tool: "webhook", project: null, outcome: "ok", detail: "ping", source: who });
      return sendJson(res, 200, { ok: true, pong: true });
    }

    const parsed = parseGithubEvent(eventName, payload);
    if ("ignored" in parsed) {
      this.opts.audit.write({ caller: "github-relay", tool: "webhook", project: null, outcome: "ok", detail: `ignored: ${parsed.ignored}`, source: who });
      return sendJson(res, 202, { ok: true, ignored: parsed.ignored });
    }
    const ev = parsed.event;

    // Replay protection, in two parts that cover each other: unseen keys, and an event newer than the
    // window the keys are kept for. A captured request can be neither a repeat nor older than the memory.
    const age = ev.timestamp === null ? null : this.now() - ev.timestamp;
    if (age === null) return deny(400, "event carries no timestamp, so its freshness cannot be checked");
    if (age > REPLAY_WINDOW_MS) return deny(409, "stale event");
    if (!this.replay.claimAll(claimKeys, this.now())) return deny(409, "replayed delivery");

    const lane = this.findLane([...agentIdsFromBranch(ev.branch), ...agentIdsFromMarker(ev.searchText)]);
    if (!lane) {
      this.opts.audit.write({ caller: "github-relay", tool: "webhook", project: null, outcome: "ok", detail: `${ev.what}: no lane for branch ${plain(ev.branch ?? "none", 80)}`, source: who });
      return sendJson(res, 202, { ok: true, ignored: "no cloud lane matches this branch or marker" });
    }

    // A lane is bound to the repository it was summoned in. A signed event from any other repository that shares
    // the secret (an organisation webhook covers many) cannot address it, whatever its branch or title says.
    const project = projectOf(lane);
    const eventRepo = tryNormalizeRepoId(`github.com/${ev.repo}`);
    if (!isGithubId(project) || project !== eventRepo) {
      this.opts.audit.write({ caller: "github-relay", tool: "webhook", project, lane: lane.session_id, outcome: "denied", detail: `${ev.what}: repository does not match the lane's`, source: who });
      return sendJson(res, 202, { ok: true, ignored: "the event's repository is not the lane's repository" });
    }
    const parent = lane.parent_session_id;
    if (!parent) return sendJson(res, 202, { ok: true, ignored: "the lane has no parent session to tell" });

    if (this.opts.killSwitch()) {
      this.replay.releaseAll(claimKeys);
      return deny(503, "remote access is switched off");
    }

    const laneName = lane.name ?? lane.agent_id ?? lane.session_id;
    // No text written by a person goes into the message: the title, and everything else free-form, stay on GitHub.
    // What the parent gets is what the hub derived itself: the lane, the event, the repository and the PR link.
    const link = ev.url && ev.url.toLowerCase().startsWith(`https://github.com/${ev.repo.toLowerCase()}/`) ? `: ${ev.url}` : "";
    const body = `[github relay] Cloud lane "${laneName}" (${lane.provider ?? lane.cli_type}) ${ev.summary}${link}`;
    try {
      const sent = await this.ctx.client().sendMessage({
        msg_id: `gh-${deliveryId}`,
        from_session_id: lane.session_id,
        to_session_id: parent,
        kind: ev.kind,
        body,
        // A notice: `system` and `notify: []` keep it from subscribing anyone or being notified about, so it can never start a loop.
        metadata: { system: true, untrusted: true, relay: "github", event: ev.what, repo: ev.repo, pr: ev.prNumber, delivery: deliveryId },
        notify: [],
      });
      this.opts.audit.write({ caller: "github-relay", tool: "webhook", project, lane: lane.session_id, outcome: "ok", detail: ev.what, source: who });
      return sendJson(res, 200, { ok: true, lane: lane.session_id, msg_id: sent.message.msg_id, delivered: sent.delivered });
    } catch (e) {
      // Let GitHub's redelivery through: the event was not acted on.
      this.replay.releaseAll(claimKeys);
      this.opts.audit.write({ caller: "github-relay", tool: "webhook", project, lane: lane.session_id, outcome: "error", detail: e instanceof Error ? e.message.slice(0, 120) : "send failed", source: who });
      return sendJson(res, 502, { error: "could not hand the message to the daemon" });
    }
  }
}

function header(req: http.IncomingMessage, name: string): string | undefined {
  const v = req.headers[name];
  return Array.isArray(v) ? v[0] : v;
}
