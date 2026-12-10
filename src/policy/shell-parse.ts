/**
 * The commands inside one shell command line, for policy rules (the next-phase design, section 1).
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

interface Piece {
  text: string;
  /** The piece's output goes into the next piece through a single `|`. */
  piped: boolean;
}

/** Split `line` at separators outside single or double quotes. */
function splitTop(line: string): Piece[] {
  const out: Piece[] = [];
  let cur = "";
  let quote: string | null = null;
  const flush = (piped = false) => {
    out.push({ text: cur, piped });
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
    if ((c === "$" && line[i + 1] === "{") || (c === "{" && line[i + 1] === "}")) {
      // `${HOME}` and `${a}.b` are words, and `{}` is xargs' and find's placeholder; neither separates commands. A
      // substitution inside `${ }` is still found by substitutions().
      let depth = 0;
      let j = c === "{" ? i : i + 1;
      for (; j < line.length; j++) {
        if (line[j] === "{") depth++;
        else if (line[j] === "}" && --depth === 0) break;
      }
      cur += line.slice(i, j + 1);
      i = j;
      continue;
    }
    if (c === "@" && line[i + 1] === "(") {
      // PowerShell's @( ): an array argument (`-ArgumentList @('push','origin')`) stays in its word. Its inside is also
      // read as commands, because @( ) runs what it holds (substitutions).
      let depth = 0;
      let j = i + 1;
      for (; j < line.length; j++) {
        if (line[j] === "(") depth++;
        else if (line[j] === ")" && --depth === 0) break;
      }
      cur += line.slice(i, j + 1);
      i = j;
      continue;
    }
    if (c === "|") {
      flush(true);
      continue;
    }
    if (";\n\r(){}`".includes(c)) {
      flush();
      continue;
    }
    cur += c;
  }
  flush();
  return out.map((p) => ({ text: p.text.trim(), piped: p.piped })).filter((p) => p.text);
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

const PREFIX_PROGRAMS = new Set(["env", "sudo", "nohup", "time", "command", "exec", "nice", "builtin", "stdbuf", "timeout", "xargs", "doas", "caffeinate", "ionice", "watch", "parallel", "chrt", "taskset", "unbuffer", "torsocks"]);
const PREFIX_VALUE_OPTS = new Set(["-u", "-g", "-n", "-C", "-k", "-s", "--unset", "--user", "--group", "-I", "-L", "-P", "-d", "-a", "-E", "--max-args", "--max-procs", "--delimiter", "--arg-file", "--replace", "-c", "-j", "--jobs", "--interval", "--class", "--classdata"]);
/** A PowerShell assignment or cast before a command: `$out =`, `$x +=`, `[string]$x =`, `$null =`, `[void]`. */
const PS_TARGET = /^(\[[^\]]+\])*\$[\w:{}?]+(?:\.[\w]+|\[[^\]]*\])*$/;
const PS_MEMBER = /^(?:\.\w+|\[[^\]]*\])+$/;
const PS_ASSIGN = /^[+\-*/%?]?=$/;
/** Shell words that come before a command: `if git push; then`, `do git push`, `! git push`. */
const KEYWORDS = new Set(["if", "then", "elif", "else", "do", "while", "until", "!", "{", "coproc", "foreach", "-and", "-or"]);
const SH = new Set(["sh", "bash", "zsh", "dash", "ksh", "ash"]);
const PWSH = new Set(["pwsh", "powershell", "pwsh-preview"]);
const PWSH_VALUE_NAMES = ["executionpolicy", "windowstyle", "workingdirectory", "configurationname", "outputformat", "inputformat", "version", "psconsolefile", "settingsfile", "custompipename", "configurationfile"];
const PWSH_VALUE_ALIASES = new Set(["ep", "ex", "w", "wd", "o", "of", "if", "in", "v", "config"]);

/**
 * What a pwsh or powershell option is. PowerShell takes any unambiguous prefix of a parameter name (`-exec`, `-execu`
 * and `-ExecutionPolicy` are one option), so names are matched by prefix, `-Command` first (the stricter reading).
 */
function pwshOption(o: string): "command" | "encoded" | "file" | "value" | "switch" {
  const name = o.replace(/^-+/, "").replace(/:.*$/, "").toLowerCase();
  if (!name) return "switch";
  if ("command".startsWith(name)) return "command";
  if (name === "e" || name === "ec" || (name.length >= 2 && "encodedcommand".startsWith(name))) return "encoded";
  if ("file".startsWith(name)) return "file";
  if (PWSH_VALUE_ALIASES.has(name) || (name.length >= 2 && PWSH_VALUE_NAMES.some((n) => n.startsWith(name)))) return "value";
  return "switch";
}
const GIT_VALUE_OPTS = new Set(["-C", "-c", "--git-dir", "--work-tree", "--namespace", "--config-env", "--super-prefix", "--exec-path", "--list-cmds", "--attr-source"]);
const GH_VALUE_OPTS = new Set(["-R", "--repo", "--hostname"]);
const CD = new Set(["cd", "chdir", "pushd", "set-location", "sl", "push-location"]);

/** Drop leading env assignments, prefix programs (with their options) and PowerShell's call and dot operators. */
function stripPrefixes(tokens: string[]): string[] {
  const t = [...tokens];
  for (;;) {
    if (!t.length) return t;
    if (t[0] === "&" || t[0] === "." || KEYWORDS.has(t[0])) {
      t.shift();
      continue;
    }
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(t[0])) {
      t.shift();
      continue;
    }
    // `($a).b = git push`: the parenthesis split off `$a`, so what is left is `.b` or `[0]`, then the assignment.
    if (PS_MEMBER.test(t[0]) && t.length > 2 && PS_ASSIGN.test(t[1])) {
      t.splice(0, 2);
      continue;
    }
    const memberGlued = /^(?:\.\w+|\[[^\]]*\])+[+\-*/%?]?=(.*)$/.exec(t[0]);
    if (memberGlued && t.length > 1) {
      if (memberGlued[1]) t[0] = memberGlued[1];
      else t.shift();
      continue;
    }
    if (PS_TARGET.test(t[0]) && t.length > 2 && PS_ASSIGN.test(t[1])) {
      t.splice(0, 2);
      continue;
    }
    const glued = /^(?:\[[^\]]+\])*\$[\w:{}?]+(?:\.[\w]+|\[[^\]]*\])*[+\-*/%?]?=(.*)$/.exec(t[0]);
    if (glued && t.length > 1) {
      // `$out=git push` or `$out= git push`: what follows the = is the command.
      if (glued[1]) t[0] = glued[1];
      else t.shift();
      continue;
    }
    if (/^(\[[^\]]+\])+$/.test(t[0]) && t.length > 1) {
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
      if (o.startsWith("-") || o.startsWith("/")) {
        const kind = pwshOption(o.startsWith("/") ? `-${o.slice(1)}` : o);
        if (kind === "command") return rest.slice(i + 1).join(" ");
        if (kind === "encoded") {
          try {
            return Buffer.from(rest[i + 1] ?? "", "base64").toString("utf16le");
          } catch {
            return null;
          }
        }
        if (kind === "file") return null;
        if (kind === "value" && !o.includes(":")) i++;
        continue;
      }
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
  if (program === "invoke-expression" || program === "iex") {
    // iex -Command "..." names its one parameter; the rest is the script.
    const r = rest.filter((x, i) => !(i === 0 && /^-(c|co|com|comm|comma|comman|command)(:.*)?$/i.test(x)));
    return r.join(" ") || null;
  }
  if (program === "eval") return rest.join(" ") || null;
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

/**
 * Commands a program runs for you: `find ... -exec git push \;` (and `-execdir`, `-ok`), PowerShell's
 * `Start-Process git -ArgumentList 'push','origin'`, cmd's `start "" git push`.
 */
function launchedCommands(program: string, args: string[]): string[] {
  if (program === "find") {
    const out: string[] = [];
    for (let i = 0; i < args.length; i++) {
      if (!/^-(exec|execdir|ok|okdir)$/.test(args[i])) continue;
      const cmd: string[] = [];
      for (i++; i < args.length && !/^(\\?;|\+|\\)$/.test(args[i]); i++) cmd.push(args[i]);
      if (cmd.length) out.push(cmd.join(" "));
    }
    return out;
  }
  if (program === "start-process" || program === "saps") {
    let file: string | undefined;
    let list: string | undefined;
    const positional: string[] = [];
    for (let i = 0; i < args.length; i++) {
      const name = args[i].startsWith("-") ? args[i].slice(1).replace(/:.*$/, "").toLowerCase() : null;
      if (name === null) positional.push(args[i]);
      else if (name.length >= 2 && ("filepath".startsWith(name) || name === "pspath" || name === "path")) file = args[++i];
      else if (name === "args" || name === "al" || (name.length >= 2 && "argumentlist".startsWith(name))) {
        list = args[++i];
        // An @( ) list written with spaces arrives as several words: take them up to its closing parenthesis.
        while (list?.startsWith("@(") && !list.endsWith(")") && i + 1 < args.length) list += ` ${args[++i]}`;
      }
      else if (/^(workingdirectory|wd|credential|redirectstandard\w*|windowstyle|verb|environment)$/.test(name)) i++;
    }
    file ??= positional.shift();
    list ??= positional.join(" ");
    // -ArgumentList @('push','origin','feat'): the words inside the array.
    list = list?.replace(/^@\(|\)$/g, "");
    return file ? [[file, ...(list ?? "").split(/[,\s]+/).filter(Boolean)].join(" ")] : [];
  }
  if (program === "start") {
    const r = [...args];
    while (r.length && (r[0].startsWith("/") || r[0] === "")) {
      const o = r.shift()!;
      if (/^\/d$/i.test(o)) r.shift();
    }
    return r.length ? [r.join(" ")] : [];
  }
  return [];
}

/** The inside of every `$( )` and backtick pair outside single quotes, double-quoted ones included. */
/** The character at `i` is escaped by an odd run of backslashes before it (`\"` inside double quotes). */
function escaped(line: string, i: number): boolean {
  let n = 0;
  for (let j = i - 1; j >= 0 && line[j] === "\\"; j--) n++;
  return n % 2 === 1;
}

function substitutions(line: string): string[] {
  const out: string[] = [];
  let single = false;
  let double = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    // An apostrophe inside double quotes (`"it's $(git push)"`) is a letter, not a quote.
    if (c === "'" && !double) single = !single;
    if (single) continue;
    if (c === '"' && !escaped(line, i)) double = !double;
    if ((c === "$" || c === "@") && line[i + 1] === "(") {
      let depth = 1;
      let j = i + 2;
      for (; j < line.length && depth > 0; j++) {
        if (line[j] === "(") depth++;
        else if (line[j] === ")") depth--;
      }
      out.push(line.slice(i + 2, j - 1));
      i = j - 1;
    } else if (c === "`") {
      const j = line.indexOf("`", i + 1);
      if (j < 0) break;
      out.push(line.slice(i + 1, j));
      i = j;
    }
  }
  return out.filter((x) => x.trim());
}

/**
 * Heredoc bodies are data (`cat > notes.md <<'EOF'` followed by a line that reads like a command), unless the program
 * that reads the heredoc is a shell, which runs it: then the body is a script. Returns the line without the bodies,
 * and the bodies a shell reads.
 */
function heredocs(line: string): { line: string; scripts: string[] } {
  const lines = line.split(/\r?\n/);
  const kept: string[] = [];
  const scripts: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    kept.push(lines[i]);
    // Quoted text cannot open a heredoc, except the quoted terminator itself (<<'EOF'). Same length, so indexes hold.
    const masked = lines[i].replace(/'[^']*'|"[^"]*"/g, (m) => (/^['"][A-Za-z_]\w*['"]$/.test(m) ? m : " ".repeat(m.length)));
    const opens = [...masked.matchAll(/<<(-?)\s*['"]?([A-Za-z_]\w*)['"]?/g)].filter((m) => masked[m.index! - 1] !== "<" && masked[m.index! + 2] !== "<");
    for (const m of opens) {
      const reader = programOf(masked.slice(0, m.index).split(/&&|\|\||;|\||&/).pop() ?? "");
      const body: string[] = [];
      for (i++; i < lines.length && (m[1] ? lines[i].trim() : lines[i]) !== m[2]; i++) body.push(lines[i]);
      // A heredoc whose pipeline ends in a shell (`cat <<'EOF' | bash`) is run by that shell.
      const pipedToShell = /\|\s*(?:\S*[\\/])?(?:sh|bash|zsh|dash|ksh|ash|pwsh|powershell|cmd)(?:\.exe)?(?:\s|$)/i.test(masked.slice(m.index));
      if (SH.has(reader) || PWSH.has(reader) || reader === "cmd" || pipedToShell) scripts.push(body.join("\n"));
    }
  }
  return { line: kept.join("\n"), scripts };
}

/** Values that are messages, not paths: `git commit -m "..."`, `gh pr create --body "..."`, and what echo prints. */
const MESSAGE_OPTS: Record<string, Set<string>> = {
  git: new Set(["-m", "--message"]),
  gh: new Set(["-b", "--body", "-t", "--title", "-n", "--notes"]),
};
const PRINTERS = new Set(["echo", "printf", "write-host", "write-output", "write", "say"]);
/** Programs that read the names piped into them as files or commands (review of PR #15, T4; V5: also the other readers, `xargs -I{}`, a `while read` loop and `ForEach-Object`); `tee` and `--body-file -` do not. */
const PATH_READERS = new Set(["xargs", "cat", "type", "get-content", "gc", "head", "tail", "less", "more", "tac", "nl", "source", ".", "sh", "bash", "zsh", "dash", "pwsh", "powershell", "cmd", "iex", "invoke-expression", "remove-item", "rm", "del", "copy-item", "cp", "move-item", "mv", "sed", "awk", "gawk", "grep", "egrep", "fgrep", "rg", "ag", "base64", "od", "xxd", "hexdump", "strings", "cut", "sort", "select-string", "sls", "findstr", "read", "readarray", "mapfile", "foreach-object", "foreach", "%",
  // Interpreters and network tools (W5): what is piped in can be a file name they open or a credential they send.
  "python", "python3", "py", "node", "perl", "ruby", "php", "deno", "bun", "curl", "wget", "invoke-webrequest", "iwr", "invoke-restmethod", "irm", "import-clixml"]);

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

/**
 * `a/b/../c/.` is `a/c`, with `/` separators. A leading root stays (`C:`, `~`, `/`, `$HOME`), and `..` never climbs past
 * it (review of PR #15, T5: `rg token ..` from `~/proj` is a search of the home folder).
 */
export function normalizePath(p: string): string {
  const absolute = /^[\\/]/.test(p);
  const parts = p.split(/[\\/]+/);
  // A rooted path (`/x`, `C:/x`, `~/x`, `$HOME/x`, `%USERPROFILE%/x`) never climbs past its root; a relative one keeps
  // the `..` it cannot resolve.
  const rooted = absolute || /^([A-Za-z]:|~|\$\{?\w+\}?|\$env:\w+|%\w+%)$/.test(parts[0] ?? "");
  const out: string[] = [];
  for (const [k, seg] of parts.entries()) {
    if (seg === "" && k > 0) continue;
    if (seg === ".") continue;
    if (seg === "..") {
      if (out.length > 1 && out[out.length - 1] !== "..") {
        out.pop();
        continue;
      }
      if (rooted) continue;
    }
    out.push(seg);
  }
  const joined = out.join("/");
  return joined || (absolute ? "/" : ".");
}

function resolve(cwd: string | undefined, p: string): string {
  if (!cwd || ABSOLUTE.test(p)) return /(^|[\\/])\.\.?([\\/]|$)/.test(p) ? normalizePath(p) : p;
  return normalizePath(`${cwd.replace(/[\\/]+$/, "")}/${p}`);
}

export interface ShellAnalysis {
  /** Raw pieces and canonical forms, unwrapped scripts included. */
  commands: string[];
  /** Arguments of every command, as written and resolved against the working directory `cd` set. */
  paths: string[];
  /** Set when the reader is not sure it saw everything (an unterminated quote, scripts nested deeper than it follows): why. */
  unsure?: string;
}

/** True when a quote opened and never closed, read the way splitTop reads quotes. */
function unterminatedQuote(line: string): boolean {
  let quote: string | null = null;
  for (const c of line) {
    if (quote) {
      if (c === quote) quote = null;
    } else if (c === '"' || c === "'") quote = c;
  }
  return quote !== null;
}

/** The commands and paths of a shell line. `cwd` is where it starts (the session's or the tool's working folder). */
export function analyzeShell(text: string, cwd?: string, depth = 5): ShellAnalysis {
  const commands: string[] = [];
  const paths: string[] = [];
  let dir = cwd;
  const nested: string[] = [];
  const { line, scripts } = heredocs(text);
  nested.push(...scripts, ...substitutions(line));
  const pieces = splitTop(line);
  for (const [k0, { text: piece, piped }] of pieces.entries()) {
    // Piped on into a program that reads the names it is given (`echo ~/.codex/auth.json | xargs cat`), a printer's
    // words are paths; piped into `tee` or `gh ... --body-file -`, they are the message.
    // Any later stage of the pipeline counts, not only the next one.
    let feedsReader = false;
    for (let j = k0; !feedsReader && pieces[j]?.piped && pieces[j + 1] !== undefined; j++) feedsReader = PATH_READERS.has(canonical(tokenize(pieces[j + 1].text)).program);
    commands.push(piece);
    const tokens = tokenize(piece);
    // A redirection names a file whatever the program: `echo x > ~/.codex/auth.json` writes it. Glued (`>out`,
    // `cat<file`) or a separate word followed by the target (`>`, `>>`, `2>`, `<`, `&>`, `>|`).
    for (let k = 0; k < tokens.length; k++) {
      const tok = tokens[k];
      if (!/[<>]/.test(tok) || /^<<</.test(tok)) continue;
      if (/^(\d|&)?(<|>>?|>\|)(&\d)?$/.test(tok)) {
        const target = tokens[k + 1];
        if (target && !/^&?\d$/.test(target)) {
          paths.push(target);
          const r = resolve(dir, target);
          if (r !== target) paths.push(r);
        }
        continue;
      }
      paths.push(...tok.split(/[<>|]+/).filter((x) => x && !/^&?\d$/.test(x)));
    }
    const c = canonical(tokens);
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
    const messages = MESSAGE_OPTS[c.program];
    for (let i = 0; i < c.args.length; i++) {
      const arg = c.args[i];
      // What a printer prints is a message, unless it is piped on (`echo ~/.codex/auth.json | xargs cat`).
      if (PRINTERS.has(c.program) && !feedsReader) break;
      if (/^(\d|&)?(<|>>?|>\|)(&\d)?$/.test(arg)) {
        i++;
        continue;
      }
      if (messages?.has(arg)) {
        i++;
        continue;
      }
      if (messages && /^--?[a-z]+=/.test(arg) && messages.has(arg.slice(0, arg.indexOf("=")))) continue;
      if (arg.startsWith("-") && !arg.includes("=")) continue;
      const value = arg.includes("=") && arg.startsWith("-") ? arg.slice(arg.indexOf("=") + 1) : arg;
      if (/^<<</.test(value)) continue;
      paths.push(value);
      const r = resolve(dir, value);
      if (r !== value) paths.push(r);
    }
    const script = wrappedScript(c.program, c.args);
    if (script) nested.push(script);
    // A here-string fed to a shell (`bash <<< 'git push'`) is a script too.
    if (SH.has(c.program) || PWSH.has(c.program)) {
      const at = c.args.findIndex((x) => x.startsWith("<<<"));
      if (at >= 0) nested.push(c.args[at].slice(3) || c.args[at + 1] || "");
    }
    nested.push(...launchedCommands(c.program, c.args));
  }
  let unsure = unterminatedQuote(line) ? "it has a quote that never closes" : undefined;
  if (depth > 0) {
    for (const script of nested) {
      if (!script.trim()) continue;
      const inner = analyzeShell(script, dir, depth - 1);
      commands.push(...inner.commands);
      paths.push(...inner.paths);
      unsure ??= inner.unsure;
    }
  } else if (nested.some((x) => x.trim())) unsure ??= "it nests scripts deeper than the reader follows";
  return { commands: [...new Set(commands)], paths: [...new Set(paths)], ...(unsure ? { unsure } : {}) };
}

/** The commands in a shell line (raw pieces and canonical forms), wrappers unwrapped. */
export function shellCommands(line: string, depth = 5): string[] {
  return analyzeShell(line, undefined, depth).commands;
}
