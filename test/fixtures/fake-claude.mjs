// A stand-in for the `claude` command, for tests that must not start a session or spend tokens.
// argv[2] is a JSON state file the test edits between calls:
//   { "listing": [ {pid, sessionId, id, kind, status, name, cwd} ], "resume": "ok" | "copy" | "untrusted" | "hang", "short": "abcd1234", "push": "fail" }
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
  // state.autoUnavailable: an account that cannot use `--permission-mode auto` refuses it before starting anything.
  if (state.dontAskUnavailable && args.includes("--permission-mode") && args[args.indexOf("--permission-mode") + 1] === "dontAsk") {
    process.stderr.write("Error: permission mode dontAsk is not available for this account.\n");
    process.exit(1);
  }
  if (state.autoUnavailable && args.includes("--permission-mode") && args[args.indexOf("--permission-mode") + 1] === "auto") {
    process.stderr.write("Error: permission mode auto is not available for this account.\n");
    process.exit(1);
  }
  if (mode === "hang") setInterval(() => {}, 1 << 30);
  else if (mode === "copy") {
    process.stdout.write("note: session 7a6db765 is already running in the background, so this started a copy as 3077957d.\n");
  } else {
    process.stdout.write(`backgrounded · ${state.short ?? "abcd1234"}\n`);
    // state.transcript: the resumed session takes the prompt into its transcript and, with state.reply, answers and ends the turn.
    if (state.transcript) {
      const lines = [{ type: "user", message: { role: "user", content: args.at(-1) } }];
      if (state.reply !== undefined) {
        lines.push({ type: "assistant", message: { role: "assistant", stop_reason: "end_turn", content: [{ type: "text", text: state.reply }] } });
        lines.push({ type: "system", subtype: "turn_duration" });
      }
      fs.appendFileSync(state.transcript, lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
    }
  }
} else if (args[0] === "stop") {
  process.stdout.write(`stopped ${args[1]}\n`);
} else if (args[0] === "-p") {
  // What arrived on stdin (`claude -p --cloud <id>` takes the message there), kept in `<state>.stdin`.
  let input = "";
  try {
    input = fs.readFileSync(0, "utf8");
  } catch {
    // stdin closed or not readable: nothing arrived
  }
  fs.writeFileSync(`${stateFile}.stdin`, input);
  // state.push "fail": the push started (stdin read) and then failed, as a network or output error after the send would.
  if (state.push === "fail") {
    process.stderr.write("Error: simulated failure after start\n");
    process.exit(1);
  }
  process.stdout.write(JSON.stringify({ ok: true }) + "\n");
}
