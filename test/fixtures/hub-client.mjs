// Drives the built server (dist/index.js) over stdio the way an MCP client does, with fake
// ACP providers, so tool-level behaviour can be tested without spending tokens.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const fakeAgent = path.join(here, "fake-acp-agent.mjs");
const entry = path.join(here, "..", "..", "dist", "index.js");

/**
 * Start a hub whose providers are fake adapters. `providers` maps a provider key to extra
 * env for that fake (e.g. FAKE_ACP_MODES). Returns `call(tool, args)`, which resolves to
 * the parsed JSON result, or `{ error }` for a tool error. Passing the `dir` of an earlier
 * hub (after its `close()`) starts a restarted hub on the same state and provider sessions.
 */
export async function startHub(t, { providers = { fake: {} }, cwd, dir: reuse } = {}) {
  const dir = reuse ?? fs.mkdtempSync(path.join(os.tmpdir(), "agent-hub-client-"));
  const config = path.join(dir, "config.json");
  fs.writeFileSync(
    config,
    JSON.stringify({
      defaultProvider: Object.keys(providers)[0],
      eventsPort: 0,
      updateCheck: false,
      selfUpdate: false,
      providers: Object.fromEntries(
        Object.entries(providers).map(([key, env]) => [
          key,
          { command: process.execPath, args: [fakeAgent], env: { FAKE_ACP_STATE: path.join(dir, `${key}.json`), ...env } },
        ]),
      ),
    }),
  );
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [entry],
    cwd: cwd ?? dir,
    // The default allowlist would starve the spawned adapters of their environment.
    env: { ...process.env, AGENT_HUB_CONFIG: config, AGENT_HUB_STATE_DIR: path.join(dir, "runs"), HOME: dir },
    stderr: "ignore",
  });
  const client = new Client({ name: "test", version: "0" });
  await client.connect(transport);
  const close = () => client.close().catch(() => undefined);
  t.after(async () => {
    await close();
    if (!reuse) fs.rmSync(dir, { recursive: true, force: true });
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
  return { call, close, dir, home: dir, providerCalls, prompts };
}
