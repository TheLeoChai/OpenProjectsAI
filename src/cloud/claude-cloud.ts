import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { defaultConfigPath } from "../remote/callers.js";
import { brief, fitsPtyCommandLine, lastJson, notEchoed, runCli, runInPty, screenTail, tooLongForArgv, type CliRunner } from "./exec.js";
import type { CloudProvider, CloudStarted } from "./types.js";

/**
 * Claude Code cloud sessions, for either account (comms-contract.md 2.1, 4.2).
 *
 * Summon: `claude --cloud "<prompt>"` from a checkout. Push a message in: `claude -p "<msg>" --cloud <id>`.
 * Creating a session is interactive only in Claude Code 2.1.335, proven by running every variant: piped, the
 * CLI refuses ("--cloud requires an interactive terminal"), and `-p` with `--cloud` and no id is refused too
 * ("--cloud cannot be combined with --print ... interactive only"). The way that works headlessly is to give the
 * CLI a real terminal: a Windows pseudo-console (ConPTY, `conpty-run.ps1`), script(1) elsewhere. The CLI then
 * creates the session, prints `Created cloud session`, the URL and `claude --teleport session_<id>`, and exits 0
 * by itself. Two things a daemon must know: the CLI also refuses to start in a folder Claude has not been told
 * to trust (its dialog defaults to "No, exit"), which the adapter detects and reports but never answers for
 * you; and the Claude Code session markers in the environment (CLAUDECODE, CLAUDE_CODE_*) are removed from
 * the child so it behaves as a fresh terminal session. `--dry-run` still prints the envelope and command.
 * Pushing into an existing session is separate and works headlessly: `claude -p "<msg>" --cloud <id>`.
 *
 * An account is a Claude config directory (`CLAUDE_CONFIG_DIR`); the variable is always set
 * explicitly, because a hub started from a session on a second account inherits that account's
 * directory and would otherwise summon on the wrong one.
 */

const home = () => os.homedir();

/** `~/.claude` is `main`, `~/.claude-second` is `second`: the contract's account ids. */
export function accountIdForDir(dir: string): string {
  const base = path.basename(dir.replace(/[\\/]+$/, ""));
  const m = /^\.claude-?(.*)$/.exec(base);
  return m && m[1] ? m[1] : "main";
}

/** Config directories by account id: the default location and every `~/.claude-*` directory that exists, plus any `CLAUDE_CONFIG_DIR` a provider entry in config.json sets. */
export function claudeAccountDirs(configPath = defaultConfigPath()): Record<string, string> {
  const dirs: Record<string, string> = { main: path.join(home(), ".claude") };
  try {
    for (const name of fs.readdirSync(home())) {
      if (/^\.claude-[\w.-]+$/.test(name) && fs.statSync(path.join(home(), name), { throwIfNoEntry: false })?.isDirectory()) dirs[accountIdForDir(name)] = path.join(home(), name);
    }
  } catch {
    // An unreadable home: the main profile stands.
  }
  try {
    const raw = JSON.parse(fs.readFileSync(configPath, "utf8")) as { providers?: Record<string, { env?: Record<string, string> }> };
    for (const p of Object.values(raw.providers ?? {})) {
      const dir = p?.env?.CLAUDE_CONFIG_DIR;
      if (!dir) continue;
      const resolved = dir.startsWith("~") ? path.join(home(), dir.slice(1)) : dir;
      dirs[accountIdForDir(resolved)] = resolved;
    }
  } catch {
    // No config file, or not JSON: the defaults stand.
  }
  return dirs;
}

export function claudeEnvFor(account: string, configPath?: string): Record<string, string> {
  const dir = claudeAccountDirs(configPath)[account];
  if (!dir) throw new Error(`unknown Claude account "${account}"; known: ${Object.keys(claudeAccountDirs(configPath)).join(", ")}`);
  return { CLAUDE_CONFIG_DIR: dir };
}

const CLAUDE_ID_CHAR = "[A-Za-z0-9_-]";

/** A lookahead refusing every session id the prompt names, so the terminal's echo of the prompt never reads as the created session. */
function notInPrompt(prompt: string): string {
  const ids = [...prompt.matchAll(/claude\.ai\/code\/([A-Za-z0-9_-]+)|((?:session|cse)_[A-Za-z0-9]+)/g)].map((m) => m[1] ?? m[2]);
  return notEchoed(ids, CLAUDE_ID_CHAR);
}

/**
 * The session id and URL out of whatever `claude --cloud` printed: JSON when it gave JSON, the URL pattern otherwise.
 * An id that `prompt` names is never taken, and the last match wins: the screen shows the echoed prompt first.
 */
export function parseClaudeCloudOutput(stdout: string, prompt = ""): { cloudSessionId: string | null; url: string | null } {
  const skip = notInPrompt(prompt);
  const fresh = (id: string | null | undefined) => (id && new RegExp(`^${skip}`).test(id) ? id : null);
  const last = (re: string) => [...stdout.matchAll(new RegExp(re, "g"))].at(-1);
  const j = lastJson(stdout);
  const fromJson = (k: string) => (typeof j?.[k] === "string" && j[k] ? (j[k] as string) : null);
  const urlId = (u: string | null) => (u ? fresh(/\/([A-Za-z0-9_-]+)$/.exec(u)?.[1]) : null);
  const jsonUrl = fromJson("url");
  const url = (urlId(jsonUrl) ? jsonUrl : null) ?? last(`https://claude\\.ai/code/${skip}${CLAUDE_ID_CHAR}+`)?.[0] ?? null;
  const id =
    fresh(fromJson("session_id")) ??
    fresh(fromJson("sessionId")) ??
    urlId(url) ??
    // Only the CLI's own "claude --teleport <id>" hint, never a bare session_ word: terminal output echoes the prompt,
    // and a prompt that mentions the tool session_whoami must not read as a session id.
    last(`--teleport\\s+${skip}((?:session|cse)_[A-Za-z0-9]+)`)?.[1] ??
    null;
  return { cloudSessionId: id, url };
}

/** Names to remove from the child's environment: Claude Code's own session markers and API settings, never the account directory. */
export function claudeEnvToScrub(env: NodeJS.ProcessEnv = process.env): string[] {
  return Object.keys(env).filter((k) => k !== "CLAUDE_CONFIG_DIR" && (/^(CLAUDE|ANTHROPIC)_/i.test(k) || k === "CLAUDECODE"));
}

/** What `claude --cloud` prints once the session exists (the URL), as a regex source that never matches the echoed prompt's own ids. */
export function claudeCloudCreated(prompt: string): string {
  return `claude\\.ai/code/${notInPrompt(prompt)}(?:session|cse)_[A-Za-z0-9]+`;
}

/**
 * Where an account keeps its own state (trust decisions, onboarding): the default account, `~/.claude`, keeps it in
 * `~/.claude.json`; any other account keeps it in `.claude.json` inside its config folder. (Checked on a real machine:
 * a folder trusted in `~/.claude.json` is trusted with CLAUDE_CONFIG_DIR set to `~/.claude` too.)
 */
export function claudeStateFile(configDir: string): string {
  const same = path.resolve(configDir).toLowerCase() === path.resolve(path.join(home(), ".claude")).toLowerCase();
  return same ? path.join(home(), ".claude.json") : path.join(configDir, ".claude.json");
}

/**
 * A folder the way Claude writes it as a `projects` key: resolved, forward slashes on Windows, no trailing separator.
 * Case is kept as given, because Claude keys on the working directory string it was started with and compares keys
 * case-sensitively (checked live with Claude Code 2.1.336 on Windows: a key differing only in case, or written with
 * backslashes, does not count). The hub starts Claude with the same `cwd` string it checks here.
 */
const folderKey = (p: string) => {
  const k = path.resolve(p);
  return process.platform === "win32" ? k.replace(/\\/g, "/") : k;
};

/**
 * The folder Claude records trust for when it starts in `cwd`: `cwd` with every junction and symbolic link in it
 * resolved, the way Node's `fs.realpathSync` does it. That keeps the case and the 8.3 short names of the parts that are
 * not links, and a link's part becomes its target. Checked live with Claude Code 2.1.336 on Windows and throwaway
 * config folders: started in `<link>\x` (link `jn` -> `real`) Claude shows and stores `real/x`, so a key for `jn` does
 * not count and a key for `real` does; a lower-case or 8.3 cwd that crosses no link is kept as given. `realpathSync.native`
 * would also rewrite case and short names, which Claude does not. A folder that cannot be resolved is used as given.
 */
export function claudeTrustFolder(cwd: string): string {
  try {
    return fs.realpathSync(path.resolve(cwd));
  } catch {
    return path.resolve(cwd);
  }
}

/**
 * The git checkout `dir` belongs to, found as Claude finds it: the nearest folder upward holding a `.git` entry
 * (a folder, or the file a worktree or submodule has). `main` is the main checkout's root for a linked worktree
 * (from the worktree's `commondir`), otherwise the checkout itself. Null outside a repository.
 */
function gitCheckout(dir: string): { top: string; main: string } | null {
  for (let d = path.resolve(dir); ; ) {
    const dotGit = path.join(d, ".git");
    let st: fs.Stats | undefined;
    try {
      // Followed, as Claude follows a `.git` link: a linked `.git` still marks the checkout root.
      st = fs.statSync(dotGit);
    } catch {
      st = undefined;
    }
    if (st?.isDirectory()) return { top: d, main: d };
    if (st?.isFile()) {
      let main = d;
      try {
        const gitdir = /^gitdir:\s*(.+?)\s*$/m.exec(fs.readFileSync(dotGit, "utf8"))?.[1];
        if (gitdir) {
          const gd = path.resolve(d, gitdir);
          const common = path.resolve(gd, fs.readFileSync(path.join(gd, "commondir"), "utf8").trim());
          // Claude only takes the main root from a real linked worktree: the gitdir sits in `<common>/worktrees/`
          // and its `gitdir` file points back at this checkout's `.git`. A `.git` file that merely names another
          // repository (a copied or crafted one) leaves the checkout as its own root.
          const back = path.resolve(gd, fs.readFileSync(path.join(gd, "gitdir"), "utf8").trim());
          const real = (p: string) => fs.realpathSync.native(p);
          if (
            path.basename(common) === ".git" &&
            path.dirname(gd) === path.join(common, "worktrees") &&
            real(back) === path.join(real(d), ".git")
          )
            main = path.dirname(common);
        }
      } catch {
        // No commondir (a submodule) or an unreadable link: the checkout is its own root.
      }
      return { top: d, main };
    }
    const up = path.dirname(d);
    if (up === d) return null;
    d = up;
  }
}

/**
 * Whether Claude has been told to trust `cwd`, read (never written) from the account's state file. This follows
 * Claude Code's own rule (its startup check, confirmed live with sandbox profiles on Claude Code 2.1.336): the folder
 * counts as trusted when a trusted record exists for
 *  - the folder itself, or any folder above it, but inside a git checkout the search stops at that checkout's root,
 *    so a trusted folder above a repository does not cover the repository; or
 *  - the main checkout's root, when the folder is in a repository or in one of its linked worktrees.
 * A sibling folder never counts. `unknown` means the file could not be read, and the caller should just try and read
 * the screen instead.
 */
export function claudeFolderTrust(stateFile: string, cwd: string): "trusted" | "untrusted" | "unknown" {
  let projects: Record<string, { hasTrustDialogAccepted?: boolean }> | undefined;
  try {
    projects = (JSON.parse(fs.readFileSync(stateFile, "utf8")) as { projects?: typeof projects }).projects;
  } catch {
    return "unknown";
  }
  const trusted = (folder: string) => Object.hasOwn(projects ?? {}, folderKey(folder)) && projects?.[folderKey(folder)]?.hasTrustDialogAccepted === true;
  // Links in the working directory are resolved first, as Claude does. The main checkout root read from a worktree's
  // `.git` file is then compared as written there, not resolved: live, a worktree whose `.git` names its repository
  // through a junction is trusted by a key for the junction path and not by one for the real path.
  const start = claudeTrustFolder(cwd);
  const repo = gitCheckout(start);
  if (repo && trusted(repo.main)) return "trusted";
  for (let d = start; ; ) {
    if (trusted(d)) return "trusted";
    if (repo && d === repo.top) break;
    const up = path.dirname(d);
    if (up === d) break;
    d = up;
  }
  return "untrusted";
}

/** The exact commands that fix an untrusted folder, for the shell in use. The hub never answers the dialog itself. */
export function claudeTrustCommand(account: string, configDir: string, cwd: string): string {
  const isDefault = path.resolve(configDir).toLowerCase() === path.resolve(path.join(home(), ".claude")).toLowerCase();
  // The folder Claude will record (links resolved), so what the user answers there is what the next summon finds.
  const folder = claudeTrustFolder(cwd);
  if (process.platform === "win32") {
    return `cd "${folder}"; ${isDefault ? "" : `$env:CLAUDE_CONFIG_DIR = "${configDir}"; `}claude`;
  }
  return `cd "${folder}" && ${isDefault ? "" : `CLAUDE_CONFIG_DIR="${configDir}" `}claude`;
}

function trustMessage(account: string, configDir: string, cwd: string): string {
  // Named as Claude will store it: sent to the link, the user would trust the target while the hub checked the link.
  const folder = claudeTrustFolder(cwd);
  const via = path.resolve(cwd) === folder ? "" : ` (where ${cwd} leads through a junction or symbolic link; Claude records the resolved folder)`;
  return (
    `Claude account "${account}" does not trust ${folder}${via}. Trust is a one-time decision that only you make. A trusted parent folder counts only up to the root of a git checkout, and a worktree counts as trusted when its main checkout is. ` +
    `Run this once, choose "Yes, I trust this folder", then exit with /exit: ${claudeTrustCommand(account, configDir, folder)}. ` +
    "Then summon again. The hub never answers that dialog for you."
  );
}

/** What a stopped `claude --cloud` screen is asking for, in words that say what to do, or the last lines of the screen if it is none of the known ones. */
export function classifyClaudeScreen(screen: string, ctx: { account: string; configDir: string; cwd: string }): { message: string; blocker: boolean } {
  if (/Quick safety check|Accessing workspace/i.test(screen)) return { message: trustMessage(ctx.account, ctx.configDir, ctx.cwd), blocker: true };
  if (/MCP server|\.mcp\.json/i.test(screen) && /(approve|trust|enable|use this|allow)/i.test(screen)) {
    return {
      message:
        `Claude is asking whether to use the MCP servers in ${ctx.cwd}\\.mcp.json (a one-time, per folder choice). Run this once, answer the question, then exit with /exit: ${claudeTrustCommand(ctx.account, ctx.configDir, ctx.cwd)}. Then summon again.`,
      blocker: true,
    };
  }
  if (/Select login method|Paste code here|Browser didn't open|Please run \/login|Not logged in|Invalid API key|Choose the text style|Let's get started/i.test(screen)) {
    return {
      message: `Claude account "${ctx.account}" (${ctx.configDir}) is not signed in or has not finished first-run setup. Run claude with that account once and finish it: ${claudeTrustCommand(ctx.account, ctx.configDir, ctx.cwd)}.`,
      blocker: true,
    };
  }
  return { message: `Claude stopped without creating a session. Its screen ended with: ${screenTail(screen)}`, blocker: false };
}

/** Decides whether a folder is trusted for an account; the default reads the account's state file. */
export type ClaudeTrustCheck = (account: string, configDir: string, cwd: string) => "trusted" | "untrusted" | "unknown";

const readTrust: ClaudeTrustCheck = (_account, configDir, cwd) => claudeFolderTrust(claudeStateFile(configDir), cwd);

export function claudeCloud(run: CliRunner = runCli, configPath?: string, pty: CliRunner = runInPty, trust: ClaudeTrustCheck = readTrust): CloudProvider {
  return {
    key: "claude",
    accounts: () => Object.keys(claudeAccountDirs(configPath)),
    configDirFor: (account) => claudeAccountDirs(configPath)[account],
    start_cloud: {
      supported: true,
      mechanism: "claude --cloud <prompt> under a pseudo-terminal (ConPTY on Windows; script(1) elsewhere, UNVERIFIED)",
      // Verified live on Windows: created a session and returned its id.
      verified: "confirmed",
      run: async (spec) => {
        const args = ["--cloud", spec.prompt];
        if (spec.environmentId) args.push("--environment", spec.environmentId);
        const configDir = claudeAccountDirs(configPath)[spec.account];
        const refuse = (detail: string): CloudStarted => ({ ok: false, cloudSessionId: null, url: null, unavailable: true, detail });
        // Creating a session takes the task only as an argument: `claude --cloud "<task>"` is the documented form, the CLI
        // refuses `--cloud` with `--print` when creating, and only a follow-up to an existing session reads stdin
        // (code.claude.com/docs/en/claude-code-on-the-web). Over the command-line limit nothing could start: say so first.
        if (!fitsPtyCommandLine("claude", args)) {
          return refuse(tooLongForArgv("task", spec.prompt.length, "claude --cloud", "creating a cloud session reads no stdin; only a follow-up to an existing session does"));
        }
        // Fail at once, without starting anything, when the account's own state says the folder is not trusted.
        if (configDir && trust(spec.account, configDir, spec.cwd) === "untrusted") {
          return refuse(trustMessage(spec.account, configDir, spec.cwd));
        }
        const opts = {
          env: claudeEnvFor(spec.account, configPath),
          unsetEnv: claudeEnvToScrub(),
          cwd: spec.cwd,
          timeoutMs: 120_000,
          // A program waiting for a person shows a screen and then nothing: give up after 25 quiet seconds, not 120.
          idleSec: 25,
          stopOnMatch: claudeCloudCreated(spec.prompt),
        };
        const viaPty = await pty("claude", args, opts);
        if (!viaPty.notFound) {
          const text = viaPty.stdout + viaPty.stderr;
          const parsed = parseClaudeCloudOutput(text, spec.prompt);
          if (parsed.cloudSessionId) return { ok: true, ...parsed, detail: "created under a pseudo-terminal" };
          if (viaPty.code === 126 || viaPty.spawnError) return refuse(brief({ ...viaPty, stdout: text }));
          const why = classifyClaudeScreen(text, { account: spec.account, configDir: configDir ?? "", cwd: spec.cwd });
          return { ok: false, cloudSessionId: null, url: null, unavailable: why.blocker, detail: why.message };
        }
        // No pseudo-terminal helper on this machine: try the plain run, which says exactly why it cannot work.
        const r = await run("claude", args, { env: opts.env, unsetEnv: opts.unsetEnv, cwd: spec.cwd, timeoutMs: 90_000 });
        const needsTty = /requires an interactive terminal/i.test(r.stderr + r.stdout);
        const way = ' (no pseudo-terminal helper here; run `claude --cloud "<prompt>"` in a terminal: `node dist/cloud/cli.js summon --dry-run` prints it)';
        const out: CloudStarted = {
          ok: false,
          cloudSessionId: null,
          url: null,
          detail: needsTty ? brief(r) + way : brief(r),
          unavailable: r.notFound || needsTty || r.spawnError !== undefined,
        };
        if (r.code !== 0 || r.notFound) return out;
        const parsed = parseClaudeCloudOutput(r.stdout, spec.prompt);
        return { ...out, ...parsed, ok: parsed.cloudSessionId !== null || parsed.url !== null };
      },
    },
    cloud_deliver: {
      supported: true,
      mechanism: "claude -p --cloud <session id>, the message on stdin",
      verified: "confirmed", // verified live on Windows: {"ok":true,"session_id":...}
      run: async (spec) => {
        // On stdin, not the command line (Windows caps it at 32,767 characters; audit round 10 F1). Documented:
        // `echo "your message" | claude -p --cloud <session-id>` (code.claude.com/docs/en/claude-code-on-the-web).
        const r = await run("claude", ["-p", "--cloud", spec.cloudSessionId, "--output-format", "json"], {
          env: claudeEnvFor(spec.account, configPath),
          unsetEnv: claudeEnvToScrub(),
          timeoutMs: 90_000,
          input: spec.message,
        });
        // As the provider module's cloud_push: only a refused binary is final; any other start failure is retried in the ladder's bound.
        if (r.spawnError) {
          return { ok: false, ...(r.refused ? { permanent: true } : { notStarted: true }), detail: `claude could not be started (${brief(r, 600)}); nothing was sent to the cloud session` };
        }
        return { ok: r.code === 0, detail: r.code === 0 ? "queued into the cloud session" : brief(r) };
      },
    },
    callback: "mcp_over_tunnel",
    needs: [
      "claude auth login on each account",
      "a cloud environment per account with the hub hostname in its allowed domains",
      "environment secrets AGENT_HUB_CF_ID, AGENT_HUB_CF_SECRET, AGENT_HUB_REMOTE_TOKEN",
      "the repository's branch pushed, with the committed .mcp.json from templates/mcp.json",
    ],
  };
}
