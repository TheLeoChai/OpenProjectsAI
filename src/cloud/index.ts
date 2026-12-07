import path from "node:path";
import { randomBytes } from "node:crypto";
import { hashToken } from "../remote/callers.js";
import { defaultKillSwitchPath, killSwitchActive } from "../remote/callers.js";
import { normalizeRepoId, repoIdentityOf } from "../remote/repo.js";
import type { SessionClient } from "../session-client.js";
import type { ProviderChannels } from "../wake.js";
import { antigravityRemote } from "./antigravity-remote.js";
import { claudeCloud, type ClaudeTrustCheck } from "./claude-cloud.js";
import { codexCloud } from "./codex-cloud.js";
import { codexEnvMissing, configuredEnvironment, loadCloudSettings, type CloudSettings } from "./config.js";
import { runCli, runInPty, type CliRunner } from "./exec.js";
import type { CallbackKind, CloudProvider } from "./types.js";

export { claudeCloud, codexCloud, antigravityRemote };
export type { CloudProvider } from "./types.js";

/** Providers with a declared answer to `start_cloud`. Gemini and the rest declare none and fall back to nothing. */
export function cloudProviders(
  run: CliRunner = runCli,
  pty: CliRunner = run === runCli ? runInPty : run,
  // A test double for the runner also gets "unknown" for trust, so tests never read a real account's state file.
  trust?: ClaudeTrustCheck,
): Record<string, CloudProvider> {
  return { claude: claudeCloud(run, undefined, pty, trust ?? (run === runCli ? undefined : () => "unknown")), codex: codexCloud(run), antigravity: antigravityRemote(run, undefined, pty) };
}

export interface LaneSpec {
  provider: string;
  account?: string;
  /** What the lane should do. */
  task: string;
  /** A checkout of the repository the lane works in. */
  cwd: string;
  /** Short words for the branch and the lane's name. */
  slug?: string;
  /**
   * The repository the lane belongs to, as an identity the remote allowlist is matched against: its remote URL
   * (`https://github.com/owner/repo`) or the checkout's full path. Never a directory name. Defaults to the
   * identity of `cwd`'s `origin` remote, else its full path.
   */
  project?: string;
  parentSessionId?: string;
  environmentId?: string;
  branch?: string;
  /** How the lane is told to report: the hub MCP, the PR (relay), or not at all (a bare smoke test). */
  callback?: "mcp" | "relay" | "none";
  /** Build the envelope and branch and return them without registering a lane or running anything. */
  dryRun?: boolean;
  /** The remote caller id whose token this lane's environment holds. Recorded, never the token. */
  remoteCaller?: string;
}

export interface LaneResult {
  ok: boolean;
  agent_id?: string;
  session_id?: string;
  provider: string;
  account?: string;
  cloud_session_id?: string | null;
  url?: string | null;
  branch?: string;
  mechanism?: string;
  verified?: "confirmed" | "unverified";
  /** Set when the provider cannot do this: the operation to use instead, from its declaration. */
  unsupported?: { fallback: string; reason: string };
  /** The launch was not attempted or failed; what the CLI said. */
  error?: string;
  /** Set by a dry run: the exact envelope to give the provider, and the hash to register the lane under by hand. */
  prompt?: string;
  lane_key_sha256?: string;
  /** The launch worked but the CLI's output carried no session id (so messages cannot be pushed in). */
  note?: string;
}

/** Provider output can echo the prompt, which holds the lane key: never show it to the summon caller. */
function redactKey(text: string, laneKey: string): string {
  return text.split(laneKey).join("[redacted]");
}

const slugify = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 24) || "lane";

/**
 * The envelope a lane starts with (comms-contract.md 3.6). It always begins `[agent-hub]`, which
 * also keeps a prompt from being read as a command-line option. The lane id is the handle it
 * passes to every remote tool.
 */
export function buildLanePrompt(o: {
  agentId: string;
  /** What the lane passes as `lane` to every tool: `<agent id>.<lane key>`. The key is a secret the hub keeps only as a hash. */
  laneRef: string;
  provider: string;
  account: string;
  branch: string;
  task: string;
  callback: "mcp" | "relay" | "none";
}): string {
  const head = `[agent-hub] lane=${o.agentId} provider=${o.provider} account=${o.account}`;
  const steps: string[] = [];
  if (o.callback === "mcp") {
    steps.push(
      `First call the agent-hub MCP tool session_whoami with lane "${o.laneRef}". If it fails, stop and say the hub was unreachable.`,
      `Report with parent_message(lane: "${o.laneRef}", kind: "progress" | "question" | "blocker" | "result", message: ...). Read replies with parent_inbox(lane: "${o.laneRef}"). The lane id contains a secret: use it only as the lane argument, never in a message, a commit or a pull request.`,
    );
  }
  if (o.callback !== "none") {
    steps.push(
      `Work on branch ${o.branch} and push it. Put [agent-hub:${o.agentId}] in the title of any pull request you open; the hub tells your parent when it appears.`,
    );
  }
  return [head, ...steps.map((s, i) => `${i + 1}. ${s}`), "", "Task:", o.task].join("\n");
}

/**
 * `start_cloud` through the same operation for every provider. The lane gets a session row
 * (status `cloud`, a parent, a project) before the CLI runs, so a callback that arrives before
 * the CLI returns still finds it; the row is updated with the provider's session id afterwards, or
 * marked crashed if the launch failed. Without a client (no daemon) it only launches.
 */
export async function startCloudLane(
  deps: { client?: SessionClient; providers?: Record<string, CloudProvider>; killed?: () => boolean; settings?: CloudSettings },
  spec: LaneSpec,
): Promise<LaneResult> {
  const providers = deps.providers ?? cloudProviders();
  const provider = providers[spec.provider];
  const account = spec.account ?? "main";
  // The kill switch stops new summons as well as callbacks: a summon spends money on someone's account.
  if ((deps.killed ?? (() => killSwitchActive(defaultKillSwitchPath())))()) {
    return { ok: false, provider: spec.provider, account, error: "remote access is switched off (remote.off exists): nothing is summoned while it does" };
  }
  if (!provider) {
    return {
      ok: false,
      provider: spec.provider,
      unsupported: { fallback: "none", reason: `${spec.provider} has no cloud sessions; known cloud providers: ${Object.keys(providers).join(", ")}` },
    };
  }
  if (!provider.accounts().includes(account)) {
    return { ok: false, provider: spec.provider, account, error: `unknown ${spec.provider} account "${account}"; known: ${provider.accounts().join(", ")}` };
  }
  const op = provider.start_cloud;
  if (!op.supported) return { ok: false, provider: spec.provider, account, unsupported: { fallback: op.fallback, reason: op.reason } };

  // A required setting that is missing is a configuration error: say so before any lane is registered or anything runs.
  const environmentId = spec.environmentId ?? configuredEnvironment(spec.provider, deps.settings ?? loadCloudSettings());
  if (spec.provider === "codex" && !environmentId) return { ok: false, provider: spec.provider, account, error: codexEnvMissing() };

  const agentId = randomBytes(4).toString("hex");
  const laneKey = randomBytes(16).toString("hex");
  const laneRef = `${agentId}.${laneKey}`;
  const sessionId = `cloud-${agentId}`;
  const branch = spec.branch ?? `agent-hub/${agentId}-${slugify(spec.slug ?? spec.task)}`;
  const callback = spec.callback ?? (provider.callback === "mcp_over_tunnel" ? "mcp" : "relay");
  let project: string;
  try {
    project = spec.project ? normalizeRepoId(spec.project) : repoIdentityOf(spec.cwd);
  } catch (e) {
    return { ok: false, provider: spec.provider, account, error: e instanceof Error ? e.message : String(e) };
  }
  const prompt = buildLanePrompt({ agentId, laneRef, provider: spec.provider, account, branch, task: spec.task, callback });

  if (spec.dryRun) {
    return { ok: true, agent_id: agentId, provider: spec.provider, account, branch, mechanism: op.mechanism, verified: op.verified, prompt, lane_key_sha256: hashToken(laneKey), note: "dry run: nothing was registered or started, and the provider's precondition (for Antigravity, the agy sign-in) was not checked; `node dist/cloud/cli.js doctor` checks it. To register the lane by hand, set channel_endpoint.lane_key_sha256 to this value" };
  }

  // The profile the summon runs in, so a follow-up runs there too (a provider dir named `.claude` is the main account's).
  const configDir = provider.configDirFor?.(account);
  const endpoint = {
    cloud: true,
    provider: spec.provider,
    project,
    branch,
    lane_key_sha256: hashToken(laneKey),
    ...(configDir ? { config_dir: path.resolve(configDir) } : {}),
    ...(spec.remoteCaller ? { remote_caller: spec.remoteCaller } : {}),
  };
  if (deps.client) {
    await deps.client.registerSession({
      session_id: sessionId,
      parent_session_id: spec.parentSessionId ?? null,
      cli_type: spec.provider,
      provider: spec.provider,
      account,
      agent_id: agentId,
      name: `${spec.provider}-cloud-${agentId}`,
      cwd: spec.cwd,
      status: "starting",
      channel_type: "mcp_poll",
      channel_endpoint: endpoint,
    });
  }

  let started;
  try {
    started = await op.run({ prompt, account, cwd: spec.cwd, branch: spec.branch, environmentId });
  } catch (e) {
    started = { ok: false, cloudSessionId: null, url: null, detail: e instanceof Error ? e.message : String(e) };
  }

  // No tunnel and no way to read the lane's replies: the lane stays `cloud`, and says so plainly. An Antigravity lane has
  // a reply path when the daemon it is registered with runs a poller that reads agy lanes; the daemon says so on
  // /v1/health (`cloud_poll`). Without a daemon nothing reads the lane.
  const polled =
    spec.provider === "antigravity" && deps.client
      ? await deps.client
          .health()
          .then((h) => (h.cloud_poll ?? []).includes("antigravity"))
          .catch(() => false)
      : false;
  const noReplyPath = provider.noReplyPathWithoutTunnel && !process.env.AGENT_HUB_PUBLIC_URL && !polled ? provider.noReplyPathWithoutTunnel : null;
  if (deps.client) {
    await deps.client
      .updateSession(
        sessionId,
        started.ok
          ? {
              status: "cloud",
              provider_session_id: started.cloudSessionId,
              channel_endpoint: { ...endpoint, url: started.url, cloud_session_id: started.cloudSessionId, ...(noReplyPath ? { reply_path_note: noReplyPath } : {}) },
            }
          : { status: "crashed", ended_at: new Date().toISOString() },
      )
      .catch((e) => console.error(`[cloud] could not update lane ${sessionId}:`, e instanceof Error ? e.message : e));
  }

  if (!started.ok) {
    return { ok: false, agent_id: agentId, session_id: deps.client ? sessionId : undefined, provider: spec.provider, account, branch, error: redactKey(started.detail, laneKey) };
  }
  const notes = [...(noReplyPath ? [noReplyPath] : []), ...(started.cloudSessionId ? [] : ["the CLI printed no session id; messages cannot be pushed into this lane"])];
  return {
    ok: true,
    agent_id: agentId,
    session_id: deps.client ? sessionId : undefined,
    provider: spec.provider,
    account,
    cloud_session_id: started.cloudSessionId,
    url: started.url,
    branch,
    mechanism: op.mechanism,
    verified: op.verified,
    ...(notes.length ? { note: notes.join("; ") } : {}),
  };
}

/**
 * Add the cloud rung to the provider modules that were loaded. The registry (channel interface v2)
 * keeps one entry per provider key, so a second entry for `claude` would replace the first; this
 * merges instead, and a `cloud_push` the provider module already declares is kept.
 */
export function withCloudPush(loaded: ProviderChannels[], cloud: ProviderChannels[]): ProviderChannels[] {
  const merged = loaded.map((p) => {
    const extra = cloud.find((c) => c.key.toLowerCase() === p.key.toLowerCase());
    return extra ? { ...p, ops: { ...extra.ops, ...p.ops } } : p;
  });
  for (const c of cloud) if (!merged.some((p) => p.key.toLowerCase() === c.key.toLowerCase())) merged.push(c);
  return merged;
}

/**
 * The providers' `cloud_push` rung for the delivery ladder: a message to a lane whose state is
 * `cloud` goes to the provider, or is declared unreachable with the provider's own reason.
 */
export function cloudChannels(
  providers: Record<string, CloudProvider> = cloudProviders(),
  killed: () => boolean = () => killSwitchActive(defaultKillSwitchPath()),
): ProviderChannels[] {
  return Object.values(providers).map((p) => ({
    key: p.key,
    ops: {
      cloud_push: p.cloud_deliver.supported
        ? {
            supported: true as const,
            mechanism: p.cloud_deliver.mechanism,
            verified: p.cloud_deliver.verified,
            ...(p.cloud_deliver.timeoutMs ? { timeoutMs: p.cloud_deliver.timeoutMs } : {}),
            run: async (req) => {
              // Nothing is pushed to a cloud session while the kill switch is on; the message stays queued.
              if (killed()) return { ok: false, detail: "remote access is switched off: nothing is pushed to cloud sessions" };
              const id = req.session.provider_session_id;
              if (!id) return { ok: false, detail: "the lane has no provider session id yet" };
              const op = p.cloud_deliver;
              if (!op.supported) return { ok: false, detail: "unsupported" };
              return op.run({ account: req.session.account ?? "main", cloudSessionId: id, message: req.envelope, session: req.session, msgId: req.message.msg_id, signal: req.signal });
            },
          }
        : { supported: false as const, fallback: "none" as const, reason: p.cloud_deliver.reason },
    },
  }));
}

export type { CallbackKind };
