// A stand-in for the `agy` binary (run as `node fake-agy.mjs <agy args>`), used by the Antigravity
// channel tests. FAKE_AGY_SIGNED_IN=1 makes `usage` succeed; every `-p` run appends its argv to
// FAKE_AGY_LOG and prints the stream-json events agy 1.5.23 prints (init, an agent_response step,
// result). FAKE_AGY_REPLY sets the answer (default "ok"); FAKE_AGY_TURN_MS how long the turn runs.
import fs from "node:fs";

const args = process.argv.slice(2);
if (args[0] === "usage") {
  // FAKE_AGY_USAGE_MODE=hang: `agy usage` that does not answer (a busy machine), which says nothing about the sign-in.
  if (process.env.FAKE_AGY_USAGE_MODE === "hang") await new Promise((r) => setTimeout(r, 60_000));
  if (process.env.FAKE_AGY_SIGNED_IN === "1") console.log("Quota: 100% remaining");
  else console.log("Error: Please sign in to view account usage. Launch the CLI without arguments to sign in.");
} else {
  if (process.env.FAKE_AGY_LOG) fs.appendFileSync(process.env.FAKE_AGY_LOG, JSON.stringify({ args, pid: process.pid, at: Date.now() }) + "\n");
  // FAKE_AGY_MODE=hang: a run that never produces output (a wedged agy).
  if (process.env.FAKE_AGY_MODE === "hang") await new Promise((r) => setTimeout(r, 60_000));
  const conv = args.includes("--conversation") ? args[args.indexOf("--conversation") + 1] : "fresh-conv";
  const reply = process.env.FAKE_AGY_REPLY ?? "ok";
  console.log(JSON.stringify({ event: "init", conversation_id: conv, init: { cwd: process.cwd() } }));
  // Stay alive like a real turn, so the channel has to leave the process running.
  await new Promise((r) => setTimeout(r, Number(process.env.FAKE_AGY_TURN_MS ?? 300)));
  console.log(JSON.stringify({ event: "step_update", step_update: { conversation_id: conv, step_index: 1, state: "ACTIVE", step_type: "agent_response", text_delta: reply } }));
  console.log(JSON.stringify({ event: "step_update", step_update: { conversation_id: conv, step_index: 1, state: "DONE", step_type: "agent_response", text_delta: "\n" } }));
  if (process.env.FAKE_AGY_MODE !== "noresult") console.log(JSON.stringify({ event: "result", result: { conversation_id: conv, status: "SUCCESS", response: reply + "\n" } }));
}
