import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { ProviderConfig } from "./types.js";

/**
 * example's example 2 (7 Dec 2026): no gatekeeping of tools for workers. A hub-started worker gets the MCP servers of the
 * profile it runs in, like a session the person starts by hand, minus any server that is another agent-hub: a worker
 * that starts a second hub would run a second top-level hub of its own, beside the uplink the hub already gives it.
 *
 * Each CLI gets the same rule its own way:
 * - Claude: the adapter keeps `strictMcpConfig` (so Claude Code adds nothing on its own) and the hub passes the
 *   profile's servers, filtered, as `_meta.claudeCode.options.mcpServers`.
 * - Codex: Codex loads its config.toml itself, so when that file names an agent-hub the hub starts Codex with CODEX_HOME
 *   pointing at a mirror of the real home whose config.toml leaves it out (codexHomeMirror says why a per-session
 *   override is not enough). Sign-in, sessions and history stay in the real home.
 * - Antigravity: `agy acp` loads ~/.gemini/config/mcp_config.json and has no per-session switch, so when that file
 *   names an agent-hub the hub starts agy with `--gemini-dir` pointing at a mirror of ~/.gemini whose mcp_config.json
 *   leaves it out. Everything else in the mirror links to the real folder, so conversations stay where agy keeps them.
 */

/** `<stateDir>/profiles` for a caller that names no hub: AGENT_HUB_STATE_DIR, else ~/.agent-hub/runs (src/config.ts). */
export function defaultProfileDir(): string {
  return path.join(process.env.AGENT_HUB_STATE_DIR ?? path.join(os.homedir(), ".agent-hub", "runs"), "profiles");
}

const HUB_PACKAGE = "mcp-agent-hub";
const HUB_NAME = /^(mcp[-_])?agent[-_]hub([-_].*)?$/i;
/** Wrapper scripts read for what they start: one level deep, and only small ones. */
const WRAPPER = /\.(cmd|bat|ps1|sh)$/i;
const WRAPPER_MAX_BYTES = 64 * 1024;

/** The parts of an MCP server entry the check reads. `env` is a map, or the ACP list of `{ name, value }`. */
interface ServerSpec {
  command?: unknown;
  args?: unknown;
  env?: unknown;
  cwd?: unknown;
}

/**
 * True for an MCP server entry that starts an agent-hub. A server is a hub by what it launches, never by the data it is
 * handed (a folder given to a filesystem or git server, `--exclude agent-hub`, a file of a checkout given to a linter):
 * - its name: `agent-hub`, `mcp-agent-hub`, `agent_hub-x`, or any name that reads `agenthub` without its separators
 *   (`my-agent-hub`, `Agent Hub`);
 * - an `AGENT_HUB_*` variable in its env (the installer writes one into the hub's entry, and no other server reads them);
 * - the command itself: the package's bin shim, a script of a checkout of the package, or a wrapper script (.cmd, .bat,
 *   .ps1, .sh) one of whose lines launches the hub;
 * - the script node, tsx, bun or deno runs (its first argument that is not a flag, and the targets of -e and --import),
 *   resolved the way node does: relative to the entry's cwd, a folder through its package.json `main` or index.js, a
 *   missing extension as .js, .mjs or .cjs. It is the hub when the nearest package.json above it, through junctions, is
 *   `mcp-agent-hub` and it sits under that package's dist/ or src/, or when node runs that package's folder;
 * - the package npx, bunx, `pnpm dlx`, `npm exec` or `yarn dlx` runs: `mcp-agent-hub` by name, scope, version, git
 *   ref, git or tarball URL, or a local checkout;
 * - `npm start` / `npm run <x>` (and pnpm, yarn, bun) in the hub's own package, by `--prefix` or the cwd;
 * - a command line handed to `cmd /c`, `sh -c` or `pwsh -Command`, read the same way.
 * What it cannot see is in docs/reference.md (a binary wrapper, a command found on PATH, a path built at run time).
 */
export function isAgentHubServer(name: string, spec: unknown): boolean {
  if (HUB_NAME.test(name) || hubWords(name)) return true;
  const s = (spec ?? {}) as ServerSpec;
  if (envNames(s.env).some((k) => /^AGENT_HUB_/i.test(k))) return true;
  const cwd = typeof s.cwd === "string" && s.cwd ? s.cwd : undefined;
  if (typeof s.command !== "string" || !s.command) return false;
  const args = (Array.isArray(s.args) ? s.args : []).filter((x): x is string => typeof x === "string");
  return launchesHub([s.command, ...args], cwd, 1);
}

/** `agenthub`, `my-agent-hub`, `Agent Hub`: "agent" then "hub" as whole words, or the word "agenthub". Not `agent-hubspot`. */
function hubWords(name: string): boolean {
  const w = name.toLowerCase().split(/[\s_.-]+/);
  return w.includes("agenthub") || w.some((x, i) => x === "agent" && w[i + 1] === "hub");
}

function envNames(env: unknown): string[] {
  if (Array.isArray(env)) return env.map((e) => (e && typeof e === "object" ? (e as { name?: unknown }).name : undefined)).filter((n): n is string => typeof n === "string");
  return env && typeof env === "object" ? Object.keys(env) : [];
}

/** The words of a command line, quotes ("..." or '...') kept together and removed. Backslashes are path separators. */
function tokens(line: string): string[] {
  const out: string[] = [];
  for (const m of line.matchAll(/"([^"]*)"?|'([^']*)'?|[^\s"']+/g)) {
    const w = m[1] ?? m[2] ?? m[0];
    // `a"b c"d` reads as one word in every shell; joining what touches is enough for the paths here.
    const glued = m.index! > 0 && !/\s/.test(line[m.index! - 1]) && out.length > 0;
    if (glued) out[out.length - 1] += w;
    else out.push(w);
  }
  return out.filter((w) => w.length > 0);
}

/** The commands of one line of a script or a `-c` string: split at `&&`, `||`, `;`, `|` and cmd's ` & `, outside quotes. */
function commands(line: string): string[] {
  const out: string[] = [];
  let cur = "";
  let quote: string | null = null;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (quote) {
      if (c === quote) quote = null;
      cur += c;
      continue;
    }
    if (c === '"' || c === "'") {
      quote = c;
      cur += c;
      continue;
    }
    const two = line.slice(i, i + 2);
    if (two === "&&" || two === "||") {
      out.push(cur);
      cur = "";
      i++;
    } else if (c === ";" || c === "|" || (c === "&" && /\s/.test(line[i - 1] ?? " ") && /\s/.test(line[i + 1] ?? " ") && cur.trim())) {
      out.push(cur);
      cur = "";
    } else cur += c;
  }
  out.push(cur);
  return out.map((x) => x.trim()).filter(Boolean);
}

/** The program's name as a shell would look it up: `C:\nodejs\node.exe` → `node`. */
function program(cmd: string): string {
  return path.basename(cmd.replace(/\\/g, "/")).toLowerCase().replace(/\.(exe|cmd|bat|ps1|sh)$/, "");
}

const NODE_LIKE = new Set(["node", "nodejs", "tsx", "ts-node", "ts-node-esm", "deno"]);
const SHELL_SH = new Set(["sh", "bash", "zsh", "dash", "ksh", "fish"]);
/** Programs whose arguments this reader follows: what comes after a launcher's `--` counts only when it starts with one. */
const LAUNCHERS = new Set([...NODE_LIKE, ...SHELL_SH, "bun", "cmd", "pwsh", "powershell", "env", "cross-env", "cross-env-shell", "npx", "bunx", "pnpx", "npm", "pnpm", "yarn"]);
/** Node, tsx, ts-node, bun and deno flags that take the next word as their value. */
const RUNTIME_VALUE_FLAGS = new Set([
  // node (`node --help`, v24): the options that take their value as the next word.
  "-r", "--require", "--import", "--loader", "--experimental-loader", "-e", "--eval", "-p", "--print", "-C", "--conditions",
  "--env-file", "--env-file-if-exists", "--input-type", "--title", "--inspect-port", "--debug-port", "--disable-warning",
  "--unhandled-rejections", "--stack-size", "--max-old-space-size", "--max-semi-space-size", "--redirect-warnings",
  "--trace-event-categories", "--trace-event-file-pattern", "--diagnostic-dir", "--report-dir", "--report-directory",
  "--report-filename", "--report-signal", "--icu-data-dir", "--openssl-config", "--secure-heap", "--secure-heap-min",
  "--heapsnapshot-signal", "--heapsnapshot-near-heap-limit", "--dns-result-order", "--watch-path", "--cpu-prof-dir",
  "--cpu-prof-name", "--cpu-prof-interval", "--heap-prof-dir", "--heap-prof-name", "--heap-prof-interval",
  "--experimental-default-type", "--experimental-policy", "--policy-integrity", "--localstorage-file", "--snapshot-blob",
  "--test-reporter", "--test-reporter-destination", "--test-name-pattern", "--test-skip-pattern", "--test-concurrency",
  "--test-timeout", "--watch-kill-signal", "--network-family-autoselection-attempt-timeout", "--experimental-config-file",
  "--tls-cipher-list", "--tls-keylog", "--es-module-specifier-resolution",
  // tsx, ts-node, bun, deno.
  "-c", "--tsconfig", "-P", "--project", "--cwd", "--config", "--compiler", "--preload", "--env", "--import-map", "--lock",
]);
/** npx, pnpm dlx, npm exec and the like: flags that take the next word as their value. */
const RUNNER_VALUE_FLAGS = new Set(["-p", "--package", "-c", "--call", "--cache", "--registry", "-w", "--workspace", "--prefix", "-C", "--dir", "--cwd", "--userconfig", "--shell-mode"]);

/**
 * Does this command line (`argv[0]` the command) start an agent-hub? `depth` is how many wrapper scripts may still be
 * read. Everything after the command is read only as far as the command makes it a launch: a script for a runtime, a
 * package for a package runner, a command line for a shell. Other servers' arguments are their data.
 */
function launchesHub(argv: string[], cwd: string | undefined, depth: number): boolean {
  if (argv.length === 0) return false;
  let [cmd, ...rest] = argv;
  // A whole command line given as one string (`cmd /c "npx -y mcp-agent-hub"` as the command, or one quoted argument).
  // A path with spaces is not one: a program that exists (Windows adds .exe and the like), or an absolute path whose
  // arguments come separately (`C:\Program Files\nodejs\node`).
  const spacedPath = ["", ".exe", ".cmd", ".bat", ".com"].some((e) => fs.existsSync(cmd + e)) || (rest.length > 0 && path.isAbsolute(cmd.trim()));
  if (/\s/.test(cmd.trim()) && !spacedPath) {
    const split = tokens(cmd);
    if (split.length > 1 || split[0] !== cmd) return launchesHub([...split, ...rest], cwd, depth);
  }
  cmd = cmd.trim();
  const prog = program(cmd);

  if (/^(mcp-)?agent-hub$/.test(prog)) return true; // The package's bin shim, by path or on PATH.
  if (prog === "cmd") {
    const i = rest.findIndex((a) => /^\/[ck]$/i.test(a));
    return i >= 0 && commandLine(rest.slice(i + 1), cwd, depth);
  }
  if (SHELL_SH.has(prog)) {
    const i = rest.findIndex((a) => /^-[a-z]*c[a-z]*$/i.test(a));
    if (i >= 0) return rest[i + 1] !== undefined && commandLine([rest[i + 1]], cwd, depth);
    const script = rest.find((a) => !a.startsWith("-"));
    return script !== undefined && wrapperLaunchesHub(script, cwd, depth);
  }
  if (prog === "pwsh" || prog === "powershell") {
    for (let i = 0; i < rest.length; i++) {
      const a = rest[i];
      if (/^-(c|command)$/i.test(a)) return commandLine(rest.slice(i + 1), cwd, depth);
      if (/^-(f|file)$/i.test(a)) return rest[i + 1] !== undefined && wrapperLaunchesHub(rest[i + 1], cwd, depth);
      if (/^-(ExecutionPolicy|ep|WorkingDirectory|wd|ConfigurationName|OutputFormat|InputFormat|WindowStyle)$/i.test(a)) i++;
      else if (!a.startsWith("-")) return /\.ps1$/i.test(a) ? wrapperLaunchesHub(a, cwd, depth) : commandLine(rest.slice(i), cwd, depth);
    }
    return false;
  }
  if (prog === "env" || prog === "cross-env" || prog === "cross-env-shell") {
    // env's own options: `-u NAME` unsets, `-C DIR` moves, `-S "cmd args"` splits one string into the command line.
    let here = cwd;
    for (let i = 0; i < rest.length; i++) {
      const a = rest[i];
      const eq = a.indexOf("=");
      const flag = a.startsWith("--") && eq > 0 ? a.slice(0, eq) : a;
      const value = a.startsWith("--") && eq > 0 ? a.slice(eq + 1) : undefined;
      if (/^(-u|--unset)$/.test(flag)) {
        if (value === undefined) i++;
      } else if (/^(-C|--chdir)$/.test(flag)) {
        const to = value ?? rest[++i];
        if (to) here = path.isAbsolute(to) ? to : here ? path.resolve(here, to) : undefined;
      } else if (/^(-S|--split-string)$/.test(flag)) {
        return commandLine([[value ?? rest[++i] ?? "", ...rest.slice(i + 1)].join(" ")], here, depth);
      } else if (/^-[uC]./.test(a)) {
        // `-uFOO`, `-C/dir`: the value is joined to the option.
        if (a[1] === "C") here = path.isAbsolute(a.slice(2)) ? a.slice(2) : here ? path.resolve(here, a.slice(2)) : undefined;
      } else if (a === "--") {
        return launchesHub(rest.slice(i + 1), here, depth);
      } else if (!a.startsWith("-") && !/^[A-Za-z_][A-Za-z0-9_]*=/.test(a)) {
        return launchesHub(rest.slice(i), here, depth);
      }
    }
    return false;
  }
  if (prog === "npx" || prog === "bunx" || prog === "pnpx") return runsHubPackage(rest, cwd, depth);
  if (prog === "npm" || prog === "pnpm" || prog === "yarn") return packageManagerLaunchesHub(prog, rest, cwd, depth);
  // `bun <file>`, `bun run <file>`, `bun run <script>`, `bun x <package>`.
  if (prog === "bun") return runtimeLaunchesHub(rest, cwd, depth) || packageManagerLaunchesHub(prog, rest, cwd, depth);
  if (NODE_LIKE.has(prog)) return runtimeLaunchesHub(rest, cwd, depth);
  // The command is itself a script of the hub, or a wrapper around one. Only a command that reads as a path is a
  // file: a bare program name (`uvx`, `python`) is found on PATH, never in the cwd (round 16 review, finding 1).
  if ((looksLikePath(cmd) || /^file:/i.test(cmd)) && isHubScript(cmd, cwd)) return true;
  if (WRAPPER.test(cmd)) return wrapperLaunchesHub(cmd, cwd, depth);
  // A launcher that runs the command after `--` (mcp-proxy, dotenv and the like): the hub's bin by its exact name, or a
  // file that is a checkout's dist/ entry. A folder after `--` is data (a proxy cannot run a folder), and so are other
  // words (`grep -- agent-hub`, a linter given `-- <hub>/src/index.ts`).
  const dash = rest.indexOf("--");
  if (dash >= 0 && rest[dash + 1] !== undefined && !LAUNCHERS.has(program(rest[dash + 1])) && isHubBinOrEntry(rest[dash + 1], cwd)) return true;
  // A launcher that runs its remaining words, with or without `--` (`dotenv node <hub>`, `uvx mcp-proxy node <hub>`,
  // `supergateway --stdio "node <hub>"`): from a word that is a runtime, a package runner, a shell or env, the rest is
  // read as that program's command line. A server whose words name no such program keeps its data as data.
  for (let i = 0; i < rest.length; i++) {
    const w = rest[i];
    if (w.startsWith("-")) continue;
    // A bare program name, or a path to one that exists (`--repository C:\repos\node` is a folder, not node).
    if (LAUNCHERS.has(program(w)) && (!/[\\/]/.test(w) || isFileAt(w, cwd)) && launchesHub(rest.slice(i), cwd, depth)) return true;
    if (/\s/.test(w.trim())) {
      const line = tokens(w);
      if (line.length > 1 && LAUNCHERS.has(program(line[0])) && commandLine([w], cwd, depth)) return true;
    }
  }
  return false;
}

/**
 * The hub's bin (`mcp-agent-hub`, `.cmd`, `.ps1`, `.exe`, by name or path, or an extensionless shim file) or a file
 * that is a checkout's dist/ entry (with node's extensions). Never a folder: what follows a launcher's `--` is run as a
 * program, and a folder is not one.
 */
function isHubBinOrEntry(arg: string, cwd: string | undefined): boolean {
  // The bin by name, a shim with its extension, or an extensionless shim file (a folder of that name is data).
  if (/^mcp-agent-hub\.(cmd|ps1|exe)$/i.test(path.basename(arg.replace(/\\/g, "/")))) return true;
  if (/^mcp-agent-hub$/i.test(arg)) return true;
  if (/(^|[\\/])mcp-agent-hub$/i.test(arg)) {
    try {
      if (fs.statSync(resolvePath(arg, cwd) ?? arg).isFile()) return true;
    } catch {
      // Not on this machine: a path, not the bin.
    }
  }
  if (/(^|\/)(mcp-)?agent-hub(-[^/]*)?\/dist\/(index|hub)(\.(c|m)?js)?$/i.test(arg.replace(/\\/g, "/"))) return true;
  const file = resolvePath(arg, cwd);
  if (!file) return false;
  try {
    if (fs.statSync(file).isDirectory()) return false;
  } catch {
    // Not on this machine: read by its name, with node's extensions.
  }
  return nodeCandidates(file).some((c) => inHubPackage(c, /^dist\//));
}

/** A command line given as words or one string, read command by command; `cd` moves the cwd of the ones after it. */
function commandLine(parts: string[], cwd: string | undefined, depth: number): boolean {
  if (parts.length === 0) return false;
  const line = parts.length === 1 ? parts[0] : parts.map((p) => (/\s/.test(p) ? `"${p}"` : p)).join(" ");
  let here = cwd;
  for (const c of commands(line)) {
    let argv = tokens(c);
    while (argv.length && /^(@|&|call|exec|start|\.)$/i.test(argv[0])) argv = argv.slice(1);
    if (argv.length && argv[0].startsWith("@")) argv[0] = argv[0].slice(1);
    argv = withoutCondition(argv);
    if (argv.length === 0) continue;
    if (/^(cd|chdir|pushd|set-location|sl)$/i.test(argv[0])) {
      const to = argv.slice(1).find((a) => !/^(\/d|-path|-literalpath)$/i.test(a));
      if (to) here = path.isAbsolute(to) ? to : here ? path.resolve(here, to) : undefined;
      continue;
    }
    if (launchesHub(argv, here, depth)) return true;
  }
  return false;
}

/**
 * cmd's `if` before the command it guards: `if [/i] [not] exist X`, `defined X`, `errorlevel N`, `a==b`, `a EQU b`.
 * What follows is the command (`cmd /c if exist C:\hub node C:\hub\dist\index.js`).
 */
function withoutCondition(argv: string[]): string[] {
  let a = argv;
  while (a.length && /^if$/i.test(a[0])) {
    a = a.slice(1);
    while (a.length && /^(\/i|not)$/i.test(a[0])) a = a.slice(1);
    if (a.length && /^(exist|defined|errorlevel|cmdextversion)$/i.test(a[0])) a = a.slice(2);
    else if (a.length > 2 && /^(==|equ|neq|lss|leq|gtr|geq)$/i.test(a[1])) a = a.slice(3);
    else if (a.length && a[0].includes("==")) a = a.slice(1);
    while (a.length && a[0] === "(") a = a.slice(1);
  }
  return a;
}

/** A wrapper script's lines, each read as a command line, with the script's own folder filled in. One level deep. */
function wrapperLaunchesHub(script: string, cwd: string | undefined, depth: number): boolean {
  if (depth <= 0) return false;
  const file = resolvePath(script, cwd);
  if (!file) return false;
  try {
    if (fs.statSync(file).size > WRAPPER_MAX_BYTES) return false;
    const dir = path.dirname(file);
    const text = fs
      .readFileSync(file, "utf8")
      .replace(/%~dp0/gi, dir + path.sep)
      .replace(/\$PSScriptRoot/g, dir)
      .replace(/\$\(\s*dirname\s+"?\$0"?\s*\)|\$\{0%\/\*\}/g, dir);
    return text.split(/\r?\n/).some((line) => !/^\s*(#|rem\b|::)/i.test(line) && commandLine([line], dir, depth - 1));
  } catch {
    return false;
  }
}

/** The arguments of node, tsx, ts-node, bun or deno: the script it runs, and what -e and --import load. */
function runtimeLaunchesHub(args: string[], cwd: string | undefined, depth: number): boolean {
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--") continue;
    if (a.startsWith("-")) {
      const eq = a.indexOf("=");
      const flag = eq > 0 ? a.slice(0, eq) : a;
      const value = eq > 0 ? a.slice(eq + 1) : args[i + 1];
      if (eq < 0 && RUNTIME_VALUE_FLAGS.has(flag)) i++;
      if (value === undefined) continue;
      if (/^(-e|--eval|-p|--print)$/.test(flag)) {
        // Code: a path to the hub anywhere in it (`import('file:///…/dist/index.js')`). The script, if any, is not run.
        if (value.split(/[\s"'`()]+/).some((w) => w && isHubScript(w, cwd, false))) return true;
      } else if (/^(-r|--require|--import|--loader|--experimental-loader)$/.test(flag) && isHubScript(value, cwd, false)) return true;
      continue;
    }
    // bun and deno name a subcommand first; tsx can watch.
    if (/^(run|watch|x)$/.test(a) && i === args.findIndex((x) => !x.startsWith("-"))) continue;
    if (isHubScript(a, cwd)) return true;
    // After an option this reader does not know, a word that neither reads as a script nor names a file is taken as
    // that option's value (`node --some-new-option value <hub>`). Most unlisted options take no value (`--no-warnings`),
    // so a word that reads as a path is the script even when it is not on this machine (`build/server.js`, no cwd).
    const prev = args[i - 1];
    const unlisted = prev?.startsWith("-") && !prev.includes("=") && !RUNTIME_VALUE_FLAGS.has(prev) && prev !== "--";
    if (unlisted && !looksLikePath(a) && !existsForNode(a, cwd)) continue;
    // A path after an unlisted option that node could not run (a folder with no entry, or a path with no script
    // extension that is not here) is that option's value when the next word is the hub (`node --unknown-dir C:\x <hub>`).
    // A path with a script extension stays the script (`node --no-warnings build/server.js <checkout>`).
    if (unlisted && !couldBeScript(a, cwd) && args[i + 1] !== undefined && isHubScript(args[i + 1], cwd)) return true;
    // A runner's own CLI script: `node …/tsx/dist/cli.mjs <file>`, `node …/npm/bin/npx-cli.js -y <package>`.
    const p = a.replace(/\\/g, "/");
    if (/\/node_modules\/(tsx|ts-node)\//i.test(p)) return runtimeLaunchesHub(args.slice(i + 1), cwd, depth);
    const npmCli = /\/bin\/(npx|npm)-cli\.js$/i.exec(p);
    if (npmCli) return launchesHub([npmCli[1], ...args.slice(i + 1)], cwd, depth);
    return false;
  }
  return false;
}

/** npx / bunx / `pnpm dlx` / `npm exec` arguments: the package it fetches, then the command it runs from it. */
function runsHubPackage(args: string[], cwd: string | undefined, depth: number): boolean {
  let named = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--") continue;
    if (a.startsWith("-")) {
      const eq = a.indexOf("=");
      const flag = eq > 0 ? a.slice(0, eq) : a;
      const value = eq > 0 ? a.slice(eq + 1) : args[i + 1];
      if (eq < 0 && RUNNER_VALUE_FLAGS.has(flag)) i++;
      if (value === undefined) continue;
      if (flag === "-p" || flag === "--package") {
        named = true;
        if (isHubSpec(value, cwd)) return true;
      } else if ((flag === "-c" || flag === "--call") && commandLine([value], cwd, depth)) return true;
      continue;
    }
    // With --package, the first word is a command from it; without, it is the package, run by its bin of the same name.
    if (named) return launchesHub(args.slice(i), cwd, depth);
    if (isHubSpec(a, cwd)) return true;
    return launchesHub([binOf(a), ...args.slice(i + 1)], cwd, depth);
  }
  return false;
}

/** npm, pnpm, yarn, bun: a package runner (`exec`, `dlx`, `x`) or a script of the package in `--prefix` or the cwd. */
function packageManagerLaunchesHub(prog: string, args: string[], cwd: string | undefined, depth: number): boolean {
  let dir = cwd;
  let sub: string | undefined;
  let at = -1;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    const eq = a.indexOf("=");
    const flag = eq > 0 ? a.slice(0, eq) : a;
    if (/^(--prefix|-C|--dir|--cwd)$/.test(flag)) {
      const v = eq > 0 ? a.slice(eq + 1) : args[++i];
      if (v) dir = path.isAbsolute(v) ? v : cwd ? path.resolve(cwd, v) : undefined;
    } else if (!a.startsWith("-") && sub === undefined) {
      sub = a;
      at = i;
    }
  }
  if (sub === undefined) return false;
  if (/^(exec|x|dlx)$/.test(sub)) return runsHubPackage(args.slice(at + 1), dir, depth);
  const scripts = prog === "npm" ? /^(start|restart|stop|test|t|run|run-script|rum|urn)$/ : /^(?!(add|install|i|remove|rm|uninstall|update|up|upgrade|link|unlink|init|create|publish|pack|login|logout|config|cache|info|view|list|ls|outdated|why|audit|import|patch|store|env|setup|help)$)/;
  if (!scripts.test(sub)) return false;
  return dir !== undefined && packageAt(dir)?.name === HUB_PACKAGE;
}

/** The package.json that npm would use for a folder: its own, else the nearest one above it. */
function packageAt(dir: string): Record<string, any> | null {
  let d = path.resolve(dir);
  for (;;) {
    const pkg = readJson(path.join(d, "package.json"));
    if (pkg) return pkg;
    const up = path.dirname(d);
    if (up === d) return null;
    d = up;
  }
}

/** The bin a package spec runs by default: `@scope/name@1` → `name`. */
function binOf(spec: string): string {
  return spec.replace(/^npm:/i, "").replace(/(.)@[^/]*$/, "$1").split(/[\\/]/).pop() ?? spec;
}

function looksLikePath(a: string): boolean {
  return /[\\/]/.test(a) || /\.(c|m)?[jt]sx?$/i.test(a) || a === "." || a === "..";
}

/**
 * A package spec npx or its kin would install: `mcp-agent-hub` (with a scope or a version), a git ref
 * (`github:owner/mcp-agent-hub#branch`, `owner/mcp-agent-hub`), a git or tarball URL with an `mcp-agent-hub` path part
 * (`git+https://…/mcp-agent-hub.git`, `https://codeload.github.com/o/mcp-agent-hub/tar.gz/main`, `…/mcp-agent-hub-1.0.0.tgz`),
 * or a local checkout of the package.
 */
function isHubSpec(spec: string, cwd: string | undefined): boolean {
  const s = spec.replace(/^npm:/i, "").replace(/\\/g, "/");
  if (/^(@[^/]+\/)?(mcp-)?agent-hub(@.*)?$/i.test(s)) return true;
  if (/^((github|gitlab|bitbucket|gist):)?[\w.-]+\/mcp-agent-hub(\.git)?([#@].*)?$/i.test(s)) return true;
  if (/^[a-z+]+:\/\//i.test(s) || /^git@/i.test(s)) {
    const parts = s.replace(/#.*$/, "").replace(/\?.*$/, "").split(/[/:]/).map((p) => decodeURIComponent(p).toLowerCase());
    return parts.some((p) => /^mcp-agent-hub(\.git)?$/.test(p) || /^mcp-agent-hub-[\w.+-]*\.(tgz|tar\.gz)$/.test(p));
  }
  if (/^file:/i.test(s) || looksLikePath(s)) {
    const file = resolvePath(s.replace(/^file:(?!\/\/)/i, ""), cwd);
    if (!file) return false;
    if (/(^|[\\/])mcp-agent-hub-[\w.+-]*\.(tgz|tar\.gz)$/i.test(file)) return true;
    return readJson(path.join(file, "package.json"))?.name === HUB_PACKAGE;
  }
  return false;
}

/**
 * A script node would run for this argument, and whether it is the hub: a file of a checkout of the package (see
 * inHubPackage), or that package's own folder. Resolved as node does: relative to the cwd (no cwd, no guess), a folder
 * through its package.json `main` or index.js, a missing extension tried as .js, .mjs and .cjs.
 */
function isHubScript(arg: string, cwd: string | undefined, folders = true): boolean {
  const a = arg.replace(/\\/g, "/");
  // A path that says so, whether or not it is on this machine: `…/agent-hub-dev/dist/hub.js`, `…/mcp-agent-hub/dist`.
  if (/(^|\/)(mcp-)?agent-hub(-[^/]*)?\/(dist|src)\/(index|hub)(\.(c|m)?[jt]s)?$/i.test(a)) return true;
  if (folders && /(^|\/)(mcp-)?agent-hub(-[^/]*)?(\/dist)?\/?$/i.test(a) && /\//.test(a)) return true;
  const file = resolvePath(arg, cwd);
  if (!file) return false;
  // What -e and --import load is a file, never a folder.
  if (!folders) return inHubPackage(file);
  for (const c of nodeCandidates(file)) if (inHubPackage(c)) return true;
  try {
    if (fs.statSync(file).isDirectory() && readJson(path.join(file, "package.json"))?.name === HUB_PACKAGE) return true;
  } catch {
    // Not there.
  }
  return false;
}

function isFileAt(arg: string, cwd: string | undefined): boolean {
  const file = resolvePath(arg, cwd);
  try {
    return !!file && fs.statSync(file).isFile();
  } catch {
    return false;
  }
}

/** A word node could run as its script: one with a script extension, a file, or a folder with a `main` or index. */
function couldBeScript(arg: string, cwd: string | undefined): boolean {
  if (/\.(c|m)?[jt]sx?$/i.test(arg)) return true;
  const file = resolvePath(arg, cwd);
  if (!file) return false;
  let stat: fs.Stats;
  try {
    stat = fs.statSync(file);
  } catch {
    return false;
  }
  return stat.isFile() || nodeCandidates(file).some((c) => fs.existsSync(c));
}

/** Whether node would find something to run for this argument (relative ones only with a cwd). */
function existsForNode(arg: string, cwd: string | undefined): boolean {
  const file = resolvePath(arg, cwd);
  return !!file && (fs.existsSync(file) || nodeCandidates(file).some((c) => fs.existsSync(c)));
}

/** The files node could run for a path: itself, a folder's `main` or index, or the path with an extension added. */
function nodeCandidates(file: string): string[] {
  const exts = [".js", ".mjs", ".cjs"];
  let stat: fs.Stats | null = null;
  try {
    stat = fs.statSync(file);
  } catch {
    // Not there: node would try the extensions.
  }
  if (stat?.isFile()) return [file];
  if (stat?.isDirectory()) {
    const main = readJson(path.join(file, "package.json"))?.main;
    const out: string[] = [];
    if (typeof main === "string" && main) {
      const m = path.resolve(file, main);
      out.push(m, ...exts.map((e) => m + e), ...exts.map((e) => path.join(m, "index" + e)));
    }
    out.push(...exts.map((e) => path.join(file, "index" + e)));
    return out;
  }
  if (/\.(c|m)?[jt]s$/i.test(file)) return [file];
  const existing = exts.map((e) => file + e).filter((f) => fs.existsSync(f));
  return existing.length ? existing : [file + ".js"];
}

/** The path an argument names: absolute, a file: URL, or relative to the entry's cwd (none without one). It need not exist. */
function resolvePath(arg: string, cwd: string | undefined): string | null {
  let p = arg;
  if (/^file:\/\//i.test(p)) {
    try {
      p = fileURLToPath(p);
    } catch {
      return null;
    }
  }
  if (!p) return null;
  if (!path.isAbsolute(p)) {
    if (!cwd) return null;
    p = path.resolve(cwd, p);
  }
  return p;
}

/**
 * A script of this package: a .js/.mjs/.cjs/.ts file under the `dist/` or `src/` folder of the nearest package.json
 * above it (followed through junctions), and that package.json is `mcp-agent-hub`. A dependency has its own package.json,
 * and a path elsewhere in a checkout (its docs, a worktree folder handed to another server) is not the hub.
 */
function inHubPackage(file: string, under: RegExp = /^(dist|src)\//): boolean {
  if (!/\.(c|m)?[jt]s$/i.test(file)) return false;
  let real = file;
  try {
    real = fs.realpathSync(file);
  } catch {
    // Use the path as given.
  }
  for (const start of new Set([path.dirname(file), path.dirname(real)])) {
    let dir = start;
    for (;;) {
      const pkg = readJson(path.join(dir, "package.json"));
      if (pkg) {
        const rel = path.relative(dir, start === path.dirname(file) ? file : real).replace(/\\/g, "/");
        if (pkg.name === HUB_PACKAGE && under.test(rel)) return true;
        break;
      }
      const up = path.dirname(dir);
      if (up === dir) break;
      dir = up;
    }
  }
  return false;
}

export interface ProfileServers {
  servers: Record<string, unknown>;
  /** Names left out because they are an agent-hub. */
  dropped: string[];
}

function readJson(file: string): Record<string, any> | null {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8").replace(/^﻿/, "")) as Record<string, any>;
  } catch {
    return null;
  }
}

function sameDir(a: string, b: string): boolean {
  const norm = (p: string) => path.resolve(p).replace(/\\/g, "/").replace(/\/+$/, "");
  return process.platform === "win32" ? norm(a).toLowerCase() === norm(b).toLowerCase() : norm(a) === norm(b);
}

/** The Claude profile folder a provider runs in: its CLAUDE_CONFIG_DIR, else the hub's own, else none (~). */
export function claudeConfigDir(cfg: ProviderConfig): string | undefined {
  if (cfg.env?.CLAUDE_CONFIG_DIR) return cfg.env.CLAUDE_CONFIG_DIR;
  if (cfg.unsetEnv?.includes("CLAUDE_CONFIG_DIR")) return undefined;
  return process.env.CLAUDE_CONFIG_DIR || undefined;
}

/**
 * The MCP servers a Claude Code session in `cwd` would load from its profile's `.claude.json`
 * (`$CLAUDE_CONFIG_DIR/.claude.json`, else `~/.claude.json`): user scope, then the local scope of the project
 * (`projects[<cwd>].mcpServers`), which wins on a shared name, without the ones `/mcp` disabled for that project and
 * without any agent-hub. Project `.mcp.json` files and plugin servers are not read (docs/reference.md).
 */
export function claudeProfileMcpServers(configDir: string | undefined, cwd: string | undefined, home = os.homedir()): ProfileServers {
  const file = configDir ? path.join(configDir, ".claude.json") : path.join(home, ".claude.json");
  const data = readJson(file);
  if (!data) return { servers: {}, dropped: [] };
  const project = cwd ? (Object.entries((data.projects ?? {}) as Record<string, any>).find(([dir]) => sameDir(dir, cwd))?.[1] ?? {}) : {};
  const disabled = new Set<string>(Array.isArray(project.disabledMcpServers) ? project.disabledMcpServers : []);
  const merged: Record<string, unknown> = { ...(data.mcpServers ?? {}), ...(project.mcpServers ?? {}) };
  const servers: Record<string, unknown> = {};
  const dropped: string[] = [];
  for (const [name, spec] of Object.entries(merged)) {
    if (disabled.has(name) || !spec || typeof spec !== "object") continue;
    if (isAgentHubServer(name, spec)) dropped.push(name);
    else servers[name] = spec;
  }
  return { servers, dropped };
}

/** Split a TOML key path (`mcp_servers."my hub".command`) into its parts. */
function keyPath(text: string): string[] {
  const parts: string[] = [];
  for (const m of text.matchAll(/\s*(?:"((?:[^"\\]|\\.)*)"|'([^']*)'|([A-Za-z0-9_-]+))\s*(?:\.|$)/g)) {
    if (m[0] === "") break;
    parts.push(m[1] ?? m[2] ?? m[3]);
  }
  return parts;
}

/** Every string literal in a TOML value (a string, an array, an inline table), unescaped. */
function tomlStrings(value: string): string[] {
  // Multi-line strings first (`'''…'''`, `"""…"""`), whose newline right after the opening quotes is not part of them.
  return [...value.matchAll(/'''([\s\S]*?)'''|"""([\s\S]*?)"""|"((?:[^"\\]|\\.)*)"|'([^']*)'/g)].map((m) => {
    if (m[1] !== undefined) return m[1].replace(/^\r?\n/, "");
    if (m[2] !== undefined) return tomlUnescape(m[2].replace(/^\r?\n/, "").replace(/\\\r?\n\s*/g, ""));
    return m[3] !== undefined ? tomlUnescape(m[3]) : m[4];
  });
}

/** A TOML basic string's escapes: `\\`, `\"`, `\n` and the like, `\uXXXX` and `\UXXXXXXXX`. */
function tomlUnescape(s: string): string {
  const simple: Record<string, string> = { b: "\b", t: "\t", n: "\n", f: "\f", r: "\r", e: "\x1b", '"': '"', "\\": "\\" };
  return s.replace(/\\(u[0-9a-fA-F]{4}|U[0-9a-fA-F]{8}|.)/g, (all, e: string) => {
    if (e.length > 1) {
      try {
        return String.fromCodePoint(parseInt(e.slice(1), 16));
      } catch {
        return all;
      }
    }
    return simple[e] ?? all;
  });
}

/** One statement of a TOML file (a table header or a key/value, comments dropped) and the raw lines it spans. */
interface TomlStatement {
  text: string;
  first: number;
  last: number;
  /** The MCP server this statement belongs to, by its table or its key, if any. */
  server?: string;
  /** For a key/value of a server: its key below the server's name (`["env", "A"]`, `["command"]`, `[]` for an inline table). */
  key?: string[];
  /** For a key/value: the value text. */
  value?: string;
  /** For a top-level `mcp_servers = { ... }`: its members, one per server. */
  members?: { key: string[]; value: string }[];
}

/**
 * Split config.toml into statements. A small reader rather than a TOML parser: it follows table headers
 * (`[mcp_servers.x]`), dotted keys (`mcp_servers.x.command = ...`), inline tables (`x = { command = ... }` under
 * `[mcp_servers]`), values spread over several lines and multi-line strings.
 */
function tomlStatements(configToml: string): TomlStatement[] {
  const raw = configToml.split(/\r?\n/);
  const out: TomlStatement[] = [];
  let text = "";
  let first = -1;
  let depth = 0;
  let quote: string | null = null; // ", ', """ or '''
  for (let n = 0; n < raw.length; n++) {
    const line = raw[n];
    let i = 0;
    while (i < line.length) {
      const c = line[i];
      if (quote) {
        if (c === "\\" && quote[0] === '"') {
          text += line.slice(i, i + 2);
          i += 2;
        } else if (line.startsWith(quote, i)) {
          text += quote;
          i += quote.length;
          quote = null;
        } else {
          text += c;
          i++;
        }
        continue;
      }
      if (c === "#") break;
      if (c === '"' || c === "'") {
        quote = line.startsWith(c.repeat(3), i) ? c.repeat(3) : c;
        text += quote;
        i += quote.length;
        continue;
      }
      if (c === "[" || c === "{") depth++;
      if (c === "]" || c === "}") depth--;
      text += c;
      i++;
    }
    if (text.trim() && first < 0) first = n;
    // A single-line string cannot run past the end of its line.
    if (quote && quote.length === 1) quote = null;
    if (quote) {
      text += "\n";
      continue;
    }
    if (depth <= 0) {
      depth = 0;
      if (text.trim()) out.push({ text: text.trim(), first, last: n });
      text = "";
      first = -1;
    } else text += " ";
  }
  if (text.trim()) out.push({ text: text.trim(), first, last: raw.length - 1 });

  let table: string[] = [];
  for (const st of out) {
    if (st.text.startsWith("[")) {
      const header = /^\[\[?\s*(.+?)\s*\]\]?$/.exec(st.text);
      table = header ? keyPath(header[1]) : [];
      if (table[0] === "mcp_servers" && table[1] !== undefined) st.server = table[1];
      continue;
    }
    const kv = /^((?:"(?:[^"\\]|\\.)*"|'[^']*'|[A-Za-z0-9_.\s-])+?)\s*=\s*([\s\S]*)$/.exec(st.text);
    if (!kv) continue;
    const full = [...table, ...keyPath(kv[1])];
    if (full[0] === "mcp_servers" && full[1] !== undefined) {
      st.server = full[1];
      st.key = full.slice(2);
      st.value = kv[2];
    } else if (full.length === 1 && full[0] === "mcp_servers" && kv[2].trim().startsWith("{")) {
      // `mcp_servers = { a = {...}, b = {...} }` at the top level: one statement holds every server.
      st.members = inlineMembers(kv[2]);
    }
  }
  return out;
}

/** The `key = value` members of an inline table, split at its top-level commas. */
function inlineMembers(value: string): { key: string[]; value: string }[] {
  const body = value.trim().replace(/^\{/, "").replace(/\}$/, "");
  const parts: string[] = [];
  let depth = 0;
  let quote: string | null = null;
  let cur = "";
  for (let i = 0; i < body.length; i++) {
    const c = body[i];
    if (quote) {
      if (c === "\\" && quote === '"') {
        cur += c + (body[++i] ?? "");
        continue;
      }
      if (c === quote) quote = null;
    } else if (c === '"' || c === "'") quote = c;
    else if (c === "[" || c === "{") depth++;
    else if (c === "]" || c === "}") depth--;
    else if (c === "," && depth === 0) {
      parts.push(cur);
      cur = "";
      continue;
    }
    cur += c;
  }
  parts.push(cur);
  return parts
    .map((p) => /^\s*((?:"(?:[^"\\]|\\.)*"|'[^']*'|[A-Za-z0-9_.\s-])+?)\s*=\s*([\s\S]*?)\s*$/.exec(p))
    .filter((m): m is RegExpExecArray => m !== null)
    .map((m) => ({ key: keyPath(m[1]), value: m[2] }));
}

interface CodexEntry {
  command?: string;
  args: string[];
  env: Record<string, string>;
  cwd?: string;
}

/** Add one key of a server's entry (relative to the server: `[]` for the whole inline table) to what the check reads. */
function addCodexKey(e: CodexEntry, key: string[], value: string): void {
  const [k, sub] = key;
  if (k === undefined) for (const m of inlineMembers(value)) addCodexKey(e, m.key, m.value);
  else if (k === "command") e.command = tomlStrings(value)[0];
  else if (k === "args") e.args.push(...tomlStrings(value));
  else if (k === "cwd") e.cwd = tomlStrings(value)[0];
  else if (k === "env" && sub !== undefined) e.env[sub] = "";
  else if (k === "env") for (const m of inlineMembers(value)) if (m.key[0]) e.env[m.key[0]] = "";
}

/**
 * The names of the agent-hub entries in a Codex config.toml, read from each entry's command, args, cwd and the names
 * (not values) of its env variables.
 */
export function codexAgentHubNames(configToml: string): string[] {
  const entries = new Map<string, CodexEntry>();
  const entry = (name: string) => entries.get(name) ?? entries.set(name, { args: [], env: {} }).get(name)!;
  for (const st of tomlStatements(configToml)) {
    for (const m of st.members ?? []) if (m.key[0] !== undefined) addCodexKey(entry(m.key[0]), m.key.slice(1), m.value);
    if (st.server === undefined) continue;
    const e = entry(st.server);
    if (st.value !== undefined && st.key) addCodexKey(e, st.key, st.value);
  }
  return [...entries].filter(([name, spec]) => isAgentHubServer(name, spec)).map(([name]) => name);
}

/**
 * config.toml without the given MCP servers: their tables and sub-tables (with the comments among their keys), their
 * inline tables, their dotted keys and their members of a top-level `mcp_servers = { ... }` are left out, and every
 * other line is kept as it was. Comments just above the next table stay with that table.
 */
export function codexConfigWithout(configToml: string, names: readonly string[]): string {
  const drop = new Set(names);
  const raw = configToml.split(/(?<=\r?\n)/);
  const keep = raw.map(() => true);
  const replace = new Map<number, string>();
  const statements = tomlStatements(configToml);
  for (let s = 0; s < statements.length; s++) {
    const st = statements[s];
    if (st.members?.some((m) => drop.has(m.key[0]))) {
      const kept = st.members.filter((m) => !drop.has(m.key[0])).map((m) => `${m.key.map(tomlKey).join(".")} = ${m.value}`);
      const eol = /\r?\n$/.exec(raw[st.last] ?? "")?.[0] ?? "";
      for (let n = st.first; n <= st.last; n++) keep[n] = false;
      replace.set(st.first, `mcp_servers = { ${kept.join(", ")} }${eol}`);
      continue;
    }
    if (st.server === undefined || !drop.has(st.server)) continue;
    let end = st.last;
    if (st.text.startsWith("[")) {
      // The table's own keys run to the next header; blank lines after the last one go too, comments above the next stay.
      const nextHeader = statements.findIndex((x, i) => i > s && x.text.startsWith("["));
      const own = statements.slice(s + 1, nextHeader < 0 ? undefined : nextHeader);
      end = own.length ? own[own.length - 1].last : st.last;
      const limit = nextHeader < 0 ? raw.length - 1 : statements[nextHeader].first - 1;
      while (end < limit && raw[end + 1].trim() === "") end++;
    }
    for (let n = st.first; n <= end; n++) keep[n] = false;
  }
  return raw.map((line, n) => (keep[n] ? line : (replace.get(n) ?? ""))).join("");
}

/** A TOML key part, quoted when it is not a bare key. */
function tomlKey(k: string): string {
  return /^[A-Za-z0-9_-]+$/.test(k) ? k : JSON.stringify(k);
}

/** An ACP stdio server as the hub passes it (`env` as a name/value list). */
interface AcpStdioServer {
  name: string;
  command: string;
  args?: string[];
  env?: { name: string; value: string }[];
}

/**
 * codex-acp's CODEX_CONFIG with every agent-hub entry of the Codex home turned off, or undefined when there is none.
 *
 * codex-acp drops an ACP server whose name the Codex config already has, and the hub's own orchestration server is called
 * `agent-hub`, the name the installer gives the profile's entry. So when the hub passes a server of the same name (an
 * orchestrator worker), that entry is replaced by the hub's server rather than turned off: the worker keeps its nested hub.
 */
export function codexConfigOverride(codexHome: string, existing?: string, passed: readonly unknown[] = []): string | undefined {
  let toml: string;
  try {
    toml = fs.readFileSync(path.join(codexHome, "config.toml"), "utf8");
  } catch {
    return undefined;
  }
  const names = codexAgentHubNames(toml);
  if (names.length === 0) return undefined;
  let base: Record<string, any> = {};
  if (existing) {
    try {
      base = JSON.parse(existing) as Record<string, any>;
    } catch {
      return undefined; // Not ours to rewrite: a malformed override the person set stays as it is.
    }
  }
  const own = new Map(
    (passed as AcpStdioServer[])
      .filter((x) => x && typeof x === "object" && typeof x.name === "string" && typeof x.command === "string")
      .map((x) => [x.name, x]),
  );
  // A nested table merges into config.toml (checked with `codex -c 'mcp_servers={x={enabled=false}}' mcp list`).
  const servers = { ...(base.mcp_servers ?? {}) } as Record<string, any>;
  for (const n of names) {
    const mine = own.get(n);
    servers[n] = mine
      ? {
          ...(servers[n] ?? {}),
          enabled: true,
          command: mine.command,
          args: mine.args ?? [],
          env: Object.fromEntries((mine.env ?? []).map((e) => [e.name, e.value])),
        }
      : { ...(servers[n] ?? {}), enabled: false };
  }
  return JSON.stringify({ ...base, mcp_servers: servers });
}

/** Strip `//` and `/* *\/` comments and trailing commas, which agy accepts in mcp_config.json. Strings are kept. */
function parseJsonc(text: string): Record<string, any> | null {
  let out = "";
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === '"') {
      let j = i + 1;
      while (j < text.length && text[j] !== '"') j += text[j] === "\\" ? 2 : 1;
      out += text.slice(i, j + 1);
      i = j;
    } else if (c === "/" && text[i + 1] === "/") {
      while (i < text.length && text[i] !== "\n") i++;
      out += "\n";
    } else if (c === "/" && text[i + 1] === "*") {
      i = text.indexOf("*/", i + 2);
      if (i < 0) break;
      i++;
    } else out += c;
  }
  try {
    const v = JSON.parse(out.replace(/^﻿/, "").replace(/,(\s*[}\]])/g, "$1")) as unknown;
    return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, any>) : null;
  } catch {
    return null;
  }
}

function sameFile(a: string, b: string): boolean {
  try {
    const x = fs.statSync(a, { bigint: true });
    const y = fs.statSync(b, { bigint: true });
    return x.ino === y.ino && x.dev === y.dev;
  } catch {
    return false;
  }
}

/**
 * Link `src` at `dst`: a junction (Windows) or symlink for a folder, a hard link (else a copy) for a file. An entry that
 * is already right is left alone, so a running agy that holds a file open is not disturbed by the next launch. A new
 * entry is made under a temporary name and renamed into place, so two hubs launching at once never write through each
 * other's link (a copy onto a hard link would write into the real file). Without `copy`, a file that cannot be hard
 * linked is an error rather than a copy that would go its own way. `owned` says the hub linked this entry before; an
 * entry it did not link was written inside the mirror by the CLI and is renamed aside, never deleted.
 */
function mirror(src: string, dst: string, copy = true, owned = true): void {
  const stat = fs.statSync(src);
  let link: string | null = null;
  let exists = true;
  try {
    link = fs.readlinkSync(dst);
  } catch (e) {
    exists = (e as NodeJS.ErrnoException).code !== "ENOENT";
  }
  if (exists && link === null && !owned && !sameFile(src, dst)) {
    fs.renameSync(dst, `${dst}.mirror-only-${Date.now()}`);
    exists = false;
  }
  if (stat.isDirectory()) {
    if (link !== null && sameDir(link, src)) return;
    // A link is removed as a link (never followed: its target may be the person's real folder). A folder made inside the
    // mirror is kept aside: the CLI may have written there.
    if (link !== null) fs.unlinkSync(dst);
    else if (exists) fs.renameSync(dst, `${dst}.mirror-only-${Date.now()}`);
    try {
      fs.symlinkSync(src, dst, process.platform === "win32" ? "junction" : "dir");
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e; // Another hub made it at the same moment.
    }
    return;
  }
  if (exists && link === null && sameFile(src, dst)) return;
  const tmp = `${dst}.${process.pid}.${Date.now()}.tmp`;
  try {
    fs.linkSync(src, tmp);
  } catch (e) {
    if (!copy) throw e;
    fs.copyFileSync(src, tmp, fs.constants.COPYFILE_EXCL);
  }
  try {
    fs.renameSync(tmp, dst);
  } catch (e) {
    fs.rmSync(tmp, { force: true });
    // An entry agy holds open stays as it is; the launch goes on with it.
    if (!exists) throw e;
  }
}

const MANIFEST = ".agent-hub-mirror.json";

/**
 * Link every entry of `realDir` that `skip` does not name into `altDir`, and unlink the ones the hub linked at an earlier
 * launch whose real entry is gone (a deleted AGENTS.md, an auth.json removed by logout), so the mirror never keeps what
 * the real folder dropped. What the hub linked is listed in `altDir/.agent-hub-mirror.json`; anything else in the mirror
 * was written there by the CLI and is left alone. `onError` decides whether an entry that cannot be linked stops the launch.
 */
function linkAll(realDir: string, altDir: string, skip: (entry: string) => boolean, copy: boolean, onError: (entry: string, e: unknown) => void): void {
  const manifest = path.join(altDir, MANIFEST);
  const before = new Set<string>(((readJson(manifest) as { linked?: string[] } | null)?.linked ?? []).filter((x) => typeof x === "string"));
  const linked: string[] = [];
  const real = fs.readdirSync(realDir).filter((e) => !skip(e) && e !== MANIFEST);
  for (const entry of real) {
    try {
      mirror(path.join(realDir, entry), path.join(altDir, entry), copy, before.has(entry));
      linked.push(entry);
    } catch (e) {
      if (before.has(entry)) linked.push(entry); // Still ours, even if it could not be refreshed now.
      onError(entry, e);
    }
  }
  for (const gone of before) {
    if (real.includes(gone)) continue;
    const dst = path.join(altDir, gone);
    try {
      let isLink = false;
      try {
        fs.readlinkSync(dst);
        isLink = true;
      } catch {
        // Not a link.
      }
      // A link goes as a link; a file the hub linked is a hard link, so unlinking it leaves the real data alone.
      if (isLink || fs.lstatSync(dst).isFile()) fs.unlinkSync(dst);
    } catch {
      // Already gone, or held open: tried again at the next launch.
      if (fs.existsSync(dst)) linked.push(gone);
    }
  }
  const body = JSON.stringify({ linked: linked.sort() }) + "\n";
  const tmp = `${manifest}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, body);
  fs.renameSync(tmp, manifest);
}

/**
 * The `--gemini-dir` for a hub-started `agy acp`, or null when the real folder's mcp_config.json names no agent-hub
 * (then agy starts exactly as before). The mirror is rebuilt at every launch: each entry of the real folder is linked,
 * except config/mcp_config.json, which is written without the agent-hub entries.
 */
export function agyGeminiDir(realDir = path.join(os.homedir(), ".gemini"), profileDir = defaultProfileDir()): string | null {
  const configFile = path.join(realDir, "config", "mcp_config.json");
  let text: string;
  try {
    text = fs.readFileSync(configFile, "utf8");
  } catch {
    return null;
  }
  if (!text.trim()) return null;
  const parsed = parseJsonc(text);
  const servers = (parsed?.mcpServers ?? {}) as Record<string, unknown>;
  const hubs = Object.keys(servers).filter((n) => isAgentHubServer(n, servers[n]));
  if (!parsed || hubs.length === 0) return null;
  const kept = Object.fromEntries(Object.entries(servers).filter(([n]) => !hubs.includes(n)));
  const id = createHash("sha256").update(path.resolve(realDir)).digest("hex").slice(0, 12);
  const alt = path.join(profileDir, "agy", id);
  fs.mkdirSync(path.join(alt, "config"), { recursive: true });
  // Only the filtered mcp_config.json must be right for the launch to use the mirror. An entry that cannot be linked
  // (a file another agy holds open, say) is skipped rather than sending the worker back to the unfiltered profile.
  const leave = () => undefined;
  linkAll(realDir, alt, (e) => e === "config", true, leave);
  linkAll(path.join(realDir, "config"), path.join(alt, "config"), (e) => e === "mcp_config.json", true, leave);
  const target = path.join(alt, "config", "mcp_config.json");
  const body = JSON.stringify({ ...parsed, mcpServers: kept }, null, 2) + "\n";
  let current: string | null = null;
  try {
    current = fs.readFileSync(target, "utf8");
  } catch {
    // First launch.
  }
  if (current !== body) {
    const tmp = `${target}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmp, body);
    fs.renameSync(tmp, target);
  }
  return alt;
}

/**
 * Made in the real home first, so the mirror links them instead of starting its own: where Codex keeps the person's
 * history, and the folders it makes on its first run whose contents the person would want in every session (skills and
 * plugins a worker installs). Per-install state Codex makes on its first run (`.sandbox`, `installation_id`, `cache`,
 * `tmp`, `thread-writer-locks`) is not made here: on a home that lacks it, it stays inside the mirror (docs/reference.md).
 */
const CODEX_HISTORY_DIRS = ["sessions", "archived_sessions", "skills", "plugins"];
const CODEX_HISTORY_FILES = ["history.jsonl", "session_index.jsonl"];

/**
 * Audit round 16, R16-6: a mirror's auth.json is a hard link to the person's sign-in, so it is there only while a Codex
 * worker runs on that mirror. Each worker holds a lease (a file named `<hub pid>-<n>` in the mirror's lease folder,
 * shared by every hub on the same state dir); when the last lease goes, so does the link. A lease of a hub that is gone
 * is stale, and the sweep at hub start removes it with the link it kept.
 */
const LEASES = ".agent-hub-leases";
/** The real home a mirror was made from, for the sweep at hub start (the mirror's name is only a hash of it). */
const HOME_FILE = ".agent-hub-home";
const held = new Map<string, { alt: string; realHome: string }>();
let leaseSeq = 0;
let exitHook = false;

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** The leases of live hubs on this mirror; stale ones are removed on the way. */
function liveLeases(alt: string): string[] {
  const dir = path.join(alt, LEASES);
  let names: string[];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return [];
  }
  return names.filter((n) => {
    const pid = Number(/^(\d+)-/.exec(n)?.[1]);
    if (pid === process.pid ? held.has(path.join(dir, n)) : pid > 0 && pidAlive(pid)) return true;
    fs.rmSync(path.join(dir, n), { force: true });
    return false;
  });
}

function takeLease(alt: string, realHome: string): string {
  const dir = path.join(alt, LEASES);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${process.pid}-${++leaseSeq}`);
  fs.writeFileSync(file, "");
  held.set(file, { alt, realHome });
  if (!exitHook) {
    exitHook = true;
    // A hub that exits takes its workers' links with it; one killed outright leaves them to the next hub's sweep.
    process.on("exit", () => {
      for (const lease of [...held.keys()]) releaseLease(lease);
    });
  }
  return file;
}

function releaseLease(lease: string): void {
  const info = held.get(lease);
  if (!info) return;
  held.delete(lease);
  try {
    fs.rmSync(lease, { force: true });
    if (liveLeases(info.alt).length === 0 && dropMirrorAuth(info.alt, info.realHome) && liveLeases(info.alt).length > 0) {
      // Another hub started a worker here in the meantime: give its link back.
      fs.linkSync(path.join(info.realHome, "auth.json"), path.join(info.alt, "auth.json"));
    }
  } catch {
    // Left for the sweep at the next hub start.
  }
}

/**
 * Remove a mirror's auth.json when the hub linked it there. One that is its own file and newer than the real one holds
 * a refreshed sign-in (the same guard as the launch), and one the hub did not link was written by Codex: both stay.
 */
function dropMirrorAuth(alt: string, realHome: string | undefined): boolean {
  const altAuth = path.join(alt, "auth.json");
  try {
    if (!fs.lstatSync(altAuth).isFile()) return false;
  } catch {
    return false;
  }
  const linked = (readJson(path.join(alt, MANIFEST)) as { linked?: unknown } | null)?.linked;
  if (!Array.isArray(linked) || !linked.includes("auth.json")) return false;
  if (realHome === undefined) {
    // No real home to compare with (a mirror from before .agent-hub-home): only a file that is still a hard link to
    // another one is the hub's link. One with a single name may be a sign-in Codex refreshed in the mirror alone.
    if (fs.statSync(altAuth).nlink < 2) return false;
  } else {
    const realAuth = path.join(realHome, "auth.json");
    if (fs.existsSync(realAuth) && !sameFile(realAuth, altAuth) && fs.statSync(altAuth).mtimeMs > fs.statSync(realAuth).mtimeMs) return false;
  }
  try {
    fs.unlinkSync(altAuth);
    return true;
  } catch {
    return false;
  }
}

/**
 * At hub start: every Codex mirror under `profileDir` that no live hub has a worker on loses its auth.json link (left
 * behind by a hub that was killed, or by one from before this change). Returns the mirrors it took a link from.
 */
export function sweepCodexMirrorAuth(profileDir = defaultProfileDir()): string[] {
  const root = path.join(profileDir, "codex");
  let ids: string[];
  try {
    ids = fs.readdirSync(root);
  } catch {
    return [];
  }
  const swept: string[] = [];
  for (const id of ids) {
    const alt = path.join(root, id);
    try {
      if (liveLeases(alt).length > 0) continue;
      let realHome: string | undefined;
      try {
        realHome = fs.readFileSync(path.join(alt, HOME_FILE), "utf8").trim() || undefined;
      } catch {
        // A mirror from before this change: dropMirrorAuth removes only a file that is still a hard link.
      }
      if (dropMirrorAuth(alt, realHome)) swept.push(alt);
    } catch {
      // Not a mirror folder.
    }
  }
  return swept;
}

/**
 * The CODEX_HOME for a hub-started Codex, or null when the real home's config.toml names no agent-hub (then Codex starts
 * exactly as before). Turning the entry off through CODEX_CONFIG is not enough: codex-acp gives that override only to the
 * threads it opens for the session, and also opens threads of its own (the one that writes the session title) on the
 * plain config.toml, so Codex starts every enabled server of the profile for those. The mirror's config.toml has no
 * agent-hub entry at all; every other entry links to the real home (folders as junctions, files as hard links, never
 * copies, so a refreshed sign-in reaches both). SQLite keeps its WAL beside the database, so the databases are not
 * linked: the launch sets CODEX_SQLITE_HOME to the real home instead.
 */
export interface CodexMirror {
  dir: string;
  /** The agent-hub entries left out. */
  dropped: string[];
  /** config.toml names its own `sqlite_home`, which Codex uses in the mirror as it does at home. */
  ownSqliteHome: boolean;
  /** Call when the worker started on this mirror has exited: the last one out removes the mirror's auth.json link. */
  release: () => void;
}

export function codexHomeMirror(realHome: string, profileDir = defaultProfileDir()): CodexMirror | null {
  let toml: string;
  try {
    toml = fs.readFileSync(path.join(realHome, "config.toml"), "utf8");
  } catch {
    return null;
  }
  const names = codexAgentHubNames(toml);
  if (names.length === 0) return null;
  // A keyring sign-in is filed under a hash of the CODEX_HOME path, which the mirror would not match.
  const store = /^\s*cli_auth_credentials_store\s*=\s*["']([^"']*)["']/m.exec(toml)?.[1];
  if (store === "keyring" || store === "auto") throw new Error(`cli_auth_credentials_store = "${store}" ties the sign-in to the CODEX_HOME path`);
  const id = createHash("sha256").update(path.resolve(realHome)).digest("hex").slice(0, 12);
  const alt = path.join(profileDir, "codex", id);
  fs.mkdirSync(alt, { recursive: true });
  fs.writeFileSync(path.join(alt, HOME_FILE), path.resolve(realHome));
  // Taken before linking, so a hub whose last worker exits at this moment sees it and leaves the link.
  const lease = takeLease(alt, realHome);
  try {
    return { ...buildCodexMirror(realHome, alt, toml, names), release: () => releaseLease(lease) };
  } catch (e) {
    releaseLease(lease);
    throw e;
  }
}

function buildCodexMirror(realHome: string, alt: string, toml: string, names: string[]): Omit<CodexMirror, "release"> {
  for (const dir of CODEX_HISTORY_DIRS) fs.mkdirSync(path.join(realHome, dir), { recursive: true });
  for (const file of CODEX_HISTORY_FILES) fs.closeSync(fs.openSync(path.join(realHome, file), "a", 0o600));
  // Codex rewrites auth.json in place (login/src/auth/storage.rs, `save`: truncate and write), so the hard link stays
  // shared. Should a mirror's auth.json ever be its own file and newer, it holds a refreshed sign-in: stop rather than
  // replace it with an older one whose refresh token may be spent.
  const realAuth = path.join(realHome, "auth.json");
  const altAuth = path.join(alt, "auth.json");
  if (fs.existsSync(realAuth) && fs.existsSync(altAuth) && !sameFile(realAuth, altAuth) && fs.statSync(altAuth).mtimeMs > fs.statSync(realAuth).mtimeMs) {
    throw new Error(`${altAuth} is newer than ${realAuth} and not the same file; left as it is`);
  }
  linkAll(
    realHome,
    alt,
    (e) => e === "config.toml" || /\.sqlite(-wal|-shm|-journal)?$/i.test(e) || /\.mirror-only-\d+$/.test(e),
    false,
    (entry, e) => {
      // Without the real sign-in the worker cannot run; anything else is left as it was (a file another Codex holds open).
      if (entry === "auth.json") throw e;
    },
  );
  const target = path.join(alt, "config.toml");
  const body = codexConfigWithout(toml, names);
  let current: string | null = null;
  try {
    current = fs.readFileSync(target, "utf8");
  } catch {
    // First launch.
  }
  if (current !== body) {
    const tmp = `${target}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmp, body);
    fs.renameSync(tmp, target);
  }
  return { dir: alt, dropped: names, ownSqliteHome: /^\s*sqlite_home\s*=/m.test(toml) };
}

export function isClaudeProvider(provider: string, cfg: ProviderConfig): boolean {
  return (
    !!cfg.env?.CLAUDE_CONFIG_DIR ||
    /^claude(-|$)/i.test(provider) ||
    [cfg.command, ...(cfg.args ?? [])].some((a) => /claude-agent-acp/i.test(a))
  );
}

function isCodexProvider(provider: string, cfg: ProviderConfig): boolean {
  return /^codex(-|$)/i.test(provider) || [cfg.command, ...(cfg.args ?? [])].some((a) => /codex-acp/i.test(a));
}

function isAgyProvider(provider: string, cfg: ProviderConfig): boolean {
  return /^(antigravity|agy)(-|$)/i.test(provider) || /(^|[\\/])agy(\.exe|\.cmd)?$/i.test(cfg.command);
}

/**
 * The provider config to launch a worker with: unchanged, except that Codex gets a CODEX_HOME and `agy acp` a
 * `--gemini-dir` without the profile's agent-hub. Claude is handled in the session's `_meta`.
 */
export function workerLaunchConfig(
  provider: string,
  cfg: ProviderConfig,
  log: (m: string) => void = () => undefined,
  mcpServers: readonly unknown[] = [],
  profileDir = defaultProfileDir(),
  onRelease: (release: () => void) => void = () => undefined,
): ProviderConfig {
  try {
    if (isCodexProvider(provider, cfg)) {
      const codexHome = cfg.env?.CODEX_HOME ?? process.env.CODEX_HOME ?? path.join(os.homedir(), ".codex");
      let alt: CodexMirror | null;
      try {
        alt = codexHomeMirror(codexHome, profileDir);
      } catch (e) {
        // Second best: the entry is off for the session's own threads, though not for the ones codex-acp opens itself.
        log(`could not start Codex on a copy of ${codexHome} without its agent-hub, so it is only turned off per session: ${e instanceof Error ? e.message : String(e)}`);
        const override = codexConfigOverride(codexHome, cfg.env?.CODEX_CONFIG ?? process.env.CODEX_CONFIG, mcpServers);
        return override ? { ...cfg, env: { ...(cfg.env ?? {}), CODEX_CONFIG: override } } : cfg;
      }
      if (!alt) return cfg;
      onRelease(alt.release);
      log(`Codex worker starts on ${alt.dir}: left out of ${codexHome}/config.toml as agent-hub: ${alt.dropped.join(", ")}`);
      // With no agent-hub left in the profile, codex-acp adds an orchestrator's own `agent-hub` server as it is.
      const env: Record<string, string> = { ...(cfg.env ?? {}), CODEX_HOME: alt.dir };
      if (!alt.ownSqliteHome && !cfg.env?.CODEX_SQLITE_HOME && !process.env.CODEX_SQLITE_HOME) env.CODEX_SQLITE_HOME = codexHome;
      return { ...cfg, env };
    }
    if (isAgyProvider(provider, cfg) && (cfg.args ?? [])[0] === "acp" && !(cfg.args ?? []).some((a) => /^--gemini[-_]dir/.test(a))) {
      const alt = agyGeminiDir(undefined, profileDir);
      return alt ? { ...cfg, args: [...(cfg.args ?? []), "--gemini-dir", alt] } : cfg;
    }
  } catch (e) {
    // Never stop a worker over this: it starts with the profile as it is, and the reason is in the hub's log.
    log(`could not leave the profile's agent-hub out for ${provider}: ${e instanceof Error ? e.message : String(e)}`);
  }
  return cfg;
}
