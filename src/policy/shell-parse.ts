/**
 * The commands inside one shell command line, for policy rules (docs/design/next-phase.md, section 1).
 *
 * Not a shell parser: it splits on the separators every shell agents use shares (`&&`, `||`, `;`, `|`, newlines) outside
 * quotes, and unwraps the wrappers that hide a command from a prefix match (`bash -c "..."`, `sh -c`, `pwsh -c`,
 * `pwsh -Command`, `powershell -Command`, `cmd /c`). A rule is matched against every command found and against the
 * whole line, so splitting too much or too little never lets a matching command through unseen.
 */

/** Split `line` at separators that are not inside single or double quotes. */
function splitTop(line: string): string[] {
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
      continue;
    }
    if (c === ";" || c === "|" || c === "\n" || c === "\r") {
      out.push(cur);
      cur = "";
      continue;
    }
    cur += c;
  }
  out.push(cur);
  return out.map((s) => s.trim()).filter(Boolean);
}

function unquote(s: string): string {
  const t = s.trim();
  if (t.length >= 2 && (t[0] === '"' || t[0] === "'") && t[t.length - 1] === t[0]) return t.slice(1, -1);
  return t;
}

/** The program name of a command, without a path or a `.exe`/`.cmd` suffix, lower case: `C:\x\az.cmd` is `az`. */
export function programOf(command: string): string {
  const first = command.trim().match(/^("[^"]*"|'[^']*'|\S+)/)?.[0] ?? "";
  const base = unquote(first).split(/[\\/]/).pop() ?? "";
  return base.replace(/\.(exe|cmd|bat|ps1)$/i, "").toLowerCase();
}

const WRAPPER = /^\s*(?:"[^"]*[\\/])?(?:\S*[\\/])?(bash|sh|zsh|pwsh|powershell|cmd)(?:\.exe)?"?\s+(?:-NoProfile\s+|-NonInteractive\s+|-ExecutionPolicy\s+\S+\s+|-l\s+)*(-c|-Command|\/c|\/k)\s+([\s\S]+)$/i;

/** The commands in a shell line, wrappers unwrapped, at most `depth` levels deep. */
export function shellCommands(line: string, depth = 4): string[] {
  const out: string[] = [];
  for (const part of splitTop(line)) {
    out.push(part);
    const m = depth > 0 ? WRAPPER.exec(part) : null;
    if (m) out.push(...shellCommands(unquote(m[3]), depth - 1));
  }
  return out;
}
