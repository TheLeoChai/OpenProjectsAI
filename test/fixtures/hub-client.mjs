// Drives the built server (dist/index.js) over stdio the way an MCP client does, with fake
// ACP providers, so tool-level behaviour can be tested without spending tokens.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { stampSetup } from "../../dist/setup-stamp.js";

/** The config as setup.js writes it; with `stamp`, only those steps are stamped and the rest of `setup` reads as a hand edit. */
/**
 * process.env without the steps a parent hub pinned (AGENT_HUB_TIERS_PINNED and the three step vars it sets), so a
 * suite run inside a hub-started worker sees only its own config. A test that sets AGENT_HUB_COMMS itself, with no pin,
 * keeps it.
 */
function unpinnedEnv() {
  const env = { ...process.env };
  if (env.AGENT_HUB_TIERS_PINNED === "1") {
    for (const k of ["AGENT_HUB_COMMS", "AGENT_HUB_REMOTE", "AGENT_HUB_ADVANCED", "AGENT_HUB_TIERS_PINNED"]) delete env[k];
  }
  return env;
}

export function withStamp(stamp, raw) {
  if (!stamp) return stampSetup(raw);
  const { setupStamp } = stampSetup({ ...stamp, remoteMcp: { enabled: stamp.cloud === true }, advancedTools: stamp.advanced === true });
  return { ...raw, setupStamp };
}

const here = path.dirname(fileURLToPath(import.meta.url));
const fakeAgent = path.join(here, "fake-acp-agent.mjs");
/** The fake adapter behind a .cmd shim, as npx.cmd and cursor-agent.cmd are on Windows. */
export const fakeAgentShim = path.join(here, "fake-acp-agent.cmd");
const entry = path.join(here, "..", "..", "dist", "index.js");
/** Hubs started on each state dir, the first being the one that created it. */
const hubsByDir = new Map();

/**
 * Env that points a child's home folder at `dir`. Node's os.homedir() reads HOME on POSIX
 * but USERPROFILE on Windows, so setting only HOME leaks the developer's real ~/.agent-hub
 * into a Windows run. HOMEDRIVE/HOMEPATH are left alone: neither Node nor git prefers them
 * over USERPROFILE/HOME.
 */
export const isolatedHome = (dir) => ({ HOME: dir, USERPROFILE: dir });

export function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === "EPERM";
  }
}

/** Every adapter (and adapter grandchild) pid the fakes under `dir` have recorded. */
export function adapterPids(dir) {
  const pidDir = path.join(dir, "pids");
  if (!fs.existsSync(pidDir)) return [];
  return fs
    .readdirSync(pidDir)
    .map((f) => JSON.parse(fs.readFileSync(path.join(pidDir, f), "utf8")))
    .flatMap((r) => [r.pid, r.grandchild].filter(Boolean));
}

/**
 * Remove a temp dir, retrying while Windows still has files in it locked. A folder that
 * will not go is reported, not thrown: failing here would hide the test's real result.
 */
export function removeDir(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  } catch (e) {
    console.error(`[test] could not remove ${dir}: ${e.message}`);
  }
}

/**
 * Start a hub whose providers are fake adapters. `providers` maps a provider key to extra
 * env for that fake (e.g. FAKE_ACP_MODES), and `adapters` optionally replaces a provider's
 * `{ command, args }`. Returns `call(tool, args)`, which resolves to the parsed JSON result,
 * or `{ error }` for a tool error. Passing the `dir` of an earlier hub (after its `close()`)
 * starts a restarted hub on the same state and provider sessions.
 */
export async function startHub(t, { providers = { fake: {} }, adapters = {}, cwd, dir: reuse, setup = { advancedTools: true }, stamp } = {}) {
  // Real path: on macOS the temp dir is under the /var -> /private/var symlink, and the hub's
  // process.cwd() would not compare equal to a HOME given the unresolved form.
  const dir = reuse ?? fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "agent-hub-client-")));
  const config = path.join(dir, "config.json");
  fs.writeFileSync(
    config,
    JSON.stringify(withStamp(stamp, {
      defaultProvider: Object.keys(providers)[0],
      eventsPort: 0,
      updateCheck: false,
      selfUpdate: false,
      // The tools these tests drive include the advanced tier (example's example 3: a setup step, recorded here).
      ...setup,
      providers: Object.fromEntries(
        Object.entries(providers).map(([key, env]) => [
          key,
          {
            command: process.execPath,
            args: [fakeAgent],
            ...adapters[key],
            env: {
              FAKE_ACP_STATE: path.join(dir, `${key}.json`),
              FAKE_ACP_PID_DIR: path.join(dir, "pids"),
              FAKE_ACP_NODE: process.execPath,
              ...env,
            },
          },
        ]),
      ),
    })),
  );
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [entry],
    cwd: cwd ?? dir,
    // The default allowlist would starve the spawned adapters of their environment.
    env: { ...unpinnedEnv(), AGENT_HUB_CONFIG: config, AGENT_HUB_STATE_DIR: path.join(dir, "runs"), ...isolatedHome(dir) },
    stderr: "ignore",
  });
  const client = new Client({ name: "test", version: "0" });
  await client.connect(transport);
  const hubPid = transport.pid;
  const close = () => client.close().catch(() => undefined);
  const hubs = reuse ? (hubsByDir.get(reuse) ?? []) : [];
  hubsByDir.set(dir, hubs);
  hubs.push({ close, hubPid });
  t.after(async () => {
    // After hooks run in registration order, so the hub that made `dir` cleans up for every
    // hub restarted on it, rather than deleting it under one that is still running.
    if (reuse) return close();
    await Promise.all(hubs.map((h) => h.close()));
    hubsByDir.delete(dir);
    // A safety net, so one test's leftovers can't hold the next one's files or keep the
    // runner alive. The shutdown tests assert the hub needed none of it. A pid recorded by
    // an adapter that has since died could in principle have been reused already; the
    // window is the few seconds since close().
    for (const pid of [...hubs.map((h) => h.hubPid), ...adapterPids(dir)]) {
      if (pid && alive(pid)) {
        console.error(`[test] killing leftover process ${pid} from ${dir}`);
        try {
          process.kill(pid, "SIGKILL");
        } catch {}
      }
    }
    removeDir(dir);
  });
  const call = async (name, args = {}) => {
    const r = await client.callTool({ name, arguments: args });
    const text = r.content[0].text;
    return r.isError ? { error: text } : JSON.parse(text);
  };
  /** Calls the fake provider `key` has received so far. */
  const providerCalls = (key = Object.keys(providers)[0]) =>
    JSON.parse(fs.readFileSync(path.join(dir, `${key}.json`), "utf8")).calls;
  /** Prompts the fake provider `key` has received, across every adapter process sharing it. */
  const prompts = (key = Object.keys(providers)[0]) => {
    const file = path.join(dir, `${key}.json.prompts`);
    if (!fs.existsSync(file)) return [];
    return fs.readFileSync(file, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l));
  };
  return { call, client, close, dir, home: dir, hubPid, providerCalls, prompts };
}
