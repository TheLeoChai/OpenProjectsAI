import fs from "node:fs";
import path from "node:path";
import { defaultConfigPath } from "../remote/callers.js";
import { shellCommands } from "./shell-parse.js";

/**
 * The policy (docs/design/next-phase.md, section 1): ordered rules in `~/.agent-hub/policy.json` that classify a tool
 * call as `allow`, `needs_supervisor`, `needs_human` or `refuse`. One evaluator, shared by the ACP permission path of
 * hub-started agents (src/agent-run.ts) and the hook endpoint `POST /v1/hooks/decide` (src/session-daemon.ts).
 *
 * The first rule that matches decides. A call no rule matches takes the file's `default`, which is `allow`: the policy
 * names what is risky, and everything else keeps the behaviour it has without the policy.
 */
export const POLICY_CLASSES = ["allow", "needs_supervisor", "needs_human", "refuse"] as const;
export type PolicyClass = (typeof POLICY_CLASSES)[number];

/** What a tool call is, whatever the CLI calls it. */
export type ActionKind = "shell" | "edit" | "read" | "mcp" | "other";
export type PolicyCli = "claude" | "codex" | "agy" | "acp";

export interface PolicyRule {
  id: string;
  decision: PolicyClass;
  /**
   * Which calls the rule looks at. Each entry is a kind (`shell`, `edit`, `read`, `mcp`, `other`), `mcp:<server>/<tool>`,
   * or `tool:<name as the CLI names it>`; `*` matches any run of characters. Absent: every call.
   */
  tools?: string[];
  /** A regular expression (case-insensitive) one of the call's shell commands must match. */
  command?: string;
  /** A regular expression (case-insensitive) one of the call's paths, or its command, must match. */
  path?: string;
  /** When the hub cannot be reached, a hook denies a call this rule matches instead of letting the CLI decide. */
  fail_closed?: boolean;
  /** Shown to the agent when the call is denied. */
  reason?: string;
}

export interface PolicyFile {
  version: 1;
  default: PolicyClass;
  rules: PolicyRule[];
}

export interface ToolAction {
  cli: PolicyCli;
  /** The tool's name as the CLI sends it (`Bash`, `run_command`, `mcp__linear__delete_comment`); for ACP, the title. */
  tool: string;
  input: unknown;
  /** ACP's tool kind (`execute`, `edit`, `read`, ...), for hub-started agents. */
  kind?: string;
}

export interface NormalizedAction {
  kind: ActionKind;
  tool: string;
  /** The shell line, then every command in it (src/policy/shell-parse.ts). Empty for a call that is not a command. */
  commands: string[];
  paths: string[];
  mcp?: { server: string; tool: string };
}

export interface PolicyDecision {
  decision: PolicyClass;
  /** The rule that matched, or null when the file's default decided. */
  rule: string | null;
  reason: string;
  fail_closed: boolean;
}

/** Where the policy lives: AGENT_HUB_POLICY_FILE, else `policy.json` next to the hub's config file (`~/.agent-hub`). */
export function defaultPolicyPath(env: NodeJS.ProcessEnv = process.env): string {
  return env.AGENT_HUB_POLICY_FILE ?? path.join(path.dirname(defaultConfigPath(env)), "policy.json");
}

const SECRETS = String.raw`(az\s+account\s+get-access-token|[\\/]\.azure([\\/]|\b)|\.claude[^\\/\s"']*[\\/]\.credentials\.json|\.codex[\\/]auth\.json|\.gemini[\\/]oauth_creds\.json)`;

/**
 * The rules setup writes (R8 "Policy rules shipped as defaults"). Azure writes come with the Azure gate (R9); the rest of
 * that table is here. example can edit the written file; this list is only the starting point.
 */
export const DEFAULT_POLICY: PolicyFile = {
  version: 1,
  default: "allow",
  rules: [
    {
      id: "secrets",
      decision: "refuse",
      tools: ["shell", "read", "edit"],
      path: SECRETS,
      reason: "reads a credential (an Azure token, ~/.azure, a CLI's login file); agents never read credentials",
    },
    {
      id: "admin-merge",
      decision: "needs_human",
      tools: ["shell"],
      command: String.raw`^gh\s+pr\s+merge\b.*\s--admin\b`,
      reason: "an admin merge bypasses branch protection and needs example",
    },
    {
      id: "force-push-default",
      decision: "needs_human",
      tools: ["shell"],
      command: String.raw`^git\s+push\b(?=.*(\s--force\b|\s--force-with-lease\b|\s-f\b|\s\+))(?=.*[\s:]\+?(main|master)(\s|$))`,
      reason: "a force push to a default branch needs example",
    },
    {
      id: "repo-delete",
      decision: "needs_human",
      tools: ["shell"],
      command: String.raw`^gh\s+repo\s+delete\b`,
      reason: "deleting a repository needs example",
    },
    {
      id: "linear-delete",
      decision: "needs_human",
      tools: ["mcp:*linear*/delete_*", "mcp:*Linear*/delete_*"],
      reason: "deleting a Linear comment or issue needs example",
    },
    {
      id: "pr-merge",
      decision: "needs_supervisor",
      tools: ["shell"],
      command: String.raw`^gh\s+pr\s+merge\b`,
      reason: "merging a pull request needs the orchestrator or the manager",
    },
    {
      id: "git-push",
      decision: "needs_supervisor",
      tools: ["shell"],
      command: String.raw`^git\s+push\b`,
      reason: "pushing needs the orchestrator or the manager",
    },
  ],
};

// ------------------------------------------------------------------ loading

/** Throws with what is wrong when `raw` is not a valid policy; returns it typed otherwise. */
export function validatePolicy(raw: unknown): PolicyFile {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("policy must be a JSON object");
  const p = raw as Record<string, unknown>;
  if (p.version !== 1) throw new Error("policy: version must be 1");
  const def = p.default ?? "allow";
  if (!POLICY_CLASSES.includes(def as PolicyClass)) throw new Error(`policy: default must be one of ${POLICY_CLASSES.join(", ")}`);
  if (!Array.isArray(p.rules)) throw new Error("policy: rules must be an array");
  const ids = new Set<string>();
  p.rules.forEach((r, i) => {
    const at = `policy: rules[${i}]`;
    if (!r || typeof r !== "object") throw new Error(`${at} must be an object`);
    const rule = r as Record<string, unknown>;
    if (typeof rule.id !== "string" || !rule.id) throw new Error(`${at}.id must be a non-empty string`);
    if (ids.has(rule.id)) throw new Error(`${at}.id "${rule.id}" is used twice`);
    ids.add(rule.id);
    if (!POLICY_CLASSES.includes(rule.decision as PolicyClass)) throw new Error(`${at}.decision must be one of ${POLICY_CLASSES.join(", ")}`);
    if (rule.tools !== undefined && !(Array.isArray(rule.tools) && rule.tools.every((t) => typeof t === "string"))) {
      throw new Error(`${at}.tools must be an array of strings`);
    }
    for (const key of ["command", "path"] as const) {
      if (rule[key] === undefined) continue;
      if (typeof rule[key] !== "string") throw new Error(`${at}.${key} must be a string`);
      try {
        new RegExp(rule[key] as string, "i");
      } catch (e) {
        throw new Error(`${at}.${key} is not a valid regular expression: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
    if (rule.fail_closed !== undefined && typeof rule.fail_closed !== "boolean") throw new Error(`${at}.fail_closed must be true or false`);
  });
  return { version: 1, default: def as PolicyClass, rules: p.rules as PolicyRule[] };
}

const cache = new Map<string, { mtimeMs: number; size: number; policy: PolicyFile }>();

/** The policy in `file`, re-read when the file changes, so an edit applies without a restart. Throws on a bad file. */
export function loadPolicy(file: string = defaultPolicyPath()): PolicyFile {
  const st = fs.statSync(file);
  const hit = cache.get(file);
  if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) return hit.policy;
  const policy = validatePolicy(JSON.parse(fs.readFileSync(file, "utf8").replace(/^﻿/, "")));
  cache.set(file, { mtimeMs: st.mtimeMs, size: st.size, policy });
  return policy;
}

// ------------------------------------------------------------------ normalising

const str = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);

function commandText(v: unknown): string | undefined {
  if (typeof v === "string") return v;
  if (Array.isArray(v) && v.every((x) => typeof x === "string")) return v.join(" ");
  return undefined;
}

/** Every string value under a key that names a path or file, at any depth (bounded). */
function pathsIn(input: unknown, depth = 3): string[] {
  if (!input || typeof input !== "object" || depth < 0) return [];
  const out: string[] = [];
  for (const [k, v] of Object.entries(input as Record<string, unknown>)) {
    if (typeof v === "string" && /path|file|target|dir|uri/i.test(k)) out.push(v);
    else if (Array.isArray(v)) for (const x of v) out.push(...(typeof x === "string" && /path|file/i.test(k) ? [x] : pathsIn(x, depth - 1)));
    else if (v && typeof v === "object") out.push(...pathsIn(v, depth - 1));
  }
  return out;
}

/** The files an apply_patch body touches (`*** Update File: x`, `*** Add File:`, `*** Delete File:`). */
function patchPaths(patch: string): string[] {
  return [...patch.matchAll(/^\*\*\* (?:Update|Add|Delete) File: (.+)$/gm)].map((m) => m[1].trim());
}

function mcpOf(tool: string): { server: string; tool: string } | undefined {
  const m = /^mcp__(.+?)__(.+)$/.exec(tool);
  return m ? { server: m[1], tool: m[2] } : undefined;
}

const READ_TOOLS = /^(read|glob|grep|ls|view_file|view_file_outline|view_code_item|list_dir|find_by_name|grep_search|codebase_search|read_url_content|search_web|websearch|webfetch|notebookread)$/i;
const EDIT_TOOLS = /^(edit|write|multiedit|notebookedit|apply_patch|write_to_file|replace_file_content|multi_replace_file_content|delete_file)$/i;
const SHELL_TOOLS = /^(bash|powershell|shell|exec_command|local_shell|run_command|run_shell_command)$/i;

/** One shape for a tool call from any CLI, so a rule is written once. */
export function normalizeAction(a: ToolAction): NormalizedAction {
  const input = (a.input && typeof a.input === "object" ? a.input : {}) as Record<string, unknown>;
  const tool = a.tool ?? "";
  let kind: ActionKind = "other";
  let line: string | undefined;
  let paths: string[] = [];
  let mcp: NormalizedAction["mcp"];

  if (a.cli === "acp") {
    const k = (a.kind ?? "other").toLowerCase();
    if (k === "execute") {
      kind = "shell";
      line = commandText(input.command) ?? commandText(input.cmd) ?? (tool || undefined);
      if (Array.isArray(input.command) && input.command.length >= 3 && /^(bash|sh|pwsh|powershell|cmd)/i.test(String(input.command[0]))) {
        line = String(input.command[input.command.length - 1]);
      }
    } else if (k === "edit" || k === "delete" || k === "move") kind = "edit";
    else if (k === "read" || k === "search") kind = "read";
    const m = mcpOf(tool) ?? mcpOf(str(input.tool_name) ?? "");
    if (m) {
      kind = "mcp";
      mcp = m;
    }
    paths = pathsIn(input);
    const locations = (a.input as { locations?: { path?: string }[] } | undefined)?.locations;
    if (Array.isArray(locations)) paths.push(...locations.map((l) => l?.path).filter((p): p is string => typeof p === "string"));
  } else if (a.cli === "agy" && tool === "call_mcp_tool") {
    kind = "mcp";
    mcp = { server: str(input.ServerName) ?? "", tool: str(input.ToolName) ?? "" };
  } else if (a.cli === "agy" && /^mcp_/.test(tool)) {
    kind = "mcp";
    const [, server, ...rest] = tool.split("_");
    mcp = { server: server ?? "", tool: rest.join("_") };
  } else if (mcpOf(tool)) {
    kind = "mcp";
    mcp = mcpOf(tool);
  } else if (SHELL_TOOLS.test(tool)) {
    kind = "shell";
    line = commandText(input.command) ?? str(input.CommandLine) ?? str(input.cmd);
  } else if (EDIT_TOOLS.test(tool)) {
    kind = "edit";
    paths = pathsIn(input);
    const patch = str(input.command) ?? str(input.patch) ?? str(input.input);
    if (tool.toLowerCase() === "apply_patch" && patch) paths.push(...patchPaths(patch));
  } else if (READ_TOOLS.test(tool)) {
    kind = "read";
    paths = pathsIn(input);
  } else {
    paths = pathsIn(input);
  }
  const commands = line ? [line, ...shellCommands(line)] : [];
  return { kind, tool, commands: [...new Set(commands)], paths, ...(mcp ? { mcp } : {}) };
}

// ------------------------------------------------------------------ evaluating

function glob(pattern: string): RegExp {
  return new RegExp(`^${pattern.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*")}$`, "i");
}

function toolMatches(rule: PolicyRule, a: NormalizedAction): boolean {
  if (!rule.tools) return true;
  return rule.tools.some((t) => {
    if (t.startsWith("mcp:")) return a.mcp !== undefined && glob(t.slice(4)).test(`${a.mcp.server}/${a.mcp.tool}`);
    if (t.startsWith("tool:")) return glob(t.slice(5)).test(a.tool);
    return glob(t).test(a.kind);
  });
}

function ruleMatches(rule: PolicyRule, a: NormalizedAction): boolean {
  if (!toolMatches(rule, a)) return false;
  if (rule.command !== undefined) {
    const re = new RegExp(rule.command, "i");
    if (!a.commands.some((c) => re.test(c.trim()))) return false;
  }
  if (rule.path !== undefined) {
    const re = new RegExp(rule.path, "i");
    if (![...a.paths, ...a.commands].some((p) => re.test(p))) return false;
  }
  return true;
}

/** Classify one tool call. The first matching rule decides, else the file's default. */
export function evaluate(policy: PolicyFile, action: ToolAction | NormalizedAction): PolicyDecision {
  const a = "commands" in action ? action : normalizeAction(action);
  for (const rule of policy.rules) {
    if (ruleMatches(rule, a)) {
      return { decision: rule.decision, rule: rule.id, reason: rule.reason ?? `policy rule ${rule.id}`, fail_closed: rule.fail_closed === true };
    }
  }
  return { decision: policy.default, rule: null, reason: "no policy rule matched", fail_closed: false };
}

/**
 * What a hook does with a decision (step 0): `allow` lets the CLI's own permission rules decide, `refuse` is a `deny`,
 * and the two approval classes are `ask` (the CLI's own prompt) until the approvals store of R8 parks them.
 */
export type HookVerdict = "allow" | "deny" | "ask";
export function hookVerdict(d: PolicyDecision): HookVerdict {
  if (d.decision === "allow") return "allow";
  if (d.decision === "refuse") return "deny";
  return "ask";
}

/** The file setup writes when there is none: the default rules. */
export function writeDefaultPolicy(file: string = defaultPolicyPath()): boolean {
  if (fs.existsSync(file)) return false;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(DEFAULT_POLICY, null, 2) + "\n");
  return true;
}
