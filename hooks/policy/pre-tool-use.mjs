// The PreToolUse policy hook (docs/design/next-phase.md, section 1), shared by Claude Code, Codex and agy. Each CLI's
// entry (hooks/claude/pre-tool-use.mjs, hooks/codex/pre-tool-use.mjs, hooks/antigravity/pre-tool-use.mjs) calls run()
// with its name. Plain Node, no build step: the daemon decides, and dist/ is read only for the offline fallback.
//
// It asks POST /v1/hooks/decide and turns the answer into the CLI's own output:
//   allow  Claude and Codex print nothing (the CLI's own permission rules still decide); agy prints {"decision":"allow"},
//          which hands the call on to agy's own rules.
//   deny   Claude and Codex: hookSpecificOutput.permissionDecision "deny" with the reason; agy: {"decision":"deny"}.
//   ask    Claude: permissionDecision "ask"; agy: {"decision":"force_ask"} (a plain "ask" would let agy's "Always Allow"
//          list skip the prompt). Codex has no ask in a PreToolUse hook (it ignores one and runs the call), so the daemon
//          answers "deny" for Codex, and an "ask" that still reaches this hook is printed as a deny.
// When the daemon cannot decide (unreachable, slower than DECIDE_TIMEOUT_MS, an error, or a 404 because it does not
// serve the policy, for example a daemon started before setup): nothing, unless a rule marked fail_closed in policy.json
// matches the call, which is denied. Unlike the registration hooks, this one runs in hub-owned sessions too.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { arg, call, daemonTarget, readStdin, trace } from "../claude/lib.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
/**
 * The daemon answers from the policy alone, in milliseconds. A daemon that accepts the connection and then hangs must not
 * hold every tool call of every session, so the wait is short and a timeout takes the fail mode of the matching rule.
 * (The enforcer of R7, which may take up to 20 s, will raise this for the calls it sees.)
 */
export const DECIDE_TIMEOUT_MS = Number(process.env.AGENT_HUB_DECIDE_TIMEOUT_MS) || 3000;

/** The tool call in one shape, from the CLI's stdin. */
export function parseInput(cli, input) {
  const i = input && typeof input === "object" ? input : {};
  if (cli === "agy") {
    const tc = i.toolCall && typeof i.toolCall === "object" ? i.toolCall : {};
    return { session_id: i.conversationId ?? null, tool_name: tc.name ?? null, tool_input: tc.args ?? {}, cwd: i.cwd ?? null };
  }
  return { session_id: i.session_id ?? null, tool_name: i.tool_name ?? null, tool_input: i.tool_input ?? {}, cwd: i.cwd ?? null };
}

/** What the hook prints for a verdict, or null for nothing. */
export function render(cli, verdict, reason) {
  const text = reason ? `agent-hub policy: ${reason}` : "agent-hub policy";
  if (cli === "agy") {
    if (verdict === "deny") return JSON.stringify({ decision: "deny", reason: text });
    if (verdict === "ask") return JSON.stringify({ decision: "force_ask", reason: text });
    if (verdict === "allow") return JSON.stringify({ decision: "allow" });
    return null;
  }
  if (verdict === "deny" || verdict === "ask") {
    // Codex cannot ask: the stricter answer is a deny.
    const decision = cli === "codex" ? "deny" : verdict;
    return JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: decision, permissionDecisionReason: text } });
  }
  return null;
}

function policyFile() {
  const home = process.env.AGENT_HUB_HOME || path.join(os.homedir(), ".agent-hub");
  return arg("--policy") || process.env.AGENT_HUB_POLICY_FILE || path.join(home, "policy.json");
}

/**
 * The daemon cannot answer: deny only what a fail_closed rule matches. The evaluator is the hub's own (dist/); when it
 * cannot be loaded and the file has fail_closed rules, every call is denied, which is what fail closed means.
 */
export async function offlineVerdict(cli, call_, file = policyFile(), why = "the hub cannot be reached") {
  let policy;
  try {
    policy = JSON.parse(fs.readFileSync(file, "utf8").replace(/^﻿/, ""));
  } catch {
    return null;
  }
  if (!Array.isArray(policy?.rules) || !policy.rules.some((r) => r?.fail_closed === true)) return null;
  try {
    const mod = await import(pathToFileURL(path.resolve(here, "..", "..", "dist", "policy", "evaluate.js")).href);
    const d = mod.evaluate(mod.validatePolicy(policy), { cli, tool: call_.tool_name ?? "", input: call_.tool_input, ...(call_.cwd ? { cwd: call_.cwd } : {}) });
    if (d.fail_closed && d.decision !== "allow") return { verdict: "deny", reason: `${why} and rule ${d.rule} fails closed (${d.reason})` };
    return null;
  } catch (e) {
    trace("pre-tool-use", `offline evaluator unavailable: ${e instanceof Error ? e.message : String(e)}`);
    return { verdict: "deny", reason: `${why}, its policy evaluator cannot be loaded, and policy.json has fail-closed rules` };
  }
}

/** Ask the daemon; the verdict and reason, or null for "print nothing". */
export async function decide(cli, input, target = daemonTarget()) {
  const c = parseInput(cli, input);
  if (!c.tool_name) return null;
  const res = await call(
    target,
    "POST",
    "/v1/hooks/decide",
    {
      cli,
      session_id: c.session_id,
      tool_name: c.tool_name,
      tool_input: c.tool_input,
      cwd: c.cwd,
      hub_owned: process.env.AGENT_HUB_OWNED_SESSION === "1",
      ...(cli === "claude" ? { attended: process.env.CLAUDE_CODE_SESSION_ATTENDED === "1" } : {}),
    },
    DECIDE_TIMEOUT_MS,
  );
  if (res?.status === 200 && res.json && typeof res.json.decision === "string") return { verdict: res.json.decision, reason: res.json.reason };
  // Anything else, a 404 included (a daemon that does not serve the policy), is a daemon that cannot decide.
  return offlineVerdict(cli, c, undefined, res?.status === 404 ? "the hub does not serve the policy (restart its session daemon)" : "the hub cannot be reached");
}

export async function run(cli) {
  try {
    const input = await readStdin();
    const d = await decide(cli, input);
    const c = parseInput(cli, input);
    const what = JSON.stringify(c.tool_input?.command ?? c.tool_input?.CommandLine ?? c.tool_input?.cmd ?? "").slice(0, 80);
    trace("pre-tool-use", `${cli} ${c.tool_name} ${what} -> ${d ? d.verdict : "no decision"}`);
    const out = d ? render(cli, d.verdict, d.reason) : null;
    if (out) await new Promise((resolve) => process.stdout.write(out, resolve));
  } catch {
    // A hook never fails a session.
  }
  // Exit by draining, not process.exit(): Node on Windows can crash (0xC0000409) when told to exit with sockets still closing.
  process.exitCode = 0;
}
