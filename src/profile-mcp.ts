import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { ProviderConfig } from "./types.js";
import { hubDir } from "./names.js";

/**
 * Design rule 2 (7 Dec 2026): no gatekeeping of tools for workers. A hub-started worker gets the MCP servers of the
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

/** `<stateDir>/profiles` for a caller that names no hub: OPENPROJECTS_STATE_DIR, else ~/.openprojects/runs (src/config.ts). */
export function defaultProfileDir(): string {
  return path.join(process.env.AGENT_HUB_STATE_DIR ?? path.join(hubDir(), "runs"), "profiles");
}

/** The package is `openprojects`; an older config may still name it `mcp-agent-hub`, and must not start a second hub. */
const isHubPackage = (n: unknown): boolean => n === "openprojects" || n === "mcp-agent-hub";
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
 * - its name: `openprojects` or the older `agent-hub`, `agent_hub-x`, or any name that reads `agenthub` without its
 *   separators (`my-agent-hub`, `Agent Hub`): an existing `agent-hub` entry is the same hub, never a second one;
 * - an `OPENPROJECTS_*` or `AGENT_HUB_*` variable in its env (the installer writes one into the hub's entry, and no other server reads them);
 * - `NODE_OPTIONS` in its env preloading a hub script (`--import`, `--require`, `--loader`);
 * - the command itself: the package's bin shim (`openprojects` only), a script of a checkout of the package, or a
 *   wrapper script (.cmd, .bat, .ps1, .sh) whose lines, sharing one cwd, launch the hub;
 * - the script node, tsx, bun or deno runs (its first argument that is not an option or its value, what -e/-pe import
 *   and what --import loads), resolved the way node does: relative to the entry's cwd, a Git Bash path, a folder through
 *   its package.json `main` or index.js, a missing extension as .js, .mjs or .cjs when that file is there. It is the hub
 *   when the nearest package.json above it, through junctions, is `openprojects` and it sits under that package's
 *   dist/ or src/, or when node runs that package's folder; a path no package.json on this machine holds counts by
 *   its folder name;
 * - the package npx, bunx, `pnpm dlx`, `npm exec`, `yarn dlx` or `deno run npm:` runs: `openprojects` by name, scope,
 *   version, alias target, git ref, git or tarball URL, or a local checkout;
 * - the text of the `package.json` script `npm start` / `npm run <x>` (and pnpm, yarn, bun) runs, by `--prefix` or the cwd;
 * - a command line handed to `cmd /c`, `sh -c`, `pwsh` (`-Command`, `-File`, `-EncodedCommand`), `env`, or a launcher's
 *   remaining words, read the same way.
 * What it cannot see is in docs/reference.md (a binary wrapper, a command found on PATH, a path built at run time).
 */
export function isAgentHubServer(name: string, spec: unknown): boolean {
  if (HUB_NAME.test(name) || hubWords(name)) return true;
  const s = (spec ?? {}) as ServerSpec;
  if (envNames(s.env).some((k) => /^(?:OPENPROJECTS|AGENT_HUB)_/i.test(k))) return true;
  const cwd = typeof s.cwd === "string" && s.cwd ? s.cwd : undefined;
  // NODE_OPTIONS loads its --import/--require into every node the server starts, and NODE_REPL_EXTERNAL_MODULE is what
  // a bare `node` runs instead of its REPL: the env values read. Every spelling, as Windows has one variable for them.
  if (envValues(s.env, "NODE_OPTIONS").some((v) => nodeOptionsLoadHub(v, cwd))) return true;
  if (envValues(s.env, "NODE_REPL_EXTERNAL_MODULE").some((v) => preloadsHub(v, cwd))) return true;
  if (typeof s.command !== "string" || !s.command) return false;
  const args = (Array.isArray(s.args) ? s.args : []).filter((x): x is string => typeof x === "string");
  // Claude Code expands `${NAME}` and `${NAME:-default}` in an entry's command and args.
  return launchesHub([s.command, ...args].map(expandDefaults), cwd, 1);
}

/** `${NAME:-default}` as the CLI that reads the profile expands it: the variable when set here, else the default. */
function expandDefaults(word: string): string {
  return word.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)(?::?-([^}]*))?\}/g, (m, name: string, def: string | undefined) => process.env[name] ?? def ?? m);
}

/** `agenthub`, `my-agent-hub`, `Agent Hub`: "agent" then "hub" as whole words, or the word "agenthub". Not `agent-hubspot`. */
function hubWords(name: string): boolean {
  const w = name.toLowerCase().split(/[\s_.-]+/);
  return w.includes("agenthub") || w.includes("openprojects") || w.some((x, i) => x === "agent" && w[i + 1] === "hub");
}

function envNames(env: unknown): string[] {
  if (Array.isArray(env)) return env.map((e) => (e && typeof e === "object" ? (e as { name?: unknown }).name : undefined)).filter((n): n is string => typeof n === "string");
  return env && typeof env === "object" ? Object.keys(env) : [];
}

/**
 * An env variable's values by name; on Windows, where `node_options` and `NODE_OPTIONS` are one variable, every
 * spelling (which one a CLI passes last is its own business, so each is read).
 */
function envValues(env: unknown, name: string): string[] {
  const same = (k: unknown) => typeof k === "string" && (process.platform === "win32" ? k.toLowerCase() === name.toLowerCase() : k === name);
  const pairs: [unknown, unknown][] = Array.isArray(env)
    ? env.filter((e) => e && typeof e === "object").map((e) => [(e as { name?: unknown }).name, (e as { value?: unknown }).value])
    : env && typeof env === "object"
      ? Object.entries(env as Record<string, unknown>)
      : [];
  return pairs.filter(([k, v]) => same(k) && typeof v === "string").map(([, v]) => v as string);
}

/** Whether a NODE_OPTIONS value preloads a hub script (`--import=file:///<checkout>/dist/index.js`, `-r <hub>`). */
function nodeOptionsLoadHub(value: string | undefined, cwd: string | undefined): boolean {
  if (!value) return false;
  const words = tokens(value);
  for (let i = 0; i < words.length; i++) {
    const m = /^(--import|--require|-r|--loader|--experimental-loader)(?:=(.*))?$/.exec(words[i]);
    if (!m) continue;
    const target = m[2] ?? words[++i];
    if (target && preloadsHub(target, cwd)) return true;
  }
  return false;
}

/**
 * What `--import`, `--require` or `--loader` loads is the hub: a hub script, the package by its bare name (node finds it
 * in node_modules and runs its `main`), or a `data:` URL whose code imports either.
 */
function preloadsHub(target: string, cwd: string | undefined): boolean {
  if (isHubScript(target, cwd, false)) return true;
  if (/^(@[^/]+\/)?(?:openprojects|mcp-agent-hub)(\/.*)?$/i.test(target)) return true;
  const data = /^data:[^,]*?(;base64)?,(.*)$/is.exec(target);
  if (data) {
    let code = data[2];
    try {
      code = data[1] ? Buffer.from(code, "base64").toString("utf8") : decodeURIComponent(code);
    } catch {
      // Not URI-encoded: read as it is.
    }
    return loadedBy(code).some((w) => isHubScript(w, cwd, false) || isHubSpec(w, cwd));
  }
  return false;
}

/** A `NAME=value` word of `env`, `cross-env` or sh's prefix that sets NODE_OPTIONS to preload the hub. */
function assignmentLoadsHub(word: string, cwd: string | undefined): boolean {
  const eq = word.indexOf("=");
  const name = word.slice(0, eq);
  const isOpts = process.platform === "win32" ? name.toLowerCase() === "node_options" : name === "NODE_OPTIONS";
  return isOpts && nodeOptionsLoadHub(word.slice(eq + 1), cwd);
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

/**
 * The commands of one line of a script or a `-c` string: split at `&&`, `||`, `;`, `|`, a newline, and `&` (cmd runs
 * `cd /d X&node …` as two commands without spaces; sh runs `a & b` and `a&b` both), outside quotes. A redirection
 * (`2>&1`, `&>`) is not a split, and a leading `&` (pwsh's call operator) is dropped.
 */
function commands(line: string): string[] {
  const out: string[] = [];
  let cur = "";
  let quote: string | null = null;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    // A newline ends a command even inside an unclosed quote, so a stray quote cannot hide the lines after it.
    if (c === "\n" || c === "\r") {
      quote = null;
      out.push(cur);
      cur = "";
      continue;
    }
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
    } else if (c === "&" && !cur.trim()) {
      // pwsh's call operator (`& node x`, `&"node" x`, `& { … }`).
    } else if (c === ";" || c === "|" || (c === "&" && !/[<>]/.test(line[i - 1] ?? "") && line[i + 1] !== ">")) {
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

/** Runtimes and dev runners whose first argument that is not an option is the script they run. */
const NODE_LIKE = new Set([
  "node", "nodejs", "tsx", "ts-node", "ts-node-esm", "deno", "nodemon", "ts-node-dev", "tsnd", "node-dev", "babel-node",
  "vite-node", "jiti", "esno", "esmo", "swc-node",
]);
/** Python and other package runners: their first word that is not an option is the program they run. */
const PY_RUNNERS = new Set(["uvx", "uv", "pipx"]);
/** uv's and pipx's options that take a value: skipped, so `uvx --from git+https://…/agent-hub-tools agent-tools` runs `agent-tools`. */
const PY_VALUE_OPTIONS = /^(--(from|with|with-editable|with-requirements|python|index|index-url|extra-index-url|default-index|find-links|constraint|constraints|override|overrides|build-constraint|build-constraints|cache-dir|directory|project|config-file|index-strategy|keyring-provider|resolution|prerelease|exclude-newer|python-preference|refresh-package|reinstall-package|upgrade-package|env-file|color|allow-insecure-host|link-mode|config-setting|spec|pip-args|python-platform|torch-backend|no-build-package|no-binary-package)|-(p|f|P|C))$/;
/** Package managers: a word that names one, given as another program's option value, is that program's data. */
const PACKAGE_MANAGERS = new Set(["npm", "pnpm", "yarn", "bun"]);
/** Search and lint tools: their `--` ends their options, so the word after it is a pattern or a file. */
const SEARCHERS = /(^|[-_])(grep|rg|ripgrep|ag|ack|fd|find|search|lint|eslint)([-_]|$)/i;
const SHELL_SH = new Set(["sh", "bash", "zsh", "dash", "ksh", "fish"]);
/** Programs whose arguments this reader follows: what comes after a launcher's `--` counts only when it starts with one. */
const LAUNCHERS = new Set([...NODE_LIKE, ...SHELL_SH, "bun", "cmd", "pwsh", "powershell", "env", "cross-env", "cross-env-shell", "npx", "bunx", "pnpx", "npm", "pnpm", "yarn", "pm2-runtime"]);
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
  // node --run <script> (Node 22+).
  "--run",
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
  // A whole command line given as one string (`cmd /c "npx -y openprojects"` as the command, or one quoted argument).
  // A path with spaces is not one: a program that exists (Windows adds .exe and the like), or an absolute path whose
  // arguments come separately (`C:\Program Files\nodejs\node`).
  const spacedPath = ["", ".exe", ".cmd", ".bat", ".com"].some((e) => fs.existsSync(cmd + e)) || (rest.length > 0 && path.isAbsolute(cmd.trim()));
  if (/\s/.test(cmd.trim()) && !spacedPath) {
    const split = tokens(cmd);
    if (split.length > 1 || split[0] !== cmd) return launchesHub([...split, ...rest], cwd, depth);
  }
  cmd = cmd.trim();
  const prog = program(cmd);

  // The package's bin shim, by path or on PATH. Only its own name: an `agent-hub` command is some other product.
  if (isHubPackage(prog)) return true;
  if (prog === "cmd") {
    const i = rest.findIndex((a) => /^\/[ck]$/i.test(a));
    return i >= 0 && commandLine(rest.slice(i + 1), cwd, depth, { caret: true });
  }
  if (SHELL_SH.has(prog)) {
    for (let i = 0; i < rest.length; i++) {
      const a = rest[i];
      if (/^-[a-z]*c[a-z]*$/i.test(a)) return rest[i + 1] !== undefined && commandLine([rest[i + 1]], cwd, depth, { sh: true });
      // `-o errexit`, `+O extglob`, `--rcfile x`: options with a value of their own, not the script.
      if (/^[-+][oO]$|^--(rcfile|init-file)$/.test(a)) i++;
      else if (!/^[-+]/.test(a)) return wrapperLaunchesHub(a, cwd, depth);
    }
    return false;
  }
  if (prog === "pwsh" || prog === "powershell") {
    let here = cwd;
    for (let i = 0; i < rest.length; i++) {
      // `-File:C:\x.ps1`: pwsh also takes a parameter's value after a colon.
      const colon = /^([-/][A-Za-z]+):(.*)$/.exec(rest[i]);
      const a = colon ? colon[1] : rest[i];
      const inline = colon ? colon[2] : undefined;
      const next = () => (inline !== undefined ? inline : rest[++i]);
      const kind = pwshParam(a);
      // A parameter pwsh does not have (`--root`, `-allowed-dir`): pwsh refuses to start, so this is no pwsh command
      // line but another program's data (`mcp-shell-server --shell pwsh --root <checkout>`, R18-5).
      if (kind === "unknown") return false;
      if (kind === "command") return commandLine(inline !== undefined ? [inline, ...rest.slice(i + 1)] : rest.slice(i + 1), here, depth, { pwsh: true });
      if (kind === "file") {
        const f = next();
        return f !== undefined && wrapperLaunchesHub(f, here, depth);
      }
      // -EncodedCommand: base64 of the command line in UTF-16LE.
      if (kind === "encoded") {
        const b64 = next();
        return b64 !== undefined && commandLine([Buffer.from(b64, "base64").toString("utf16le")], here, depth, { pwsh: true });
      }
      if (kind === "workdir") {
        const to = next();
        if (to) here = path.isAbsolute(to) ? to : here ? path.resolve(here, to) : undefined;
      } else if (kind === "value") next();
      else if (kind === "none" && !/^[-/]/.test(a)) return /\.ps1$/i.test(a) ? wrapperLaunchesHub(a, here, depth) : commandLine(rest.slice(i), here, depth, { pwsh: true });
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
      } else if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(a)) {
        // `env NODE_OPTIONS=--import=<hub> node x`: the assignment is the env of the command after it.
        if (assignmentLoadsHub(a, here)) return true;
      } else if (!a.startsWith("-")) {
        return launchesHub(rest.slice(i), here, depth);
      }
    }
    return false;
  }
  if (prog === "wsl") return wslLaunchesHub(rest, cwd, depth);
  if (prog === "npx" || prog === "bunx" || prog === "pnpx") return runsHubPackage(rest, cwd, depth);
  if (prog === "npm" || prog === "pnpm" || prog === "yarn") return packageManagerLaunchesHub(prog, rest, cwd, depth);
  // `bun <file>`, `bun run <file>`, `bun run <script>`, `bun x <package>`.
  if (prog === "bun") return runtimeLaunchesHub(rest, cwd, depth) || packageManagerLaunchesHub(prog, rest, cwd, depth);
  // `deno task <name>`: a task of deno.json, or a script of package.json.
  if (prog === "deno" && rest.find((a) => !a.startsWith("-")) === "task") {
    const name = rest.filter((a) => !a.startsWith("-"))[1];
    return name !== undefined && cwd !== undefined && packageScriptLaunchesHub(cwd, name, depth, "deno");
  }
  if (prog === "nodemon") return nodemonLaunchesHub(rest, cwd, depth);
  if (NODE_LIKE.has(prog)) return runtimeLaunchesHub(rest, cwd, depth);
  // pm2-runtime and pm2 take a subcommand before the script.
  if (prog === "pm2-runtime" || prog === "pm2") return runtimeLaunchesHub(rest[0] === "start" ? rest.slice(1) : rest, cwd, depth);
  // The command is itself a script of the hub, or a wrapper around one. Only a command that reads as a path is a
  // file: a bare program name (`uvx`, `python`) is found on PATH, never in the cwd (round 16 review, finding 1).
  if ((looksLikePath(cmd) || /^file:/i.test(cmd)) && isHubScript(cmd, cwd)) return true;
  if (WRAPPER.test(cmd)) return wrapperLaunchesHub(cmd, cwd, depth);
  // An extensionless path runs its `.cmd`, `.bat` or `.ps1` sibling when no such file is there (Windows' PATHEXT).
  if (looksLikePath(cmd) && !path.extname(cmd) && !isFileAt(cmd, cwd)) {
    const sibling = [".cmd", ".bat", ".ps1"].map((e) => cmd + e).find((f) => isFileAt(f, cwd));
    if (sibling) return wrapperLaunchesHub(sibling, cwd, depth);
  }
  // A container or remote runner runs its command inside the image or on the other machine, where neither this
  // machine's paths nor the entry's cwd apply: none of its words are read, `--` included (R18-5).
  if (CONTAINERS.has(prog)) return false;
  // A Python or other package runner (`uvx tool …`, `pipx run tool …`) runs its first word as the program: what follows
  // is that program's arguments, read below as such.
  if (PY_RUNNERS.has(prog)) {
    const sub = prog === "uv" || prog === "pipx" ? rest.findIndex((a) => !a.startsWith("-")) : -1;
    const from = sub >= 0 && /^(run|tool)$/.test(rest[sub]) ? (rest[sub + 1] === "run" ? sub + 2 : sub + 1) : 0;
    // The first word that is neither an option nor an option's value (`--from <spec>`, `--with <pkg>`, `-p <python>`).
    let at = -1;
    for (let i = from; i < rest.length; i++) {
      if (rest[i] === "--") continue;
      if (rest[i].startsWith("-")) {
        if (!rest[i].includes("=") && PY_VALUE_OPTIONS.test(rest[i])) i++;
        continue;
      }
      at = i;
      break;
    }
    if (at >= 0 && !LAUNCHERS.has(program(rest[at]))) return launchesHub(rest.slice(at), cwd, depth);
  }
  // A launcher that runs the command after `--` (mcp-proxy, dotenv and the like): the hub's bin by its exact name, or a
  // file that is a checkout's dist/ entry. A folder after `--` is data (a proxy cannot run a folder), and so are other
  // words (`grep -- agent-hub`, a linter given `-- <hub>/src/index.ts`). A search or lint tool's `--` ends its options,
  // so what follows is its pattern or file, never a program (`mcp-ripgrep -- openprojects`).
  const dash = rest.indexOf("--");
  if (dash >= 0 && rest[dash + 1] !== undefined && !SEARCHERS.test(prog) && !LAUNCHERS.has(program(rest[dash + 1])) && isHubBinOrEntry(rest[dash + 1], cwd)) return true;
  // A launcher that runs its remaining words, with or without `--` (`dotenv node <hub>`, `uvx mcp-proxy node <hub>`,
  // `supergateway --stdio "node <hub>"`): from a word that is a runtime, a package runner, a shell or env, the rest is
  // read as that program's command line. Only the first such word is the launch: what follows it is that program's
  // arguments, so `--allow node npm start` is node running `npm`, not npm running a start script. A server whose words
  // name no such program keeps its data as data.
  for (let i = 0; i < rest.length; i++) {
    const w = rest[i];
    // `--stdio=node <hub>`: an option that takes a command, given with `=`.
    const eqCmd = /^(--?[A-Za-z-]+)=(.*\s.*)$/s.exec(w);
    if (eqCmd && COMMAND_OPTIONS.test(eqCmd[1])) {
      const line = tokens(eqCmd[2]);
      if (line.length > 1 && LAUNCHERS.has(program(line[0])) && commandLine([eqCmd[2]], cwd, depth)) return true;
      continue;
    }
    if (w.startsWith("-")) continue;
    // A package manager's name given as the value of this program's own option is its data (`github-mcp --allow pnpm
    // --repo openprojects`: `--allow` and `--repo` are github-mcp's options, so pnpm runs nothing here). A runtime word
    // in that place is still a launch (`mcp-proxy --pass-environment node <hub>`), as before.
    const prev = rest[i - 1];
    if (PACKAGE_MANAGERS.has(program(w)) && prev !== undefined && /^--?[A-Za-z]/.test(prev) && !prev.includes("=") && !COMMAND_OPTIONS.test(prev)) continue;
    // A bare program name, or a path to one that exists (`--repository C:\repos\node` is a folder, not node).
    if (LAUNCHERS.has(program(w)) && (!/[\\/]/.test(w) || isFileAt(w, cwd))) return launchesHub(rest.slice(i), cwd, depth);
    if (/\s/.test(w.trim())) {
      const line = tokens(w);
      // A command line in one argument: positional (`launcher "node <hub>"`) or the value of an option that takes a
      // command (`--stdio "node <hub>"`). The value of any other option is text (`--desc "node dist/index.js"`).
      const valueOfOther = prev !== undefined && prev.startsWith("-") && !prev.includes("=") && !COMMAND_OPTIONS.test(prev);
      if (!valueOfOther && line.length > 1 && LAUNCHERS.has(program(line[0]))) return commandLine([w], cwd, depth);
    }
  }
  return false;
}

/** Programs that run their command inside a container or another machine. */
const CONTAINERS = new Set(["docker", "podman", "nerdctl", "finch", "kubectl", "ssh"]);
/** Options of launchers and gateways whose value is a command line (`supergateway --stdio "node …"`). */
const COMMAND_OPTIONS = /^--?(stdio|cmd|command|exec|run|server|spawn|c)$/i;

/**
 * The hub's bin (`openprojects`, `.cmd`, `.ps1`, `.exe`, by name or path, or an extensionless shim file) or a file
 * that is a checkout's dist/ entry (with node's extensions). Never a folder: what follows a launcher's `--` is run as a
 * program, and a folder is not one.
 */
function isHubBinOrEntry(arg: string, cwd: string | undefined): boolean {
  // The bin by name, a shim with its extension, or an extensionless shim file (a folder of that name is data).
  if (/^(?:openprojects|mcp-agent-hub)\.(cmd|ps1|exe)$/i.test(path.basename(arg.replace(/\\/g, "/")))) return true;
  if (/^(?:openprojects|mcp-agent-hub)$/i.test(arg)) return true;
  if (/(^|[\\/])(?:openprojects|mcp-agent-hub)$/i.test(arg)) {
    try {
      if (fs.statSync(resolvePath(arg, cwd) ?? arg).isFile()) return true;
    } catch {
      // Not on this machine: a path, not the bin.
    }
  }
  // Anything else must be a path: a bare program after `--` (`dotenv -- uvx …`) is found on PATH, not in the cwd.
  if (!looksLikePath(arg) && !/^file:/i.test(arg)) return false;
  const named = /(^|\/)((mcp-)?agent-hub(-[^/]*)?|openprojects(ai)?)\/dist\/(index|hub)(\.(c|m)?js)?$/i.test(msysPath(arg).replace(/\\/g, "/"));
  const file = resolvePath(arg, cwd);
  if (!file) return named;
  try {
    if (fs.statSync(file).isDirectory()) return false;
  } catch {
    // Not on this machine: read by its name, or by node's extensions when the folder is here.
  }
  if (!ownedByPackage(file)) return named;
  return [file, ...nodeCandidates(file)].some((c) => inHubPackage(c, /^dist\//));
}

/**
 * Whether a package.json on this machine holds the path, as given or through a junction or symlink (a junction to a
 * checkout's `dist` in a folder with no package.json above it is still that checkout's file).
 */
function ownedByPackage(file: string): boolean {
  const folder = (p: string) => (fs.existsSync(p) && fs.statSync(p).isDirectory() ? p : path.dirname(p));
  if (packageRootOf(folder(file)) !== null) return true;
  let real: string;
  try {
    real = fs.realpathSync(fs.existsSync(file) ? file : path.dirname(file));
  } catch {
    return false;
  }
  return real !== file && packageRootOf(folder(real)) !== null;
}

/**
 * What a pwsh or powershell argument is. Both take `-` or `/`, the documented aliases (`pwsh -?`: `-c`, `-f`, `-ex`/`-ep`,
 * `-w`, `-o`/`-of`, `-inp`/`-if`, `-wd`, `-settings`), and any prefix of a parameter's name that names only it
 * (`-exec bypass`, `-Comm`, `-Fi`).
 */
function pwshParam(arg: string): "command" | "file" | "workdir" | "encoded" | "value" | "flag" | "none" | "unknown" {
  if (/^--[A-Za-z]/.test(arg)) return "unknown";
  const m = /^[-/]([A-Za-z]+)$/.exec(arg);
  if (!m) return /^-[A-Za-z]/.test(arg) ? "unknown" : "none";
  const n = m[1].toLowerCase();
  const alias: Record<string, "command" | "file" | "workdir" | "encoded" | "value"> = {
    c: "command", command: "command", e: "encoded", ec: "encoded", f: "file", file: "file", wd: "workdir", ex: "value", ep: "value", w: "value",
    o: "value", of: "value", inp: "value", if: "value", settings: "value",
  };
  if (alias[n]) return alias[n];
  const named: [string, "command" | "file" | "workdir" | "encoded" | "value" | "flag"][] = [
    ["command", "command"], ["file", "file"], ["workingdirectory", "workdir"], ["executionpolicy", "value"],
    ["windowstyle", "value"], ["outputformat", "value"], ["inputformat", "value"], ["settingsfile", "value"],
    ["configurationfile", "value"], ["configurationname", "value"], ["custompipename", "value"], ["version", "value"],
    ["encodedcommand", "encoded"], ["encodedarguments", "value"], ["noprofile", "flag"], ["nologo", "flag"],
    ["noninteractive", "flag"], ["noexit", "flag"], ["noprofileloadtime", "flag"], ["mta", "flag"], ["sta", "flag"],
    ["login", "flag"], ["interactive", "flag"], ["help", "flag"], ["psconsolefile", "value"],
  ];
  const hits = named.filter(([name]) => name.startsWith(n));
  // An ambiguous prefix (`-co`, `-no`) is refused by pwsh itself; treat it as a flag. A `/word` that names no parameter
  // is a path (`/tmp/x.ps1` on Linux), read as before; a `-word` that names none stops pwsh.
  return hits.length === 1 ? hits[0][1] : hits.length > 1 ? "flag" : arg.startsWith("-") ? "unknown" : "flag";
}

/** Where a run of command lines stands: a wrapper's `cd` on one line moves the lines after it. */
interface LineState {
  cwd: string | undefined;
  /** The cwds to go back to as sh subshells `( ... )` close. */
  outer?: (string | undefined)[];
}

/**
 * A command line given as words or one string, read command by command; `cd`, `pushd` and `Set-Location` move the cwd
 * of the commands after it (and, with `at`, of the lines after it). `caret`: cmd's `^` escapes are undone first
 * (`n^ode` is `node`). `sh`: a `( ... )` is a subshell, so a `cd` inside it ends at its `)` (cmd's blocks keep theirs).
 */
function commandLine(parts: string[], cwd: string | undefined, depth: number, opts: { caret?: boolean; sh?: boolean; pwsh?: boolean; at?: LineState } = {}): boolean {
  if (parts.length === 0) return false;
  let line = parts.length === 1 ? parts[0] : parts.map((p) => (/\s/.test(p) ? `"${p}"` : p)).join(" ");
  if (opts.caret) line = uncaret(line);
  if (opts.pwsh) line = joinPaths(line);
  if (opts.sh) line = shWords(line);
  const at = opts.at ?? { cwd };
  for (const c of commands(line)) {
    const opens = opts.sh && /^\s*\(/.test(c);
    const closes = opts.sh && /\)\s*$/.test(c);
    if (opens) (at.outer ??= []).push(at.cwd);
    const hit = readCommand(c, at, depth);
    if (closes && at.outer?.length) at.cwd = at.outer.pop();
    if (hit) return true;
  }
  return false;
}

/** One command of a command line: a launch of the hub, or a `cd` that moves `at`. */
function readCommand(c: string, at: LineState, depth: number): boolean {
  {
    // NODE_OPTIONS set on the command line loads its --import/--require into the node after it: cmd's
    // `set NODE_OPTIONS=…`, pwsh's `$env:NODE_OPTIONS = '…'`.
    const setOpts = /^\s*(?:set\s+"?|\$env:)node_options\s*=\s*(.*?)"?\s*$/i.exec(c);
    if (setOpts) return nodeOptionsLoadHub(setOpts[1].replace(/^['"]|['"]$/g, ""), at.cwd);
    let argv = tokens(c);
    // cmd's parenthesised block around a command: `if exist x (node <hub>)`; pwsh's script block `& { … }`.
    argv = argv.map((w) => (w.includes("(") ? w : w.replace(/\)+$/, ""))).filter((w) => w !== "(" && w !== "" && w !== "{" && w !== "}");
    while (argv.length && /^(@|&|call|exec|\.)$/i.test(argv[0])) argv = argv.slice(1);
    // sh's `NAME=value cmd`: the assignments are the command's env, and NODE_OPTIONS among them is read.
    while (argv.length > 1 && /^[A-Za-z_][A-Za-z0-9_]*=/.test(argv[0])) {
      if (assignmentLoadsHub(argv[0], at.cwd)) return true;
      argv = argv.slice(1);
    }
    if (argv.length && argv[0].startsWith("@")) argv[0] = argv[0].slice(1);
    argv = withoutCondition(argv);
    if (argv.length && argv[0].startsWith("(")) argv[0] = argv[0].replace(/^\(+/, "");
    // cmd's `start [/b] [/min] [/d dir] command`: its options go, and `/d` moves the cwd.
    if (argv.length && /^start$/i.test(argv[0])) {
      argv = argv.slice(1);
      while (argv.length && /^\/[a-z]+$/i.test(argv[0])) {
        if (/^\/d$/i.test(argv[0]) && argv[1]) {
          at.cwd = moved(at.cwd, argv[1]);
          argv = argv.slice(2);
        } else argv = argv.slice(1);
      }
    }
    if (argv.length === 0) return false;
    if (/^(cd|chdir|pushd|set-location|sl|push-location)$/i.test(argv[0])) {
      const to = argv.slice(1).find((a) => !/^(\/d|-path|-literalpath)$/i.test(a));
      if (to) at.cwd = moved(at.cwd, to);
      return false;
    }
    return launchesHub(argv, at.cwd, depth);
  }
}

/** The folder `cd <to>` lands in from `from` (a Git Bash `/c/...` path is `C:\...`). */
function moved(from: string | undefined, to: string): string | undefined {
  const t = msysPath(to);
  return path.isAbsolute(t) ? t : from ? path.resolve(from, t) : undefined;
}

const PS_ARG = `("[^"]*"|'[^']*'|[^\\s()'"]+)`;
const JOIN_PATH = new RegExp(`\\$?\\(\\s*Join-Path\\s+(?:-Path\\s+)?${PS_ARG}\\s+(?:-ChildPath\\s+)?${PS_ARG}((?:\\s+${PS_ARG})*)\\s*\\)`, "gi");

/** pwsh's `(Join-Path A B)` and `$(Join-Path -Path A -ChildPath B)`, the common way a .ps1 names its script: the joined path. */
function joinPaths(line: string): string {
  const unq = (s: string) => s.replace(/^(["'])(.*)\1$/, "$2");
  return line.replace(JOIN_PATH, (_m, a: string, b: string, more: string) => {
    const extra = (more.match(new RegExp(PS_ARG, "g")) ?? []).map(unq);
    return `"${path.join(unq(a), unq(b), ...extra)}"`;
  });
}

/** What sh expands before running a word that matters here: `~` and `$HOME` to the home folder, `\ ` to a space. */
function shWords(line: string): string {
  const home = os.homedir().replace(/\\/g, "/");
  return line
    .replace(/(^|[\s=])~(?=\/|\s|$)/g, (_m, p: string) => p + home)
    .replace(/\$\{HOME\}|\$HOME\b/g, home)
    .replace(/(?:[^\s"'\\]|\\.)+/g, (w) => (w.includes("\\ ") ? `"${w.replace(/\\(.)/g, "$1")}"` : w));
}

/** cmd's caret escapes outside double quotes: `^x` is `x`. */
function uncaret(line: string): string {
  let out = "";
  let quoted = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (c === '"') quoted = !quoted;
    if (c === "^" && !quoted && i + 1 < line.length) {
      out += line[++i];
      continue;
    }
    out += c;
  }
  return out;
}

/**
 * On Windows, a Git Bash or Cygwin path (`/c/tools/hub2`, `/cygdrive/c/...`) is the drive path it names
 * (`C:\tools\hub2`); elsewhere, and for any other path, the path as it is.
 */
function msysPath(p: string): string {
  if (process.platform !== "win32") return p;
  const m = /^\/(?:cygdrive\/)?([a-zA-Z])(\/.*)?$/.exec(p.replace(/\\/g, "/"));
  return m ? `${m[1].toUpperCase()}:${(m[2] ?? "/").replace(/\//g, "\\")}` : p;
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
    // One cwd for the whole script, so `cd /d C:\tools\hub2` on one line moves `node dist\index.js` on the next.
    const at: LineState = { cwd: dir };
    const caret = /\.(cmd|bat)$/i.test(file);
    const sh = /\.sh$/i.test(file);
    const pwsh = /\.ps1$/i.test(file);
    return text.split(/\r?\n/).some((line) => !/^\s*(#|rem\b|::)/i.test(line) && commandLine([line], at.cwd, depth - 1, { caret, sh, pwsh, at }));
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
      let flag = eq > 0 ? a.slice(0, eq) : a;
      // Combined short options that end in one taking code: `-pe`, `-ep` read as `-e`.
      if (/^-[pe]{2,}$/.test(flag)) flag = "-e";
      const value = eq > 0 ? a.slice(eq + 1) : args[i + 1];
      if (eq < 0 && RUNTIME_VALUE_FLAGS.has(flag)) i++;
      if (value === undefined) continue;
      if (/^(-e|--eval|-p|--print)$/.test(flag)) {
        // Code: what it imports or requires (`import('file:///…/dist/index.js')`, `require("…")`), not every path it
        // names (`fs.statSync('<checkout>/dist/index.js')` only looks). The script, if any, is not run.
        if (loadedBy(value).some((w) => isHubScript(w, cwd, false) || isHubSpec(w, cwd))) return true;
      } else if (/^(-r|--require|--import|--loader|--experimental-loader)$/.test(flag) && preloadsHub(value, cwd)) return true;
      // `node --run dev`: a script of the package.json in the cwd or above it, as `npm run dev` reads it.
      else if (flag === "--run") return cwd !== undefined && packageScriptLaunchesHub(cwd, value, depth, "node");
      continue;
    }
    // bun and deno name a subcommand first; tsx can watch.
    if (/^(run|watch|x)$/.test(a) && i === args.findIndex((x) => !x.startsWith("-"))) continue;
    // deno's and bun's package specifiers: `deno run npm:openprojects`.
    if (/^(npm|jsr):/i.test(a)) return isHubSpec(a, cwd);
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

/** nodemon's options that take a value (`nodemon --help options`); its other options go to node. */
const NODEMON_VALUE = /^(--watch|-w|--ext|-e|--ignore|-i|--delay|-d|--signal|-s|--config|--exec|-x|--cwd)$/;

/**
 * `nodemon [options] [script] [args]`: its own options and their values are skipped (`--watch <dir>` is not the script);
 * `--exec <cmd>` runs the script with that command instead of node (`--exec tsx src/index.ts`); `--cwd <dir>` moves.
 */
function nodemonLaunchesHub(args: string[], cwd: string | undefined, depth: number): boolean {
  let exec: string | undefined;
  let here = cwd;
  const pass: string[] = [];
  let positional: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--") {
      positional = args.slice(i + 1);
      break;
    }
    if (!a.startsWith("-")) {
      positional = args.slice(i);
      break;
    }
    const eq = a.indexOf("=");
    const flag = eq > 0 ? a.slice(0, eq) : a;
    if (!NODEMON_VALUE.test(flag)) {
      pass.push(a);
      continue;
    }
    const value = eq > 0 ? a.slice(eq + 1) : args[++i];
    if (value === undefined) break;
    if (flag === "--exec" || flag === "-x") exec = value;
    else if (flag === "--cwd") here = moved(here, value);
  }
  if (exec) return launchesHub([...tokens(exec), ...positional], here, depth);
  return runtimeLaunchesHub([...pass, ...positional], here, depth);
}

/** What a piece of JavaScript loads: the specifiers of its `import(...)`, `require(...)`, `import ... from` and `import "..."`. */
function loadedBy(code: string): string[] {
  const out: string[] = [];
  const re = /\b(?:import|require)\s*\(\s*(['"`])([^'"`]+)\1|\bfrom\s*(['"`])([^'"`]+)\3|\bimport\s*(['"`])([^'"`]+)\5/g;
  for (const m of code.matchAll(re)) out.push(m[2] ?? m[4] ?? m[6]);
  return out;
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
  const packages: string[] = [];
  const words: number[] = [];
  // Workspaces: npm's `-w`/`--workspace`, `--workspaces`/`-ws`; pnpm's `--filter`/`-F`, `-r`/`--recursive`.
  const selectors: string[] = [];
  let everyWorkspace = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--") continue;
    const eq = a.indexOf("=");
    const flag = eq > 0 ? a.slice(0, eq) : a;
    if (/^(--prefix|-C|--dir|--cwd)$/.test(flag)) {
      const v = eq > 0 ? a.slice(eq + 1) : args[++i];
      if (v) dir = moved(cwd, v);
    } else if (flag === "--package") {
      // A config option before the subcommand: `npm --package openprojects exec openprojects`.
      const v = eq > 0 ? a.slice(eq + 1) : args[++i];
      if (v) packages.push(v);
    } else if (/^(-w|--workspace|--filter|--filter-prod|-F)$/.test(flag) && !((prog === "yarn" || prog === "pnpm") && flag === "-w")) {
      const v = eq > 0 ? a.slice(eq + 1) : args[++i];
      if (v) selectors.push(v);
    } else if (/^(--workspaces|-ws|-r|--recursive)$/.test(flag)) everyWorkspace = true;
    else if (words.length === 0 && eq < 0 && PM_VALUE_OPTIONS.test(a)) {
      // An option of the package manager that takes a value (`--registry <url>`, `--loglevel warn`). Every other option
      // is a switch, so the word after it is the subcommand (`npm --prefer-online run dev`).
      i++;
    } else if (!a.startsWith("-")) words.push(i);
  }
  if (words.length === 0) return false;
  let sub = args[words[0]];
  // `yarn workspace <name> <script>`: the script of that workspace.
  if (prog === "yarn" && sub === "workspace" && words.length >= 3) {
    selectors.push(args[words[1]]);
    words.splice(0, 2);
    sub = args[words[0]];
  }
  if (/^(exec|x|dlx)$/.test(sub)) return runsHubPackage([...packages.map((p) => `--package=${p}`), ...args.slice(words[0] + 1)], dir, depth);
  // `yarn node <script>`: node with the project's loader.
  if (prog === "yarn" && sub === "node") return runtimeLaunchesHub(args.slice(words[0] + 1), dir, depth);
  // The script it runs: `npm start`/`test`, `npm run <x>`; pnpm, yarn and bun also take `<x>` alone.
  let name: string | undefined;
  if (/^(run|run-script|rum|urn)$/.test(sub)) name = words[1] !== undefined ? args[words[1]] : undefined;
  else if (/^(start|restart|stop|test|t)$/.test(sub)) name = sub === "t" ? "test" : sub;
  else if (prog !== "npm" && !/^(add|install|i|remove|rm|uninstall|update|up|upgrade|link|unlink|init|create|publish|pack|login|logout|config|cache|info|view|list|ls|outdated|why|audit|import|patch|store|env|setup|help)$/.test(sub)) name = sub;
  if (!name) return false;
  // pnpm, yarn and bun run a bin of the project by name when no script has it: the hub's own bin. That holds with or
  // without a cwd (the bin is found from wherever the CLI starts the server).
  if (prog !== "npm" && isHubPackage(name)) return true;
  if (dir === undefined) return false;
  if (selectors.length > 0 || everyWorkspace) {
    return workspaceDirs(dir, selectors, everyWorkspace).some((w) => packageScriptLaunchesHub(w, name!, depth, prog));
  }
  return packageScriptLaunchesHub(dir, name, depth, prog);
}

/**
 * What a script of the package that holds `dir` runs (`npm run <name>`, `node --run <name>`, `deno task <name>`), read
 * as a command line from that package's folder: a hub only by what it launches, so another script of a hub checkout
 * (`build`, `test`) and anything run with a cwd in one stay data. One level, like a wrapper; a wrapper's own `npm run`
 * line is read too (depth 0), but not a script that runs another script.
 */
function packageScriptLaunchesHub(dir: string, name: string, depth: number, prog: string): boolean {
  if (depth < 0) return false;
  const root = packageRootOf(dir);
  if (!root) return false;
  const pkg = readJson(path.join(root, "package.json"));
  let script: unknown = pkg?.scripts?.[name] ?? (prog === "npm" && name === "start" ? "node server.js" : undefined);
  if (prog === "deno") {
    const deno = readJson(path.join(root, "deno.json")) ?? readJson(path.join(root, "deno.jsonc"));
    const task = deno?.tasks?.[name];
    script = (typeof task === "object" && task ? (task as { command?: unknown }).command : task) ?? script;
  }
  return typeof script === "string" && commandLine([script], root, depth - 1);
}

/**
 * The workspace folders a selector names, under the root of `dir`'s package: a path (`packages/hub`, `./packages/hub`),
 * a package name (`openprojects`, `@scope/x`), a glob (`@scope/*`, `./packages/*`), pnpm's `name...` forms; every
 * workspace for `--workspaces` or `-r`. Folders are found by walking the root three levels down (never node_modules),
 * so a workspace list in package.json or pnpm-workspace.yaml need not be parsed.
 */
function workspaceDirs(dir: string, selectors: string[], every: boolean): string[] {
  const root = packageRootOf(dir) ?? dir;
  const found: { dir: string; name: string; rel: string }[] = [];
  const walk = (d: string, level: number) => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(d, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (!e.isDirectory() || e.name === "node_modules" || e.name.startsWith(".")) continue;
      const sub = path.join(d, e.name);
      const pkg = readJson(path.join(sub, "package.json"));
      if (pkg) found.push({ dir: sub, name: typeof pkg.name === "string" ? pkg.name : "", rel: path.relative(root, sub).replace(/\\/g, "/") });
      if (level < 3) walk(sub, level + 1);
    }
  };
  walk(root, 1);
  const glob = (pat: string) => new RegExp(`^${pat.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*\*?/g, ".*")}$`, "i");
  /** The workspaces one selector names: pnpm's `name...` (with dependencies), `...name` (with dependents), `{path}`. */
  const named = (raw: string): string[] => {
    const sel = raw.replace(/^\.\.\.\^?|\^?\.\.\.$/g, "").replace(/^\{(.*)\}$/, "$1").replace(/\\/g, "/");
    const asPath = sel.replace(/^\.\//, "").replace(/\/+$/, "");
    const hits = found.filter((f) => f.name === sel || f.rel === asPath || (/\*/.test(sel) && (glob(sel).test(f.name) || glob(asPath).test(f.rel)))).map((f) => f.dir);
    // A path to a folder outside the walk.
    const p = moved(dir, sel);
    if (p && fs.existsSync(path.join(p, "package.json"))) hits.push(p);
    return hits;
  };
  // A filter narrows a recursive run (`pnpm -r --filter web dev` runs web only), and `!name` takes a workspace out; with
  // only exclusions, every other workspace is selected, as pnpm does.
  const include = selectors.filter((s) => !s.startsWith("!"));
  const exclude = new Set(selectors.filter((s) => s.startsWith("!")).flatMap((s) => named(s.slice(1))).map((d) => path.resolve(d)));
  const base = include.length > 0 ? include.flatMap(named) : every || exclude.size > 0 ? found.map((f) => f.dir) : [];
  return [...new Set(base.map((d) => path.resolve(d)))].filter((d) => !exclude.has(d));
}

/**
 * `wsl [options] [--] <command>`: the command runs in the WSL distribution. A path under `/mnt/<drive>/` is this
 * machine's file (`/mnt/c/tools/hub2/dist/index.js` is `C:\tools\hub2\…`) and is read; any other Linux path is inside the
 * distribution, like a container's, and is not read (`/home/u/agent-hub-bridge/dist/index.js`).
 */
function wslLaunchesHub(args: string[], entryCwd: string | undefined, depth: number): boolean {
  let i = 0;
  // wsl starts in the Windows folder it is started from, unless `--cd` moves it.
  let cwd: string | undefined = entryCwd;
  for (; i < args.length; i++) {
    const a = args[i];
    if (a === "--" || a === "-e" || a === "--exec") {
      i++;
      break;
    }
    if (/^(-d|--distribution|-u|--user|--shell-type|--distribution-id)$/.test(a)) i++;
    else if (a === "--cd") cwd = wslPath(args[++i] ?? "");
    else if (!a.startsWith("-")) break;
  }
  const argv = args.slice(i).map(wslPath);
  return argv.length > 0 && launchesHub(argv, cwd && !cwd.startsWith("\u0000") ? cwd : undefined, depth);
}

/** A WSL path as this machine sees it: `/mnt/c/x` is `C:\x`; another absolute Linux path is not here at all. */
function wslPath(p: string): string {
  const m = /^\/mnt\/([a-zA-Z])(\/.*)?$/.exec(p);
  if (m) return `${m[1].toUpperCase()}:${(m[2] ?? "/").replace(/\//g, path.sep)}`;
  // A word that names nothing here, with no `/` left for the folder-name rule to read.
  return p.startsWith("/") ? "\u0000wsl" : p;
}

/**
 * Options of npm, pnpm, yarn and bun that take the next word as their value (npm's config of a non-Boolean type, pnpm's
 * and yarn's options with an argument). Only these skip a word: any other option is read as a switch, so a Boolean the
 * list does not name (`--prefer-online`, `--audit`, `--progress`) never hides the script after it. Missing a value
 * option here reads its value as the subcommand, which at worst drops a server; never the other way round.
 */
const PM_VALUE_OPTIONS = /^(--(registry|cache|userconfig|globalconfig|loglevel|reporter|scope|tag|otp|access|auth-type|script-shell|node-options|before|omit|include|install-strategy|location|workspace-concurrency|store-dir|virtual-store-dir|lockfile-dir|modules-dir|node-linker|package-import-method|resolution-mode|changed-files-ignore-pattern|test-pattern|resume-from|depth|save-prefix|init-module|editor|shell|browser|viewer|umask|fetch-retries|fetch-timeout|maxsockets|network-concurrency|child-concurrency|proxy|https-proxy|noproxy|cafile|cert|key|ca|config|cwd-root|mutex|network-timeout|modules-folder|cache-folder|global-folder|link-folder|preferred-cache-folder|use-yarnrc|preid)|-L)$/i;

/** The folder of the package.json that npm would use for a folder: its own, else the nearest one above it. */
function packageRootOf(dir: string): string | null {
  let d = path.resolve(dir);
  for (;;) {
    if (fs.existsSync(path.join(d, "package.json"))) return d;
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
 * A package spec npx or its kin would install: `openprojects` (with a scope or a version), a git ref
 * (`github:owner/openprojects#branch`, `owner/openprojects`), a git or tarball URL with an `openprojects` path part
 * (`git+https://…/openprojects.git`, `https://codeload.github.com/o/openprojects/tar.gz/main`, `…/openprojects-1.0.0.tgz`),
 * or a local checkout of the package.
 */
function isHubSpec(spec: string, cwd: string | undefined): boolean {
  let s = spec.replace(/^npm:/i, "").replace(/\\/g, "/");
  // An alias installs its target: `hub@npm:openprojects`, `@me/x@npm:openprojects@1`.
  const alias = /^(?:@[^/@]+\/)?[^/@]+@npm:(.+)$/i.exec(s);
  if (alias) s = alias[1];
  // Only this package's own name, with any scope (a fork) or version: `agent-hub` and `@acme/agent-hub` are other products.
  if (/^(@[^/]+\/)?(?:openprojects|mcp-agent-hub)(@.*)?$/i.test(s)) return true;
  if (/^((github|gitlab|bitbucket|gist):)?[\w.-]+\/(?:openprojects(?:ai)?|mcp-agent-hub)(\.git)?([#@].*)?$/i.test(s)) return true;
  if (/^[a-z+]+:\/\//i.test(s) || /^git@/i.test(s)) {
    const parts = s.replace(/#.*$/, "").replace(/\?.*$/, "").split(/[/:]/).map((p) => decodeURIComponent(p).toLowerCase());
    return parts.some((p) => /^(?:openprojects(?:ai)?|mcp-agent-hub)(\.git)?$/.test(p) || /^(?:openprojects|mcp-agent-hub)-[\w.+-]*\.(tgz|tar\.gz)$/.test(p));
  }
  if (/^file:/i.test(s) || looksLikePath(s)) {
    const file = resolvePath(s.replace(/^file:(?!\/\/)/i, ""), cwd);
    if (!file) return false;
    if (/(^|[\\/])(?:openprojects|mcp-agent-hub)-[\w.+-]*\.(tgz|tar\.gz)$/i.test(file)) return true;
    return isHubPackage(readJson(path.join(file, "package.json"))?.name);
  }
  return false;
}

/**
 * A script node would run for this argument, and whether it is the hub: a file of a checkout of the package (see
 * inHubPackage), or that package's own folder. Resolved as node does: relative to the cwd (no cwd, no guess), a folder
 * through its package.json `main` or index.js, a missing extension tried as .js, .mjs and .cjs.
 */
function isHubScript(arg: string, cwd: string | undefined, folders = true): boolean {
  const a = msysPath(arg).replace(/\\/g, "/");
  // A path that says so: `…/agent-hub-dev/dist/hub.js`, `…/openprojects/dist`. Used only for a path no package on this
  // machine owns (not here, or here without a package.json above it): a folder that is here answers from its
  // package.json (`agent-hub-bridge/dist/index.js` with its own package.json is another product).
  const named =
    /(^|\/)((mcp-)?agent-hub(-[^/]*)?|openprojects(ai)?)\/(dist|src)\/(index|hub)(\.(c|m)?[jt]s)?$/i.test(a) ||
    (folders && /(^|\/)((mcp-)?agent-hub(-[^/]*)?|openprojects(ai)?)(\/dist)?\/?$/i.test(a) && /\//.test(a));
  const file = resolvePath(arg, cwd);
  if (!file) return named;
  if (!ownedByPackage(file)) return named;
  // What -e and --import load is a file, never a folder.
  if (!folders) return inHubPackage(file);
  for (const c of nodeCandidates(file)) if (inHubPackage(c)) return true;
  try {
    if (fs.statSync(file).isDirectory() && isHubPackage(readJson(path.join(file, "package.json"))?.name)) return true;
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
  // Only extensions that find a file: a bare word in a checkout's dist (`uvx` with that cwd) is not `uvx.js` there.
  return exts.map((e) => file + e).filter((f) => fs.existsSync(f));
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
  p = msysPath(p);
  if (!path.isAbsolute(p)) {
    if (!cwd) return null;
    p = path.resolve(cwd, p);
  }
  return p;
}

/**
 * A script of this package: a .js/.mjs/.cjs/.ts file under the `dist/` or `src/` folder of the nearest package.json
 * above it (followed through junctions), and that package.json is `openprojects`. A dependency has its own package.json,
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
        // Windows finds `Dist\index.js` and `DIST/index.js` as `dist/index.js` (R18-3).
        if (isHubPackage(pkg.name) && under.test(process.platform === "win32" ? rel.toLowerCase() : rel)) return true;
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
    // A quoted key is compared after unescaping, as TOML does: `"x"` and `x` are one key (R18-3).
    parts.push(m[1] !== undefined ? tomlUnescape(m[1]) : (m[2] ?? m[3]));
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
  else if (k === "env" && sub !== undefined) e.env[sub] = tomlStrings(value)[0] ?? "";
  else if (k === "env") for (const m of inlineMembers(value)) if (m.key[0]) e.env[m.key[0]] = tomlStrings(m.value)[0] ?? "";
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
  const tmp = tmpName(dst);
  try {
    fs.linkSync(src, tmp);
  } catch (e) {
    if (!copy) throw e;
    fs.copyFileSync(src, tmp, fs.constants.COPYFILE_EXCL);
  }
  try {
    renameRetry(tmp, dst);
  } catch (e) {
    fs.rmSync(tmp, { force: true });
    // An entry agy holds open stays as it is; the launch goes on with it.
    if (!exists) throw e;
  }
}

const MANIFEST = ".agent-hub-mirror.json";

let tmpSeq = 0;
/** A temp name no other writer uses: this process's pid, the time and a counter. */
function tmpName(target: string): string {
  return `${target}.${process.pid}.${Date.now()}.${++tmpSeq}.tmp`;
}

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/** Error codes Windows gives while another process renames or holds the same file for a moment. */
const TRANSIENT = new Set(["EPERM", "EBUSY", "EACCES", "EAGAIN", "ENOTEMPTY", "EMFILE", "ENFILE"]);

/** A mirror another hub is building right now, past the wait. */
export class MirrorBusyError extends Error {}

/** A worker launch refused because its filtered profile could not be built; the message names the cause. */
export class LaunchRefused extends Error {}

/**
 * A failure that refuses the launch rather than falling back to the plain profile: another hub mid-build, or a file
 * error (Windows holding a file, or a folder this user cannot write). The refusal message says which (mirrorFailureReason).
 */
export function isTransientMirrorError(e: unknown): boolean {
  return e instanceof MirrorBusyError || TRANSIENT.has((e as NodeJS.ErrnoException)?.code ?? "");
}

/** What went wrong building a profile copy, in words a person can act on (audit round 17 review, finding 3). */
export function mirrorFailureReason(e: unknown): string {
  if (e instanceof MirrorBusyError) return `${e.message}; try again in a moment`;
  const err = e as NodeJS.ErrnoException;
  const where = err?.path ?? (err as { dest?: string })?.dest ?? "the hub's state dir";
  if (err?.code === "EACCES" || err?.code === "EPERM") {
    return `permission denied on ${where} (${err.code}): this user cannot write there. Check that folder's permissions or ACL, or point AGENT_HUB_STATE_DIR at a folder this user owns`;
  }
  if (err?.code === "EBUSY") return `${where} is held open by another process (an antivirus scan, a backup or another CLI) (EBUSY); close it, or try again once it is free`;
  if (err?.code === "EMFILE" || err?.code === "ENFILE") return `too many open files (${err.code}); try again once fewer processes run`;
  return err instanceof Error ? err.message : String(e);
}

/** rename, retried for about 0.2 s while another process renames onto the same name (Windows: EPERM, EBUSY). */
function renameRetry(from: string, to: string): void {
  for (let attempt = 0; ; attempt++) {
    try {
      fs.renameSync(from, to);
      return;
    } catch (e) {
      if (!TRANSIENT.has((e as NodeJS.ErrnoException).code ?? "") || attempt >= 10) throw e;
      sleepSync(5 + Math.floor(Math.random() * 15));
    }
  }
}

/** How long a lock with no owner file may be new (the folder made, the owner not yet written). */
const LOCK_NO_OWNER_GRACE_MS = 5_000;
/** No build takes this long: a lock older than this is stale even when its pid is alive (Windows reuses pids). */
const LOCK_MAX_AGE_MS = 20_000;
/** How long a launch from the hub waits for another hub's build (async, OPENPROJECTS_MIRROR_LOCK_MS). */
function lockWaitMs(): number {
  return Number(process.env.AGENT_HUB_MIRROR_LOCK_MS ?? 15_000);
}
/** How long a synchronous caller blocks for it: short, since it holds its thread. */
const SYNC_LOCK_WAIT_MS = 2_000;

interface HeldLock {
  release(): void;
}

let lockSeq = 0;

/**
 * Take `<mirror>.lock` if it is free, else null. The lock is a folder holding `owner` (`<pid> <nonce> <time>`), made
 * under a temp name and renamed into place, so it never exists without its owner. A stale lock (its pid gone, older than
 * LOCK_MAX_AGE_MS, or without an owner past LOCK_NO_OWNER_GRACE_MS) is renamed aside to a name of this hub's own and only
 * then removed: of several hubs that find it stale, only the one whose rename succeeds goes on, and none removes a lock
 * it did not take. Release removes the lock only while it still holds this hub's nonce.
 */
function tryMirrorLock(alt: string): HeldLock | null {
  const lock = `${alt}.lock`;
  const nonce = `${process.pid}-${Date.now()}-${++lockSeq}-${Math.random().toString(36).slice(2, 8)}`;
  fs.mkdirSync(path.dirname(alt), { recursive: true });
  for (let tries = 0; tries < 3; tries++) {
    const fresh = `${lock}.new-${nonce}`;
    fs.mkdirSync(fresh, { recursive: true });
    fs.writeFileSync(path.join(fresh, "owner"), `${process.pid} ${nonce} ${Date.now()}`);
    try {
      fs.renameSync(fresh, lock);
      return { release: () => releaseMirrorLock(lock, nonce) };
    } catch {
      fs.rmSync(fresh, { recursive: true, force: true });
    }
    let age: number;
    try {
      age = Date.now() - fs.statSync(lock).mtimeMs;
    } catch {
      continue; // Released in between: try again at once.
    }
    let pid = 0;
    const judged = readOwner(lock);
    if (judged !== null) pid = Number(judged.trim().split(/\s+/)[0]);
    // No owner file: a lock from a writer that died between its two steps, or one made by hand.
    const stale = age > LOCK_MAX_AGE_MS || (judged === null && age > LOCK_NO_OWNER_GRACE_MS) || (pid > 0 && pid !== process.pid && !pidAlive(pid));
    if (!stale) return null;
    const aside = `${lock}.stale-${nonce}`;
    try {
      fs.renameSync(lock, aside);
    } catch {
      return null; // Another hub took it over first: it builds now.
    }
    // Between the look and the rename another hub may have taken the stale lock over and made a fresh one: the folder
    // moved aside must be the one judged stale. If it is not, it goes back, and this hub waits like any other.
    if (readOwner(aside) !== judged) {
      try {
        fs.renameSync(aside, lock);
      } catch {
        // A third hub made a lock in the meantime; that one stands, and the moved one's owner finds it is not its own.
      }
      return null;
    }
    fs.rmSync(aside, { recursive: true, force: true });
  }
  return null;
}

/** A lock's owner text (`<pid> <nonce> <time>`), or null when it has none. */
function readOwner(lock: string): string | null {
  try {
    return fs.readFileSync(path.join(lock, "owner"), "utf8");
  } catch {
    return null;
  }
}

function releaseMirrorLock(lock: string, nonce: string): void {
  try {
    if (!fs.readFileSync(path.join(lock, "owner"), "utf8").includes(nonce)) return; // Taken over: not ours to remove.
    const gone = `${lock}.done-${nonce}`;
    fs.renameSync(lock, gone);
    fs.rmSync(gone, { recursive: true, force: true });
  } catch {
    // Already gone; or held for a moment, and then stale for the next hub after LOCK_MAX_AGE_MS.
  }
}

/**
 * Run `build` holding the mirror's lock (audit round 17, R17-1). A synchronous caller waits up to `waitMs` (blocking its
 * thread, so kept short); `waitMs: 0` tries once. Past the wait this throws MirrorBusyError. The hub's own launches wait
 * without blocking through workerLaunchConfigAsync.
 */
export function withMirrorLock<T>(alt: string, build: () => T, waitMs = Math.min(SYNC_LOCK_WAIT_MS, lockWaitMs())): T {
  const deadline = Date.now() + waitMs;
  let held = tryMirrorLock(alt);
  while (!held) {
    if (Date.now() >= deadline) throw new MirrorBusyError(`another hub on this state dir is building the same profile copy (${alt}.lock is held)`);
    sleepSync(10 + Math.floor(Math.random() * 20));
    held = tryMirrorLock(alt);
  }
  try {
    return build();
  } finally {
    held.release();
  }
}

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
  const tmp = tmpName(manifest);
  fs.writeFileSync(tmp, body);
  try {
    renameRetry(tmp, manifest);
  } catch (e) {
    fs.rmSync(tmp, { force: true });
    throw e;
  }
}

/**
 * The `--gemini-dir` for a hub-started `agy acp`, or null when the real folder's mcp_config.json names no agent-hub
 * (then agy starts exactly as before). The mirror is rebuilt at every launch: each entry of the real folder is linked,
 * except config/mcp_config.json, which is written without the agent-hub entries.
 */
/**
 * The home whose `.gemini` an agy process uses: USERPROFILE on Windows (HOME elsewhere) from the env it is given, else
 * the hub's own. The launch and the resume channel both use this, so one agent never runs in two homes.
 */
export function agyHome(env?: Record<string, string | undefined>): string {
  const e = env ?? {};
  const pick = process.platform === "win32" ? (e.USERPROFILE ?? e.HOME) : (e.HOME ?? e.USERPROFILE);
  return pick || os.homedir();
}

function isDir(p: string): boolean {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
}

export function agyGeminiDir(realDir = path.join(agyHome(), ".gemini"), profileDir = defaultProfileDir(), lockWait?: number): string | null {
  // Every hub-started `agy acp` runs on the copy, agent-hub or not: the copy also carries the worker's own settings
  // (AGY_WORKER_CLI_DIR), which make agy ask the hub before every tool action (review of PR #14, B2).
  if (!isDir(realDir)) return null;
  const configFile = path.join(realDir, "config", "mcp_config.json");
  let text = "";
  try {
    text = fs.readFileSync(configFile, "utf8");
  } catch {
    // No MCP config: the copy gets an empty one, which is the same thing.
  }
  const parsed = text.trim() ? parseJsonc(text) : {};
  // A file the hub cannot read refuses the launch: started without the copy, agy would run without the worker's
  // settings (no `strict`, so workspace reads unasked) and with every agent-hub entry (round 2 review of PR #14, L1).
  if (!parsed) throw new LaunchRefused(`agy worker not started: ${configFile} could not be parsed, so the hub cannot leave its agent-hub entries out; fix its syntax (agy accepts comments and trailing commas), then dispatch again.`);
  try {
    agyOwnSettings("", realDir);
  } catch (e) {
    throw new LaunchRefused(`agy worker not started: ${e instanceof Error ? e.message : String(e)}. The worker runs with that file's settings and deny rules under the hub's guard, so it is not started without them; fix the file, then dispatch again.`);
  }
  const servers = (parsed.mcpServers ?? {}) as Record<string, unknown>;
  const hubs = Object.keys(servers).filter((n) => isAgentHubServer(n, servers[n]));
  const kept = Object.fromEntries(Object.entries(servers).filter(([n]) => !hubs.includes(n)));
  const id = createHash("sha256").update(path.resolve(realDir)).digest("hex").slice(0, 12);
  const alt = path.join(profileDir, "agy", id);
  // One hub at a time per mirror (audit round 17, R17-1); a passing Windows file error is tried three times, as for Codex.
  for (let attempt = 1; ; attempt++) {
    try {
      return buildAgyMirror(realDir, alt, parsed, kept, lockWait);
    } catch (e) {
      if (attempt >= 3 || e instanceof MirrorBusyError || !isTransientMirrorError(e)) throw e;
      sleepSync(20 * attempt);
    }
  }
}

/**
 * The environment variable a resume sets on the agy process it starts when that process must not serve the profile's
 * agent-hub. Its value is the path of a one-time marker file (noProfileHubMarker) that holds the agy process's pid.
 * Every process the resumed turn starts inherits the variable (checked live on 1.5.25), so the hub's own entry
 * (src/index.ts) exits only when the marker names its direct parent: the profile's agent-hub that agy itself starts.
 * A hub that something else in the turn starts (a test, a script) runs as usual.
 */
export const NO_PROFILE_HUB_ENV = "AGENT_HUB_NO_PROFILE_HUB";

/** A new marker path for NO_PROFILE_HUB_ENV; the resume writes the agy pid into it once agy is spawned. */
export function noProfileHubMarker(): string {
  return path.join(os.tmpdir(), `agent-hub-no-profile-hub-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 10)}.json`);
}

/**
 * The agent-hub entries of an agy `mcp_config.json`: none when the file is absent or empty. A file that is there but
 * cannot be read or parsed throws, so the caller refuses rather than resume with an unknown set of servers.
 */
export function agyHubNamesIn(file: string): string[] {
  let text: string;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw new Error(`${file} could not be read (${(e as NodeJS.ErrnoException).code ?? (e as Error).message})`);
  }
  if (!text.trim()) return [];
  const parsed = parseJsonc(text);
  if (!parsed) throw new Error(`${file} could not be parsed`);
  const servers = (parsed.mcpServers ?? {}) as Record<string, unknown>;
  if (typeof servers !== "object" || Array.isArray(servers)) throw new Error(`${file} has an mcpServers that is not an object`);
  return Object.keys(servers).filter((n) => isAgentHubServer(n, servers[n]));
}

/**
 * The `--settings` for resuming a hub-started agy conversation without the profile's agent-hub (audit round 19, R19-1,
 * and its review), or null when no agent-hub is configured. agy 1.5.25 has no per-run way to leave a configured MCP
 * server out: the top-level command takes no `--gemini-dir` ("flags provided but not defined: -gemini-dir"), servers are
 * read only from `~/.gemini/config/mcp_config.json` and `<workspace>/.agents/mcp_config.json` (agy's MCP docs), and
 * `disabled` exists only in those files. What it does have is permission rules, which `--settings` sets for one session
 * ("Settings for this session only, never saved"), and "Deny rules apply in every mode" (agy CLI reference): checked
 * live, `--dangerously-skip-permissions` with a deny of `mcp(agent-hub/*)` refused the call ("Matches user-configured
 * deny rule") while another server's call ran. So each agent-hub entry of both files gets `mcp(<name>/*)` added to
 * `permissions.deny`. The `--settings` object is the person's whole `~/.gemini/antigravity-cli/settings.json` with only
 * that addition (a string `deny` becomes a list holding it), so every setting of theirs reaches the resumed turn whether
 * agy merges `--settings` into the file key by key or replaces what it names. The real home is kept: tools and MCP
 * servers of the resumed turn see the same home as the live worker's. The server process itself may still start; the
 * hub's own entry exits at once under NO_PROFILE_HUB_ENV. A file that cannot be read or parsed throws: the caller
 * refuses and retries.
 */
export function agyResumeSettings(realHome: string, cwd: string | null | undefined): { names: string[]; settings: string } | null {
  const names = [...new Set([
    ...agyHubNamesIn(path.join(realHome, ".gemini", "config", "mcp_config.json")),
    ...(cwd ? agyHubNamesIn(path.join(cwd, ".agents", "mcp_config.json")) : []),
  ])];
  if (names.length === 0) return null;
  const { own, perms, deny: ownDeny } = agyOwnSettings(realHome);
  const deny = [...ownDeny, ...names.map((n) => `mcp(${n}/*)`).filter((r) => !ownDeny.includes(r))];
  return { names, settings: JSON.stringify({ ...own, permissions: { ...perms, deny } }) };
}

/**
 * The person's own `~/.gemini/antigravity-cli/settings.json` under `realHome`, its `permissions` object, and its deny
 * rules (a `deny` written as one string counts as a list holding it). Empty when the file is absent or empty; throws when
 * it is there but cannot be read or parsed.
 */
function agyOwnSettings(realHome: string, geminiDir = path.join(realHome, ".gemini")): { own: Record<string, any>; perms: Record<string, unknown>; deny: string[] } {
  const file = path.join(geminiDir, "antigravity-cli", "settings.json");
  let own: Record<string, any> = {};
  try {
    const text = fs.readFileSync(file, "utf8");
    if (text.trim()) {
      const parsed = parseJsonc(text);
      if (!parsed) throw new Error(`${file} could not be parsed`);
      own = parsed;
    }
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e instanceof Error && /could not be parsed/.test(e.message) ? e : new Error(`${file} could not be read (${(e as NodeJS.ErrnoException).code ?? String(e)})`);
  }
  const perms = own.permissions && typeof own.permissions === "object" && !Array.isArray(own.permissions) ? (own.permissions as Record<string, unknown>) : {};
  const deny = Array.isArray(perms.deny) ? perms.deny.map(String) : typeof perms.deny === "string" ? [perms.deny] : [];
  return { own, perms, deny };
}

/**
 * Why the hub refuses a live hub-started agy worker's permission request, or null (audit round 20, R20-1 and R20-2;
 * review of PR #14, B1, B2, L1, L2). Over ACP agy does not apply the person's `permissions.deny` itself: it asks its
 * client, and under `auto` the hub's approval was the only answer. The worker runs with `toolPermission: "strict"`
 * (writeAgyWorkerSettings), so agy asks about every tool action, workspace reads included. Seen live on 1.5.25, the
 * requests name the resource agy's own rules name (`action(target)`, antigravity.google/docs/permissions):
 * `call_mcp_tool` (and MCP resource tools) with `rawInput.ServerName`/`ToolName` for `mcp(...)`; `run_command` with
 * `rawInput.CommandLine` for `command(...)`; `read_file` with `rawInput.Path` for `read_file(...)`; `write_file` and
 * `edit_file` (one edit or several in `Edits`) with `rawInput.Path` for `write_file(...)`, which agy's own refusal of an
 * edit names. Any other tool that carries a `Path` counts as a read when its kind is `read`, else as a write. agy has no
 * delete or move tool: those go through `run_command`, so `command(...)` rules apply to them. The hub also refuses a call
 * to an agent-hub entry of the home or workspace (`<workspace>/.agents/mcp_config.json`) MCP file, which the `--gemini-dir`
 * copy cannot filter for the workspace. Files are read on each request, so a rule or entry added while the worker runs
 * counts; a file that cannot be read or parsed (after one retry, for a save in progress) refuses the request.
 */
export function agyLiveRefusal(realHome: string, cwd: string | null | undefined, toolCall: unknown): string | null {
  const tc = (toolCall ?? {}) as { name?: unknown; kind?: unknown; rawInput?: Record<string, unknown> | null };
  let hubs: string[] = [];
  let deny: string[] = [];
  for (let attempt = 1; ; attempt++) {
    try {
      hubs = [
        ...agyHubNamesIn(path.join(realHome, ".gemini", "config", "mcp_config.json")),
        ...(cwd ? agyHubNamesIn(path.join(cwd, ".agents", "mcp_config.json")) : []),
      ];
      deny = agyOwnSettings(realHome).deny;
      break;
    } catch (e) {
      if (attempt < 2) {
        sleepSync(150);
        continue;
      }
      return `agy's settings or MCP configuration could not be read, so the hub cannot tell whether this is allowed (${e instanceof Error ? e.message : String(e)})`;
    }
  }
  const raw = tc.rawInput && typeof tc.rawInput === "object" ? tc.rawInput : {};
  const str = (v: unknown) => (typeof v === "string" ? v : undefined);
  const server = str(raw.ServerName);
  if (server !== undefined && hubs.includes(server)) return `"${server}" is an agent-hub server in agy's MCP configuration, and a worker a hub started never calls one`;
  const checks: [string, string][] = [];
  if (server !== undefined) checks.push(["mcp", `${server}/${str(raw.ToolName) ?? ""}`]);
  const commandLine = str(raw.CommandLine);
  if (commandLine !== undefined) checks.push(["command", commandLine]);
  const file = str(raw.Path);
  if (file !== undefined) {
    // "Deny read implies deny write" (same page): a write is refused by a read_file deny rule too.
    checks.push(["read_file", file]);
    if (tc.name !== "read_file" && tc.kind !== "read") checks.push(["write_file", file]);
  }
  for (const [action, target] of checks) {
    const rule = deny.find((r) => agyRuleMatches(r, action, target, cwd));
    if (rule) return `it matches your agy deny rule ${rule}`;
  }
  return null;
}

/**
 * Whether a request is one agy asks about only because the worker runs under `strict`: a `read_file` inside the
 * workspace, which agy's default reads without asking (seen live on 1.5.25). The hub answers it as agy's default did,
 * allowed, in every permission mode, once agyLiveRefusal found no rule against it.
 */
export function agyStrictOnlyRead(cwd: string | null | undefined, toolCall: unknown): boolean {
  const tc = (toolCall ?? {}) as { name?: unknown; rawInput?: Record<string, unknown> | null };
  const file = tc.rawInput && typeof tc.rawInput.Path === "string" ? tc.rawInput.Path : undefined;
  if (tc.name !== "read_file" || !file || !cwd) return false;
  const root = agyPathKey(cwd);
  const t = agyPathKey(path.isAbsolute(file) || /^[A-Za-z]:/.test(file) ? file : path.join(cwd, file));
  return t === root || t.startsWith(`${root}/`);
}

/**
 * A path as agy compares it (CLI tab: on Windows it strips the drive letter and turns backslashes into slashes): `.` and
 * `..` resolved first, so `<ws>\sub\..\secret` is `<ws>/secret`, then no drive, forward slashes, no trailing slash, and
 * case folded on Windows.
 */
function agyPathKey(p: string): string {
  const s = path.resolve(p.replace(/[\\/]+/g, path.sep)).replace(/\\/g, "/").replace(/^[A-Za-z]:/, "").replace(/\/+$/, "");
  return process.platform === "win32" ? s.toLowerCase() : s;
}

/** The parts of a command line agy matches one by one: split at `&&`, `||`, `;` and `|`, outside quotes. */
function commandSegments(line: string): string[] {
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
    if (c === "'" || c === '"') {
      quote = c;
      cur += c;
      continue;
    }
    if (c === ";" || c === "|" || (c === "&" && line[i + 1] === "&")) {
      if (c !== ";" && line[i + 1] === c) i++;
      out.push(cur);
      cur = "";
      continue;
    }
    cur += c;
  }
  out.push(cur);
  return out.map((s) => s.trim()).filter(Boolean);
}

/**
 * Whether one of agy's permission rules (`action(target)`) covers `target` for `action` (antigravity.google/docs/permissions).
 * `mcp(server/tool)`, `mcp(server/*)`; `read_file(path)`, `write_file(path)` (the path and everything under it, relative
 * paths from the workspace, `..` resolved on both sides); `*` as the whole target matches every target. Commands, as the
 * docs describe them for each OS, and a deny rule here refuses when either reading covers the line, so the hub refuses
 * at least what agy would on any OS:
 * - POSIX: the line is split into its `&&`, `||`, `;` and `|` parts and each part is matched: `command(prefix)` word by
 *   word from its start; `command(regex:pattern)` with each whitespace-separated token of the pattern an anchored
 *   regular expression `^(?:token)$` against the part's tokens in order, from its start.
 * - Windows (PowerShell, cmd): "all commands require a full-line exact match by default", and `regex:` is matched
 *   "across the full command line": the whole line against `^(?:pattern)$`, and a prefix rule against the whole line.
 * A rule that cannot be parsed is ignored, as agy does.
 */
export function agyRuleMatches(rule: string, action: string, target: string, cwd?: string | null): boolean {
  const m = /^([a-z_]+)\(([\s\S]*)\)$/.exec(rule.trim());
  if (!m || m[1] !== action) return false;
  const want = m[2];
  if (want === "*") return true;
  if (action === "mcp") {
    if (!want.includes("/")) return false;
    const server = want.slice(0, want.indexOf("/"));
    const tool = want.slice(want.indexOf("/") + 1);
    return target.startsWith(`${server}/`) && (tool === "*" || target === want);
  }
  if (action === "command") {
    const line = target.trim();
    if (want.startsWith("regex:")) {
      const pattern = want.slice(6);
      try {
        if (new RegExp(`^(?:${pattern})$`).test(line)) return true;
      } catch {
        // Not a regular expression over the whole line; the token form may still be one.
      }
      let tokens: RegExp[];
      try {
        tokens = pattern.trim().split(/\s+/).filter(Boolean).map((t) => new RegExp(`^(?:${t})$`));
      } catch {
        return false;
      }
      return tokens.length > 0 && commandSegments(line).some((seg) => {
        const got = seg.split(/\s+/);
        return tokens.every((re, i) => got[i] !== undefined && re.test(got[i]));
      });
    }
    const words = want.trim().split(/\s+/).filter(Boolean);
    if (!words.length) return false;
    if (line === words.join(" ")) return true;
    return commandSegments(line).some((seg) => {
      const got = seg.split(/\s+/);
      return words.every((w, i) => got[i] === w);
    });
  }
  if (action === "read_file" || action === "write_file") {
    const base = path.isAbsolute(want) || /^[A-Za-z]:/.test(want) || !cwd ? want : path.join(cwd, want);
    const r = agyPathKey(base);
    const t = agyPathKey(path.isAbsolute(target) || /^[A-Za-z]:/.test(target) || !cwd ? target : path.join(cwd, target));
    return t === r || t.startsWith(`${r}/`);
  }
  return false;
}

/**
 * Remove `<profileDir>/agy-home`, the homes commit 799ac5c built to resume agy with USERPROFILE moved (no longer used).
 * Each `.gemini` in it is a junction to a profile copy and is removed as a link, never followed. Returns what it removed.
 */
export function sweepAgyResumeHomes(profileDir = defaultProfileDir()): string[] {
  const root = path.join(profileDir, "agy-home");
  // Nothing reached through a link is touched: `agy-home` or an id folder that is a junction or symlink is skipped.
  const isRealDir = (p: string) => {
    try {
      const st = fs.lstatSync(p);
      return st.isDirectory() && !st.isSymbolicLink();
    } catch {
      return false;
    }
  };
  if (!isRealDir(root)) return [];
  let ids: string[];
  try {
    ids = fs.readdirSync(root);
  } catch {
    return [];
  }
  const removed: string[] = [];
  for (const id of ids) {
    const home = path.join(root, id);
    if (!isRealDir(home)) continue;
    try {
      const link = path.join(home, ".gemini");
      try {
        if (fs.lstatSync(link).isSymbolicLink()) fs.unlinkSync(link);
      } catch {
        // not there
      }
      // Only an empty folder is removed: anything else in it was not the hub's.
      fs.rmdirSync(home);
      removed.push(home);
    } catch {
      // left as it is
    }
  }
  try {
    fs.rmdirSync(root);
  } catch {
    // not empty or already gone
  }
  return removed;
}

function buildAgyMirror(realDir: string, alt: string, parsed: Record<string, unknown>, kept: Record<string, unknown>, lockWait?: number): string {
  return withMirrorLock(alt, () => {
    fs.mkdirSync(path.join(alt, "config"), { recursive: true });
    stampMirrorUse(alt);
    // Only the filtered mcp_config.json must be right for the launch to use the mirror. An entry that cannot be linked
    // (a file another agy holds open, say) is skipped rather than sending the worker back to the unfiltered profile.
    const leave = () => undefined;
    linkAll(realDir, alt, (e) => e === "config" || e === "agent-hub-cli", true, leave);
    if (isDir(path.join(realDir, "config"))) linkAll(path.join(realDir, "config"), path.join(alt, "config"), (e) => e === "mcp_config.json", true, leave);
    const target = path.join(alt, "config", "mcp_config.json");
    const body = JSON.stringify({ ...parsed, mcpServers: kept }, null, 2) + "\n";
    let current: string | null = null;
    try {
      current = fs.readFileSync(target, "utf8");
    } catch {
      // First launch.
    }
    if (current !== body) {
      const tmp = tmpName(target);
      fs.writeFileSync(tmp, body);
      renameRetry(tmp, target);
    }
    writeAgyWorkerSettings(realDir, alt);
    return alt;
  }, lockWait);
}

/**
 * The folder, relative to agy's app data dir (`<gemini dir>/antigravity-cli`), where a hub-started `agy acp` reads its
 * settings: `--cli_dir_name` ("Subdirectory under app_data_dir for CLI settings and logs", `agy acp --help`). agy joins
 * it lexically, so `../agent-hub-cli` is `<mirror>/agent-hub-cli`, in the hub's state dir and never in the person's real
 * `~/.gemini` (checked live on 1.5.25: settings, cache and log went there, conversations stayed in `antigravity-cli`).
 * An absolute path is ignored by agy.
 */
export const AGY_WORKER_CLI_DIR = path.join("..", "agent-hub-cli");

/**
 * Write `<mirror>/agent-hub-cli/settings.json`: the person's whole `antigravity-cli/settings.json` with `toolPermission`
 * set to `strict`. Over ACP agy does not apply `permissions.deny` itself, and it reads workspace files without asking
 * its client (both seen live on 1.5.25, review of PR #14, B2). Under `strict` ("prompts before every tool action,
 * including file reads", agy CLI reference) it asks the hub about every read too (checked live), so the hub can apply
 * every deny rule (agyLiveRefusal); a read agy would not have asked about (a `read_file` inside the workspace) is then
 * answered as agy's default answered it, allowed, once no deny rule matches.
 */
function writeAgyWorkerSettings(realDir: string, alt: string): void {
  const dir = path.join(alt, "antigravity-cli", AGY_WORKER_CLI_DIR);
  fs.mkdirSync(dir, { recursive: true });
  const body = JSON.stringify({ ...agyOwnSettings("", realDir).own, toolPermission: "strict" }, null, 2) + "\n";
  const target = path.join(dir, "settings.json");
  let current: string | null = null;
  try {
    current = fs.readFileSync(target, "utf8");
  } catch {
    // First launch.
  }
  if (current === body) return;
  const tmp = tmpName(target);
  fs.writeFileSync(tmp, body);
  renameRetry(tmp, target);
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
 * Whether the mirror's auth.json is the hub's own link to the real sign-in (so removing it loses nothing). Only file
 * metadata and the hub's manifest are read, never the sign-in itself.
 */
function hubLinkedAuth(alt: string, realHome: string | undefined): boolean {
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
  return true;
}

/**
 * Remove a mirror's auth.json when the hub linked it there. One that is its own file and newer than the real one holds
 * a refreshed sign-in (the same guard as the launch), and one the hub did not link was written by Codex: both stay.
 */
function dropMirrorAuth(alt: string, realHome: string | undefined): boolean {
  if (!hubLinkedAuth(alt, realHome)) return false;
  const altAuth = path.join(alt, "auth.json");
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
    if (id.includes(".lock")) continue; // A build in progress or its leftovers (tryMirrorLock), not a mirror.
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

export function codexHomeMirror(realHome: string, profileDir = defaultProfileDir(), lockWait?: number): CodexMirror | null {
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
  stampMirrorUse(alt);
  // Taken before linking, so a hub whose last worker exits at this moment sees it and leaves the link.
  const lease = takeLease(alt, realHome);
  try {
    // One hub at a time per mirror; a passing Windows file error is tried again before the launch gives up.
    for (let attempt = 1; ; attempt++) {
      try {
        return { ...withMirrorLock(alt, () => buildCodexMirror(realHome, alt, toml, names), lockWait), release: () => releaseLease(lease) };
      } catch (e) {
        if (attempt >= 3 || e instanceof MirrorBusyError || !isTransientMirrorError(e)) throw e;
        sleepSync(20 * attempt);
      }
    }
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
    const tmp = tmpName(target);
    fs.writeFileSync(tmp, body);
    renameRetry(tmp, target);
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

export function isCodexProvider(provider: string, cfg: ProviderConfig): boolean {
  return /^codex(-|$)/i.test(provider) || [cfg.command, ...(cfg.args ?? [])].some((a) => /codex-acp/i.test(a));
}

export function isAgyProvider(provider: string, cfg: ProviderConfig): boolean {
  return /^(antigravity|agy)(-|$)/i.test(provider) || /(^|[\\/])agy(\.exe|\.cmd)?$/i.test(cfg.command);
}

/** DeepSeek Harness (`dsh acp`): a provider named dsh, or whose command is the dsh binary. */
export function isDshProvider(provider: string, cfg: ProviderConfig): boolean {
  return /^dsh(-|$)/i.test(provider) || /(^|[\\/])dsh(\.exe|\.cmd)?$/i.test(cfg.command);
}

/** The folder of the dsh profile `dsh acp` boots for this provider (`--profile`, default acp, under DSH_HOME). */
function dshProfileDir(cfg: ProviderConfig): string {
  const args = cfg.args ?? [];
  const at = args.indexOf("--profile");
  const home = cfg.env?.DSH_HOME ?? process.env.DSH_HOME;
  return path.join(home ? path.resolve(home) : path.join(os.homedir(), ".dsh"), "profiles", at >= 0 && args[at + 1] ? args[at + 1]! : "acp");
}

/**
 * Ids of the MCP client entries in a dsh profile's cordis.patch.yml and cordis.yml that start an agent-hub, whatever their
 * id: the profile is a text file read per entry (an entry opens with `- id:`), the same test as for the other providers.
 * Only `@deepseek-ai/dsh-mcp-client` entries count, so the gate plugin's own entry is never named.
 */
export function dshHubEntryIds(profileDir: string): string[] {
  const out: string[] = [];
  for (const file of ["cordis.patch.yml", "cordis.yml"]) {
    let text: string;
    try {
      text = fs.readFileSync(path.join(profileDir, file), "utf8");
    } catch {
      continue;
    }
    for (const block of text.split(/^(?=\s*-\s+id:)/m)) {
      const id = /^\s*-\s+id:\s*['"]?([^\s'"#]+)/.exec(block)?.[1];
      if (!id || !/dsh-mcp-client/.test(block)) continue;
      const serverName = /^\s+serverName:\s*['"]?([^\s'"#]+)/m.exec(block)?.[1] ?? id;
      const command = /^\s+command:\s*['"]?([^\r\n'"#]+)/m.exec(block)?.[1]?.trim() ?? "";
      const argText = block.slice(Math.max(0, block.search(/^\s+args:/m)));
      const args = argText.split(/\r?\n/).map((l) => l.replace(/^\s*(args:|-)?\s*/, "").replace(/^\[|\]$/g, "")).flatMap((l) => l.split(/,\s*/)).map((l) => l.replace(/^['"]|['"]$/g, "")).filter(Boolean);
      const env = /(?:OPENPROJECTS|AGENT_HUB)_/i.test(block) ? { AGENT_HUB_X: "1" } : undefined;
      if (isAgentHubServer(serverName, { command, args, ...(env ? { env } : {}) })) out.push(id);
    }
  }
  return out;
}

/**
 * How long a dsh worker is given to connect its MCP servers before its first prompt. dsh connects them after
 * `session/new` returns, and the tools of a slow server (the hub) were missing from the model's tool list for the first
 * 5 to 7 s of a session (measured with dsh 0.2.2-rc.5), with no error. Only a session that was given MCP servers waits.
 * OPENPROJECTS_DSH_MCP_SETTLE_MS changes it; 0 turns it off.
 */
export function dshMcpSettleMs(env: NodeJS.ProcessEnv = process.env): number {
  const n = Number(env.AGENT_HUB_DSH_MCP_SETTLE_MS);
  return env.AGENT_HUB_DSH_MCP_SETTLE_MS !== undefined && Number.isFinite(n) && n >= 0 ? n : 8000;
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
  opts: { lockWaitMs?: number; rethrowBusy?: boolean } = {},
): ProviderConfig {
  try {
    if (isCodexProvider(provider, cfg)) {
      const codexHome = cfg.env?.CODEX_HOME ?? process.env.CODEX_HOME ?? path.join(os.homedir(), ".codex");
      let alt: CodexMirror | null;
      try {
        alt = codexHomeMirror(codexHome, profileDir, opts.lockWaitMs);
      } catch (e) {
        if (opts.rethrowBusy && e instanceof MirrorBusyError) throw e; // workerLaunchConfigAsync waits and tries again.
        // Another hub building the same mirror, a file held open, or a folder this user cannot write: refuse this launch,
        // naming the cause, rather than start Codex on the plain profile, whose agent-hub its title thread would start.
        if (isTransientMirrorError(e)) throw new LaunchRefused(`Codex worker not started: its profile copy without the agent-hub (in ${profileDir}) could not be built: ${mirrorFailureReason(e)}. Starting it on ${codexHome} itself would start that agent-hub.`);
        // Second best, for a lasting cause (a keyring sign-in, a state dir on another volume): the entry is off for the
        // session's own threads, though not for the ones codex-acp opens itself.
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
    if (isDshProvider(provider, cfg)) {
      // `setup dsh` puts the hub as an MCP entry (id agent-hub-mcp) in the acp profile; a worker must not get that top-level
      // hub (rule 2), so an overlay disables that one entry (the gate plugin, id agent-hub, stays). The uplink arrives per session.
      const overlay = path.join(profileDir, "dsh-worker-patch.yml");
      const ids = ["agent-hub-mcp", ...dshHubEntryIds(dshProfileDir(cfg))];
      const body = `# The hub-started dsh worker: no top-level agent-hub MCP server.\n${[...new Set(ids)].map((id) => `- id: ${id}\n  disabled: true\n`).join("")}`;
      try {
        fs.mkdirSync(profileDir, { recursive: true });
        if (!fs.existsSync(overlay) || fs.readFileSync(overlay, "utf8") !== body) fs.writeFileSync(overlay, body);
      } catch (e) {
        throw new LaunchRefused(`${provider} worker not started: its overlay without the agent-hub MCP entry (${overlay}) could not be written: ${e instanceof Error ? e.message : String(e)}.`);
      }
      return { ...cfg, args: [...(cfg.args ?? []), "--patch", overlay] };
    }
    if (isAgyProvider(provider, cfg) && (cfg.args ?? [])[0] === "acp" && !(cfg.args ?? []).some((a) => /^--gemini[-_]dir/.test(a))) {
      // The provider's own home (`providers.agy-b.env.USERPROFILE`), the one its resume runs in, never the hub's (R18-1).
      const alt = agyGeminiDir(path.join(agyHome(cfg.env), ".gemini"), profileDir, opts.lockWaitMs);
      if (!alt) return cfg;
      const ownCliDir = (cfg.args ?? []).some((a) => /^--cli[-_]dir[-_]name/.test(a));
      return { ...cfg, args: [...(cfg.args ?? []), "--gemini-dir", alt, ...(ownCliDir ? [] : ["--cli_dir_name", AGY_WORKER_CLI_DIR])] };
    }
  } catch (e) {
    if (e instanceof LaunchRefused) throw e;
    if (opts.rethrowBusy && e instanceof MirrorBusyError) throw e;
    // A failure of the copy must not start the profile's agent-hub either (R17-1); the message names the cause.
    if (isTransientMirrorError(e)) throw new LaunchRefused(`${provider} worker not started: its profile copy without the agent-hub (in ${profileDir}) could not be built: ${mirrorFailureReason(e)}.`);
    // A lasting cause: the worker starts with the profile as it is, and the reason is in the hub's log.
    log(`could not leave the profile's agent-hub out for ${provider}: ${e instanceof Error ? e.message : String(e)}`);
  }
  return cfg;
}

/**
 * workerLaunchConfig for the hub's own launches: while another hub builds the same profile copy, it waits without
 * blocking the hub's event loop (a single try at the lock, then a timer), for up to OPENPROJECTS_MIRROR_LOCK_MS (15 s), and
 * then refuses the launch (audit round 17 review, finding 2).
 */
export async function workerLaunchConfigAsync(
  provider: string,
  cfg: ProviderConfig,
  log: (m: string) => void = () => undefined,
  mcpServers: readonly unknown[] = [],
  profileDir = defaultProfileDir(),
  onRelease: (release: () => void) => void = () => undefined,
): Promise<ProviderConfig> {
  const deadline = Date.now() + lockWaitMs();
  for (;;) {
    try {
      return workerLaunchConfig(provider, cfg, log, mcpServers, profileDir, onRelease, { lockWaitMs: 0, rethrowBusy: true });
    } catch (e) {
      if (!(e instanceof MirrorBusyError)) throw e;
      if (Date.now() >= deadline) {
        throw new LaunchRefused(`${provider} worker not started: its profile copy without the agent-hub (in ${profileDir}) could not be built: ${mirrorFailureReason(e)}.`);
      }
      await new Promise((r) => setTimeout(r, 15 + Math.floor(Math.random() * 35)));
    }
  }
}

/**
 * When a mirror was last launched from, for the cleanup (src/housekeeping.ts): every launch writes this stamp. The real
 * entries in a mirror are links, so their own times say nothing about the mirror's use.
 */
const USED_FILE = ".agent-hub-used";

function stampMirrorUse(alt: string): void {
  try {
    fs.writeFileSync(path.join(alt, USED_FILE), new Date().toISOString());
  } catch {
    // A missing stamp only makes the cleanup fall back to the mirror's own times.
  }
}

/** The last launch from a mirror: its stamp, else the newest of the hub's own files in it (a mirror older than the stamp). */
function mirrorLastUsed(alt: string): number {
  for (const f of [USED_FILE]) {
    try {
      return fs.lstatSync(path.join(alt, f)).mtimeMs;
    } catch {
      // Older mirror.
    }
  }
  let newest = 0;
  for (const f of [HOME_FILE, MANIFEST, path.join("config", "mcp_config.json"), "config.toml", "."]) {
    try {
      newest = Math.max(newest, fs.lstatSync(path.join(alt, f)).mtimeMs);
    } catch {
      // Not in this kind of mirror.
    }
  }
  return newest;
}

/** The Codex and agy mirrors under `profileDir` (`codex/<id>`, `agy/<id>`), real folders only, never a lock or its leftovers. */
export function listProfileMirrors(profileDir: string): { kind: "codex" | "agy"; dir: string }[] {
  const out: { kind: "codex" | "agy"; dir: string }[] = [];
  for (const kind of ["codex", "agy"] as const) {
    const root = path.join(profileDir, kind);
    let names: string[];
    try {
      if (!fs.lstatSync(root).isDirectory()) continue;
      names = fs.readdirSync(root);
    } catch {
      continue;
    }
    for (const name of names) {
      if (!/^[0-9a-f]{12}$/.test(name)) continue; // a lock, a rename in flight, or not the hub's
      const dir = path.join(root, name);
      try {
        const st = fs.lstatSync(dir);
        if (st.isDirectory() && !st.isSymbolicLink()) out.push({ kind, dir });
      } catch {
        // Gone.
      }
    }
  }
  return out;
}

/**
 * Why a mirror holds something of its own that removing it would lose, or null. Only names and file metadata are read,
 * never a file's contents. A sign-in file is safe to drop only when it is a hard link to the real home's (the same
 * file), so the real one keeps it: an own copy may hold a sign-in refreshed in the mirror alone. A `.mirror-only-*`
 * entry is something the CLI wrote in the mirror that the hub already set aside rather than delete.
 */
function mirrorOwnData(alt: string, realHome: string | undefined): string | null {
  let names: string[];
  try {
    names = fs.readdirSync(alt);
  } catch {
    return "it could not be listed";
  }
  const aside = names.find((n) => n.includes(".mirror-only-"));
  if (aside) return `it holds ${aside}, written by the CLI inside the mirror`;
  for (const name of names) {
    if (!/auth|cred|token|oauth|session.*\.json$/i.test(name)) continue;
    const file = path.join(alt, name);
    let st: fs.Stats;
    try {
      st = fs.lstatSync(file);
    } catch {
      continue;
    }
    if (!st.isFile()) continue;
    const real = realHome ? path.join(realHome, name) : undefined;
    const linked = real !== undefined && fs.existsSync(real) && sameFile(real, file);
    if (!linked && !(name === "auth.json" && realHome === undefined && hubLinkedAuth(alt, realHome))) {
      return `its ${name} is not a link to the real home's, so it may hold a sign-in of its own`;
    }
  }
  return null;
}

export interface MirrorCleanup {
  removed: boolean;
  /** Why it was kept, or what was (or would be) done. */
  reason: string;
  /** Set when the mirror was moved aside and its removal is the caller's (a folder of links, removed without following them). */
  trash?: string;
}

/**
 * Take an unused Codex or agy mirror out of the way, for the cleanup. Kept when it was launched from within
 * `olderThanMs`, when a live hub holds a Codex lease on it (the auth.json lease, R16-6), when `inUse` says a running
 * adapter was started with it, when its auth.json is not the hub's own link (a sign-in Codex refreshed or wrote there),
 * or when another hub holds its lock (a build in progress). Under the lock the mirror is renamed aside, so a hub that
 * launches at that moment builds a fresh one, and the leases are checked once more on the moved folder: a lease taken in
 * between puts it back. The caller removes the moved folder without following its links.
 */
export function takeUnusedMirror(
  alt: string,
  opts: { olderThanMs: number; now?: number; dryRun?: boolean; inUse?: (alt: string) => boolean },
): MirrorCleanup {
  const now = opts.now ?? Date.now();
  const age = now - mirrorLastUsed(alt);
  if (age < opts.olderThanMs) return { removed: false, reason: `launched from ${Math.floor(age / 86_400_000)} day(s) ago, within the retention` };
  if (liveLeases(alt).length > 0) return { removed: false, reason: "a live hub holds a lease on it (a Codex worker runs on it)" };
  if (opts.inUse?.(alt)) return { removed: false, reason: "a running adapter was started with it" };
  let realHome: string | undefined;
  try {
    realHome = fs.readFileSync(path.join(alt, HOME_FILE), "utf8").trim() || undefined;
  } catch {
    // An agy mirror, or a Codex mirror from before .agent-hub-home.
  }
  const own = mirrorOwnData(alt, realHome);
  if (own) return { removed: false, reason: own };
  if (opts.dryRun) return { removed: false, reason: `would remove: unused for ${Math.floor(age / 86_400_000)} day(s)` };
  const trash = `${alt}.lock.trash-${process.pid}-${Date.now().toString(36)}`;
  try {
    return withMirrorLock(alt, () => {
      if (liveLeases(alt).length > 0) return { removed: false, reason: "a live hub took a lease on it just now" };
      fs.renameSync(alt, trash);
      if (liveLeases(trash).length > 0) {
        try {
          fs.renameSync(trash, alt);
          return { removed: false, reason: "a live hub took a lease on it just now" };
        } catch {
          return { removed: false, reason: `a lease was taken while it was moved aside; left at ${trash}` };
        }
      }
      return { removed: true, reason: `unused for ${Math.floor(age / 86_400_000)} day(s)`, trash };
    }, 0);
  } catch (e) {
    if (e instanceof MirrorBusyError) return { removed: false, reason: "another hub holds its lock (a build in progress)" };
    return { removed: false, reason: `could not be moved aside: ${e instanceof Error ? e.message : String(e)}` };
  }
}
