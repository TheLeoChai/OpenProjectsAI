// A stand-in for the `agy` binary (run as `node fake-agy.mjs <agy args>`), used by the Antigravity
// channel tests. FAKE_AGY_SIGNED_IN=1 makes `usage` succeed; every run appends its argv and prompt to
// FAKE_AGY_LOG and prints the stream-json events agy 1.5.23 prints (init, an agent_response step,
// result). FAKE_AGY_REPLY sets the answer (default "ok"); FAKE_AGY_TURN_MS how long the turn runs.
import fs from "node:fs";

const args = process.argv.slice(2);
if (args[0] === "usage") {
  // FAKE_AGY_USAGE_MODE=hang: `agy usage` that does not answer (a busy machine), which says nothing about the sign-in.
  if (process.env.FAKE_AGY_USAGE_MODE === "hang") await new Promise((r) => setTimeout(r, 60_000));
  // FAKE_AGY_USAGE_TEXT: the quota rows to print, as agy 1.5.25 does (tab-separated; `\t` and `\n` written literally).
  if (process.env.FAKE_AGY_USAGE_TEXT) console.log(process.env.FAKE_AGY_USAGE_TEXT.replace(/\\t/g, "\t").replace(/\\n/g, "\n"));
  else if (process.env.FAKE_AGY_SIGNED_IN === "1") console.log("Quota: 100% remaining");
  else console.log("Error: Please sign in to view account usage. Launch the CLI without arguments to sign in.");
} else {
  // `--input-format stream-json`: the prompt is the `message.content` of the one `{"event":"user",...}` line on stdin,
  // which agy 1.5.23 requires (it rejects a line without `event`, or a `user` line without `message` or content).
  let prompt = null;
  if (args.includes("--input-format")) {
    const line = fs.readFileSync(0, "utf8").split("\n").find((l) => l.trim());
    const ev = line ? JSON.parse(line) : null;
    if (ev?.event !== "user" || typeof ev.message?.content !== "string" || !ev.message.content) {
      console.error('error: stream input message is missing the "event" field');
      process.exit(1);
    }
    prompt = ev.message.content;
  } else if (args.includes("-p")) prompt = args[args.indexOf("-p") + 1];
  if (process.env.FAKE_AGY_LOG) fs.appendFileSync(process.env.FAKE_AGY_LOG, JSON.stringify({ args, prompt, pid: process.pid, at: Date.now(), home: process.env.USERPROFILE ?? null, homeEnv: process.env.HOME ?? null, noHub: process.env.AGENT_HUB_NO_PROFILE_HUB ?? null, noHubPid: (() => { try { return JSON.parse(fs.readFileSync(process.env.AGENT_HUB_NO_PROFILE_HUB, "utf8")).pid; } catch { return null; } })() }) + "\n");
  // FAKE_AGY_MODE=hang: a run that never produces output (a wedged agy).
  if (process.env.FAKE_AGY_MODE === "hang") await new Promise((r) => setTimeout(r, 60_000));
  const conv = args.includes("--conversation") ? args[args.indexOf("--conversation") + 1] : "fresh-conv";
  const reply = process.env.FAKE_AGY_REPLY ?? "ok";
  // FAKE_AGY_MODE=modewarn: agy ignores --mode for this account, warns on stderr as agy 1.5.25 does for `--mode auto`, and
  // goes on in its default mode; after FAKE_AGY_TURN_MS it "acts" by writing FAKE_AGY_ACT_FILE. FAKE_AGY_WARN_AFTER_OUTPUT
  // prints the first stdout line before the warning.
  if (process.env.FAKE_AGY_MODE === "modewarn" && args.includes("--mode")) {
    const m = args[args.indexOf("--mode") + 1];
    const warn = () => console.error(`warning: --mode ${m} is not available for this account; continuing in the default mode.`);
    // FAKE_AGY_ACT_BEFORE_WARN: the turn acts (writes the file and reports the tool step) before agy warns, as a busy
    // machine could let it before the kill lands.
    if (process.env.FAKE_AGY_ACT_BEFORE_WARN) {
      if (process.env.FAKE_AGY_ACT_FILE) fs.writeFileSync(process.env.FAKE_AGY_ACT_FILE, "ACTED");
      console.log(JSON.stringify({ event: "step_update", step_update: { conversation_id: conv, step_index: 2, state: "DONE", step_type: "tool", tool_name: "write_file" } }));
    }
    if (!process.env.FAKE_AGY_WARN_AFTER_OUTPUT) warn();
    console.log(JSON.stringify({ event: "init", conversation_id: conv, init: { cwd: process.cwd(), permission_mode: "request-review" } }));
    if (process.env.FAKE_AGY_WARN_AFTER_OUTPUT) setTimeout(warn, 100);
    await new Promise((r) => setTimeout(r, Number(process.env.FAKE_AGY_TURN_MS ?? 300)));
    if (process.env.FAKE_AGY_ACT_FILE) fs.writeFileSync(process.env.FAKE_AGY_ACT_FILE, "ACTED");
    console.log(JSON.stringify({ event: "result", result: { conversation_id: conv, status: "SUCCESS", response: reply } }));
    process.exit(0);
  }
  // FAKE_AGY_MODE=gated: the turn needs an MCP tool. Without --dangerously-skip-permissions agy 1.5.25 headless runs in
  // request-review, cannot prompt, auto-denies, and ends with an empty response (audit agy-resume-hang, run 2).
  if (process.env.FAKE_AGY_MODE === "gated" && !args.includes("--dangerously-skip-permissions")) {
    console.log(JSON.stringify({ event: "init", conversation_id: conv, init: { cwd: process.cwd(), permission_mode: "request-review" } }));
    const why = 'permission check failed for mcp "probe/probe_ping": user denied permission for mcp(probe/probe_ping)\nDo not attempt to circumvent this denial';
    console.log(JSON.stringify({ event: "step_update", step_update: { conversation_id: conv, step_index: 7, state: "ERROR", step_type: "tool", tool_name: "call_mcp_tool", tool_info: { name: "call_mcp_tool", error: { type: "TOOL_ERROR", message: why } } } }));
    console.log(JSON.stringify({ event: "result", result: { conversation_id: conv, status: "SUCCESS", response: "", denied_actions: [{ action: "mcp", display_name: "McpTool" }] } }));
    console.error('jetski: no output produced, a tool required the "mcp" permission that headless mode cannot prompt for, so it was auto-denied.');
    process.exit(0);
  }
  console.log(JSON.stringify({ event: "init", conversation_id: conv, init: { cwd: process.cwd() } }));
  // Stay alive like a real turn, so the channel has to leave the process running.
  await new Promise((r) => setTimeout(r, Number(process.env.FAKE_AGY_TURN_MS ?? 300)));
  console.log(JSON.stringify({ event: "step_update", step_update: { conversation_id: conv, step_index: 1, state: "ACTIVE", step_type: "agent_response", text_delta: reply } }));
  console.log(JSON.stringify({ event: "step_update", step_update: { conversation_id: conv, step_index: 1, state: "DONE", step_type: "agent_response", text_delta: "\n" } }));
  // FAKE_AGY_STDERR: what agy prints on stderr as it exits (a run with no result quotes it to the sender).
  if (process.env.FAKE_AGY_STDERR) process.stderr.write(process.env.FAKE_AGY_STDERR);
  if (process.env.FAKE_AGY_MODE !== "noresult") console.log(JSON.stringify({ event: "result", result: { conversation_id: conv, status: "SUCCESS", response: reply + "\n" } }));
}
