// A stand-in for the `agy` binary (run as `node fake-agy.mjs <agy args>`), used by the Antigravity
// channel tests. FAKE_AGY_SIGNED_IN=1 makes `usage` succeed; every `-p` run appends its argv to
// FAKE_AGY_LOG and prints one stream-json line.
import fs from "node:fs";

const args = process.argv.slice(2);
if (args[0] === "usage") {
  if (process.env.FAKE_AGY_SIGNED_IN === "1") console.log("Quota: 100% remaining");
  else console.log("Error: Please sign in to view account usage. Launch the CLI without arguments to sign in.");
} else {
  if (process.env.FAKE_AGY_LOG) fs.appendFileSync(process.env.FAKE_AGY_LOG, JSON.stringify({ args, pid: process.pid }) + "\n");
  // FAKE_AGY_MODE=hang: a run that never produces output (a wedged agy).
  if (process.env.FAKE_AGY_MODE === "hang") await new Promise((r) => setTimeout(r, 60_000));
  console.log(JSON.stringify({ type: "result", text: "ok" }));
  // Stay alive briefly like a real turn, so the channel has to leave the process running.
  await new Promise((r) => setTimeout(r, 300));
}
