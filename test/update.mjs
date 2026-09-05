// Proves the staleness guard works end to end by deliberately downgrading an adapter,
// confirming the server notices, letting it repair itself, and checking that the model
// catalogue actually changes as a result.
//
// This is the mechanism that stops "GPT-6 shipped and my hub can't see it" from being
// something you discover weeks later. It really does install packages, then restores
// whatever was there when it started.
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const data = (r) => JSON.parse(r.content.map((c) => c.text).join("\n"));
const BLOCKING = { timeout: 900_000, resetTimeoutOnProgress: true, onprogress: () => {} };
const PKG = "@agentclientprotocol/codex-acp";
const OLD = "1.6.2"; // the version that could not see gpt-6

// Read from disk rather than through require(): require caches package.json, so after an
// install the cached copy would still report the previous version.
const version = (name) => {
  try {
    return JSON.parse(
      fs.readFileSync(path.join(root, "node_modules", ...name.split("/"), "package.json"), "utf8"),
    ).version;
  } catch {
    return null;
  }
};

function npm(args) {
  return new Promise((resolve) => {
    const win = process.platform === "win32";
    const cmd = win ? ["npm.cmd", ...args].join(" ") : "npm";
    const child = spawn(cmd, win ? [] : args, { cwd: root, shell: win, windowsHide: true });
    child.on("close", (code) => resolve(code));
  });
}

const original = version(PKG);
console.log(`${PKG} currently ${original}`);
if (!original) throw new Error("adapter not installed — run npm install first");

let restored = false;
const restore = async () => {
  if (restored) return;
  restored = true;
  console.log(`\nrestoring ${PKG}@${original}...`);
  await npm(["install", `${PKG}@${original}`, "--no-audit", "--no-fund"]);
  console.log("restored:", version(PKG));
};
process.on("exit", () => {
  if (!restored) console.error(`\n!! ${PKG} may still be downgraded — run: npm install ${PKG}@${original}`);
});

try {
  console.log(`\n=== downgrading to ${OLD} to simulate a stale install ===`);
  await npm(["install", `${PKG}@${OLD}`, "--no-audit", "--no-fund"]);
  if (version(PKG) !== OLD) throw new Error(`downgrade failed, still ${version(PKG)}`);
  console.log("now at", version(PKG));

  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [path.join(root, "dist", "index.js")],
    cwd: root,
    stderr: "inherit",
    env: process.env,
  });
  const client = new Client({ name: "update-test", version: "0" });
  await client.connect(transport);

  console.log("\n=== the stale adapter cannot see gpt-6 ===");
  const staleModels = data(
    await client.callTool({ name: "agent_models", arguments: { provider: "codex" } }, undefined, BLOCKING),
  );
  const staleIds = staleModels.models.map((m) => m.modelId);
  console.log("gpt-6 present:", staleIds.some((m) => m.startsWith("gpt-6")));
  if (staleIds.some((m) => m.startsWith("gpt-6"))) {
    throw new Error("expected the old adapter to lack gpt-6 — test assumption is wrong");
  }

  console.log("\n=== agent_update(check) notices ===");
  const check = data(
    await client.callTool({ name: "agent_update", arguments: { action: "check" } }, undefined, BLOCKING),
  );
  console.log("outdated:", JSON.stringify(check.outdated));
  if (!check.checked) throw new Error(`check did not complete: ${check.note}`);
  if (!check.outdated.includes(PKG)) throw new Error(`${PKG} not reported outdated`);
  if (!check.action) throw new Error("no actionable advice returned");

  console.log("\n=== agent_update(apply) repairs it ===");
  const applied = data(
    await client.callTool({ name: "agent_update", arguments: { action: "apply" } }, undefined, BLOCKING),
  );
  console.log("changed:", JSON.stringify(applied.changed));
  if (!applied.changed.some((c) => c.startsWith(PKG))) {
    throw new Error(`apply did not update ${PKG}: ${JSON.stringify(applied)}`);
  }
  if (applied.now.outdated.includes(PKG)) throw new Error("still reported outdated after apply");

  console.log("\n=== and gpt-6 appears, with no restart ===");
  const fresh = data(
    await client.callTool({ name: "agent_models", arguments: { provider: "codex" } }, undefined, BLOCKING),
  );
  const freshIds = fresh.models.map((m) => m.modelId);
  const gpt6 = freshIds.filter((m) => m.startsWith("gpt-6"));
  console.log("gpt-6 models now visible:", gpt6.join(", ") || "(none)");
  if (gpt6.length === 0) throw new Error("gpt-6 still missing after the update");

  const status = data(await client.callTool({ name: "agent_status", arguments: {} }));
  console.log("agent_status reports outdated:", JSON.stringify(status.adapter_updates.outdated));

  await client.close();
} finally {
  await restore();
}

console.log("\nUPDATE OK");
process.exit(0);
