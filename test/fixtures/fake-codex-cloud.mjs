// A fake `codex` CLI for the Codex Cloud reply poller (test/codex-cloud-poller.test.mjs). It answers only
// `cloud list` and `cloud status <id>`, from a JSON state file a test rewrites:
//   node fake-codex-cloud.mjs <state.json> cloud list --json --limit 20
//   node fake-codex-cloud.mjs <state.json> cloud status <id>
// state = { list: { stdout, code }, status: { "<id>": { stdout, code } } }. Each call is appended to <state.json>.calls,
// one line of arguments each. Any other command exits 2, so the poller can never submit or change a task through it.
import fs from "node:fs";

const [stateFile, ...args] = process.argv.slice(2);
fs.appendFileSync(`${stateFile}.calls`, args.join(" ") + "\n");
const state = JSON.parse(fs.readFileSync(stateFile, "utf8"));

let answer;
if (args[0] === "cloud" && args[1] === "list") answer = state.list ?? { stdout: '{"tasks":[],"cursor":null}', code: 0 };
else if (args[0] === "cloud" && args[1] === "status") answer = state.status?.[args[2]] ?? { stdout: "", stderr: `task ${args[2]} not found`, code: 1 };
else answer = { stdout: "", stderr: `fake codex: refused ${args.join(" ")}`, code: 2 };

if (answer.stdout) process.stdout.write(answer.stdout);
if (answer.stderr) process.stderr.write(answer.stderr);
process.exitCode = answer.code ?? 0;
