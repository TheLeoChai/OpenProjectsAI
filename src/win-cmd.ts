/**
 * Passing arguments through cmd.exe without losing or re-interpreting them (example-212, example-213).
 *
 * Windows has no exec: a program receives one command line and parses it itself. Node refuses
 * to exec a `.cmd`/`.bat` at all since the CVE-2024-27980 fix, so a shim-backed adapter has to
 * go through `cmd.exe /c`, and `cmd.exe` rewrites what it is given before the program sees it.
 *
 * Two rewrites bite, both measured against an echo-argv `.cmd` shim in test/win-cmd.test.mjs:
 *
 *  - **`%VAR%` is expanded even inside double quotes.** `"%PATH%"` reached the adapter as the
 *    whole search path. Only a caret outside quotes suppresses it, so each `%` is emitted
 *    between quoted runs as `^%` rather than inside them.
 *  - **A quoted argument ending in `\` loses the backslash and gains a quote.** `"C:\dir\"`
 *    arrived as `C:\dir"`, because the program's own parser reads `\"` as an escaped quote.
 *    Backslashes before a quote — the closing one included — must be doubled.
 *
 * Everything else (spaces, `&`, `|`, `^`, `!`, parentheses) stays *inside* the quotes on
 * purpose: a shim forwards its tail with `%*`, which cmd.exe parses a second time, and a
 * caret-escaped `&` survives the first pass only to split the command on the second. Quoted
 * text survives both. `%` is the exception because expansion happens on every pass, and text
 * substituted by `%*` is not expanded again.
 *
 * The result is parsed by cmd.exe once per shim level and finally by the program's own argv
 * parser, which undoes the quoting exactly. Nothing is escaped twice, so no argument can
 * close its own quote and inject a command.
 */

const BACKSLASH = "\\";

/** Characters a program's argv parser handles itself, so they can stay inside quotes. */
const SAFE_BARE = /^[A-Za-z0-9._:\\/+@=-]+$/;

/**
 * One argument, quoted the way every MSVCRT-based program (and Node) parses it back:
 * wrap in quotes, escape an inner `"` as `\"`, and double the run of backslashes in front
 * of any quote — including the closing one, which is what fixes a trailing backslash.
 */
export function crtQuote(arg: string): string {
  if (arg !== "" && SAFE_BARE.test(arg)) return arg;
  let out = '"';
  let slashes = 0;
  for (const ch of arg) {
    if (ch === BACKSLASH) {
      slashes++;
      out += ch;
      continue;
    }
    if (ch === '"') {
      out += BACKSLASH.repeat(slashes) + BACKSLASH + '"';
      slashes = 0;
      continue;
    }
    slashes = 0;
    out += ch;
  }
  return out + BACKSLASH.repeat(slashes) + '"';
}

/** One argument for a cmd.exe command line: CRT-quoted, with every `%` left out in the open. */
export function cmdArg(arg: string): string {
  if (arg === "") return '""';
  return arg
    .split("%")
    .map((run) => (run === "" ? "" : crtQuote(run)))
    .join("^%");
}

/** The command line for `command` plus `args`, safe to hand to `cmd.exe /c`. */
export function cmdLine(command: string, args: readonly string[]): string {
  return [command, ...args].map(cmdArg).join(" ");
}

export interface CmdInvocation {
  command: string;
  args: string[];
  /** Spread into `spawn` options; the command line must reach cmd.exe untouched. */
  options: { windowsVerbatimArguments: true };
}

/**
 * Spawn arguments for running `line` through cmd.exe.
 *
 * `windowsVerbatimArguments` is the point: without it libuv quotes the command line as if it
 * were one ordinary argument and escapes inner quotes as `\"`, which cmd.exe does not
 * understand — a quoted hook command then failed to run at all rather than running wrongly.
 * `/d` skips AutoRun registry commands; `/s` makes cmd.exe strip exactly the outer quote pair
 * and treat the rest as the command, instead of guessing.
 */
export function cmdInvocation(line: string): CmdInvocation {
  return {
    command: process.env.ComSpec || "cmd.exe",
    args: ["/d", "/s", "/c", `"${line}"`],
    options: { windowsVerbatimArguments: true },
  };
}
