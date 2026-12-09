import fs from "node:fs";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { claudeProfileMcpServers } from "../profile-mcp.js";

/**
 * Design rule 10: cloud lanes get the read-only queries of the mcp-db server, which runs on the user's machine. The daemon
 * starts mcp-db over stdio (as the user's CLI does), and the remote endpoint offers a cloud lane only the tools named in the
 * allowlist below, each as `db_<tool>`. Every other mcp-db tool, today's and any added later, does not exist for a
 * cloud lane: it is never listed and a call to it is an unknown tool.
 *
 * `query` (SQL Server) is in the list with a check of its own: mcp-db blocks mutating statements there "unless the
 * engine allows mutations" (its own description), so the hub also refuses anything but one SELECT or WITH statement.
 * The Postgres and Cosmos queries are read-only in mcp-db itself (a read-only transaction and connection, SELECT only).
 */

/** The read-only tools of mcp-db as of 7 December 2026 (its tool list). Names only; `remoteMcp.db.tools` can narrow it. */
export const DB_READ_TOOLS = [
  "list_engines",
  "list_databases",
  "list_tables",
  "describe_database",
  "describe_table",
  "search_columns",
  "query",
  "list_postgres_engines",
  "list_postgres_databases",
  "list_postgres_tables",
  "describe_postgres_table",
  "query_postgres",
  "list_cosmos_engines",
  "list_cosmos_databases",
  "list_cosmos_containers",
  "query_cosmos",
] as const;

export const DB_TOOL_PREFIX = "db_";

export interface DbServerSpec {
  command: string;
  args?: string[];
  env?: Record<string, string>;
  cwd?: string;
}

export interface DbTool {
  name: string;
  description?: string;
  inputSchema: { type?: string; properties?: Record<string, { type?: string; description?: string }>; required?: string[] };
}

export interface DbProxyConfig {
  /** Profile server to start (default `mcp-db`), when no command is given. */
  server?: string;
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  cwd?: string;
  /** A narrower allowlist; a name outside DB_READ_TOOLS is ignored. */
  tools?: string[];
}

const MUTATING = /\b(insert|update|delete|merge|drop|alter|create|truncate|exec|execute|grant|revoke|deny|into|backup|restore|dbcc|bulk|openquery|openrowset|opendatasource|copy|call|do|vacuum|lock|sp_\w+|xp_\w+|shutdown|kill|reconfigure|use|declare|set)\b/i;

const DOLLAR_TAG = /^\$(?:[A-Za-z_\u0080-\uffff][A-Za-z0-9_\u0080-\uffff]*)?\$/;
/** PostgreSQL functions and a T-SQL clause that write or reach outside the database, even inside a SELECT. */
const PG_EFFECTS = /\b(nextval|setval|set_config|lo_\w+|dblink\w*|txid_\w+|pg_\w+\s*\(|next\s+value\s+for)|"x"\s*\(/i;

/**
 * One pass over the SQL, in order: strings, quoted and bracketed identifiers and comments are each consumed where they start,
 * so a comment marker inside a string (or the reverse) cannot hide a second statement. Returns the code with those parts
 * blanked, or null when one is left open. `pg` adds dollar-quoted strings and backslash escapes in E'' strings, and drops [] names.
 */
function blankSql(sql: string, pg: boolean): string | null {
  let out = "";
  let i = 0;
  const n = sql.length;
  while (i < n) {
    const c = sql[i]!;
    const two = sql.slice(i, i + 2);
    if (two === "--") {
      const nl = sql.slice(i).search(/[\r\n]/);
      i = nl < 0 ? n : i + nl;
      out += " ";
    } else if (two === "/*") {
      let depth = 1;
      i += 2;
      while (i < n && depth > 0) {
        const t = sql.slice(i, i + 2);
        if (t === "/*") (depth++, (i += 2));
        else if (t === "*/") (depth--, (i += 2));
        else i++;
      }
      if (depth > 0) return null;
      out += " ";
    } else if (c === "'" || c === '"' || (!pg && c === "[")) {
      const close = c === "[" ? "]" : c;
      const esc = pg && c === "'" && /(^|[^A-Za-z0-9_$\u0080-\uffff])[eE]$/.test(out); // E'' only as a token of its own (else'\' is a plain string)
      i++;
      for (;;) {
        if (i >= n) return null;
        if (esc && sql[i] === "\\") i += 2;
        else if (sql[i] === close && sql[i + 1] === close) i += 2;
        else if (sql[i] === close) break;
        else i++;
      }
      i++;
      out += c === "'" ? "''" : c === '"' ? '"x"' : "[x]";
    } else if (pg && c === "$" && !/[A-Za-z0-9_$\u0080-\uffff]$/.test(out) && DOLLAR_TAG.test(sql.slice(i))) {
      const tag = DOLLAR_TAG.exec(sql.slice(i))![0];
      const end = sql.indexOf(tag, i + tag.length);
      if (end < 0) return null;
      i = end + tag.length;
      out += "''";
    } else {
      out += c;
      i++;
    }
  }
  return out;
}

/** Why a statement is not a plain read, or null when it is one SELECT or WITH ... SELECT. `pg` is the PostgreSQL dialect. */
export function notReadOnlySql(sql: string, pg = false): string | null {
  const blanked = blankSql(sql, pg);
  if (blanked === null) return "the SQL has an unterminated string, identifier or comment";
  const text = blanked.trim().replace(/(?:;\s*)+$/, "");
  if (!/^(select|with)\b/i.test(text)) return "only a SELECT (or WITH ... SELECT) statement is allowed for cloud lanes";
  if (text.includes(";")) return "only one statement is allowed for cloud lanes";
  const m = MUTATING.exec(text) ?? (pg || /next\s+value/i.test(text) ? PG_EFFECTS.exec(text) : null);
  if (m) return `"${m[0]}" is not allowed in a cloud lane's query`;
  return null;
}
/** The server to start: an explicit command, else the named server of the person's Claude profile. Null: none. */
export function resolveDbServer(cfg: DbProxyConfig | undefined, profileServers = () => claudeProfileMcpServers(undefined, undefined).servers): DbServerSpec | null {
  if (cfg?.command) return { command: cfg.command, args: cfg.args ?? [], ...(cfg.env ? { env: cfg.env } : {}), ...(cfg.cwd ? { cwd: cfg.cwd } : {}) };
  const spec = profileServers()[cfg?.server ?? "mcp-db"] as { type?: string; command?: unknown; args?: unknown; env?: unknown; cwd?: unknown } | undefined;
  if (!spec || typeof spec.command !== "string" || (spec.type && spec.type !== "stdio")) return null;
  return {
    command: spec.command,
    args: Array.isArray(spec.args) ? spec.args.map(String) : [],
    ...(spec.env && typeof spec.env === "object" ? { env: spec.env as Record<string, string> } : {}),
    ...(typeof spec.cwd === "string" ? { cwd: spec.cwd } : {}),
  };
}

export function readDbProxyConfig(configPath: string): DbProxyConfig | undefined {
  try {
    const raw = JSON.parse(fs.readFileSync(configPath, "utf8")) as { remoteMcp?: { db?: unknown } };
    const db = raw.remoteMcp?.db;
    return db && typeof db === "object" ? (db as DbProxyConfig) : undefined;
  } catch {
    return undefined;
  }
}

export class DbProxy {
  private client: Client | null = null;
  private connecting: Promise<Client> | null = null;
  private listed: { at: number; tools: DbTool[] } | null = null;

  constructor(
    private readonly spec: DbServerSpec,
    private readonly allow: readonly string[] = DB_READ_TOOLS,
  ) {}

  private allowed(name: string): boolean {
    return (DB_READ_TOOLS as readonly string[]).includes(name) && this.allow.includes(name);
  }

  private async connect(): Promise<Client> {
    if (this.client) return this.client;
    this.connecting ??= (async () => {
      const client = new Client({ name: "agent-hub-remote-db", version: "1" });
      const env = { ...(process.env as Record<string, string>), ...(this.spec.env ?? {}) };
      const transport = new StdioClientTransport({ command: this.spec.command, args: this.spec.args ?? [], env, ...(this.spec.cwd ? { cwd: this.spec.cwd } : {}), stderr: "ignore" });
      transport.onclose = () => {
        this.client = null;
        this.listed = null;
      };
      await client.connect(transport);
      this.client = client;
      return client;
    })().finally(() => {
      this.connecting = null;
    });
    return this.connecting;
  }

  /** The tools a cloud lane may see: mcp-db's list, cut to the allowlist and to tools not marked as changing anything. */
  async tools(): Promise<DbTool[]> {
    if (this.listed && Date.now() - this.listed.at < 60_000) return this.listed.tools;
    const client = await this.connect();
    const { tools } = await client.listTools();
    const kept = tools
      .filter((t) => this.allowed(t.name) && t.annotations?.destructiveHint !== true && t.annotations?.readOnlyHint !== false)
      .map((t) => ({ name: t.name, description: t.description, inputSchema: t.inputSchema as DbTool["inputSchema"] }));
    this.listed = { at: Date.now(), tools: kept };
    return kept;
  }

  /** One call. A tool outside the allowlist is refused here too, whatever the caller sends. */
  async call(name: string, args: Record<string, unknown>): Promise<{ isError?: boolean; content: { type: "text"; text: string }[] }> {
    if (!this.allowed(name) || !(await this.tools()).some((t) => t.name === name)) {
      return { isError: true, content: [{ type: "text", text: `unknown tool db_${name}` }] };
    }
    if (name === "query" || name === "query_postgres") {
      const why = notReadOnlySql(String(args.sql ?? args.query ?? ""), name === "query_postgres");
      if (why) return { isError: true, content: [{ type: "text", text: why }] };
    }
    const client = await this.connect();
    const r = (await client.callTool({ name, arguments: args })) as { isError?: boolean; content?: { type: string; text?: string }[] };
    const content = (r.content ?? []).map((c) => ({ type: "text" as const, text: c.type === "text" ? (c.text ?? "") : `[${c.type} content not passed to cloud lanes]` }));
    return { ...(r.isError ? { isError: true } : {}), content };
  }

  async close(): Promise<void> {
    const c = this.client;
    this.client = null;
    await c?.close().catch(() => undefined);
  }
}
