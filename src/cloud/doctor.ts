import { describeSetup, setupState, setupWarning } from "../setup-state.js";
import { githubSecret, defaultConfigPath, defaultKillSwitchPath, killSwitchActive, loadRemoteConfig } from "../remote/callers.js";
import { AGY_NO_REPLY_PATH, agyCommand, agySignInCheck } from "./antigravity-remote.js";
import { CODEX_ENV_KEY, CODEX_ENV_VAR, loadCloudSettings } from "./config.js";
import { resolveOnPath } from "./exec.js";
import { agyPollerActive, codexPollerActive } from "./poller.js";

export interface DoctorLine {
  status: "ok" | "WARN" | "FAIL" | "UNVERIFIED" | "info";
  name: string;
  detail: string;
}

const DAY = 86_400_000;

/**
 * What a person must have set up for cloud lanes, checked from this machine. What lives only on a
 * provider's side (the Access service token's validity, a cloud environment's secrets) cannot be
 * read from here, so those lines say UNVERIFIED and name the command that settles each.
 *
 * `readOnly` (`doctor --read-only`, which the install prompt runs) starts no CLI: `agy usage` sets up agy's own files on its
 * first run (its builtin plugin tree under ~/.gemini/antigravity-cli), which an install's undo would not remove.
 */
export async function cloudDoctor(
  env: NodeJS.ProcessEnv = process.env,
  deps: { agySignIn?: () => Promise<{ ok: boolean; notFound: boolean; detail: string }>; readOnly?: boolean } = {},
): Promise<DoctorLine[]> {
  const out: DoctorLine[] = [];
  let cfg;
  try {
    cfg = loadRemoteConfig(defaultConfigPath(env), env);
  } catch (e) {
    return [{ status: "FAIL", name: "config", detail: e instanceof Error ? e.message : String(e) }];
  }
  // What is set up (example's example 3): each step that is not, with the command that sets it up.
  for (const [step, line] of Object.entries(describeSetup(setupState(defaultConfigPath(env), env)))) {
    out.push({ status: line.startsWith("set up") ? "ok" : step === "cloud" ? "WARN" : "info", name: `setup ${step}`, detail: line });
  }
  const ignored = setupWarning(defaultConfigPath(env), env);
  if (ignored) out.push({ status: "WARN", name: "setup", detail: ignored });
  out.push({ status: "info", name: "remote access", detail: cfg.enabled ? "ON (cloud set up: remoteMcp.enabled, or AGENT_HUB_REMOTE=1)" : "off (cloud not set up): the daemon serves no remote route" });
  const killFile = defaultKillSwitchPath(env);
  const killed = killSwitchActive(killFile);
  out.push({ status: killed ? "WARN" : "ok", name: "kill switch", detail: killed ? `${killFile} exists: every remote request is refused` : "no remote.off file" });

  const live = cfg.callers.filter((c) => !c.expires_at || Date.parse(c.expires_at) > Date.now());
  if (cfg.enabled && live.length === 0) out.push({ status: "FAIL", name: "remote callers", detail: "none valid: node scripts/remote-caller.mjs add <id> --tools ... --projects ..." });
  else out.push({ status: "info", name: "remote callers", detail: `${live.length} valid of ${cfg.callers.length}` });
  for (const c of live) {
    if (c.expires_at && Date.parse(c.expires_at) - Date.now() < 14 * DAY) {
      out.push({ status: "WARN", name: `token ${c.id}`, detail: `expires ${c.expires_at}: rotate it and the cloud environment's AGENT_HUB_REMOTE_TOKEN` });
    }
  }

  out.push(
    githubSecret(cfg, env)
      ? { status: "ok", name: "github relay secret", detail: "configured" }
      : { status: "WARN", name: "github relay secret", detail: "not set: the webhook path answers 503 (set AGENT_HUB_GITHUB_WEBHOOK_SECRET)" },
  );

  for (const [bin, why] of [["claude", "Claude cloud"], ["codex", "Codex cloud"], ["agy", "Antigravity Remote Agents"], ["cloudflared", "the tunnel"]] as const) {
    const found = resolveOnPath(bin === "agy" ? agyCommand() : bin);
    out.push({ status: found ? "ok" : "WARN", name: bin, detail: found ? (bin === "agy" ? `found at ${found}` : "on PATH") : `not found (needed for ${why})` });
    if (bin === "agy" && found) {
      if (deps.readOnly) {
        out.push({ status: "UNVERIFIED", name: "agy sign-in", detail: "not checked (--read-only): `agy usage` sets up agy's own files on its first run. Run `doctor` without --read-only to check" });
      } else {
        // The same check a summon runs first: `agy usage` needs a sign-in and starts no session.
        const auth = await (deps.agySignIn ?? (() => agySignInCheck()))();
        out.push({ status: auth.ok ? "ok" : "WARN", name: "agy sign-in", detail: auth.detail });
      }
      out.push({ status: "UNVERIFIED", name: "agy remote agents", detail: "whether this account has Remote Agents shows only when one starts; a summon reports agy's screen if it does not" });
      // The line's name already says "reply path"; printed whole, the detail read "agy reply path: reply path: none ...".
      if (agyPollerActive(env)) out.push({ status: "ok", name: "agy reply path", detail: "the daemon's cloud reply poller reads remote conversations (an undocumented agy API; replies arrive as turn_end notices)" });
      else if (!env.AGENT_HUB_PUBLIC_URL) out.push({ status: "WARN", name: "agy reply path", detail: AGY_NO_REPLY_PATH.replace(/^reply path:\s*/, "") });
    }
  }

  const codexEnv = loadCloudSettings(defaultConfigPath(env), env).codexEnvironmentId;
  out.push(
    codexEnv
      ? { status: "ok", name: "codex environment", detail: `${CODEX_ENV_KEY} is set` }
      : { status: "WARN", name: "codex environment", detail: `not set: Codex Cloud lanes cannot start. Set "${CODEX_ENV_KEY}" in the config file or ${CODEX_ENV_VAR} (the id is listed by \`codex cloud\`)` },
  );
  // How a Codex Cloud lane's result comes back. The reader starts no CLI here; it runs in the daemon.
  out.push(
    codexPollerActive(env)
      ? {
          status: codexEnv ? "ok" : "WARN",
          name: "codex reply path",
          detail:
            "the daemon's cloud reply poller reads Codex Cloud tasks with `codex cloud list --json` and `codex cloud status` (a finished task arrives as a completed or failed notice; tasks take no follow-ups)" +
            (codexEnv ? "" : `; it has nothing to read until an environment id is set (${CODEX_ENV_KEY} or ${CODEX_ENV_VAR})`),
        }
      : {
          status: "WARN",
          name: "codex reply path",
          detail: `the daemon's cloud reply poller is off (it needs cloud set up (node dist/setup.js cloud), and AGENT_HUB_CLOUD_POLL not 0): a Codex Cloud task's result arrives only through the GitHub relay`,
        },
  );

  const publicUrl = env.AGENT_HUB_PUBLIC_URL?.replace(/\/$/, "");
  if (!publicUrl) {
    out.push({ status: "UNVERIFIED", name: "tunnel", detail: "set AGENT_HUB_PUBLIC_URL=https://hub.<domain> to probe it; or `cloudflared tunnel info agent-hub`" });
  } else {
    const probe = async (headers: Record<string, string>) => {
      try {
        return (await fetch(`${publicUrl}/v1/health`, { headers, signal: AbortSignal.timeout(8000) })).status;
      } catch {
        return null;
      }
    };
    const bare = await probe({});
    out.push(
      bare === 403 ? { status: "ok", name: "access (no token)", detail: "403 without the service token: Access is in front" }
      : bare === null ? { status: "WARN", name: "access (no token)", detail: `${publicUrl} did not answer` }
      : { status: "FAIL", name: "access (no token)", detail: `HTTP ${bare} without the service token: the hostname is reachable without Cloudflare Access` },
    );
    if (env.AGENT_HUB_CF_ID && env.AGENT_HUB_CF_SECRET) {
      const withToken = await probe({ "CF-Access-Client-Id": env.AGENT_HUB_CF_ID, "CF-Access-Client-Secret": env.AGENT_HUB_CF_SECRET });
      out.push(withToken === 200 ? { status: "ok", name: "access (service token)", detail: "200 with the token: tunnel, Access and daemon agree" } : { status: "FAIL", name: "access (service token)", detail: `HTTP ${withToken ?? "no answer"} with the token` });
    } else {
      out.push({ status: "UNVERIFIED", name: "access (service token)", detail: "set AGENT_HUB_CF_ID and AGENT_HUB_CF_SECRET in this shell to check that the token works" });
    }
  }
  out.push({ status: "UNVERIFIED", name: "cloud environment secrets", detail: "not readable from here: open claude.ai/code environment settings and check AGENT_HUB_CF_ID, AGENT_HUB_CF_SECRET, AGENT_HUB_REMOTE_TOKEN and the allowed domain" });
  return out;
}
