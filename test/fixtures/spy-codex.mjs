// A stand-in for the `codex` CLI that records how it was called and always "succeeds", the way a real
// `codex queue` does for a thread nobody holds (it exits 0 and prints "Queued message"). Used as the
// channel's `launch` in tests that must show a call was NOT made, or what happens when it is made and
// nothing follows. SPY_LOG: file that gets one JSON line per call. SPY_MODE=hang: never answer.
import fs from "node:fs";

if (process.env.SPY_LOG) fs.appendFileSync(process.env.SPY_LOG, JSON.stringify({ args: process.argv.slice(2), pid: process.pid }) + "\n");
if (process.env.SPY_MODE === "hang") {
  await new Promise((r) => setTimeout(r, 120_000));
} else {
  const i = process.argv.indexOf("--thread");
  console.log(`Queued message spy-1 for thread ${i >= 0 ? process.argv[i + 1] : "?"}.`);
}
