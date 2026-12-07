import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ProviderConfig } from "./types.js";

/**
 * example's example 4 (7 Dec 2026): with hub memory on, refuse to start an agent whose model has less than a 1M token
 * context window; with it off, warn once. A window comes from the CLI's own data where it has some, and is UNKNOWN
 * otherwise. An unknown window is warned about and never refused.
 */
export const ONE_MILLION = 1_000_000;

export interface ModelWindow {
  /** Tokens, or null when no source names the window (UNKNOWN). */
  tokens: number | null;
  source: string;
}

const CLAUDE_SOURCE =
  "Anthropic's model table (https://platform.claude.com/docs/en/about-claude/models/overview, as cached in the Claude API reference on 2026-11-03)";

/** Claude model ids and their windows. Longer ids first, so `claude-opus-5-5` is not read as `claude-opus-5`. */
const CLAUDE_WINDOWS: [string, number][] = [
  ["claude-fable-5-2", ONE_MILLION],
  ["claude-fable-5-1", ONE_MILLION],
  ["claude-fable-5", ONE_MILLION],
  ["claude-mythos-5-2", ONE_MILLION],
  ["claude-mythos-5-1", ONE_MILLION],
  ["claude-opus-5-5", ONE_MILLION],
  ["claude-opus-5", ONE_MILLION],
  ["claude-opus-4-8", ONE_MILLION],
  ["claude-opus-4-7", ONE_MILLION],
  ["claude-opus-4-6", ONE_MILLION],
  ["claude-sonnet-5-5", ONE_MILLION],
  ["claude-sonnet-5", ONE_MILLION],
  ["claude-sonnet-4-6", ONE_MILLION],
  ["claude-haiku-5-5", ONE_MILLION],
  ["claude-haiku-4-5", 200_000],
];

/** The window of a Claude model id, wherever it appears (`claude-opus-5-5`, agy's `claude-opus-5-5-high`), or null. */
export function claudeWindow(model: string): ModelWindow | null {
  const id = model.trim().toLowerCase();
  // Claude Code's own marker for the 1M window: `opus[1m]`, `claude-sonnet-4-6[1m]`.
  if (/\[1m\]/.test(id)) return { tokens: ONE_MILLION, source: "the [1m] suffix of the Claude Code model id" };
  for (const [known, tokens] of CLAUDE_WINDOWS) {
    const at = id.indexOf(known);
    if (at < 0) continue;
    const rest = id.slice(at + known.length);
    // `claude-opus-5` must not match `claude-opus-5-5`; a date or tier suffix (`-20251001`, `-high`) may follow.
    if (rest === "" || /^-[a-z]/.test(rest) || /^-\d{8}(\D|$)/.test(rest) || /^[@[]/.test(rest)) {
      return { tokens, source: CLAUDE_SOURCE };
    }
  }
  return null;
}

function topLevelToml(text: string, key: string): string | undefined {
  for (const line of text.split(/\r?\n/)) {
    if (/^\s*\[/.test(line)) return undefined;
    const m = new RegExp(`^\\s*${key}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^#\\s]+))`).exec(line);
    if (m) return m[1] ?? m[2] ?? m[3];
  }
  return undefined;
}

/**
 * A Codex model's window: `model_context_window` in config.toml when the person set one for that model, else the
 * `context_window` of the model in Codex's own models_cache.json. The same rule the installer uses for the 70% trigger
 * (scripts/sync-cli-configs.mjs).
 */
export function codexWindow(model: string | undefined, codexHome: string): ModelWindow | null {
  let toml = "";
  try {
    toml = fs.readFileSync(path.join(codexHome, "config.toml"), "utf8");
  } catch {
    // No config: only the cache can answer.
  }
  // The hub's Codex model ids may carry an effort (`gpt-5.6-sol[high]`, `gpt-5.6-sol/high`).
  const slug = (model ?? topLevelToml(toml, "model"))?.replace(/[[/].*$/, "").trim();
  if (!slug) return null;
  const configured = topLevelToml(toml, "model");
  const set = Number(topLevelToml(toml, "model_context_window"));
  if (Number.isInteger(set) && set > 0 && (!configured || configured === slug)) {
    return { tokens: set, source: `model_context_window in ${path.join(codexHome, "config.toml")}` };
  }
  try {
    const cache = JSON.parse(fs.readFileSync(path.join(codexHome, "models_cache.json"), "utf8")) as { models?: { slug?: string; context_window?: number }[] };
    const found = (cache.models ?? []).find((m) => m.slug === slug);
    if (found && Number.isInteger(found.context_window) && (found.context_window ?? 0) > 0) {
      return { tokens: found.context_window!, source: `context_window of ${slug} in Codex's models_cache.json` };
    }
  } catch {
    // No cache yet.
  }
  return null;
}

function isCodex(provider: string, cfg: ProviderConfig): boolean {
  return /^codex(-|$)/i.test(provider) || [cfg.command, ...(cfg.args ?? [])].some((a) => /codex-acp/i.test(a));
}

/** The context window of `model` on `provider`, from that CLI's own data where it has some. */
export function modelWindow(provider: string, cfg: ProviderConfig, model: string | undefined): ModelWindow {
  if (isCodex(provider, cfg)) {
    const home = cfg.env?.CODEX_HOME ?? process.env.CODEX_HOME ?? path.join(os.homedir(), ".codex");
    return codexWindow(model, home) ?? { tokens: null, source: `UNKNOWN: Codex's models_cache.json in ${home} does not name ${model ?? "the default model"}` };
  }
  if (!model) return { tokens: null, source: `UNKNOWN: no model id was reported for ${provider}` };
  // Claude ids carry their own answer on any provider (agy serves Claude models too).
  return claudeWindow(model) ?? { tokens: null, source: `UNKNOWN: ${provider} publishes no context window for ${model}` };
}

export type WindowVerdict = { refuse: string } | { warn: string } | null;

/** What the hub does about a model's window: nothing at 1M or more, refuse under 1M with hub memory on, else warn. */
export function windowVerdict(provider: string, model: string | undefined, w: ModelWindow, memoryOn: boolean): WindowVerdict {
  const label = `${provider} model ${model ?? "(default)"}`;
  if (w.tokens === null) {
    return { warn: `context window of ${label} is ${w.source}. Hub memory needs a 1M+ window; this one was not checked.` };
  }
  if (w.tokens >= ONE_MILLION) return null;
  const size = `${w.tokens.toLocaleString("en-US")} tokens (${w.source})`;
  if (memoryOn) {
    return {
      refuse:
        `hub memory is on (AGENT_HUB_MEMORY or memory in the config file), and it needs a model with a context window of ` +
        `1M tokens or more. ${label} has ${size}. Pick a 1M model (agent_models lists the models) or turn hub memory off.`,
    };
  }
  return { warn: `${label} has a context window of ${size}, under 1M. Hub memory, when it is turned on, will refuse it.` };
}
