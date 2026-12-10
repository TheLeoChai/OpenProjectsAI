#!/usr/bin/env node
/**
 * The Azure gate as a stdio MCP server (design rule 9). Add it to a CLI as a server named `azure`, for example
 * `claude mcp add azure -- node <hub>/dist/azure/gate-server.js`; workers the hub starts get it from the profile like any
 * other server (design rule 2). Its settings are the `azure` section of policy.json (src/azure/classify.ts).
 */
import fs from "node:fs";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { HUB_VERSION } from "../build-info.js";
import { defaultPolicyPath, loadPolicy } from "../policy/evaluate.js";
import { DEFAULT_AZURE_SETTINGS, type AzureSettings } from "./classify.js";
import { AzureGate } from "./gate.js";
import { setupCommand, setupState } from "../setup-state.js";

/** The gate works without a policy file (defaults: the user's login, no dev list, no standing approvals); a broken file is an error, not a silent default. */
function settings(): AzureSettings {
  const file = defaultPolicyPath();
  if (!fs.existsSync(file)) return DEFAULT_AZURE_SETTINGS;
  return loadPolicy(file).azure ?? DEFAULT_AZURE_SETTINGS;
}

// The Azure gate is a labs feature: it does not start unless labs is enabled.
if (!setupState().labs.on) {
  console.error(`the Azure gate is a labs feature and labs is not enabled. Enable it with: ${setupCommand("labs")}`);
  process.exit(1);
}

const gate = new AzureGate({ settings });
const server = new McpServer({ name: "agent-hub-azure", version: HUB_VERSION });

server.registerTool(
  "az",
  {
    title: "Azure CLI (gated)",
    description:
      "Run one Azure CLI or Azure DevOps command (az ..., az devops/pipelines/repos/boards ...) with the configured login. " +
      "Reads (show, list, get, query, logs) run. Changes need a person's approval or a standing approval and are otherwise not run. " +
      "Anything on prod, login or subscription changes, and access tokens are refused. Pass --subscription rather than changing the default.",
    inputSchema: {
      args: z.array(z.string()).optional().describe('The words after "az", e.g. ["group","list","--output","table"].'),
      command: z.string().optional().describe('Or the whole line, e.g. "az group list -o table".'),
    },
  },
  async (input) => {
    try {
      const r = await gate.call(input);
      return { ...(r.isError ? { isError: true } : {}), content: [{ type: "text" as const, text: r.text }] };
    } catch (e) {
      return { isError: true, content: [{ type: "text" as const, text: `the Azure gate failed: ${e instanceof Error ? e.message : String(e)}` }] };
    }
  },
);

await server.connect(new StdioServerTransport());
