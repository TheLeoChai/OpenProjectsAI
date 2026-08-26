import { createRequire } from "node:module";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import type { HubConfig, ProviderConfig } from "./types.js";

const require_ = createRequire(import.meta.url);

/**
 * Resolve the bundled codex ACP adapter from our own dependency tree so the
 * common case needs no global install and no `npx` round-trip.
 */
function bundledCodexAdapter(): ProviderConfig | null {
  try {
    const entry = require_.resolve("@agentclientprotocol/codex-acp/dist/index.js");
    return { command: process.execPath, args: [entry], label: "OpenAI Codex (ChatGPT sub or API key)" };
  } catch {
    return null;
  }
}

const NPX = process.platform === "win32" ? "npx.cmd" : "npx";

/**
 * Cursor renamed its CLI binary from `cursor-agent` to `agent`, and both are in the
 * wild. Probe PATH for the specific name first so we never grab an unrelated `agent`
 * off someone's PATH when the real thing is installed under its old name.
 */
function resolveCursorCommand(): string {
  const exts = process.platform === "win32" ? ["", ".cmd", ".exe", ".bat"] : [""];
  const dirs = (process.env.PATH ?? "").split(path.delimiter).filter(Boolean);
  for (const name of ["cursor-agent", "agent"]) {
    for (const dir of dirs) {
      for (const ext of exts) {
        const candidate = path.join(dir, name + ext);
        if (fs.existsSync(candidate)) return candidate;
      }
    }
  }
  // Not installed yet: name it so the failure says something useful.
  return process.platform === "win32" ? "cursor-agent.cmd" : "cursor-agent";
}

function builtinProviders(): Record<string, ProviderConfig> {
  const providers: Record<string, ProviderConfig> = {
    claude: {
      command: NPX,
      args: ["-y", "@zed-industries/claude-code-acp"],
      // The adapter refuses to start when it detects Claude Code's own session markers
      // ("cannot be launched inside another Claude Code session"). Since this server is
      // normally spawned *by* Claude Code, those markers are always inherited — strip
      // them so a Claude agent can be one voice in a panel.
      unsetEnv: ["CLAUDECODE", "CLAUDE_CODE_ENTRYPOINT", "CLAUDE_CODE_CHILD_SESSION", "CLAUDE_CODE_SESSION_ID"],
      label: "Anthropic Claude Code (via Claude Agent SDK)",
    },
    gemini: {
      command: NPX,
      args: ["-y", "@google/gemini-cli", "--experimental-acp"],
      label: "Google Gemini CLI",
    },
    // Cursor CLI speaks ACP natively (`cursor-agent acp`), so a Cursor
    // subscription reaches Grok/Composer/etc through the same tools. Requires
    // the cursor-agent binary on PATH; authenticate with `cursor-agent login`
    // or agent_auth(provider="cursor", method_id="cursor_login").
    cursor: {
      command: resolveCursorCommand(),
      args: ["acp"],
      label: "Cursor CLI (Grok, Composer, and the rest of the Cursor pool)",
    },
  };
  const codex = bundledCodexAdapter();
  if (codex) providers.codex = codex;
  else providers.codex = { command: NPX, args: ["-y", "@agentclientprotocol/codex-acp"], label: "OpenAI Codex" };
  return providers;
}

export const CONFIG_PATH =
  process.env.AGENT_HUB_CONFIG ?? path.join(os.homedir(), ".agent-hub", "config.json");

export function loadConfig(): HubConfig {
  const stateDir =
    process.env.AGENT_HUB_STATE_DIR ?? path.join(os.homedir(), ".agent-hub", "runs");

  const base: HubConfig = {
    providers: builtinProviders(),
    defaultProvider: process.env.AGENT_HUB_DEFAULT_PROVIDER ?? "codex",
    permissionMode: (process.env.AGENT_HUB_PERMISSION_MODE as HubConfig["permissionMode"]) ?? "auto",
    onTurnEnd: process.env.AGENT_HUB_ON_TURN_END,
    webhookUrl: process.env.AGENT_HUB_WEBHOOK_URL,
    stateDir,
    maxEvents: Number(process.env.AGENT_HUB_MAX_EVENTS ?? 5000),
    eventsPort: Number(process.env.AGENT_HUB_EVENTS_PORT ?? 8787),
    eventsToken: process.env.AGENT_HUB_EVENTS_TOKEN,
  };

  if (fs.existsSync(CONFIG_PATH)) {
    // Fail loud: a malformed config is a user error worth surfacing, not swallowing.
    const raw = JSON.parse(fs.readFileSync(CONFIG_PATH, "utf8")) as Partial<HubConfig>;
    if (raw.providers) base.providers = { ...base.providers, ...raw.providers };
    if (raw.defaultProvider) base.defaultProvider = raw.defaultProvider;
    if (raw.permissionMode) base.permissionMode = raw.permissionMode;
    if (raw.onTurnEnd !== undefined) base.onTurnEnd = raw.onTurnEnd;
    if (raw.webhookUrl !== undefined) base.webhookUrl = raw.webhookUrl;
    if (raw.stateDir) base.stateDir = raw.stateDir;
    if (raw.maxEvents) base.maxEvents = raw.maxEvents;
    if (raw.eventsPort !== undefined) base.eventsPort = raw.eventsPort;
    if (raw.eventsToken !== undefined) base.eventsToken = raw.eventsToken;
  }

  fs.mkdirSync(base.stateDir, { recursive: true });
  return base;
}
