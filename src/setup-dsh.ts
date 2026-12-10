import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { resolveDshCommand } from "./config.js";
import { killTree, treeSpawnOptions } from "./process-tree.js";
import { cmdInvocation, cmdLine } from "./win-cmd.js";

/**
 * `node dist/setup.js dsh`: put the hub's DeepSeek Harness (dsh) plugin and the hub's MCP server into a dsh profile.
 *
 * - The plugin comes from this checkout (`plugins/dsh`) and is installed with dsh's own `dsh plugin --profile <p> add
 *   file:<path>`. dsh copies the package into the profile, so a changed plugin needs `remove` then `add`; this step does that
 *   when the installed copy's version is not the checkout's. The plugin is installed before the override is written.
 * - The hub's MCP server: the plugin's own entry (id `agent-hub-mcp`, serverName `agent-hub`) launches the hub from
 *   OPENPROJECTS_ENTRY. The step overrides that entry by id in the profile's own `cordis.patch.yml`, between two marker
 *   comments the step owns, with the absolute path of this checkout's dist/index.js, so no environment variable is needed. `toolCallTimeoutMs` is at least 600000 because dsh's
 *   default of 60 s ends an `agent_wait` call. 
 * - Idempotent: a second run reports each part as already in place and changes nothing. `--dry-run` writes and runs nothing.
 * - It never reads or writes `$DSH_HOME/.credentials.yaml`, nor any other file under the dsh home but the profile's
 *   `cordis.patch.yml`; the rest is dsh's own `plugin` command.
 */
export const MIN_TOOL_TIMEOUT_MS = 600_000;
/** The id of the plugin's own MCP entry (plugins/dsh/cordis.patch.yml); the profile layer replaces it by id with the absolute launch. */
export const MCP_ID = "agent-hub-mcp";
export const MCP_SERVER_NAME = "openprojects";
const BEGIN = "# >>> agent-hub (node dist/setup.js dsh; edit outside these markers) >>>";
const END = "# <<< agent-hub <<<";

const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

export interface DshSetupOptions {
  /** The dsh home. Default: $DSH_HOME, else ~/.dsh. */
  dshHome?: string;
  /** Profiles to set up. Default: acp, the profile `dsh acp` boots. */
  profiles?: string[];
  /** The plugin's folder. Default: plugins/dsh of this checkout. */
  pluginDir?: string;
  /** How to run dsh. Default: OPENPROJECTS_DSH_BIN, else `dsh` from PATH. */
  dsh?: { command: string; args: string[] };
  /** The hub's entry point and the node that runs it, for the MCP entry. */
  hubEntry?: string;
  nodePath?: string;
  /** Raised to at least 600000. */
  toolTimeoutMs?: number;
  dryRun?: boolean;
  /** How long one `dsh plugin` call may take (pnpm installs the package). */
  pluginTimeoutMs?: number;
}

export interface DshSetupResult {
  ok: boolean;
  lines: string[];
}

export function defaultDshHome(env: NodeJS.ProcessEnv = process.env): string {
  return env.DSH_HOME ? path.resolve(env.DSH_HOME) : path.join(os.homedir(), ".dsh");
}

const yq = (s: string) => `'${s.replace(/\\/g, "/").replace(/'/g, "''")}'`;

/** The managed block: one by-id override item of the profile patch (a top-level list). */
export function mcpBlock(opts: { nodePath: string; hubEntry: string; toolTimeoutMs: number }): string {
  return [
    BEGIN,
    `- id: ${MCP_ID}`,
    "  config:",
    `    serverName: ${MCP_SERVER_NAME}`,
    "    transport: stdio",
    `    command: ${yq(opts.nodePath)}`,
    `    args: [${yq(opts.hubEntry)}]`,
    `    toolCallTimeoutMs: ${Math.max(MIN_TOOL_TIMEOUT_MS, Math.floor(opts.toolTimeoutMs))}`,
    END,
    "",
  ].join("\n");
}

/** Where the managed block is in `text`, as a [start, end) range of lines, or null. */
function blockRange(lines: string[]): [number, number] | null {
  const a = lines.findIndex((l) => l.trim() === BEGIN);
  const b = lines.findIndex((l, i) => i > a && l.trim() === END);
  return a >= 0 && b > a ? [a, b + 1] : null;
}

/** A profile patch is a YAML list: empty, or its first line that is not a comment starts a list item. */
function patchProblem(text: string): string | null {
  const first = text.split(/\r?\n/).find((l) => l.trim() !== "" && !l.trim().startsWith("#"));
  if (first === undefined || first.startsWith("-") || first.trim() === "[]") return null;
  return "its top level is not a list (a profile patch starts with `- insert:` or `- id:` items)";
}

/** The patch text with the block set to `block` (null removes it). Anything outside the markers is kept byte for byte. */
export function withBlock(text: string, block: string | null): string {
  const nl = text.includes("\r\n") ? "\r\n" : "\n";
  const lines = text.split(/\r?\n/);
  const range = blockRange(lines);
  const mine = block === null ? [] : block.replace(/\n$/, "").split("\n");
  // dsh writes an empty profile patch as a `[]` line; list items cannot follow it, so the block takes its place, and
  // taking the block out puts it back when nothing else is left.
  const empty = lines.findIndex((l) => l.trim() === "[]");
  if (range) {
    lines.splice(range[0], range[1] - range[0], ...mine);
    const items = lines.some((l) => l.trim() !== "" && !l.trim().startsWith("#"));
    if (block === null && !items && lines.some((l) => l.trim() !== "")) lines.splice(lines.length && lines[lines.length - 1] === "" ? lines.length - 1 : lines.length, 0, "[]");
  } else if (block !== null) {
    if (empty >= 0) lines.splice(empty, 1);
    if (lines.length && lines[lines.length - 1] === "") lines.pop();
    lines.push(...mine, "");
  }
  return lines.join(nl);
}

interface Run {
  code: number | null;
  out: string;
}

function runDsh(dsh: { command: string; args: string[] }, args: string[], env: NodeJS.ProcessEnv, timeoutMs: number): Promise<Run> {
  const viaCmd = /\.(cmd|bat)$/i.test(dsh.command);
  const inv = viaCmd ? cmdInvocation(cmdLine(dsh.command, [...dsh.args, ...args])) : { command: dsh.command, args: [...dsh.args, ...args], options: {} };
  return new Promise((resolve) => {
    const child = spawn(inv.command, inv.args, { env, stdio: ["ignore", "pipe", "pipe"], windowsHide: true, ...inv.options, ...treeSpawnOptions });
    let out = "";
    const take = (d: Buffer) => (out = (out + d.toString()).slice(-4000));
    child.stdout?.on("data", take);
    child.stderr?.on("data", take);
    const timer = setTimeout(() => {
      out += `\n(stopped after ${timeoutMs} ms)`;
      void killTree(child, 1000);
    }, timeoutMs);
    child.on("error", (e) => {
      clearTimeout(timer);
      resolve({ code: null, out: e.message });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code, out });
    });
  });
}

function readJson(file: string): Record<string, any> | null {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8").replace(/^﻿/, "")) as Record<string, any>;
  } catch {
    return null;
  }
}

function writeAtomic(file: string, text: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, text);
  fs.renameSync(tmp, file);
}

export async function setupDsh(on: boolean, opts: DshSetupOptions = {}): Promise<DshSetupResult> {
  const lines: string[] = [];
  const fail = (m: string): DshSetupResult => ({ ok: false, lines: [...lines, m] });
  const home = path.resolve(opts.dshHome ?? defaultDshHome());
  const profiles = opts.profiles?.length ? opts.profiles : ["acp"];
  const pluginDir = path.resolve(opts.pluginDir ?? path.join(packageRoot, "plugins", "dsh"));
  const dsh = opts.dsh ?? { command: process.env.AGENT_HUB_DSH_BIN || resolveDshCommand(), args: [] };
  const hubEntry = path.resolve(opts.hubEntry ?? path.join(packageRoot, "dist", "index.js"));
  const nodePath = opts.nodePath ?? process.execPath;
  const timeout = Math.max(MIN_TOOL_TIMEOUT_MS, opts.toolTimeoutMs ?? MIN_TOOL_TIMEOUT_MS);
  const pluginTimeoutMs = opts.pluginTimeoutMs ?? 240_000;
  const env = { ...process.env, DSH_HOME: home };
  lines.push(`dsh home: ${home}${opts.dryRun ? " (dry run: nothing is written or run)" : ""}`);

  for (const p of profiles) if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(p)) return fail(`"${p}" is not a profile name (letters, digits, . _ -)`);

  const manifest = readJson(path.join(pluginDir, "package.json"));
  if (on && (!manifest || typeof manifest.name !== "string")) {
    return fail(`the plugin is not at ${pluginDir} (no package.json with a name); build this checkout's plugins/dsh or pass --plugin <folder>`);
  }
  const pkgName: string | undefined = manifest?.name;
  const pkgVersion: string | undefined = manifest?.version;
  const block = mcpBlock({ nodePath, hubEntry, toolTimeoutMs: timeout });

  // All or nothing: every profile patch is read first, and one that cannot take the block stops the step before anything changes.
  const plan = profiles.map((name) => {
    const dir = path.join(home, "profiles", name);
    const patch = path.join(dir, "cordis.patch.yml");
    const text = fs.existsSync(patch) ? fs.readFileSync(patch, "utf8") : "";
    return { name, dir, patch, text, problem: patchProblem(text) };
  });
  const bad = plan.filter((p) => p.problem);
  if (bad.length) {
    for (const p of bad) lines.push(`${p.patch}: ${p.problem}`);
    return fail("Nothing was changed: fix the file(s) above and run the step again.");
  }

  for (const p of plan) {
    const pkg = readJson(path.join(p.dir, "package.json"));
    const declared = !!pkgName && !!pkg && (pkg.dependencies?.[pkgName] !== undefined || pkg.devDependencies?.[pkgName] !== undefined);
    const copied = pkgName ? readJson(path.join(p.dir, "node_modules", ...pkgName.split("/"), "package.json")) : null;
    const current = !!copied && (!pkgVersion || copied.version === pkgVersion);
    const prefix = `profile ${p.name}`;

    if (!on) {
      if (declared && pkgName) {
        if (opts.dryRun) lines.push(`${prefix}: would remove the plugin ${pkgName}`);
        else {
          const r = await runDsh(dsh, ["plugin", "--profile", p.name, "remove", pkgName], env, pluginTimeoutMs);
          if (r.code !== 0) return fail(`${prefix}: dsh could not remove the plugin (${r.out.trim().slice(-300)})`);
          lines.push(`${prefix}: removed the plugin ${pkgName}`);
        }
      } else lines.push(`${prefix}: the plugin is not installed`);
    } else if (declared && current) {
      lines.push(`${prefix}: the plugin ${pkgName}${pkgVersion ? `@${pkgVersion}` : ""} is already installed`);
    } else if (opts.dryRun) {
      lines.push(`${prefix}: would ${declared ? "replace the installed copy of" : "install"} the plugin ${pkgName}${pkgVersion ? `@${pkgVersion}` : ""} from ${pluginDir}`);
    } else {
      if (declared) {
        const r = await runDsh(dsh, ["plugin", "--profile", p.name, "remove", pkgName!], env, pluginTimeoutMs);
        if (r.code !== 0) return fail(`${prefix}: dsh could not remove the older copy of the plugin (${r.out.trim().slice(-300)})`);
      }
      const r = await runDsh(dsh, ["plugin", "--profile", p.name, "add", `file:${pluginDir.replace(/\\/g, "/")}`], env, pluginTimeoutMs);
      if (r.code !== 0) return fail(`${prefix}: dsh could not install the plugin (${r.out.trim().slice(-300)})`);
      lines.push(`${prefix}: ${declared ? "replaced" : "installed"} the plugin ${pkgName}${pkgVersion ? `@${pkgVersion}` : ""}`);
    }

    // The plugin step may have created the profile, so the patch is read again.
    const text = fs.existsSync(p.patch) ? fs.readFileSync(p.patch, "utf8") : p.text;
    const next = withBlock(text, on ? block : null);
    if (next === text) lines.push(`${prefix}: the hub MCP entry is ${on ? "already as wanted" : "not there"}`);
    else if (opts.dryRun) lines.push(`${prefix}: would ${on ? "write" : "remove"} the hub MCP entry (${MCP_ID}, toolCallTimeoutMs ${timeout}) in ${p.patch}`);
    else {
      writeAtomic(p.patch, next);
      lines.push(`${prefix}: ${on ? "wrote" : "removed"} the hub MCP entry (${MCP_ID}, toolCallTimeoutMs ${timeout}) in ${p.patch}`);
    }
  }
  if (on && !opts.dryRun) lines.push("Restart any dsh session of these profiles; a running one keeps its old plugins and tools.");
  return { ok: true, lines };
}
