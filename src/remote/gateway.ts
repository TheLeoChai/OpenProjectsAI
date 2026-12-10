import fs from "node:fs";
import path from "node:path";
import { cloudProviders, startCloudLane, type CloudProvider, type LaneSpec } from "../cloud/index.js";
import { AuditLog } from "./audit.js";
import { CallerStore, defaultConfigPath, defaultKillSwitchPath, githubSecret, hubHome, killSwitchActive } from "./callers.js";
import { GITHUB_WEBHOOK_PATH, GithubRelay } from "./github-relay.js";
import { readRawBody, sendJson, viaTunnel, type DaemonExtension, type DaemonExtensionFactory } from "./http.js";
import { InFlight, watchKillSwitch } from "./kill.js";
import { MCP_PATH, RemoteMcp } from "./mcp-http.js";
import { DbProxy, readDbProxyConfig, resolveDbServer, DB_READ_TOOLS } from "./db-proxy.js";
import { RoutineService, readRoutineSettings } from "../cloud/routines.js";
import { claudeAccountDirs } from "../cloud/claude-cloud.js";
import { readOrg, readToken } from "../cloud/poller.js";
import { setupCommand, setupState } from "../setup-state.js";

export interface GatewayOptions {
  configPath?: string;
  killSwitchFile?: string;
  auditFile?: string | null;
  /** Overrides the relay's secret (tests); production reads OPENPROJECTS_GITHUB_WEBHOOK_SECRET or the config file. */
  githubSecret?: string | null;
  providers?: Record<string, CloudProvider>;
  env?: NodeJS.ProcessEnv;
  now?: () => number;
  /** The mcp-db proxy for `db_read` (tests); production starts the server named in config or the Claude profile. Null: none. */
  db?: DbProxy | null;
  /** The Routine service for `routine_start` and `routine_list` (tests). */
  routines?: RoutineService;
  /** Whether labs is enabled: the MCP endpoint (with the DB proxy and Routines) and the webhook relay are labs features. Default: the config and the environment. */
  labs?: boolean;
}

/** Paths a request that came through Cloudflare may reach. Everything else on the daemon is local-only. */
const TUNNEL_PATHS = new Set([MCP_PATH, GITHUB_WEBHOOK_PATH, "/v1/health"]);

/**
 * The daemon extension for everything remote (comms-contract.md 4): the MCP endpoint, the GitHub
 * relay, and the local `POST /v1/cloud/start` that summons a lane. The daemon only mounts it when
 * the off-by-default switch is on (`loadRemoteConfig().enabled`); with it off none of these routes exist. The MCP
 * endpoint and the relay are labs features: with labs off they answer 404 and only the summon route works.
 */
export function createGateway(options: GatewayOptions = {}): DaemonExtensionFactory {
  return (ctx): DaemonExtension => {
    const env = options.env ?? process.env;
    const configPath = options.configPath ?? defaultConfigPath();
    const labs = options.labs ?? setupState(configPath, env).labs.on;
    const callers = new CallerStore(configPath, env);
    const killFile = options.killSwitchFile ?? defaultKillSwitchPath();
    const killSwitch = () => killSwitchActive(killFile);
    const audit = new AuditLog(options.auditFile === undefined ? env.AGENT_HUB_REMOTE_AUDIT_FILE ?? path.join(hubHome(), "remote-audit.jsonl") : options.auditFile);

    // The moment the kill switch file appears, end the remote calls that are already running (a filesystem
    // notification, not a timer). New requests and every side effect are refused by their own checks.
    const inFlight = new InFlight();
    const unwatch = watchKillSwitch(killFile, () => {
      const ended = inFlight.abortAll();
      audit.write({ caller: "kill-switch", tool: "kill", project: null, outcome: "ok", detail: `remote.off appeared: ${ended} in-flight remote calls ended` });
    });

    // Design rule 10: the read-only mcp-db tools, started on first use. None when no mcp-db is configured or in the profile.
    let db: DbProxy | null | undefined = options.db;
    const dbProxy = () => {
      if (db === undefined) {
        const cfg = readDbProxyConfig(configPath);
        const spec = resolveDbServer(cfg);
        db = spec ? new DbProxy(spec, cfg?.tools ?? DB_READ_TOOLS) : null;
      }
      return db;
    };
    // Design rule 11: Routines, no daily cap unless cloud.routines.daily_cap is set.
    const routines =
      options.routines ??
      new RoutineService({
        stateDir: ctx.stateDir,
        settings: () => readRoutineSettings(configPath, env),
        credentials: (account) => {
          const dir = claudeAccountDirs(configPath)[account];
          const token = dir ? readToken(dir) : null;
          return dir && token ? { token, org: readOrg(dir) } : null;
        },
      });
    const mcp = new RemoteMcp(ctx, { config: () => callers.current(), killSwitch, audit, inFlight, db: dbProxy, routines });
    const relay = new GithubRelay(ctx, {
      get secret() {
        return options.githubSecret !== undefined ? options.githubSecret : githubSecret(callers.current(), env);
      },
      killSwitch,
      audit,
      replayFile: path.join(ctx.stateDir, "github-deliveries.json"),
      now: options.now,
    });

    return {
      stop: () => {
        unwatch();
        void db?.close();
      },
      async handle(req, res, url, daemonAuthorized) {
        const p = url.pathname;

        // Health through the tunnel answers "up" and nothing else: the daemon's own health reports the database
        // path (which names the user) and the session count, which are for local callers.
        if (viaTunnel(req) && p === "/v1/health" && req.method === "GET") {
          sendJson(res, 200, { ok: true });
          return true;
        }

        // A request through the tunnel may reach only the remote routes. The daemon's registry and
        // message API stay local even for a holder of the daemon token, so a leaked Access service token
        // plus a leaked daemon token still opens nothing but these three paths.
        if (viaTunnel(req) && !TUNNEL_PATHS.has(p)) {
          sendJson(res, 403, { error: "this path is not served through the tunnel" });
          return true;
        }
        if ((p === MCP_PATH || p === GITHUB_WEBHOOK_PATH) && !labs) {
          sendJson(res, 404, { error: `the remote MCP endpoint and the webhook relay are labs features and labs is not enabled (${setupCommand("labs")})` });
          return true;
        }
        if (p === MCP_PATH) {
          await mcp.handle(req, res);
          return true;
        }
        if (p === GITHUB_WEBHOOK_PATH) {
          await relay.handle(req, res);
          return true;
        }

        if (p === "/v1/cloud/start" && daemonAuthorized) {
          if (req.method !== "POST") {
            sendJson(res, 405, { error: "POST only" });
            return true;
          }
          if (killSwitch()) {
            sendJson(res, 503, { error: "remote access is switched off" });
            return true;
          }
          try {
            const spec = JSON.parse((await readRawBody(req, 256 * 1024)).toString("utf8")) as Partial<LaneSpec>;
            if (typeof spec.provider !== "string" || typeof spec.task !== "string" || !spec.task.trim() || typeof spec.cwd !== "string") {
              sendJson(res, 400, { error: "provider, task and cwd are required strings" });
              return true;
            }
            if (!path.isAbsolute(spec.cwd) || !fs.existsSync(spec.cwd)) {
              sendJson(res, 400, { error: "cwd must be an existing absolute directory" });
              return true;
            }
            const result = await startCloudLane({ client: ctx.client(), providers: options.providers ?? cloudProviders() }, spec as LaneSpec);
            audit.write({ caller: "local", tool: "start_cloud", project: spec.project ?? path.basename(spec.cwd), lane: result.session_id ?? null, outcome: result.ok ? "ok" : "error", detail: `${spec.provider}: ${result.ok ? "started" : result.unsupported ? "unsupported" : "failed"}` });
            sendJson(res, 200, result);
          } catch (e) {
            sendJson(res, 400, { error: e instanceof Error ? e.message : "bad request" });
          }
          return true;
        }
        return false;
      },
    };
  };
}
