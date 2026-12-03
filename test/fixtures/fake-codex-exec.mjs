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
    out({ type: "item.completed", item: { id: "item_0", type: "agent_message", text: answer } });
    out({ type: "turn.completed", usage: {} });
    process.exit(0);
  }, 100);
});
