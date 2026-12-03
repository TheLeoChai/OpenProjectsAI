// A stand-in for the `claude` command, for tests that must not start a session or spend tokens.
// argv[2] is a JSON state file the test edits between calls:
//   { "listing": [ {pid, sessionId, id, kind, status, name, cwd} ], "resume": "ok" | "copy" | "untrusted" | "hang", "short": "abcd1234" }
// Every call is appended to `<state>.calls` as one JSON line {args, cwd, configDir}.
import fs from "node:fs";

const [, , stateFile, ...args] = process.argv;
const state = JSON.parse(fs.readFileSync(stateFile, "utf8"));
fs.appendFileSync(
  `${stateFile}.calls`,
  JSON.stringify({ args, cwd: process.cwd(), configDir: process.env.CLAUDE_CONFIG_DIR ?? null }) + "\n",
);

if (args[0] === "--version") {
  if (state.version) process.stdout.write(`${state.version} (Claude Code)\n`);
} else if (args[0] === "agents") {
  // A per-profile listing: state.listings[configDir] when present, else state.listing.
  const key = process.env.CLAUDE_CONFIG_DIR ?? "";
  const entries = state.listings?.[key] ?? state.listing ?? [];
  process.stdout.write(JSON.stringify(entries) + "\n");
} else if (args[0] === "--bg") {
  const mode = state.resume ?? "ok";
  if (mode === "untrusted") {
    process.stderr.write("Workspace not trusted. Run claude in this directory once and accept the trust prompt.\n");
    process.exit(1);
  }
  if (mode === "hang") setInterval(() => {}, 1 << 30);
  else if (mode === "copy") {
    process.stdout.write("note: session 7a6db765 is already running in the background, so this started a copy as 3077957d.\n");
  } else {
    process.stdout.write(`backgrounded · ${state.short ?? "abcd1234"}\n`);
  }
} else if (args[0] === "stop") {
  process.stdout.write(`stopped ${args[1]}\n`);
} else if (args[0] === "-p") {
  process.stdout.write(JSON.stringify({ ok: true }) + "\n");
}
