/**
 * Messages into an Antigravity (agy) Remote Agent conversation: the ladder's `cloud_push` for agy lanes.
 *
 * Why not the CLI. The documented ways in are `agy --remote-agent --conversation <id> -i <message>` (the message on
 * the command line, which Windows caps at 32,767 characters, under a pseudo terminal, with no sign of whether it
 * arrived) and the stdin form `--input-format stream-json`, which agy 1.5.23 refuses with a remote agent: run on
 * 4 Dec 2026, `agy --remote-agent --conversation <id> --input-format stream-json --output-format stream-json` exits 2
 * with "error: --remote-agent does not support --print yet" (agy --help: "--input-format  Input format for print
 * mode"). So the hub uses the backend's own send RPC, UNDOCUMENTED (agy-remote-api.ts, AGY_SEND_PATH), with agy's
 * token and User-Agent, the same as the reply poller. Nothing of the message is on a command line.
 *
 * Delivered means seen. A push counts as delivered only once `getConversation` shows a new user input carrying the
 * message (its `msg_id=<id>` header token, else its exact text). Before sending, the conversation is read: a message
 * already there (an earlier attempt that landed after its result was lost) is reported delivered and not sent again.
 * A send the API accepted that does not show up in time, or a send whose answer was lost, is `ambiguous`: it may have
 * arrived, so the ladder never sends it again. Refusals no retry changes (400, 403, 404, no token source) are
 * `permanent` (one FAILED notice); the rest (401 after a refresh, 429, 5xx, the conversation not found yet) are
 * retried inside the ladder's bound, then failed with one notice.
 *
 * The token is never printed, logged or written; failure details name the route without ids.
 */
import type { SessionRecord } from "../session-db.js";
import type { ChannelOutcome } from "../wake.js";
import { messageIdPresent } from "../channels/claude-transcript.js";
import { defaultKillSwitchPath, killSwitchActive } from "../remote/callers.js";
import {
  AGY_API_BASE,
  AGY_MAX_STEP_PAGES,
  AGY_SEND_PATH,
  agyConversationPath,
  agyHeaders,
  agyNextPage,
  agySendBody,
  agyUserAgent,
  agyUserInputs,
  findAgyConversationId,
  readAgyToken,
  ShapeError,
  type AgyToken,
  type AgyTokenResult,
} from "./agy-remote-api.js";
import { agentIdOf, defaultAgyRefresh, defaultAgyVersion } from "./poller.js";

export interface AgySendOptions {
  baseUrl?: string;
  fetch?: typeof fetch;
  readToken?: () => Promise<AgyTokenResult>;
  /** Refresh agy's token after a 401. Default: `agy usage` once. */
  refresh?: () => Promise<void>;
  version?: () => Promise<string | null>;
  /** How long a sent message may take to show in the conversation. Default 45 s. */
  confirmMs?: number;
  /** How often the conversation is read while waiting. Default 1.5 s. */
  confirmEveryMs?: number;
  killed?: () => boolean;
  platform?: NodeJS.Platform;
}

export interface AgySendSpec {
  session: SessionRecord;
  envelope: string;
  /** The hub message id; the envelope carries it as `msg_id=<id>`, which is how the message is found again. */
  msgId?: string;
  signal?: AbortSignal;
}

/** Both a ChannelOutcome (the provider module's cloud_push) and a CloudDelivered (the cloud module's cloud_deliver). */
export type AgySent = ChannelOutcome & { detail: string };

type Res = { status: number; json: unknown };

/** A sender with its own token cache and backend-id cache (one per daemon). */
export function agyRemoteSender(opts: AgySendOptions = {}): (spec: AgySendSpec) => Promise<AgySent> {
  const base = (opts.baseUrl ?? AGY_API_BASE).replace(/\/$/, "");
  const fetchFn = opts.fetch ?? fetch;
  const killed = opts.killed ?? (() => killSwitchActive(defaultKillSwitchPath()));
  const platform = opts.platform ?? process.platform;
  const confirmMs = opts.confirmMs ?? 45_000;
  const every = opts.confirmEveryMs ?? 1_500;
  const remoteIds = new Map<string, string>();
  let token: AgyToken | null = null;
  let ua: string | null = null;

  const readToken = async (force: boolean): Promise<AgyTokenResult> => {
    if (!force && token && (token.expiresAt === null || token.expiresAt - 60_000 > Date.now())) return { ok: true, token };
    const got = await (opts.readToken ?? readAgyToken)().catch((e): AgyTokenResult => ({ ok: false, why: `could not read agy's token: ${e instanceof Error ? e.message : String(e)}` }));
    token = got.ok ? got.token : null;
    return got;
  };

  /** One call; a 401 refreshes the token once (`agy usage`) and retries. Throws only on a lost answer (network, abort). */
  const call = async (method: "GET" | "POST", route: string, body: string | undefined, signal?: AbortSignal): Promise<Res | { why: string }> => {
    let t = await readToken(false);
    if (!t.ok) return { why: t.why };
    if (!ua) {
      const v = await (opts.version ?? defaultAgyVersion)().catch(() => null);
      if (!v) return { why: "could not read the installed agy version (agy --version), which the API's User-Agent must name" };
      ua = agyUserAgent(v, t.token.authMethod ?? "consumer");
    }
    const once = async (tok: string): Promise<Res> => {
      const timeout = AbortSignal.timeout(30_000);
      const r = await fetchFn(base + route, {
        method,
        headers: { ...agyHeaders(tok, ua!), ...(body !== undefined ? { "Content-Type": "application/json; charset=utf-8" } : {}) },
        ...(body !== undefined ? { body } : {}),
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      });
      const text = await r.text();
      let json: unknown = null;
      try {
        json = text ? JSON.parse(text) : null;
      } catch {
        if (r.ok) throw new ShapeError(`the response from ${labelOf(route)} is not JSON`);
      }
      return { status: r.status, json };
    };
    let r = await once(t.token.accessToken);
    if (r.status === 401) {
      await (opts.refresh ?? defaultAgyRefresh)().catch(() => undefined);
      t = await readToken(true);
      if (!t.ok) return { why: `agy's token was refused (401) and could not be read again after agy usage: ${t.why}` };
      r = await once(t.token.accessToken);
    }
    return r;
  };

  /** A GET for reading (lookups, the conversation): null when it did not work, with the reason in `lastWhy`. */
  let lastWhy = "";
  const get = async (route: string, signal?: AbortSignal): Promise<unknown | null> => {
    const r = await call("GET", route, undefined, signal);
    if ("why" in r) return (lastWhy = r.why), null;
    if (r.status < 200 || r.status > 299) return (lastWhy = httpWhy(r.status, labelOf(route))), null;
    return r.json;
  };

  const pagesOf = async (id: string, signal?: AbortSignal): Promise<unknown[] | null> => {
    const pages: unknown[] = [];
    let pageToken: string | undefined;
    for (let i = 0; i < AGY_MAX_STEP_PAGES; i++) {
      const body = await get(agyConversationPath(id, pageToken), signal);
      if (body === null) return null;
      pages.push(body);
      const next = agyNextPage(body);
      if (!next) return pages;
      pageToken = next;
    }
    lastWhy = `the conversation has more than ${AGY_MAX_STEP_PAGES} pages of steps, so the message could not be looked for in all of them`;
    return null;
  };

  return async (spec) => {
    const { session, envelope, msgId, signal } = spec;
    // Nothing is pushed to a cloud session while the kill switch is on; the message stays queued.
    if (killed()) return { ok: false, detail: "remote access is switched off: nothing is pushed to cloud sessions" };
    if (platform !== "win32") return { ok: false, permanent: true, detail: `agy's token is read from the Windows Credential Manager; on ${platform} the hub cannot send to an agy remote conversation. Nothing was sent` };
    const matches = (text: string) => (msgId ? messageIdPresent(text, msgId) : text.trim() === envelope.trim());
    try {
      // The backend id: saved on the lane by the reply poller, else found here the same way.
      const ep = (session.channel_endpoint ?? {}) as Record<string, unknown>;
      let remoteId = (typeof ep.remote_conversation_id === "string" && ep.remote_conversation_id) || remoteIds.get(session.session_id) || null;
      if (!remoteId) {
        lastWhy = "";
        const found = await findAgyConversationId((r) => get(r, signal), agentIdOf(session), Date.parse(session.created_at ?? "") || 0);
        if (found === undefined) return { ok: false, detail: `could not look up the lane's remote conversation (${lastWhy}); nothing was sent` };
        if (found === null) return { ok: false, detail: `no remote agy conversation carries [agent-hub] lane=${agentIdOf(session)} yet; nothing was sent` };
        remoteId = found;
        remoteIds.set(session.session_id, found);
      }

      // Already there (an earlier attempt landed after its answer was lost): delivered, never sent twice.
      const before = await pagesOf(remoteId, signal);
      if (!before) return { ok: false, detail: `could not read the remote conversation before sending (${lastWhy}); nothing was sent` };
      const seen = agyUserInputs(before).filter((u) => matches(u.text)).length;
      if (msgId && seen > 0) return { ok: true, mode: "queue", detail: "already in the remote conversation (an earlier attempt landed); not sent again" };

      let sent: Res | { why: string };
      try {
        sent = await call("POST", AGY_SEND_PATH, agySendBody(remoteId, envelope, msgId), signal);
      } catch (e) {
        if (e instanceof ShapeError) return { ok: false, ambiguous: true, detail: `the send was answered in a shape the hub does not know (${e.message}); it may have arrived` };
        return { ok: false, ambiguous: true, detail: `the send's answer was lost (${e instanceof Error ? e.message : String(e)}); it may have arrived, so it is not sent again` };
      }
      if ("why" in sent) return { ok: false, detail: `${sent.why}; nothing was sent` };
      if (sent.status < 200 || sent.status > 299) {
        const why = httpWhy(sent.status, labelOf(AGY_SEND_PATH));
        const permanent = sent.status === 400 || sent.status === 403 || sent.status === 404;
        return { ok: false, ...(permanent ? { permanent: true } : {}), detail: `${why}; nothing was sent` };
      }

      // Delivered only once the conversation shows it.
      const deadline = Date.now() + confirmMs;
      while (Date.now() < deadline) {
        if (signal?.aborted) break;
        await sleep(every, signal);
        // After the send, a failed read is not a failed send: keep looking until the deadline.
        const pages = await pagesOf(remoteId, signal).catch(() => null);
        if (!pages) continue;
        const now = agyUserInputs(pages).filter((u) => matches(u.text));
        if (now.length > seen) {
          const at = now.at(-1)!.at;
          return { ok: true, mode: "queue", detail: `delivered: the remote conversation shows the message${at ? ` (user input at ${new Date(at).toISOString()})` : ""}` };
        }
      }
      return { ok: false, ambiguous: true, detail: `the API accepted the send (HTTP ${sent.status}) but the conversation did not show it within ${Math.round(confirmMs / 1000)} s; it may still arrive, so it is not sent again` };
    } catch (e) {
      if (e instanceof ShapeError) return { ok: false, detail: `agy's API answered in a shape the hub does not know (${e.message}); nothing was sent` };
      // A read before the send that lost its answer: nothing was sent yet.
      return { ok: false, detail: `could not reach agy's API (${e instanceof Error ? e.message : String(e)}); nothing was sent` };
    }
  };
}

function labelOf(route: string): string {
  return route.replace(/conversationId=[^&]+/, "conversationId=<id>").replace(/pageToken=[^&]+/, "pageToken=<t>");
}

function httpWhy(status: number, label: string): string {
  if (status === 401) return "agy's token was refused (401) even after `agy usage` refreshed it; sign agy in again (agy acp --login)";
  if (status === 403) return `HTTP 403 from ${label}: Google may have changed the User-Agent or version gate on this undocumented API`;
  if (status === 404) return `HTTP 404 from ${label}: the remote conversation was not found`;
  if (status === 400) return `HTTP 400 from ${label}: the API refused the request's shape (undocumented API changed?)`;
  return `HTTP ${status} from ${label}`;
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const t = setTimeout(done, ms);
    function done() {
      clearTimeout(t);
      signal?.removeEventListener("abort", done);
      resolve();
    }
    signal?.addEventListener("abort", done, { once: true });
  });
}
