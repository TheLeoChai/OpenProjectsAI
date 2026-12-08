import fs from "node:fs";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { claudeProfileMcpServers } from "../profile-mcp.js";

/**
 * example's example 10: cloud lanes get the read-only queries of the mcp-db server, which runs on example's machine. The daemon
 * starts mcp-db over stdio (as example's CLI does), and the remote endpoint offers a cloud lane only the tools named in the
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

const MUTATING = /\b(insert|update|delete|merge|drop|alter|create|truncate|exec|execute|grant|revoke|deny|into|backup|restore|dbcc|bulk|openrowset|opendatasource|sp_\w+|xp_\w+|shutdown|kill|reconfigure|use|declare|set)\b/i;

/** Why a SQL Server statement is not a plain read, or null when it is one SELECT or WITH ... SELECT. */
export function notReadOnlySql(sql: string): string | null {
  const text = sql
    .replace(/--[^\n]*/g, " ")
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .replace(/'(?:[^']|'')*'/g, "''")
    .replace(/\[[^\]]*\]/g, "[x]")
    .replace(/"[^"]*"/g, '"x"')
    .trim()
    .replace(/;\s*$/, "");
  if (!/^(select|with)\b/i.test(text)) return "only a SELECT (or WITH ... SELECT) statement is allowed for cloud lanes";
  if (text.includes(";")) return "only one statement is allowed for cloud lanes";
  const m = MUTATING.exec(text);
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
    if (name === "query") {
      const why = notReadOnlySql(String(args.sql ?? ""));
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
