/**
 * The commands inside one shell command line, for policy rules (docs/design/next-phase.md, section 1).
 *
 * Not a shell interpreter. It finds the commands an agent's line runs, in the spellings agents produce, so a rule
 * written as `^git\s+push\b` sees `git -C /repo push`, `git.exe push`, `GIT_TRACE=0 git push`, `& git push`,
 * `(git push)`, `bash -lc 'git push'`, `powershell -NoLogo -Command "git push"` and `cmd /d /c git push` alike:
 *
 * - the line is split on `&&`, `||`, `;`, `|`, a single `&`, newlines, parentheses, braces and backticks outside quotes
 *   (`2>&1` and `&>` are redirections, not separators);
 * - each piece is tokenised, and a canonical form is built: leading env assignments, `env`/`sudo`/`nohup`/`time`/
 *   `command`/`exec`/`nice` and PowerShell's `&` and `.` are dropped, the program is its lower-case base name without a
 *   path or `.exe`/`.cmd`/`.bat`/`.ps1`/`.com`, and git's and gh's global options (`-C <dir>`, `-c <k=v>`,
 *   `--git-dir`, `-R <repo>`...) are skipped;
 * - wrappers are unwrapped recursively: sh, bash, zsh, dash, ksh with any short-option cluster holding `c` (`-c`,
 *   `-lc`, `-ic`); pwsh and powershell with `-Command` (or a prefix of it) after any other options, `-EncodedCommand`
 *   (decoded), or a bare command; cmd with `/c` or `/k` after `/d`, `/s`, `/q` and the like; `Invoke-Expression`/`iex`.
 *
 * A rule is matched against the raw pieces and the canonical forms, so splitting too much only adds strings to match.
 * It also follows `cd` (and `pushd`, `Set-Location`) to resolve later relative paths, so `cd ~/.codex && cat
 * auth.json` touches `~/.codex/auth.json`.
 */

/** Split `line` at separators outside single or double quotes. */
function splitTop(line: string): string[] {
  const out: string[] = [];
  let cur = "";
  let quote: string | null = null;
  const flush = () => {
    out.push(cur);
    cur = "";
  };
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
      flush();
      i++;
      continue;
    }
    if (c === "&") {
      // `2>&1`, `>&2` and `&>file` are redirections.
      if (line[i - 1] === ">" || line[i + 1] === ">") {
        cur += c;
        continue;
      }
      flush();
      continue;
    }
    if (c === "$" && line[i + 1] === "(") {
      flush();
      i++;
      continue;
    }
    if (";|\n\r(){}`".includes(c)) {
      flush();
      continue;
    }
    cur += c;
  }
  flush();
  return out.map((s) => s.trim()).filter(Boolean);
}

/** Words of one command, quotes removed. A backslash is kept as is (Windows paths), except `\"` inside double quotes. */
export function tokenize(s: string): string[] {
  const out: string[] = [];
  let cur = "";
  let has = false;
  let quote: string | null = null;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (quote) {
      if (c === "\\" && quote === '"' && s[i + 1] === '"') {
        cur += '"';
        i++;
      } else if (c === quote) quote = null;
      else cur += c;
      continue;
    }
    if (c === '"' || c === "'") {
      quote = c;
      has = true;
      continue;
    }
    if (/\s/.test(c)) {
      if (has || cur) out.push(cur);
      cur = "";
      has = false;
      continue;
    }
    cur += c;
    has = true;
  }
  if (has || cur) out.push(cur);
  return out;
}

/** The program name of a command, without a path or a `.exe`/`.cmd` suffix, lower case: `C:\x\az.cmd` is `az`. */
export function programOf(command: string): string {
  const first = tokenize(command.trim())[0] ?? "";
  return programName(first);
}

function programName(token: string): string {
  const base = token.split(/[\\/]/).pop() ?? "";
  return base.replace(/\.(exe|cmd|bat|ps1|com)$/i, "").toLowerCase();
}

const PREFIX_PROGRAMS = new Set(["env", "sudo", "nohup", "time", "command", "exec", "nice", "builtin", "stdbuf", "timeout"]);
const PREFIX_VALUE_OPTS = new Set(["-u", "-g", "-n", "-C", "-k", "-s", "--unset", "--user", "--group"]);
const SH = new Set(["sh", "bash", "zsh", "dash", "ksh", "ash"]);
const PWSH = new Set(["pwsh", "powershell", "pwsh-preview"]);
const PWSH_VALUE_OPTS = /^-(executionpolicy|ex|ep|windowstyle|w|workingdirectory|wd|configurationname|config|outputformat|o|of|inputformat|if|in|version|v|psconsolefile|settingsfile|custompipename)$/i;
const GIT_VALUE_OPTS = new Set(["-C", "-c", "--git-dir", "--work-tree", "--namespace", "--config-env", "--super-prefix", "--exec-path", "--list-cmds", "--attr-source"]);
const GH_VALUE_OPTS = new Set(["-R", "--repo", "--hostname"]);
const CD = new Set(["cd", "chdir", "pushd", "set-location", "sl", "push-location"]);

/** Drop leading env assignments, prefix programs (with their options) and PowerShell's call and dot operators. */
function stripPrefixes(tokens: string[]): string[] {
  const t = [...tokens];
  for (;;) {
    if (!t.length) return t;
    if (t[0] === "&" || t[0] === ".") {
      t.shift();
      continue;
    }
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(t[0])) {
      t.shift();
      continue;
    }
    if (PREFIX_PROGRAMS.has(programName(t[0])) && t.length > 1) {
      const prog = programName(t[0]);
      t.shift();
      while (t.length > 1 && (t[0].startsWith("-") || (prog === "timeout" && /^\d/.test(t[0])))) {
        const o = t.shift()!;
        if (PREFIX_VALUE_OPTS.has(o) && t.length > 1) t.shift();
      }
      continue;
    }
    return t;
  }
}

function skipOptions(rest: string[], valueOpts: Set<string>): string[] {
  const r = [...rest];
  while (r.length && r[0].startsWith("-") && r[0] !== "-" && r[0] !== "--") {
    const o = r.shift()!;
    if (valueOpts.has(o) && !o.includes("=")) r.shift();
  }
  if (r[0] === "--") r.shift();
  return r;
}

/** The script a wrapper runs, or null when `tokens` is not a wrapper. */
function wrappedScript(program: string, rest: string[]): string | null {
  if (SH.has(program)) {
    for (let i = 0; i < rest.length; i++) {
      const o = rest[i];
      if (!o.startsWith("-") || o.startsWith("--")) {
        if (o.startsWith("--")) continue;
        return null; // a script file, not -c
      }
      if (/^-[A-Za-z]*c[A-Za-z]*$/.test(o)) return rest[i + 1] ?? null;
      if (o === "-o" || o === "-O") i++;
    }
    return null;
  }
  if (PWSH.has(program)) {
    for (let i = 0; i < rest.length; i++) {
      const o = rest[i];
      if (/^-(c|co|com|comm|comma|comman|command)$/i.test(o)) return rest.slice(i + 1).join(" ");
      if (/^-(e|ec|en|enc|enco|encod|encode|encoded|encodedcommand)$/i.test(o)) {
        try {
          return Buffer.from(rest[i + 1] ?? "", "base64").toString("utf16le");
        } catch {
          return null;
        }
      }
      if (/^-(f|file)$/i.test(o)) return null;
      if (PWSH_VALUE_OPTS.test(o)) {
        i++;
        continue;
      }
      if (o.startsWith("-")) continue;
      // powershell.exe runs a bare argument as a command.
      return rest.slice(i).join(" ");
    }
    return null;
  }
  if (program === "cmd") {
    for (let i = 0; i < rest.length; i++) {
      const m = /^\/([ck])(.*)$/i.exec(rest[i]);
      if (m) return [m[2], ...rest.slice(i + 1)].filter(Boolean).join(" ");
      if (!rest[i].startsWith("/")) return null;
    }
    return null;
  }
  if (program === "invoke-expression" || program === "iex") return rest.join(" ") || null;
  if (program === "wsl") {
    const r = [...rest];
    while (r.length && r[0].startsWith("-")) {
      const o = r.shift()!;
      if (o === "-e" || o === "--exec") return r.join(" ");
      if (["-d", "--distribution", "-u", "--user", "--cd"].includes(o)) r.shift();
    }
    return r.join(" ") || null;
  }
  return null;
}

/** The canonical form of one command: `git -C /x push origin main` is `git push origin main`. */
export function canonical(tokens: string[]): { program: string; args: string[]; text: string } {
  const t = stripPrefixes(tokens);
  const program = t.length ? programName(t[0]) : "";
  let args = t.slice(1);
  if (program === "git") args = skipOptions(args, GIT_VALUE_OPTS);
  if (program === "gh") args = skipOptions(args, GH_VALUE_OPTS);
  return { program, args, text: [program, ...args].join(" ").trim() };
}

const ABSOLUTE = /^([A-Za-z]:[\\/]|[\\/]|~|\$|%)/;

function resolve(cwd: string | undefined, p: string): string {
  if (!cwd || ABSOLUTE.test(p)) return p;
  return `${cwd.replace(/[\\/]+$/, "")}/${p.replace(/^\.[\\/]/, "")}`;
}

export interface ShellAnalysis {
  /** Raw pieces and canonical forms, unwrapped scripts included. */
  commands: string[];
  /** Arguments of every command, as written and resolved against the working directory `cd` set. */
  paths: string[];
}

/** The commands and paths of a shell line. `cwd` is where it starts (the session's or the tool's working folder). */
export function analyzeShell(line: string, cwd?: string, depth = 5): ShellAnalysis {
  const commands: string[] = [];
  const paths: string[] = [];
  let dir = cwd;
  for (const piece of splitTop(line)) {
    commands.push(piece);
    const c = canonical(tokenize(piece));
    if (!c.program) continue;
    commands.push(c.text);
    if (CD.has(c.program)) {
      const a = c.args.filter((x, i, all) => !x.startsWith("-") || /^-(path|literalpath)$/i.test(all[i - 1] ?? ""));
      const target = a.find((x) => !/^-/.test(x));
      if (target) {
        dir = resolve(dir, target);
        paths.push(target, dir);
      }
      continue;
    }
    for (const arg of c.args) {
      if (arg.startsWith("-") && !arg.includes("=")) continue;
      const value = arg.includes("=") && arg.startsWith("-") ? arg.slice(arg.indexOf("=") + 1) : arg;
      paths.push(value);
      const r = resolve(dir, value);
      if (r !== value) paths.push(r);
    }
    const script = depth > 0 ? wrappedScript(c.program, c.args) : null;
    if (script) {
      const inner = analyzeShell(script, dir, depth - 1);
      commands.push(...inner.commands);
      paths.push(...inner.paths);
    }
  }
  return { commands: [...new Set(commands)], paths: [...new Set(paths)] };
}

/** The commands in a shell line (raw pieces and canonical forms), wrappers unwrapped. */
export function shellCommands(line: string, depth = 5): string[] {
  return analyzeShell(line, undefined, depth).commands;
}
