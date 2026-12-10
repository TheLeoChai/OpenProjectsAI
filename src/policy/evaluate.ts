import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { defaultConfigPath } from "../remote/callers.js";
import { analyzeShell, canonical, normalizePath, tokenize } from "./shell-parse.js";
import { azArgs, bangCommand, classifyAzure, DEFAULT_AZURE_SETTINGS, validateAzureSettings, type AzureCall, type AzureContext, type AzureSettings } from "../azure/classify.js";
import { readContext } from "../azure/store.js";

/**
 * The policy (the next-phase design, section 1): ordered rules in `~/.openprojects/policy.json` that classify a tool
 * call as `allow`, `needs_supervisor`, `needs_human` or `refuse`. One evaluator, shared by the ACP permission path of
 * hub-started agents (src/agent-run.ts) and the hook endpoint `POST /v1/hooks/decide` (src/session-daemon.ts).
 *
 * These are guardrails for agents that approve their own calls, not a sandbox: they read the shell text an agent writes,
 * and an agent set on getting round them can (`g\it push`, a script it writes first). Real isolation is the OS's job.
 * When the evaluator cannot read a call (unterminated quote, scripts nested too deep, a shell call with no command) it does
 * not allow it: the answer is `needs_human`, which a hook turns into the CLI's own permission prompt.
 *
 * The first rule that matches decides. A call no rule matches takes the file's `default`, which is `allow`: the policy
 * names what is risky, and everything else keeps the behaviour it has without the policy.
 */
export const POLICY_CLASSES = ["allow", "needs_supervisor", "needs_human", "refuse"] as const;
export type PolicyClass = (typeof POLICY_CLASSES)[number];

/** What a tool call is, whatever the CLI calls it. */
export type ActionKind = "shell" | "edit" | "read" | "mcp" | "other";
export type PolicyCli = "claude" | "codex" | "agy" | "dsh" | "acp";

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
  /** A regular expression (case-insensitive) one of the call's paths must match: the arguments of its commands (not messages such as `git commit -m` or what `echo` prints) and the paths in its input. */
  path?: string;
  /** When the hub cannot be reached, a hook denies a call this rule matches instead of letting the CLI decide. */
  fail_closed?: boolean;
  /** Shown to the agent when the call is denied. */
  reason?: string;
  /**
   * `azure` (design rule 9): the rule looks at the `az` commands of the call (a shell line, or the Azure gate's `az` tool) and
   * decides from the Azure classifier instead of `decision`: a read does not match (the next rule decides), a write is
   * `needs_human` (or `allow` under a standing approval), prod and login changes are `refuse`.
   */
  classifier?: "azure";
}

export interface PolicyFile {
  version: 1;
  default: PolicyClass;
  rules: PolicyRule[];
  /** Settings of the Azure gate and of rules with `classifier: "azure"` (src/azure/classify.ts). */
  azure?: AzureSettings;
}

export interface ToolAction {
  cli: PolicyCli;
  /** The tool's name as the CLI sends it (`Bash`, `run_command`, `mcp__linear__delete_comment`); for ACP, the title. */
  tool: string;
  input: unknown;
  /** ACP's tool kind (`execute`, `edit`, `read`, ...), for hub-started agents. */
  kind?: string;
  /** The session's working folder, so a relative path (`.azure/x` in the home folder) is read where it points. */
  cwd?: string;
}

export interface NormalizedAction {
  kind: ActionKind;
  tool: string;
  /** The shell line, then every command in it (src/policy/shell-parse.ts). Empty for a call that is not a command. */
  commands: string[];
  paths: string[];
  mcp?: { server: string; tool: string };
  /** An MCP call's arguments, for rules that read them (`classifier`). */
  input?: unknown;
  /** Set when the evaluator cannot tell what the call does (unreadable shell, a shell call with no command): why. No rule matching it then means "ask", not "allow". */
  unsure?: string;
}

export interface PolicyDecision {
  decision: PolicyClass;
  /** The rule that matched, or null when the file's default decided. */
  rule: string | null;
  reason: string;
  fail_closed: boolean;
  /** The call could not be read well enough to judge, so the decision is `needs_human` (the CLI's own prompt), not the file's default. */
  unsure?: boolean;
  /** For an Azure gate call that needs approval: its `az` arguments, so an approval can be handed to the gate (src/azure/store.ts). */
  azure_args?: string[];
}

/** Where the policy lives: OPENPROJECTS_POLICY_FILE, else `policy.json` next to the hub's config file (`~/.openprojects`). */
export function defaultPolicyPath(env: NodeJS.ProcessEnv = process.env): string {
  return env.AGENT_HUB_POLICY_FILE ?? path.join(path.dirname(defaultConfigPath(env)), "policy.json");
}

/** A user's home folder however a command spells it: `~`, `$HOME`, `%USERPROFILE%`, `$env:USERPROFILE`, `C:\Users\x`, `/home/x`. */
const HOME = String.raw`(?:~|\$\{?HOME\}?|\$env:(?:USERPROFILE|HOME)|\$\{env:(?:USERPROFILE|HOME)\}|%USERPROFILE%|%HOMEDRIVE%%HOMEPATH%|(?:[\\/]{2}[?.][\\/])?[A-Za-z]:[\\/]+Users[\\/]+[^\\/\s"']+|[\\/]{2}[^\\/\s"']+[\\/]+[A-Za-z]\$[\\/]+Users[\\/]+[^\\/\s"']+|/(?:[a-z]|mnt/[a-z])/Users/[^/\s"']+|/home/[^/\s"']+|/Users/[^/\s"']+|/root)`;
const END = String.raw`(?:[\\/]|$|[\s"'])`;
/** The home folder or the folder that holds every home folder (`C:\Users`, `/home`, `/Users`): a search there reads login files. */
const HOME_OR_PARENT = String.raw`(?:${HOME}|[A-Za-z]:[\\/]+Users|/(?:[a-z]|mnt/[a-z])/Users|/home|/Users)`;
/**
 * Credentials: the Azure CLI's folder in the home folder (not a project's own `.azure/`, which azd keeps in the repo),
 * the CLIs' login files wherever their folder is, and the bare `~/.codex`, `~/.claude*` and `~/.gemini` folders (a
 * search or listing of the folder reads the login file with everything else).
 */
const SECRETS =
  String.raw`(${HOME}[\\/]+\.azure${END}` +
  String.raw`|(?:\.claude[^\\/\s"']*|CLAUDE_CONFIG_DIR\}?%?)[\\/]+\.credentials\.json` +
  String.raw`|(?:\.codex|CODEX_HOME\}?%?)[\\/]+auth\.json` +
  String.raw`|\.gemini[\\/]+oauth_creds\.json` +
  // DeepSeek Harness keeps its keys in `.credentials.yaml` in its home ($DSH_HOME, else ~/.dsh); the name is the same wherever the home is.
  String.raw`|(?:^|[\\/])\.credentials\.yaml${END}` +
  String.raw`|${HOME}[\\/]+(?:\.codex|\.claude[^\\/\s"']*|\.gemini|\.dsh)[\\/]*(?:$|[\s"'*]))`;

/**
 * The rules setup writes (R8 "Policy rules shipped as defaults"), with the Azure rule of R9. The user can edit the written file; this list is only the starting point.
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
      // The credential rules fail closed: with the hub down or not serving the policy, the hook still refuses them.
      fail_closed: true,
      reason: "reads or writes a credential (an Azure token, ~/.azure, a CLI's login file); agents never touch credentials",
    },
    {
      id: "secrets-token",
      decision: "refuse",
      tools: ["shell"],
      command: String.raw`^az\s+account\s+get-access-token\b`,
      fail_closed: true,
      reason: "prints an Azure access token; agents never read credentials",
    },
    {
      // Review of PR #15, T2: the hub's own credentials. The daemon token is the admin credential of the session daemon,
      // and the ownership records prove a hub-started session; an agent that could write one could claim to be hub-started.
      id: "hub-secrets",
      decision: "refuse",
      tools: ["shell", "read", "edit"],
      // Anchored to the home folder: a project's own `.agent-hub` (the hub reads `<project>/.agent-hub/agents`) is not one.
      // An 8.3 short name (`AGENT~1`, `DAEMON~1.TOK`) in the home folder's first level or inside `.agent-hub` is refused: it can stand for any file.
      path: String.raw`^${HOME}[\\/]+(?:[^\\/]*~\d[^\\/]*(?:[\\/]|$)|\.(?:agent-hub|openprojects)(?:[\\/]+(?:owned(?:[\\/]|$)|(?:daemon|approvals)\.token$|[^\\/]*~\d)|[\\/]*(?:\*(?:\.\*)?)?$))`,
      fail_closed: true,
      reason: "touches the hub's own credentials (its daemon token or its ownership records); agents never do",
    },
    {
      id: "secrets-home-search",
      decision: "refuse",
      tools: ["shell"],
      // A search program whose path is the home folder or its parent, however written: `rg token ~`, `rg token .` in the
      // home folder (paths are resolved against the session's folder), `grep -r token C:/Users`.
      command: String.raw`^(rg|grep|egrep|fgrep|ag|ack|findstr|select-string|sls)\b`,
      path: String.raw`^${HOME_OR_PARENT}[\\/]*(?:\*(?:\.\*)?)?$`,
      fail_closed: true,
      reason: "searches the whole home folder, login files included; search a narrower folder",
    },
    {
      id: "secrets-home-search-tool",
      decision: "refuse",
      tools: ["read"],
      path: String.raw`^${HOME_OR_PARENT}[\\/]*(?:\*(?:\.\*)?)?$`,
      fail_closed: true,
      reason: "searches the whole home folder, login files included; search a narrower folder",
    },
    {
      id: "azure",
      decision: "needs_human",
      tools: ["shell", "mcp:azure*/az"],
      classifier: "azure",
      reason: "Azure through the user's login (design rule 9): reads pass, changes need a person, prod is never changed",
    },
    {
      id: "admin-merge",
      decision: "needs_human",
      tools: ["shell"],
      command: String.raw`^gh\s+pr\s+merge\b.*\s--admin\b`,
      reason: "an admin merge bypasses branch protection and needs a person",
    },
    {
      id: "force-push-default",
      decision: "needs_human",
      tools: ["shell"],
      command: String.raw`^git\s+push\b(?=.*(\s--force\b|\s--force-with-lease\b|\s-(?!-)[A-Za-z]*f[A-Za-z]*(?=\s|$)|\s\+))(?=.*[\s:]\+?(refs/heads/)?(main|master)(\s|$))`,
      reason: "a force push to a default branch needs a person",
    },
    {
      id: "repo-delete",
      decision: "needs_human",
      tools: ["shell"],
      command: String.raw`^gh\s+repo\s+delete\b`,
      reason: "deleting a repository needs a person",
    },
    {
      id: "linear-delete",
      decision: "needs_human",
      tools: ["mcp:*linear*/delete_*", "mcp:*Linear*/delete_*"],
      reason: "deleting a Linear comment or issue needs a person",
    },
    {
      id: "push-default-delete",
      decision: "needs_human",
      tools: ["shell"],
      command: String.raw`^git\s+push\b(?:(?=.*\s(--delete|-d)(\s|$))(?=.*\s(refs/heads/)?(main|master)(\s|$))|.*\s\+?:(refs/heads/)?(main|master)(\s|$))`,
      reason: "deleting a default branch needs a person",
    },
    {
      id: "push-mirror",
      decision: "needs_human",
      tools: ["shell"],
      command: String.raw`^git\s+push\b.*\s--mirror\b`,
      reason: "a mirror push rewrites every branch, the default one included, and needs a person",
    },
    {
      id: "api-repo-delete",
      decision: "needs_human",
      tools: ["shell"],
      command: String.raw`^gh\s+api\b(?=.*(\s-X|\s--method)[\s=]*DELETE\b)(?=.*\s(?:https?://\S*?/)?/?repos/[^\s/]+/[^\s/]+/?(\s|$))`,
      reason: "deleting a repository needs a person",
    },
    {
      id: "api-default-ref",
      decision: "needs_human",
      tools: ["shell"],
      command: String.raw`^gh\s+api\b(?=.*(\s-X|\s--method)[\s=]*(PATCH|PUT|DELETE)\b)(?=.*/git/refs/heads/(main|master)\b)`,
      reason: "moving or deleting a default branch through the API needs a person",
    },
    {
      id: "api-merge",
      decision: "needs_supervisor",
      tools: ["shell"],
      command: String.raw`^gh\s+api\b.*/pulls/\d+/merge\b`,
      reason: "merging a pull request needs the orchestrator or the manager",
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
  azure: DEFAULT_AZURE_SETTINGS,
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
    if (rule.classifier !== undefined && rule.classifier !== "azure") throw new Error(`${at}.classifier must be "azure"`);
  });
  const azure = validateAzureSettings(p.azure);
  return { version: 1, default: def as PolicyClass, rules: p.rules as PolicyRule[], ...(p.azure !== undefined ? { azure } : {}) };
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
  // An argv array: words with spaces keep their quotes, so `C:\Program Files\...\git.exe` stays one program.
  if (Array.isArray(v) && v.every((x) => typeof x === "string")) return v.map((x) => (/\s/.test(x) && !/^".*"$/.test(x) ? `"${x}"` : x)).join(" ");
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
const SHELL_TOOLS = /^(bash|pwsh|powershell|shell|exec_command|local_shell|run_command|run_shell_command)$/i;

/** dsh's own tools by what they are; any other dsh tool is `other`, and `mcp__<server>__<tool>` is an MCP call. Names read live from dsh 0.2.2. */
export const DSH_KINDS: Record<string, ActionKind> = {
  pwsh: "shell",
  bash: "shell",
  edit: "edit",
  write: "edit",
  read: "read",
  read_image: "read",
  glob: "read",
  grep: "read",
  subagent: "other",
  subagent_fork: "other",
};

const GLOB = /[*?]/;

/** Limits on glob expansion (W1): a tool call must not stall the daemon. Beyond them a segment reads as `*`, so it over-matches. */
export const GLOB_LIMITS = { stars: 8, segment: 256, entries: 5000 } as const;
/** Home-level folders that hold credentials: named when a listing is cut short, so a rule still sees them (fail closed). */
const HOME_SECRET_DIRS = [".openprojects", ".agent-hub", ".azure", ".codex", ".claude", ".gemini", ".dsh"];

/** `*` and `?` wildcards, case-insensitive, in one pass with one backtrack point: linear in the name, no regular expression. */
export function wildMatch(pattern: string, name: string): boolean {
  const p = pattern.toLowerCase();
  const n = name.toLowerCase();
  let pi = 0;
  let ni = 0;
  let star = -1;
  let mark = 0;
  while (ni < n.length) {
    if (pi < p.length && (p[pi] === "?" || p[pi] === n[ni])) (pi++, ni++);
    else if (pi < p.length && p[pi] === "*") (star = pi++, (mark = ni));
    else if (star >= 0) (pi = star + 1, (ni = ++mark));
    else return false;
  }
  while (p[pi] === "*") pi++;
  return pi === p.length;
}

/**
 * The concrete paths a glob path names (V2): `~/.openprojects/daemon.tok*` is `~/.openprojects/daemon.token`, as the shell
 * would expand it. `*` and `?` match a leading dot too (PowerShell and cmd do). Nothing when the folder does not
 * exist, or the path is relative and there is no working folder.
 * Bounded (W1): a segment with more than GLOB_LIMITS.stars stars or longer than GLOB_LIMITS.segment characters reads as
 * `*`, and at most GLOB_LIMITS.entries directory entries are read in all. A folder the limits cut short is named as
 * `<folder>/*` (and, in the home folder, each credential folder), so a rule on a protected folder still refuses.
 * shortcut: no `[a-z]` classes or `**`; add them when a bypass shows up.
 */
function expandGlob(p: string, cwd?: string): string[] {
  // Results keep the command's own spelling of the home folder (`~/.openprojects/daemon.token`), which is what the rules read.
  const home = /^(?:~|\$\{?HOME\}?|\$\{?env:(?:USERPROFILE|HOME)\}?|%USERPROFILE%)(?=[\\/]|$)/i.exec(p)?.[0];
  let rest = p.slice(home?.length ?? 0).replace(/\\/g, "/");
  if (!home && !/^(?:[A-Za-z]:)?\//.test(rest)) {
    if (!cwd) return [];
    rest = `${cwd.replace(/[\\/]+$/, "")}/${rest}`.replace(/\\/g, "/");
  }
  const segs = rest.split("/");
  const root = home ? { shown: home, real: os.homedir().replace(/\\/g, "/") } : { shown: segs[0], real: segs[0] };
  if (!home) segs.shift();
  let cur = [root];
  const extra: string[] = [];
  let left: number = GLOB_LIMITS.entries;
  const cut = (c: { shown: string; real: string }) => {
    extra.push(`${c.shown}/*`);
    if (c.shown === home) extra.push(...HOME_SECRET_DIRS.map((d) => `${c.shown}/${d}`));
  };
  for (const raw of segs) {
    if (!raw) continue;
    if (!GLOB.test(raw)) {
      cur = cur.map((c) => ({ shown: `${c.shown}/${raw}`, real: `${c.real}/${raw}` }));
      continue;
    }
    const seg = raw.replace(/\*+/g, "*");
    const over = seg.length > GLOB_LIMITS.segment || seg.split("*").length - 1 > GLOB_LIMITS.stars;
    const next: typeof cur = [];
    for (const c of cur) {
      if (left <= 0) {
        cut(c);
        continue;
      }
      try {
        const names = fs.readdirSync(/^[A-Za-z]:$/.test(c.real) ? `${c.real}/` : c.real || "/");
        const seen = names.slice(0, left);
        left -= seen.length;
        if (seen.length < names.length) cut(c);
        for (const name of seen) if (over || wildMatch(seg, name)) next.push({ shown: `${c.shown}/${name}`, real: `${c.real}/${name}` });
      } catch {
        // No such folder: no match.
      }
    }
    cur = next;
  }
  return [...cur.map((c) => c.shown), ...extra];
}

/** DeepSeek Harness's key file, wherever its home is ($DSH_HOME or the default `~/.dsh`). A policy written before it was a default rule still refuses it. */
const DSH_CREDENTIALS = /(?:^|[\\/])\.credentials\.yaml$/i;

/** A path as Windows would open it: no trailing dots or spaces on a segment, no `::$DATA` or other stream name. */
export const cleanPath = (p: string): string => p.replace(/(?<=[^\\/.\s])[. ]+(?=[\\/]|$)/g, "").replace(/(?<=[^\\/:]{2})(?::[^\\/:]*)+$/, "");

/** The hub's own folders and token files wherever this process was told they are (OPENPROJECTS_HOME, OPENPROJECTS_CONFIG, OPENPROJECTS_DAEMON_TOKEN_FILE), which the default rule's home-anchored path cannot know. */
function isHubSecret(p: string, env: NodeJS.ProcessEnv = process.env, home = os.homedir()): boolean {
  const slash = (x: string) => path.resolve(x).replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
  const dirs = [path.dirname(defaultConfigPath(env)), ...(env.AGENT_HUB_HOME ? [env.AGENT_HUB_HOME] : []), ...(env.AGENT_HUB_DAEMON_TOKEN_FILE ? [path.dirname(env.AGENT_HUB_DAEMON_TOKEN_FILE)] : [])].map(slash);
  const files = [...dirs.flatMap((d) => [`${d}/daemon.token`, `${d}/approvals.token`]), ...(env.AGENT_HUB_DAEMON_TOKEN_FILE ? [slash(env.AGENT_HUB_DAEMON_TOKEN_FILE)] : [])];
  const x = slash(p.replace(/^(?:~|\$\{?HOME\}?|\$\{?env:(?:USERPROFILE|HOME)\}?|%USERPROFILE%)(?=[\\/]|$)/i, home));
  return files.includes(x) || dirs.some((d) => x === d || x === `${d}/*` || x === `${d}/*.*` || x === `${d}/owned` || x.startsWith(`${d}/owned/`));
}

/** One shape for a tool call from any CLI, so a rule is written once. */
export function normalizeAction(a: ToolAction): NormalizedAction {
  const input = (a.input && typeof a.input === "object" ? a.input : {}) as Record<string, unknown>;
  const tool = a.tool ?? "";
  let cwd = a.cwd;
  let kind: ActionKind = "other";
  let line: string | undefined;
  let paths: string[] = [];
  let mcp: NormalizedAction["mcp"];

  if (a.cli === "acp") {
    const k = (a.kind ?? "other").toLowerCase();
    // codex-acp sends its command approvals with no `kind`: a title and `rawInput.command` (a string such as
    // `"C:\Program Files\PowerShell\7\pwsh.exe" -Command 'git push origin feat'`). A request that carries a command is
    // read as one, whatever its kind, or the hub's own check would allow it unread.
    // An MCP tool's own `command` argument is not a shell line (the Azure gate's `az` tool).
    const carriesCommand = !mcpOf(tool) && !mcpOf(str(input.tool_name) ?? "") && (commandText(input.command) !== undefined || commandText(input.cmd) !== undefined);
    if (k === "execute" || (carriesCommand && k !== "edit" && k !== "read" && k !== "search" && k !== "delete" && k !== "move")) {
      kind = "shell";
      line = commandText(input.command) ?? commandText(input.cmd) ?? (tool || undefined);
      if (Array.isArray(input.command) && input.command.length >= 3 && /^(bash|sh|pwsh|powershell|cmd)/i.test(String(input.command[0]))) {
        line = String(input.command[input.command.length - 1]);
      }
    } else if (k === "edit" || k === "delete" || k === "move") kind = "edit";
    else if (k === "read" || k === "search") kind = "read";
    // A dsh worker's request names the tool as its title and may carry no kind.
    else if (k === "other" && DSH_KINDS[tool.toLowerCase()]) kind = DSH_KINDS[tool.toLowerCase()];
    const m = mcpOf(tool) ?? mcpOf(str(input.tool_name) ?? "");
    if (m) {
      kind = "mcp";
      mcp = m;
    }
    paths = pathsIn(input);
    if (typeof input.cwd === "string") cwd ??= input.cwd;
    const locations = (a.input as { locations?: { path?: string }[] } | undefined)?.locations;
    if (Array.isArray(locations)) paths.push(...locations.map((l) => l?.path).filter((p): p is string => typeof p === "string"));
  } else if (a.cli === "dsh" && !mcpOf(tool) && DSH_KINDS[tool.toLowerCase()]) {
    // DeepSeek Harness (dsh) names its tools in lower case: pwsh (bash off Windows), edit, write, read, glob, grep,
    // subagent, subagent_fork, mcp__<server>__<tool>. The shell's `workdir` is where its command runs.
    kind = DSH_KINDS[tool.toLowerCase()];
    if (kind === "shell") {
      line = commandText(input.command);
      cwd = str(input.workdir) ?? str(input.cwd) ?? cwd;
    } else {
      paths = pathsIn(input);
      if (/^glob$/i.test(tool) && typeof input.pattern === "string") paths.push(input.pattern);
    }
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
    // Codex's exec_command runs in `workdir`, agy's run_command in `Cwd`.
    cwd = str(input.workdir) ?? str(input.Cwd) ?? str(input.cwd) ?? cwd;
  } else if (EDIT_TOOLS.test(tool)) {
    kind = "edit";
    paths = pathsIn(input);
    const patch = str(input.command) ?? str(input.patch) ?? str(input.input);
    if (tool.toLowerCase() === "apply_patch" && patch) paths.push(...patchPaths(patch));
  } else if (READ_TOOLS.test(tool)) {
    kind = "read";
    paths = pathsIn(input);
    // Glob's pattern is where it looks (`~/.codex/**`).
    if (/^glob$/i.test(tool) && typeof input.pattern === "string") paths.push(input.pattern);
  } else {
    paths = pathsIn(input);
  }
  const shell = line ? analyzeShell(line, cwd) : { commands: [], paths: [] };
  const base = cwd?.replace(/[\\/]+$/, "");
  const resolved = base ? paths.filter((p) => !/^([A-Za-z]:[\\/]|[\\/]|~|\$|%)/.test(p)).map((p) => normalizePath(`${base}/${p}`)) : [];
  const commands = line ? [line, ...shell.commands] : [];
  const raw = [...new Set([...paths, ...resolved, ...shell.paths])];
  // Windows reads `daemon.token.`, `daemon.token ` and `daemon.token::$DATA` as `daemon.token`.
  const all = [...new Set([...raw, ...raw.map(cleanPath)])];
  // A glob names the files it matches, so every path rule sees those too (the shared path check).
  const globbed = all.filter((x) => GLOB.test(x)).flatMap((x) => expandGlob(x, cwd));
  const unsure = kind === "shell" ? (line === undefined || !line.trim() ? "it carries no command the guardrails can read" : shell.unsure) : undefined;
  return { kind, tool, commands: [...new Set(commands)], paths: [...new Set([...all, ...globbed])], ...(mcp ? { mcp, input: a.input } : {}), ...(unsure ? { unsure } : {}) };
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
  if (rule.id === "hub-secrets" && a.paths.some((p) => isHubSecret(p))) return true;
  if (rule.id === "secrets" && a.paths.some((p) => DSH_CREDENTIALS.test(p))) return true;
  if (rule.command !== undefined) {
    const re = new RegExp(rule.command, "i");
    if (!a.commands.some((c) => re.test(c.trim()))) return false;
  }
  if (rule.path !== undefined) {
    const re = new RegExp(rule.path, "i");
    // Paths only, not the command text: a commit message or a heredoc body that names a path is data.
    if (!a.paths.some((p) => re.test(p))) return false;
  }
  return true;
}

const SEVERITY = { read: 0, write: 1, prod: 2, refuse: 3 } as const;

/** The most severe `az` call in an action: its shell commands that run `az`, or the gate tool's arguments. Null: none. */
export function azureCallOf(a: NormalizedAction, settings: AzureSettings, ctx: AzureContext = {}): AzureCall | null {
  const calls: string[][] = [];
  if (a.kind === "mcp") {
    const args = azArgs(a.input, tokenize);
    if (args) calls.push(args);
  } else {
    // commands[0] is the whole line; the rest are its single commands (src/policy/shell-parse.ts).
    for (const c of a.commands.length > 1 ? a.commands.slice(1) : a.commands) {
      const t = canonical(tokenize(c.trim()));
      if (t.program === "az") calls.push(t.args);
    }
  }
  let worst: AzureCall | null = null;
  for (const args of calls) {
    const c = classifyAzure(args, settings, ctx);
    if (!worst || SEVERITY[c.cls] > SEVERITY[worst.cls]) worst = c;
  }
  return worst;
}

function azureDecision(rule: PolicyRule, a: NormalizedAction, policy: PolicyFile, ctx?: AzureContext): PolicyDecision | null {
  const settings = policy.azure ?? DEFAULT_AZURE_SETTINGS;
  const call = azureCallOf(a, settings, ctx ?? { defaultSubscription: readContext() });
  if (!call || call.cls === "read") return null;
  const decision: PolicyClass = call.cls === "write" ? (call.approval ? "allow" : "needs_human") : "refuse";
  const reason = call.cls === "prod" ? `${call.reason}. The user can run it themselves: ${bangCommand(call.args)}` : call.reason;
  return { decision, rule: rule.id, reason, fail_closed: rule.fail_closed === true, ...(a.kind === "mcp" && call.cls === "write" ? { azure_args: call.args } : {}) };
}

/** Classify one tool call. The first matching rule decides, else the file's default. */
export function evaluate(policy: PolicyFile, action: ToolAction | NormalizedAction, azureCtx?: AzureContext): PolicyDecision {
  const a = "commands" in action ? action : normalizeAction(action);
  for (const rule of policy.rules) {
    if (rule.classifier === "azure") {
      if (!toolMatches(rule, a)) continue;
      const d = azureDecision(rule, a, policy, azureCtx);
      if (d) return d;
      continue;
    }
    if (ruleMatches(rule, a)) {
      return { decision: rule.decision, rule: rule.id, reason: rule.reason ?? `policy rule ${rule.id}`, fail_closed: rule.fail_closed === true };
    }
  }
  // Unsure is not "no rule matched": the guardrails could not read the call, so it goes to the CLI's own prompt (needs_human;
  // a hook turns that into `ask`, and into a refusal where the CLI has no prompt, as for Codex).
  if (a.unsure && policy.default === "allow") {
    return { decision: "needs_human", rule: null, reason: `the guardrails could not read this call (${a.unsure}), so it goes to the CLI's own permission prompt`, fail_closed: false, unsure: true };
  }
  return { decision: policy.default, rule: null, reason: "no policy rule matched", fail_closed: false };
}

/**
 * What a hook does with a decision (step 0): `allow` lets the CLI's own permission rules decide, `refuse` is a `deny`,
 * and the two approval classes are `ask` (the CLI's own prompt) until the approvals store of R8 parks them. Codex's
 * PreToolUse hook cannot ask (an `ask` is ignored and the call runs), so for Codex they are `deny`, the stricter choice.
 */
export type HookVerdict = "allow" | "deny" | "ask";
export function hookVerdict(d: PolicyDecision, cli?: PolicyCli, hubOwned = false): HookVerdict {
  if (d.decision === "allow") return "allow";
  if (d.decision === "refuse") return "deny";
  // A Codex agent the hub started asks the hub over ACP (its asking mode), where the call is parked for a supervisor.
  // Its own hook must not refuse what the hub is there to park, so it stays out of the way.
  if (cli === "codex") return hubOwned ? "allow" : "deny";
  return "ask";
}

/** The reason a hook shows. For a Codex call that needs approval, it also says what happens or what to do instead. */
export function hookReason(d: PolicyDecision, cli?: PolicyCli, hubOwned = false, unregistered = false): string {
  if (cli !== "codex" || (d.decision !== "needs_supervisor" && d.decision !== "needs_human")) return d.reason;
  const who = d.decision === "needs_human" ? "a person" : "a supervisor (the orchestrator, the manager or a person)";
  if (unregistered) {
    return `${d.reason}. This session claims to be hub-started, but the session daemon has no registration for it (the daemon was probably restarted); the hub registers it again within seconds, so try again`;
  }
  if (hubOwned) return `${d.reason}. This needs approval by ${who}; the hub that started this agent parks the call for it`;
  return (
    `${d.reason}. This needs approval by ${who}, and a Codex hook cannot ask, so the hub refuses it in this hand-started session: ` +
    "run the command yourself outside the agent, or ask the hub to give the work to an agent it starts, whose calls it parks for approval (agent_permission)"
  );
}

/** The file setup writes when there is none: the default rules. */
export function writeDefaultPolicy(file: string = defaultPolicyPath()): boolean {
  if (fs.existsSync(file)) return false;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(DEFAULT_POLICY, null, 2) + "\n");
  return true;
}
