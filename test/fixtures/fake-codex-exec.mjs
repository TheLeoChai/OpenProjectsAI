// A stand-in for `codex exec resume --json <id> -`: reads the prompt on stdin and prints the JSON events codex-cli 0.165.0
// prints for one turn, answering with the last line of the prompt that starts with "ANSWER:".
// argv: [..., "exec", "resume", "--json", "--skip-git-repo-check", <thread>, "-"]
const args = process.argv.slice(2);
const thread = args.at(-2);
let input = "";
process.stdin.on("data", (d) => (input += d));
process.stdin.on("end", () => {
  const answer = (input.split("\n").find((l) => l.startsWith("ANSWER:")) ?? "ANSWER:ok").slice(7);
  const out = (e) => process.stdout.write(JSON.stringify(e) + "\n");
  out({ type: "thread.started", thread_id: thread });
  out({ type: "turn.started" });
  setTimeout(() => {
    // A prompt with NEEDS_MCP calls an MCP tool. codex-cli 0.165.0 exec, run live: without
    // --dangerously-bypass-approvals-and-sandbox the call fails with this exact error and the turn goes on.
    if (input.includes("NEEDS_MCP") && !args.includes("--dangerously-bypass-approvals-and-sandbox")) {
      out({ type: "item.completed", item: { id: "item_m", type: "mcp_tool_call", server: "probe", tool: "probe_ping", arguments: {}, result: null, error: { message: "MCP tool call requires approval, but approval policy is never" }, status: "failed" } });
    }
    // NO_TURN_END: the process ends before reporting the turn's end (a crash, a kill).
    if (input.includes("NO_TURN_END")) {
      process.stderr.write(process.env.FAKE_CODEX_STDERR ?? "thread panicked\n");
      process.exit(3);
    }
    out({ type: "item.completed", item: { id: "item_0", type: "agent_message", text: answer } });
    out({ type: "turn.completed", usage: {} });
    process.exit(0);
  }, 100);
});
