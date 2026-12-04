/**
 * Antigravity (agy) Remote Agent conversations, read over HTTPS. UNDOCUMENTED: Google publishes no API for remote
 * agents (https://antigravity.google/docs/remote-agents/ names only resume from the CLI, the app or the web). These
 * routes come from the protobuf descriptors embedded in the agy 1.5.23 binary (service JetskiRemoteAgentProxyService,
 * `google.api.http` annotations) and from agy's own traffic (audit `agy-pull`, 3-4 Dec 2026). Any path, header or
 * field name below can change or be blocked without notice. Everything that depends on them is in this one file: a
 * changed shape must surface as `ShapeError` (one warning and a "reply path unavailable" note on the lane), never as
 * a crash.
 *
 * Seen for real (audit `agy-pull`, conversations example-..., example-..., example-...):
 * - Host `https://aicode.googleapis.com`. Every `remote:*` call answers 403 unless the User-Agent names the agy CLI
 *   (`antigravity/cli/<version> (...)`); with it, 200. The version is read from the installed `agy --version`.
 * - `GET /v1alpha/remote:listConversations?pageSize=20[&pageToken=]`: `conversations[]` newest first, each with
 *   `trajectoryId` = `v1/default/jetski_remote_agents_3p_devbox/<backend id>`, `status`, `createdTime`; `nextPageToken`.
 * - `GET /v1alpha/remote:getConversation?conversationId=<backend id>[&pageToken=]`: `update.status`
 *   (`CASCADE_RUN_STATUS_IDLE|RUNNING|BUSY|CANCELING|UNSPECIFIED`), `update.fullyIdle`,
 *   `update.mainTrajectoryUpdate.{lastStepError, stepsUpdate.steps[]}`. A step has `type`
 *   (`CORTEX_STEP_TYPE_USER_INPUT` with `userInput.userResponse`, `CORTEX_STEP_TYPE_PLANNER_RESPONSE` with
 *   `plannerResponse.response`, the reply text), `status` (`CORTEX_STEP_STATUS_DONE|ERROR|WAITING|RUNNING`) and
 *   `metadata.completedAt` (ISO time, nanoseconds).
 * - The id agy logs locally ("Created conversation <id>") is NOT the backend id: getConversation answers 404 for it.
 *   The backend id is found by listing conversations and matching the `[agent-hub] lane=<id>` tag the hub writes at
 *   the top of every lane prompt (cloud/index.ts buildLanePrompt).
 * - Token: the Windows Credential Manager generic credential `gemini:antigravity`, a JSON blob
 *   `{token: {access_token, expiry, ...}, auth_method}`, shared with agy. The hub only reads it and never writes it,
 *   prints it or logs it. It lives one hour; `agy usage` (read-only, the hub's sign-in check) refreshes it.
 * UNVERIFIED: how step pages are ordered (every page is read and the steps sorted by time), whether a remote
 * conversation ever ends in this API (none was seen to), and what a failed or input-waiting turn looks like.
 */
import { execFile } from "node:child_process";
import os from "node:os";
// One error class for "the API answered in a shape the hub does not know", shared with the Claude reader, so the
// poller handles both the same way.
import { ShapeError } from "./claude-sessions-api.js";

export { ShapeError };

// Fixed, not taken from the environment: the bearer token goes to this host. Tests pass their own base to the poller.
export const AGY_API_BASE = "https://aicode.googleapis.com";
export const AGY_CREDENTIAL_TARGET = "gemini:antigravity";
export const agyListPath = (pageToken?: string) => `/v1alpha/remote:listConversations?pageSize=20${pageToken ? `&pageToken=${encodeURIComponent(pageToken)}` : ""}`;
export const agyConversationPath = (id: string, pageToken?: string) =>
  `/v1alpha/remote:getConversation?conversationId=${encodeURIComponent(id)}${pageToken ? `&pageToken=${encodeURIComponent(pageToken)}` : ""}`;

/** The User-Agent agy sends; the API refuses `remote:*` calls without one like it. */
export function agyUserAgent(version: string, authMethod = "consumer", platform: NodeJS.Platform = process.platform, arch: string = os.arch()): string {
  const osType = platform === "win32" ? "windows" : platform;
  const a = arch === "x64" ? "amd64" : arch;
  return `antigravity/cli/${version} (aidev_client; os_type=${osType}; arch=${a}; auth_method=${authMethod})`;
}

/** The User-Agent for agy's API, shared by the reply poller and the sender (agyUserAgentProvider). */
export interface AgyUserAgentProvider {
  /** The User-Agent from the installed agy version, read once and kept. Null when the version could not be read (read again next call). */
  get(authMethod: string | null): Promise<string | null>;
  /**
   * After a 403 to `refused` (the User-Agent that was sent): read `agy --version` again (agy may have been upgraded
   * while the hub runs) and keep it. The new User-Agent when it differs from `refused` in any part (version or auth
   * method), so the caller retries once with it; null when it is identical or the version could not be read.
   */
  rebuild(refused: string, authMethod: string | null): Promise<string | null>;
}

export function agyUserAgentProvider(version: () => Promise<string | null>): AgyUserAgentProvider {
  let cached: string | null = null;
  // Shared reads, one for first use and one for rebuilds: callers refused at the same moment share one
  // `agy --version`, and a rebuild never joins a first-use read that may have started before the upgrade.
  let first: Promise<string | null> | null = null;
  let again: Promise<string | null> | null = null;
  const run = () => version().catch(() => null);
  const ua = (v: string, authMethod: string | null) => agyUserAgent(v, authMethod ?? "consumer");
  return {
    async get(authMethod) {
      if (cached === null) {
        const v = await (first ??= run().finally(() => (first = null)));
        cached ??= v; // a rebuild that finished meanwhile is newer
      }
      return cached ? ua(cached, authMethod) : null;
    },
    async rebuild(refused, authMethod) {
      const v = await (again ??= run().finally(() => (again = null)));
      if (!v) return null;
      cached = v;
      const fresh = ua(v, authMethod);
      return fresh !== refused ? fresh : null;
    },
  };
}

/**
 * One call to agy's API with the recovery the poller and the sender share. A 401 refreshes the token (`agy usage`,
 * then a re-read) and a 403 builds the User-Agent again (agy may have been upgraded); each at most once, in either
 * order (an upgrade and an expired token can meet), retrying the call after each. Returns the last answer, or `why`
 * when the token could not be read again after the refresh.
 */
export async function agyCallWithRecovery<R>(c: {
  token: AgyToken;
  ua: string;
  send: (accessToken: string, userAgent: string) => Promise<R>;
  status: (r: R) => number | null;
  refreshToken: () => Promise<AgyTokenResult>;
  userAgents: AgyUserAgentProvider;
}): Promise<R | { why: string }> {
  let { token, ua } = c;
  let refreshed = false;
  let rebuilt = false;
  let r = await c.send(token.accessToken, ua);
  for (;;) {
    const s = c.status(r);
    if (s === 401 && !refreshed) {
      refreshed = true;
      const t = await c.refreshToken();
      if (!t.ok) return { why: `agy's token was refused (401) and could not be read again after agy usage: ${t.why}` };
      token = t.token;
    } else if (s === 403 && !rebuilt) {
      rebuilt = true;
      const fresh = await c.userAgents.rebuild(ua, token.authMethod);
      if (!fresh) return r;
      ua = fresh;
    } else return r;
    r = await c.send(token.accessToken, ua);
  }
}

/** The headers agy sends. The token is never logged. */
export function agyHeaders(token: string, userAgent: string): Record<string, string> {
  return { Authorization: `Bearer ${token}`, Accept: "application/json", "User-Agent": userAgent };
}

export interface AgyToken {
  accessToken: string;
  /** When the token expires (ms), or null if the blob does not say. */
  expiresAt: number | null;
  authMethod: string | null;
}

export type AgyTokenResult = { ok: true; token: AgyToken } | { ok: false; why: string };

/**
 * Reads the credential with CredRead and writes only the fields the hub needs, as one JSON line on stdout, which the
 * hub reads into memory. Nothing is written to a file, and stdout is never echoed into a message or a log.
 */
const CRED_SCRIPT = String.raw`
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class AgentHubAgyCred {
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  public struct CREDENTIAL { public int Flags; public int Type; public string TargetName; public string Comment;
    public System.Runtime.InteropServices.ComTypes.FILETIME LastWritten; public int CredentialBlobSize; public IntPtr CredentialBlob;
    public int Persist; public int AttributeCount; public IntPtr Attributes; public string TargetAlias; public string UserName; }
  [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  public static extern bool CredRead(string target, int type, int flags, out IntPtr cred);
  [DllImport("advapi32.dll")] public static extern void CredFree(IntPtr cred);
  public static byte[] Read(string target) {
    IntPtr p;
    if (!CredRead(target, 1, 0, out p)) return null;
    var c = (CREDENTIAL)Marshal.PtrToStructure(p, typeof(CREDENTIAL));
    var b = new byte[c.CredentialBlobSize]; Marshal.Copy(c.CredentialBlob, b, 0, b.Length); CredFree(p); return b;
  }
}
'@
$b = [AgentHubAgyCred]::Read('${AGY_CREDENTIAL_TARGET}')
if (-not $b) { [Console]::Out.Write('{"missing":true}'); exit 0 }
$s = [Text.Encoding]::UTF8.GetString($b)
if ($s.Length -gt 2 -and $s[1] -eq [char]0) { $s = [Text.Encoding]::Unicode.GetString($b) }
if ($s.StartsWith('go-keyring-base64:')) { $s = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($s.Substring(18))) }
$j = $s | ConvertFrom-Json
$t = $j.token
[Console]::Out.Write((@{ access_token = $t.access_token; expiry = $t.expiry; auth_method = $j.auth_method } | ConvertTo-Json -Compress))
`;

/**
 * agy's access token, from the Windows Credential Manager. On any other OS the token lives somewhere this hub does not
 * know (agy uses the OS keyring), so the answer is a reason, not a crash. The token is never printed or logged; a
 * failure's reason never includes the helper's output.
 */
export function readAgyToken(platform: NodeJS.Platform = process.platform): Promise<AgyTokenResult> {
  if (platform !== "win32") {
    return Promise.resolve({ ok: false, why: `agy's token is read from the Windows Credential Manager (${AGY_CREDENTIAL_TARGET}); on ${platform} the hub has no token source for agy` });
  }
  const encoded = Buffer.from(CRED_SCRIPT, "utf16le").toString("base64");
  return new Promise((resolve) => {
    execFile("pwsh", ["-NoProfile", "-NonInteractive", "-EncodedCommand", encoded], { timeout: 20_000, windowsHide: true, maxBuffer: 1 << 20 }, (err, stdout) => {
      if (err) {
        const code = (err as NodeJS.ErrnoException).code;
        resolve({ ok: false, why: code === "ENOENT" ? "pwsh is not on PATH, so agy's token cannot be read" : `could not read agy's credential ${AGY_CREDENTIAL_TARGET} (exit ${String((err as { code?: unknown }).code ?? "?")})` });
        return;
      }
      let j: { missing?: boolean; access_token?: unknown; expiry?: unknown; auth_method?: unknown };
      try {
        j = JSON.parse(String(stdout));
      } catch {
        resolve({ ok: false, why: `agy's credential ${AGY_CREDENTIAL_TARGET} is not in the expected shape` });
        return;
      }
      if (j.missing) return resolve({ ok: false, why: `no credential ${AGY_CREDENTIAL_TARGET} in the Windows Credential Manager (sign agy in: agy acp --login)` });
      if (typeof j.access_token !== "string" || !j.access_token) return resolve({ ok: false, why: `agy's credential ${AGY_CREDENTIAL_TARGET} holds no access token` });
      resolve({ ok: true, token: { accessToken: j.access_token, expiresAt: timeOf(j.expiry), authMethod: typeof j.auth_method === "string" && j.auth_method ? j.auth_method : null } });
    });
  });
}

const obj = (v: unknown): Record<string, unknown> | null => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null);
const strOf = (v: unknown): string | null => (typeof v === "string" && v ? v : null);
const timeOf = (v: unknown): number | null => {
  if (typeof v === "number" && Number.isFinite(v)) return v;
  if (typeof v === "string" && v) {
    const t = Date.parse(v);
    return Number.isNaN(t) ? null : t;
  }
  return null;
};

export interface AgyListed {
  /** The backend conversation id (the last segment of `trajectoryId`). */
  id: string;
  createdAt: number | null;
}

/** One page of `listConversations`. Throws `ShapeError` when it is not the shape described above. */
export function parseAgyList(body: unknown): { conversations: AgyListed[]; nextPageToken: string | null } {
  const o = obj(body);
  if (!o) throw new ShapeError("the conversation list is not a JSON object");
  // An account with no remote conversations may answer {} (protobuf JSON leaves out empty lists).
  const list = o.conversations ?? [];
  if (!Array.isArray(list)) throw new ShapeError("the conversation list has no conversations list");
  const conversations: AgyListed[] = [];
  for (const raw of list) {
    const c = obj(raw);
    const traj = strOf(c?.trajectoryId);
    if (!traj) throw new ShapeError("a listed conversation has no trajectoryId");
    conversations.push({ id: traj.split("/").at(-1)!, createdAt: timeOf(c?.createdTime) });
  }
  return { conversations, nextPageToken: strOf(o.nextPageToken) };
}

interface AgyStep {
  type: string;
  status: string;
  completedAt: number | null;
  /** completedAt, else createdAt: where the step sits in time (a user input has no completedAt). */
  at: number | null;
  text: string | null;
}

/** The steps of one `getConversation` page, with the page's `update`. Throws `ShapeError` on a strange shape. */
function stepsOf(body: unknown): { update: Record<string, unknown>; steps: AgyStep[]; nextPageToken: string | null } {
  const o = obj(body);
  if (!o) throw new ShapeError("the conversation is not a JSON object");
  const update = obj(o.update);
  if (!update) throw new ShapeError("the conversation has no update");
  const steps = obj(obj(update.mainTrajectoryUpdate)?.stepsUpdate)?.steps ?? [];
  if (!Array.isArray(steps)) throw new ShapeError("the conversation's steps are not a list");
  return {
    update,
    nextPageToken: strOf(o.nextPageToken),
    steps: steps.map((raw) => {
      const s = obj(raw);
      const type = strOf(s?.type);
      if (!s || !type) throw new ShapeError("a conversation step has no type");
      const text = type === "CORTEX_STEP_TYPE_PLANNER_RESPONSE" ? strOf(obj(s.plannerResponse)?.response) : type === "CORTEX_STEP_TYPE_USER_INPUT" ? strOf(obj(s.userInput)?.userResponse) : null;
      const meta = obj(s.metadata);
      const completedAt = timeOf(meta?.completedAt);
      return { type, status: strOf(s.status) ?? "", completedAt, at: completedAt ?? timeOf(meta?.createdAt), text };
    }),
  };
}

/** The `nextPageToken` of a `getConversation` page, if any (steps are paged for long conversations). */
export function agyNextPage(body: unknown): string | null {
  return stepsOf(body).nextPageToken;
}

/**
 * Whether the conversation's first user input carries the hub's tag for this lane (`[agent-hub] lane=<id> `). Null
 * when the conversation has no user input with text yet (just created): it cannot be told apart, so ask again later.
 */
export function agyLaneMatches(body: unknown, agentId: string): boolean | null {
  const first = stepsOf(body).steps.find((s) => s.type === "CORTEX_STEP_TYPE_USER_INPUT");
  if (!first?.text) return null;
  const esc = agentId.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`\\[agent-hub\\] lane=${esc}(?:\\s|$)`).test(first.text);
}

export interface AgyTurnState {
  /** When the latest reply was completed (ms), or null if the agent has not replied yet. */
  turnEndedAt: number | null;
  /** The agent is not running: status IDLE and fullyIdle. */
  idle: boolean;
  outcome: "turn_end" | "waiting_input" | "failed";
  detail: string | null;
  /** An agy remote conversation has no ended state in this API (UNVERIFIED), so this is always false. */
  ended: false;
  lastEventAt: number | null;
}

export interface AgyTurn {
  endedAt: number;
  text: string | null;
}

/** All pages' steps, oldest first by completion time (page order is UNVERIFIED). */
function allSteps(pages: unknown[]): { update: Record<string, unknown>; steps: AgyStep[] } {
  if (!pages.length) throw new ShapeError("no conversation page was read");
  const parsed = pages.map(stepsOf);
  return { update: parsed[0].update, steps: parsed.flatMap((p) => p.steps) };
}

const REPLY = (s: AgyStep) => s.type === "CORTEX_STEP_TYPE_PLANNER_RESPONSE" && s.completedAt !== null && (s.status === "CORTEX_STEP_STATUS_DONE" || s.status === "CORTEX_STEP_STATUS_ERROR");

/**
 * The conversation's state, from every page of `getConversation`. Turn end = status IDLE and fullyIdle; the turn's
 * time is the latest planner response's `completedAt`. Throws `ShapeError` when it is not the shape described above.
 */
export function parseAgyConversation(pages: unknown[]): AgyTurnState {
  const { update, steps } = allSteps(pages);
  const status = strOf(update.status);
  if (!status) throw new ShapeError("the conversation has no update.status");
  if (update.fullyIdle !== undefined && typeof update.fullyIdle !== "boolean") throw new ShapeError("update.fullyIdle is not a boolean");
  const mtu = obj(update.mainTrajectoryUpdate);
  const err = mtu?.lastStepError;
  const errText = typeof err === "string" ? err || null : obj(err) && Object.keys(obj(err)!).length ? JSON.stringify(err).slice(0, 300) : null;
  const replies = steps.filter(REPLY).sort((a, b) => a.completedAt! - b.completedAt!);
  const latest = replies.at(-1) ?? null;
  // Failed and waiting describe the current turn only: the steps since the last user input. Older steps (an error two
  // turns ago, a wait that was answered) must not label later replies.
  const lastInput = Math.max(-Infinity, ...steps.filter((s) => s.type === "CORTEX_STEP_TYPE_USER_INPUT" && s.at !== null).map((s) => s.at!));
  const current = steps.filter((s) => s.type !== "CORTEX_STEP_TYPE_USER_INPUT" && (s.at === null || s.at >= lastInput));
  const endedWell = latest !== null && latest.status === "CORTEX_STEP_STATUS_DONE" && current.includes(latest);
  // lastStepError is conversation-wide, so it counts only when the turn did not end in a good reply.
  const failed = current.some((s) => s.status === "CORTEX_STEP_STATUS_ERROR") || (errText !== null && !endedWell);
  const waiting = current.some((s) => s.status === "CORTEX_STEP_STATUS_WAITING");
  const times = steps.map((s) => s.completedAt).filter((t): t is number => t !== null);
  return {
    turnEndedAt: latest?.completedAt ?? null,
    idle: status === "CASCADE_RUN_STATUS_IDLE" && update.fullyIdle === true,
    outcome: failed ? "failed" : waiting ? "waiting_input" : "turn_end",
    detail: errText,
    ended: false,
    lastEventAt: times.length ? Math.max(...times) : null,
  };
}

/**
 * Every planner response completed after `sinceMs`, oldest first, with its text. A planner response with no text (a
 * step that only called tools) is not a reply and is left out, unless it is the latest one, which closes the turn.
 */
export function agyTurnsSince(pages: unknown[], sinceMs: number): AgyTurn[] {
  const replies = allSteps(pages).steps.filter(REPLY).sort((a, b) => a.completedAt! - b.completedAt!);
  return replies
    .filter((s, i) => s.completedAt! > sinceMs && (s.text || i === replies.length - 1))
    .map((s) => ({ endedAt: s.completedAt!, text: s.text?.trim() || null }));
}

/** At most this many pages of the conversation list (20 each) are read to find a lane, and of one conversation's steps. */
export const AGY_MAX_STEP_PAGES = 10;

/**
 * The backend id of a lane's conversation: the newest listed conversations created since the lane (less a minute for
 * clock skew) are read until one's first prompt carries `[agent-hub] lane=<agentId>`. Null when none does yet;
 * undefined when `get` could not read the API (it reported why). `notMine` keeps conversations already found to be
 * another lane's, so they are not read again. Throws `ShapeError` on a shape this file does not know.
 */
export async function findAgyConversationId(
  get: (route: string) => Promise<unknown | null>,
  agentId: string,
  laneCreatedAt: number,
  notMine: Set<string> = new Set(),
): Promise<string | null | undefined> {
  const cutoff = laneCreatedAt - 60_000;
  let pageToken: string | undefined;
  for (let page = 0; page < AGY_MAX_STEP_PAGES; page++) {
    const body = await get(agyListPath(pageToken));
    if (body === null) return undefined;
    const list = parseAgyList(body);
    for (const c of list.conversations) {
      // Newest first: once one is older than the lane, the rest are too.
      if (c.createdAt !== null && c.createdAt < cutoff) return null;
      if (notMine.has(c.id)) continue;
      const conv = await get(agyConversationPath(c.id));
      if (conv === null) return undefined;
      const mine = agyLaneMatches(conv, agentId);
      if (mine) return c.id;
      // Only a conversation whose first prompt is there and names another lane is skipped from now on.
      if (mine === false) notMine.add(c.id);
    }
    if (!list.nextPageToken) return null;
    pageToken = list.nextPageToken;
  }
  return null;
}

/**
 * The send: `POST /v1alpha/remote:sendUserCascadeMessage` (service JetskiRemoteAgentProxyService, rpc
 * SendUserCascadeMessage, `google.api.http` post with body `*`, from the descriptors in the agy 1.5.23 binary).
 * Request `google.gca.aicode.v1main.SendUserCascadeMessageRequest`: `cascade_id` (1), `message_text` (2),
 * `client_message_id` (13), among others the hub does not set. Seen for real (4 Dec 2026): an unknown `cascadeId`
 * answers 404 NOT_FOUND, an unknown field 400 INVALID_ARGUMENT, so nothing is sent on either.
 * UNVERIFIED: whether the server de-duplicates by `clientMessageId`; the hub does not rely on it (see agy-remote-send.ts).
 */
export const AGY_SEND_PATH = "/v1alpha/remote:sendUserCascadeMessage";

/** What the ladder shows for an agy lane's `cloud_push` (agy-remote-send.ts). */
export const AGY_SEND_MECHANISM =
  "POST remote:sendUserCascadeMessage on agy's remote-agent API (undocumented; the CLI refuses stdin with --remote-agent), delivered once the conversation shows the message";

/** The push's own timeout: the confirmation wait (45 s) plus the reads and the send around it. */
export const AGY_SEND_TIMEOUT_MS = 120_000;

export function agySendBody(conversationId: string, text: string, clientMessageId?: string): string {
  return JSON.stringify({ cascadeId: conversationId, messageText: text, ...(clientMessageId ? { clientMessageId } : {}) });
}

export interface AgyUserInput {
  text: string;
  /** createdAt (ms), or null. */
  at: number | null;
}

/** Every user input across all pages, oldest first, with its text (`userResponse`, else the items' text joined). */
export function agyUserInputs(pages: unknown[]): AgyUserInput[] {
  const out: AgyUserInput[] = [];
  for (const body of pages) {
    const steps = obj(obj(obj(obj(body)?.update)?.mainTrajectoryUpdate)?.stepsUpdate)?.steps;
    stepsOf(body); // the shape check
    for (const raw of Array.isArray(steps) ? steps : []) {
      const s = obj(raw)!;
      if (s.type !== "CORTEX_STEP_TYPE_USER_INPUT") continue;
      const ui = obj(s.userInput);
      const items = Array.isArray(ui?.items) ? (ui!.items as unknown[]).map((i) => strOf(obj(i)?.text) ?? "").join("") : "";
      out.push({ text: strOf(ui?.userResponse) ?? items, at: timeOf(obj(s.metadata)?.createdAt) });
    }
  }
  return out.sort((a, b) => (a.at ?? 0) - (b.at ?? 0));
}
