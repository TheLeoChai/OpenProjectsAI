/**
 * Design rule 9: agents reach Azure through the user's own `az` login, behind a gate that lets reads through, parks changes
 * for a person, and never changes prod. This module only classifies; the gate (src/azure/gate.ts) and the policy rule
 * of kind `classifier: "azure"` (src/policy/evaluate.ts) act on the result.
 *
 * A call is one `az` command line without the leading `az`, as an argv array. The classes:
 *
 * - `read`: shows or lists something and changes nothing (show, list, get, query, logs, what-if, an `az rest` GET).
 * - `write`: anything else, including any verb this module does not know (fail safe), and reads that reveal a secret
 *   (keys, credentials, connection strings, SAS tokens, a Key Vault secret's value), which Azure's Reader role does not
 *   grant either. A write needs a person's approval, or a standing approval that covers it.
 * - `prod`: a write that touches prod, by name (a name, resource group, pipeline, project or parameter whose words
 *   include prod, prd or production) or by the configured lists. Never run; the reply gives the user a `!` command to run
 *   himself.
 * - `refuse`: changes the login itself (login, logout, account set, config set, extension add, devops login) or prints
 *   an access token. These would change the user's own CLI for every session, so the gate never runs them.
 */

export type AzureClass = "read" | "write" | "prod" | "refuse";

/** Whose login the gate runs `az` with. `user` is the person's own login; `config_dir` a dedicated login kept in its own AZURE_CONFIG_DIR. */
export type AzureIdentity = { kind: "user" } | { kind: "config_dir"; azure_config_dir: string; label?: string };

/**
 * A long-standing approval a person gave ("any redeployment of this specific service or service category"). It names a
 * service (a resource or pipeline name) or a category (a command group such as `webapp`, `containerapp` or
 * `pipelines`), and optionally the operations it covers. It never covers prod, and covers only listed dev subscriptions.
 */
export interface StandingApproval {
  id: string;
  service?: string;
  category?: string;
  /** Verbs it covers (`restart`, `deploy`, ...). `deploy` also covers `up`, `config-zip`, `sync` and `pipelines run`. Absent: `deploy`. */
  operations?: string[];
  /** Subscriptions (ids or names) it is limited to; absent means the dev list. */
  subscriptions?: string[];
  expires_at?: string;
  note?: string;
}

export interface AzureSettings {
  /** Dev subscriptions (ids or names). A write on any other subscription, or one that cannot be told, is never covered by a standing approval. */
  dev_subscriptions: string[];
  /** Prod subscriptions (ids or names): every write on them is refused. */
  prod_subscriptions: string[];
  /** Other names that are prod (resource groups, apps, pipelines, projects), compared whole and case-insensitively. */
  prod_names: string[];
  /** Words that mark a name as prod when they appear as one word of it (`rg-api-prod`, `ApiProd`). */
  prod_words: string[];
  standing_approvals: StandingApproval[];
  identity: AzureIdentity;
}

export const DEFAULT_AZURE_SETTINGS: AzureSettings = {
  dev_subscriptions: [],
  prod_subscriptions: [],
  prod_names: [],
  prod_words: ["prod", "prd", "production"],
  standing_approvals: [],
  identity: { kind: "user" },
};

export interface SubscriptionRef {
  id?: string;
  name?: string;
}

export interface AzureContext {
  /** The subscription `az` uses when a call names none (what `az account show` reports), if known. */
  defaultSubscription?: SubscriptionRef | null;
  now?: number;
}

export interface AzureCall {
  args: string[];
  cls: AzureClass;
  /** The command words: `webapp deployment source config-zip`. */
  command: string;
  /** The first command word, or the first two for `devops` style groups (`pipelines runs`). */
  group: string;
  /** The last command word. */
  verb: string;
  /** Option values that name things (names, groups, pipelines, projects, ids). */
  targets: string[];
  /** The subscription the call runs on: named with --subscription or in an id, else the default one, else null. */
  subscription: string | null;
  /** True when that subscription is in the dev list. */
  devSubscription: boolean;
  reason: string;
  /** The standing approval that covers this write, if one does. */
  approval: string | null;
}

const NAME_OPTS = new Set([
  "--name", "-n", "--resource-group", "-g", "--ids", "--id", "--service", "--app", "--plan", "--slot", "--target-slot",
  "--pipeline-name", "--definition-name", "--pipeline-id", "--project", "-p", "--org", "--organization", "--vault-name",
  "--server", "--account-name", "--registry", "--environment", "--scope", "--url", "--uri", "--repository", "--branch",
  "--parameters", "--variables", "--image", "--container-name", "--cluster-name", "--workspace-name", "--namespace-name",
  "--deployment-name", "--target", "--source", "--release-definition-name", "--title", "--path",
]);
/** Options that never take a value; the next word after them is not their value. */
const FLAG_OPTS = new Set([
  "--yes", "-y", "--no-wait", "--debug", "--verbose", "--only-show-errors", "--help", "-h", "--force", "--detect",
  "--open", "--all", "--no-prompt", "--async", "--include-all", "--show-details", "-d", "--watch",
]);

const READ_VERBS = new Set([
  "show", "list", "get", "query", "exists", "wait", "what-if", "validate", "tail", "logs", "browse", "version", "find",
  "check-name", "check-name-availability", "check-availability", "download", "search", "help",
]);
/** Groups whose first two words name the area, as az devops does: `pipelines runs list`. */
const TWO_WORD_GROUPS = new Set(["devops", "pipelines", "repos", "boards", "artifacts", "webapp", "functionapp", "monitor", "storage", "keyvault"]);
/** A read that reveals a secret: listing keys, credentials, connection strings or publishing profiles, a SAS, a token. */
const SECRET_WORD = /(^|-)(keys|credentials?|secrets|connection-strings?|publishing-(profiles?|credentials?)|sas|password|access-token)(-|$)/i;
/** Group words whose `show` or `download` prints the secret itself. */
const SECRET_GROUP = new Set(["secret", "keys", "credential", "credentials"]);
/** Lists that print setting or secret values (app settings, container app secrets, App Configuration entries). */
const SECRET_VALUE_LIST = /(^| )appsettings (list|show)$|^containerapp (job )?secret (list|show)$|^appconfig kv (list|show|export)$|(^| )key (list|show)$|(^| )auth(-classic)? show$/;
const DEPLOY_VERBS = new Set(["deploy", "up", "config-zip", "sync"]);
const isDevops = (command: string) => /^(devops|pipelines|repos|boards|artifacts)\b/.test(command);

/** Commands that change the login, the CLI's configuration or its extensions: the person's CLI, for every session. */
function identityChange(words: string[]): string | null {
  const w = words.join(" ");
  if (/^(login|logout|init|upgrade|configure|interactive)$/.test(w)) return `az ${w} changes the Azure CLI login or setup`;
  if (/^account (set|clear)$/.test(w)) return `az ${w} changes the subscription every session uses; pass --subscription on the call instead`;
  if (/^config (set|unset)$/.test(w) || /^cloud (set|register|unregister|update)$/.test(w)) return `az ${w} changes the Azure CLI's configuration`;
  if (/^extension (add|remove|update)$/.test(w)) return `az ${w} changes the Azure CLI's extensions`;
  if (/^devops (configure|login|logout)$/.test(w)) return `az ${w} changes the Azure DevOps sign-in or defaults`;
  if (/^account get-access-token$/.test(w)) return "az account get-access-token prints an access token; agents never read credentials";
  return null;
}

interface Parsed {
  words: string[];
  options: Map<string, string[]>;
  positionals: string[];
}

function parseArgs(args: string[]): Parsed {
  const words: string[] = [];
  const options = new Map<string, string[]>();
  const positionals: string[] = [];
  let i = 0;
  // Command words are lower-case names (`webapp`, `config-zip`); `defaults.group=rg` or a search text is a positional.
  while (i < args.length && /^[a-z][a-z0-9-]*$/.test(args[i])) words.push(args[i++]);
  for (; i < args.length; i++) {
    const a = args[i];
    if (a.startsWith("-") && a.length > 1 && !/^-\d/.test(a)) {
      const eq = a.indexOf("=");
      const key = (eq > 0 ? a.slice(0, eq) : a).toLowerCase();
      const values = options.get(key) ?? [];
      if (eq > 0) values.push(a.slice(eq + 1));
      else if (!FLAG_OPTS.has(key)) {
        // Options such as --parameters and --ids take several words.
        while (i + 1 < args.length && !(args[i + 1].startsWith("-") && args[i + 1].length > 1 && !/^-\d/.test(args[i + 1]))) values.push(args[++i]);
      }
      options.set(key, values);
    } else positionals.push(a);
  }
  return { words, options, positionals };
}

const lower = (s: string) => s.trim().toLowerCase();

/** The words of a name: split at anything not a letter or digit, and before an upper-case letter (`ApiProd`). */
function nameWords(value: string): string[] {
  return value
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .split(/[^A-Za-z0-9]+/)
    .filter(Boolean)
    .map((w) => w.toLowerCase().replace(/\d+$/, ""));
}

/** The subscription ids inside resource ids and scopes (`/subscriptions/<id>/...`). */
function subscriptionsIn(values: string[]): string[] {
  const out: string[] = [];
  for (const v of values) for (const m of v.matchAll(/\/subscriptions\/([^/\s]+)/gi)) out.push(m[1]);
  return out;
}

function sameSub(a: string, list: string[]): boolean {
  const x = lower(a);
  return list.some((s) => lower(s) === x);
}

function subIn(ref: SubscriptionRef | string | null | undefined, list: string[]): boolean {
  if (!ref) return false;
  if (typeof ref === "string") return sameSub(ref, list);
  return (!!ref.id && sameSub(ref.id, list)) || (!!ref.name && sameSub(ref.name, list));
}

/** Why a call touches prod, or null. Every option value and positional is looked at, not only the naming options. */
function prodReason(p: Parsed, sub: SubscriptionRef | string | null, s: AzureSettings): string | null {
  if (subIn(sub, s.prod_subscriptions)) return `subscription ${typeof sub === "string" ? sub : sub?.name ?? sub?.id} is a prod subscription`;
  const words = new Set(s.prod_words.map(lower));
  const values = [...[...p.options.values()].flat(), ...p.positionals];
  for (const v of values) {
    if (sameSub(v, s.prod_names)) return `"${v}" is listed as prod`;
    for (const part of v.split(/[\s,;=]+/)) {
      if (part && sameSub(part, s.prod_names)) return `"${part}" is listed as prod`;
    }
    if (nameWords(v).some((w) => words.has(w))) return `"${v.length > 80 ? `${v.slice(0, 77)}...` : v}" names prod`;
  }
  if (typeof sub === "object" && sub?.name && nameWords(sub.name).some((w) => words.has(w))) return `subscription "${sub.name}" names prod`;
  return null;
}

function readOrWrite(p: Parsed): { read: boolean; why: string } {
  const words = p.words;
  const verb = words[words.length - 1] ?? "";
  const w = words.join(" ");
  if (words.length === 0) return { read: true, why: "az with no command" };
  if (p.options.has("--help") || p.options.has("-h")) return { read: true, why: "help" };
  if (w === "rest") {
    const m = lower((p.options.get("--method") ?? p.options.get("-m") ?? ["get"])[0] ?? "get");
    return m === "get" || m === "head" ? { read: true, why: `az rest ${m.toUpperCase()}` } : { read: false, why: `az rest ${m.toUpperCase()} changes a resource` };
  }
  if (w === "devops invoke") {
    const m = lower((p.options.get("--http-method") ?? ["get"])[0] ?? "get");
    return m === "get" ? { read: true, why: "az devops invoke GET" } : { read: false, why: `az devops invoke ${m.toUpperCase()} changes Azure DevOps` };
  }
  if (SECRET_VALUE_LIST.test(w) || words.some((x) => SECRET_WORD.test(x)) || (words.some((x) => SECRET_GROUP.has(x)) && (verb === "show" || verb === "download" || verb === "backup"))) {
    return { read: false, why: `az ${w} reveals a secret (keys, credentials or a secret value), which needs approval like a change` };
  }
  if (READ_VERBS.has(verb) || /^(list|show|get)-/.test(verb)) return { read: true, why: `az ${w} reads` };
  return { read: false, why: `az ${w} changes Azure or Azure DevOps (or is not a command the gate knows as a read)` };
}

function covers(a: StandingApproval, call: Omit<AzureCall, "approval" | "cls" | "reason">, s: AzureSettings, now: number): boolean {
  if (a.expires_at && !(Date.parse(a.expires_at) > now)) return false;
  // Azure DevOps calls have no subscription; the approval's service or category is the whole scope.
  if (!isDevops(call.command)) {
    if (!call.subscription) return false;
    if (a.subscriptions?.length ? !sameSub(call.subscription, a.subscriptions) : !call.devSubscription) return false;
  }
  const ops = (a.operations?.length ? a.operations : ["deploy"]).map(lower);
  const deployish = DEPLOY_VERBS.has(call.verb) || (call.group.startsWith("pipelines") && call.verb === "run");
  if (!ops.includes(call.verb) && !(ops.includes("deploy") && deployish)) return false;
  if (a.service && !call.targets.some((t) => lower(t) === lower(a.service!) || t.split(/[\s,;=]+/).some((x) => lower(x) === lower(a.service!)))) return false;
  if (a.category) {
    const c = lower(a.category);
    if (!(call.command === c || call.command.startsWith(`${c} `) || call.group === c)) return false;
  }
  return !!(a.service || a.category);
}

/** Classify one `az` call (argv without the leading `az`). Pure: the gate passes the default subscription it read. */
export function classifyAzure(args: readonly string[], settings: AzureSettings = DEFAULT_AZURE_SETTINGS, ctx: AzureContext = {}): AzureCall {
  const s = { ...DEFAULT_AZURE_SETTINGS, ...settings };
  const list = args.map(String);
  const p = parseArgs(list);
  const words = p.words;
  const command = words.join(" ");
  const group = words.length > 1 && TWO_WORD_GROUPS.has(words[0]) ? `${words[0]} ${words[1]}` : words[0] ?? "";
  const verb = words[words.length - 1] ?? "";
  const targets = [...NAME_OPTS].flatMap((k) => p.options.get(k) ?? []);
  const named = (p.options.get("--subscription") ?? [])[0] ?? subscriptionsIn(targets)[0] ?? null;
  const subRef: SubscriptionRef | string | null = named ?? ctx.defaultSubscription ?? null;
  const subscription = named ?? ctx.defaultSubscription?.id ?? ctx.defaultSubscription?.name ?? null;
  const devSubscription = subIn(subRef, s.dev_subscriptions);
  const base = { args: list, command, group, verb, targets, subscription, devSubscription };

  const identity = identityChange(words);
  if (identity) return { ...base, cls: "refuse", reason: identity, approval: null };
  const rw = readOrWrite(p);
  if (rw.read) return { ...base, cls: "read", reason: rw.why, approval: null };
  const prod = prodReason(p, subRef, s);
  if (prod) return { ...base, cls: "prod", reason: `${rw.why}, and it touches prod: ${prod}. Agents never change prod`, approval: null };
  const now = ctx.now ?? Date.now();
  const approval = s.standing_approvals.find((a) => covers(a, base, s, now)) ?? null;
  const where = isDevops(command)
    ? "Azure DevOps"
    : !subscription
    ? "the subscription could not be told (name it with --subscription)"
    : devSubscription
      ? `dev subscription ${subscription}`
      : `subscription ${subscription} is not in the dev list, so only a person can approve it`;
  return {
    ...base,
    cls: "write",
    reason: approval ? `${rw.why}; covered by standing approval "${approval.id}" (${where})` : `${rw.why}; needs a person's approval (${where})`,
    approval: approval?.id ?? null,
  };
}

/** One word for a POSIX shell: Claude Code's `!` runs the line in the person's shell (Git Bash on Windows). */
function shQuote(a: string): string {
  if (a !== "" && /^[A-Za-z0-9_\-.,:/=@%+]+$/.test(a)) return a;
  return `'${a.replace(/'/g, `'\\''`)}'`;
}

/** The line the user can type into their own Claude Code session to run the call himself: `! az ...`. */
export function bangCommand(args: readonly string[]): string {
  return `! az ${args.map(shQuote).join(" ")}`.trimEnd();
}

/** `az` argv from a gate input: `args` (a list) or `command` (one line, with or without the leading `az`). */
export function azArgs(input: unknown, tokenize: (s: string) => string[]): string[] | null {
  const i = (input && typeof input === "object" ? input : {}) as Record<string, unknown>;
  let args: string[] | null = null;
  if (Array.isArray(i.args) && i.args.every((x) => typeof x === "string")) args = [...(i.args as string[])];
  else if (typeof i.command === "string") args = tokenize(i.command);
  if (!args) return null;
  if (args.length && /^az(\.cmd|\.exe)?$/i.test(args[0])) args.shift();
  return args;
}

const strList = (v: unknown, at: string): string[] => {
  if (v === undefined) return [];
  if (!Array.isArray(v) || v.some((x) => typeof x !== "string" || !x.trim())) throw new Error(`${at} must be a list of non-empty strings`);
  return v as string[];
};

/** The `azure` section of policy.json, checked. Throws with what is wrong. */
export function validateAzureSettings(raw: unknown): AzureSettings {
  if (raw === undefined) return { ...DEFAULT_AZURE_SETTINGS };
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("policy: azure must be an object");
  const r = raw as Record<string, unknown>;
  const at = (k: string) => `policy: azure.${k}`;
  let identity: AzureIdentity = { kind: "user" };
  if (r.identity !== undefined) {
    const id = r.identity as Record<string, unknown>;
    if (!id || typeof id !== "object") throw new Error(`${at("identity")} must be an object`);
    if (id.kind === "user") identity = { kind: "user" };
    else if (id.kind === "config_dir") {
      if (typeof id.azure_config_dir !== "string" || !id.azure_config_dir) throw new Error(`${at("identity.azure_config_dir")} must name the folder of the agents' own az login`);
      identity = { kind: "config_dir", azure_config_dir: id.azure_config_dir, ...(typeof id.label === "string" ? { label: id.label } : {}) };
    } else throw new Error(`${at("identity.kind")} must be "user" or "config_dir"`);
  }
  const approvals = r.standing_approvals === undefined ? [] : r.standing_approvals;
  if (!Array.isArray(approvals)) throw new Error(`${at("standing_approvals")} must be a list`);
  const ids = new Set<string>();
  const standing = approvals.map((a, n) => {
    const where = `${at("standing_approvals")}[${n}]`;
    if (!a || typeof a !== "object") throw new Error(`${where} must be an object`);
    const x = a as Record<string, unknown>;
    if (typeof x.id !== "string" || !x.id) throw new Error(`${where}.id must be a non-empty string`);
    if (ids.has(x.id)) throw new Error(`${where}.id "${x.id}" is used twice`);
    ids.add(x.id);
    if (x.service !== undefined && (typeof x.service !== "string" || !x.service)) throw new Error(`${where}.service must be a non-empty string`);
    if (x.category !== undefined && (typeof x.category !== "string" || !x.category)) throw new Error(`${where}.category must be a non-empty string`);
    if (!x.service && !x.category) throw new Error(`${where} must name a service or a category`);
    if (x.expires_at !== undefined && (typeof x.expires_at !== "string" || Number.isNaN(Date.parse(x.expires_at)))) throw new Error(`${where}.expires_at is not a date`);
    return {
      id: x.id,
      ...(x.service ? { service: x.service as string } : {}),
      ...(x.category ? { category: x.category as string } : {}),
      ...(x.operations !== undefined ? { operations: strList(x.operations, `${where}.operations`) } : {}),
      ...(x.subscriptions !== undefined ? { subscriptions: strList(x.subscriptions, `${where}.subscriptions`) } : {}),
      ...(x.expires_at ? { expires_at: x.expires_at as string } : {}),
      ...(typeof x.note === "string" ? { note: x.note } : {}),
    } satisfies StandingApproval;
  });
  const prodWords = r.prod_words === undefined ? DEFAULT_AZURE_SETTINGS.prod_words : strList(r.prod_words, at("prod_words"));
  return {
    dev_subscriptions: strList(r.dev_subscriptions, at("dev_subscriptions")),
    prod_subscriptions: strList(r.prod_subscriptions, at("prod_subscriptions")),
    prod_names: strList(r.prod_names, at("prod_names")),
    prod_words: prodWords.map(lower),
    standing_approvals: standing,
    identity,
  };
}
