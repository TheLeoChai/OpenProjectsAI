// A stand-in for mcp-db over stdio: the real server's read tools plus write and schema tools, so the remote filter can be
// tested without a database. Every call answers with its name and arguments.
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";

const server = new McpServer({ name: "fake-mcp-db", version: "1" });
const echo = (name) => async (args) => ({ content: [{ type: "text", text: JSON.stringify({ tool: name, args }) }] });

server.registerTool("list_engines", { description: "List engines" }, echo("list_engines"));
server.registerTool("list_tables", { description: "List tables", inputSchema: { engine: z.string(), database: z.string() } }, echo("list_tables"));
server.registerTool(
  "query",
  { description: "Execute a SQL query", inputSchema: { engine: z.string(), database: z.string(), sql: z.string(), row_limit: z.number().int().optional() } },
  echo("query"),
);
server.registerTool("query_postgres", { description: "Read-only postgres", inputSchema: { engine: z.string(), sql: z.string() } }, echo("query_postgres"));
// Not read-only: never offered to a cloud lane.
server.registerTool("execute", { description: "Run any statement", inputSchema: { engine: z.string(), sql: z.string() } }, echo("execute"));
server.registerTool("create_table", { description: "Create a table", inputSchema: { engine: z.string(), ddl: z.string() } }, echo("create_table"));
server.registerTool("insert_rows", { description: "Insert rows", inputSchema: { engine: z.string(), rows: z.array(z.any()) } }, echo("insert_rows"));
// A name in the allowlist that the server itself marks destructive is dropped too.
server.registerTool("list_databases", { description: "Says read, is marked destructive", annotations: { destructiveHint: true } }, echo("list_databases"));

await server.connect(new StdioServerTransport());
