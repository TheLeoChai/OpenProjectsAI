// Lists what the hub and the uplink advertise (tool names, titles, descriptions, input schemas, the MCP
// instructions) with no communication switch and no daemon, for a build under `root` (a checkout with dist/).
// Used by test/hub-tools.test.mjs to prove the switch off changes nothing against a snapshot taken from main,
// and to regenerate that snapshot: node test/fixtures/dump-tools.mjs <root> > test/fixtures/tools-off-main.json
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { withStamp } from "./hub-client.mjs";

export async function dumpTools(root, setup = {}, extraEnv = {}, { stamp } = {}) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "agent-hub-dump-")));
  const config = path.join(dir, "config.json");
  fs.writeFileSync(
    config,
    JSON.stringify(
      withStamp(stamp, {
        defaultProvider: "fake",
        eventsPort: 0,
        updateCheck: false,
        selfUpdate: false,
        providers: { fake: { command: process.execPath, args: ["-e", ""] } },
        ...setup,
      }),
    ),
  );
  const base = { ...process.env, USERPROFILE: dir, HOME: dir, AGENT_HUB_SELF_UPDATE: "0" };
  delete base.AGENT_HUB_COMMS;
  delete base.AGENT_HUB_REMOTE;
  delete base.AGENT_HUB_ADVANCED;
  delete base.AGENT_HUB_TIERS_PINNED;
  Object.assign(base, extraEnv);
  const list = async (env) => {
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [path.join(root, "dist", "index.js")],
      cwd: dir,
      env,
      stderr: "ignore",
    });
    const client = new Client({ name: "dump", version: "0" });
    await client.connect(transport);
    try {
      const tools = (await client.listTools()).tools
        .map((t) => ({ name: t.name, title: t.title ?? null, description: t.description ?? null, inputSchema: t.inputSchema }))
        .sort((a, b) => a.name.localeCompare(b.name));
      return { instructions: client.getInstructions() ?? null, tools };
    } finally {
      await client.close().catch(() => undefined);
    }
  };
  try {
    return {
      hub: await list({ ...base, AGENT_HUB_CONFIG: config, AGENT_HUB_STATE_DIR: path.join(dir, "runs"), AGENT_HUB_DAEMON_PORT: "0" }),
      uplink: await list({
        ...base,
        AGENT_HUB_MODE: "uplink",
        AGENT_HUB_DAEMON_URL: "http://127.0.0.1:1",
        AGENT_HUB_DAEMON_TOKEN: "x",
        AGENT_HUB_SELF_SESSION_ID: "self",
        AGENT_HUB_PARENT_SESSION_ID: "parent",
      }),
    };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  process.stdout.write(JSON.stringify(await dumpTools(path.resolve(process.argv[2] ?? ".")), null, 2) + "\n");
}
