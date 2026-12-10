import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { cmdInvocation, cmdLine } from "./win-cmd.js";

/**
 * First-run sign-in check: is a provider's CLI installed, and is it signed in. It asks the CLI's own status command and
 * reads its exit code and words; it never opens a credential file. A provider with no check here is simply not listed.
 */

export interface SigninCheck {
  /** Binary names to look for on PATH, first match wins. */
  bins: string[];
  /** Arguments of the CLI's own status command; none means only "installed" can be checked. */
  args?: string[];
  fix: string;
  install: string;
}

export const SIGNIN_CHECKS: Record<string, SigninCheck> = {
  claude: { bins: ["claude"], args: ["auth", "status"], fix: "claude auth login", install: "npm i -g @anthropic-ai/claude-code" },
  codex: { bins: ["codex"], args: ["login", "status"], fix: "codex login", install: "npm i -g @openai/codex" },
  cursor: { bins: ["cursor-agent", "agent"], args: ["status"], fix: "cursor-agent login", install: "see https://cursor.com/cli" },
  antigravity: { bins: ["agy"], fix: "agy", install: "see the Antigravity CLI install page" },
};

export interface Signin {
  provider: string;
  cli: string;
  installed: boolean;
  /** null: could not tell (no status command, or it did not answer). */
  signed_in: boolean | null;
  ok: boolean;
  /** One plain line for a person: what to run. Absent when ok. */
  fix?: string;
  detail?: string;
}

export interface Runner {
  (command: string, args: string[], timeoutMs: number): Promise<{ code: number | null; out: string; timedOut: boolean }>;
}

const run: Runner = (command, args, timeoutMs) =>
  new Promise((resolve) => {
    const shim = process.platform === "win32" && /\.(cmd|bat)$/i.test(command);
    const inv = shim ? cmdInvocation(cmdLine(command, args)) : { command, args, options: {} };
    let out = "";
    let timedOut = false;
    const child = spawn(inv.command, inv.args, { ...inv.options, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill();
    }, timeoutMs);
    const take = (d: Buffer) => {
      if (out.length < 8000) out += d.toString("utf8");
    };
    child.stdout.on("data", take);
    child.stderr.on("data", take);
    child.on("error", () => {
      clearTimeout(timer);
      resolve({ code: null, out, timedOut });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code, out, timedOut });
    });
  });

/** The first match of `names` on `pathValue`, trying Windows' own extension order. */
export function findOnPath(names: string[], pathValue = process.env.PATH ?? process.env.Path ?? ""): string | null {
  const exts = process.platform === "win32" ? [...(process.env.PATHEXT ?? ".COM;.EXE;.BAT;.CMD").toLowerCase().split(";").filter(Boolean), ""] : [""];
  for (const name of names) {
    for (const dir of pathValue.split(path.delimiter).filter(Boolean)) {
      for (const ext of exts) {
        const candidate = path.join(dir, name + ext);
        try {
          if (fs.statSync(candidate).isFile()) return candidate;
        } catch {
          /* next */
        }
      }
    }
  }
  return null;
}

/** Exit 0 counts as signed in unless the words or the JSON say otherwise (`claude auth status` prints `loggedIn`). */
function readAnswer(code: number | null, out: string): boolean {
  try {
    const j = JSON.parse(out) as { loggedIn?: unknown };
    if (typeof j.loggedIn === "boolean") return j.loggedIn;
  } catch {
    /* plain text */
  }
  return code === 0 && !/not (logged|signed) in|logged out|unauthenticated/i.test(out);
}

export async function checkSignin(
  provider: string,
  opts: { runner?: Runner; pathValue?: string; checks?: Record<string, SigninCheck>; timeoutMs?: number } = {},
): Promise<Signin | null> {
  const check = (opts.checks ?? SIGNIN_CHECKS)[provider];
  if (!check) return null;
  const bin = findOnPath(check.bins, opts.pathValue);
  const cli = check.bins[0];
  if (!bin) {
    return { provider, cli, installed: false, signed_in: false, ok: false, fix: `install ${cli}: ${check.install}, then run: ${check.fix}` };
  }
  if (!check.args) {
    return { provider, cli, installed: true, signed_in: null, ok: true, detail: `${cli} is installed; its sign-in is not checked (if it fails to start, run: ${check.fix})` };
  }
  const r = await (opts.runner ?? run)(bin, check.args, opts.timeoutMs ?? 8000);
  if (r.timedOut || r.code === null) {
    return { provider, cli, installed: true, signed_in: null, ok: true, detail: `${cli} did not answer its status command; if it fails to start, run: ${check.fix}` };
  }
  const signedIn = readAnswer(r.code, r.out);
  return signedIn
    ? { provider, cli, installed: true, signed_in: true, ok: true }
    : { provider, cli, installed: true, signed_in: false, ok: false, fix: `run: ${check.fix}` };
}

const TTL_MS = 60_000;
const cache = new Map<string, { at: number; value: Promise<Signin | null> }>();

/** Cached for a minute, so agent_status and a burst of dispatches ask each CLI once. */
export function signinOf(provider: string, now = Date.now()): Promise<Signin | null> {
  const hit = cache.get(provider);
  if (hit && now - hit.at < TTL_MS) return hit.value;
  const value = checkSignin(provider);
  cache.set(provider, { at: now, value });
  return value;
}
