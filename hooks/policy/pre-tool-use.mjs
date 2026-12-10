// The PreToolUse policy hook (the next-phase design, section 1), shared by Claude Code, Codex and agy. Each CLI's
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
// A hub-started Codex gets "allow" for the approval classes, because the hub parks those over ACP, but only when the
// daemon proves the claim (the adapter's OPENPROJECTS_OWNED_TOKEN and this hook's place in the process tree).
// When the daemon cannot decide, see offlineVerdict: a slow daemon is replaced by reading policy.json here; an
// unreachable one, or a 404 (it does not serve the policy), leaves the CLI to decide except for fail_closed rules.
// Unlike the registration hooks, this one runs in hub-owned sessions too.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { arg, daemonTarget, readStdin, trace } from "../claude/lib.mjs";
import { hubDir } from "../hub-names.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
/**
 * The daemon answers from the policy alone, in milliseconds. A daemon that accepts the connection and then hangs must not
 * hold every tool call of every session, so the wait is short and a timeout takes the fail mode of the matching rule.
 * (The enforcer of R7, which may take up to 20 s, will raise this for the calls it sees.)
 */
export const DECIDE_TIMEOUT_MS = Number(process.env.AGENT_HUB_DECIDE_TIMEOUT_MS) || 3000;
/**
 * The most the hook waits when it presents a hub-owned claim. The daemon spends up to 4 s proving it (src/policy/owned.ts,
 * OWNED_BUDGET_MS: the connection's owner, then the process chain). The installed hook entry allows 10 s in all, and the
 * hook's own startup counts against it, so the wait is also cut to what is left (claimWaitMs).
 */
export const CLAIM_TIMEOUT_MS = Number(process.env.AGENT_HUB_CLAIM_TIMEOUT_MS) || 5500;
/** How long the hook waits before it asks again when the daemon has no registration for its session. */
export const REGISTER_RETRY_MS = Number(process.env.AGENT_HUB_REGISTER_RETRY_MS) || 3000;
/** The `timeout` of the installed hook entry (scripts/sync-cli-configs.mjs). */
export const HOOK_ENTRY_TIMEOUT_MS = 10_000;
/** Left after the wait for the offline fallback (it loads the evaluator) and the output. */
const HOOK_MARGIN_MS = 1500;

/** The claim wait: CLAIM_TIMEOUT_MS, less what node's startup (process.uptime) has already used of the entry's 10 s. */
export function claimWaitMs(uptimeMs = process.uptime() * 1000) {
  return Math.floor(Math.max(DECIDE_TIMEOUT_MS, Math.min(CLAIM_TIMEOUT_MS, HOOK_ENTRY_TIMEOUT_MS - HOOK_MARGIN_MS - uptimeMs)));
}

/** The tool call in one shape, from the CLI's stdin. */
export function parseInput(cli, input) {
  const i = input && typeof input === "object" ? input : {};
  if (cli === "agy") {
    const tc = i.toolCall && typeof i.toolCall === "object" ? i.toolCall : {};
    return { session_id: i.conversationId ?? null, tool_name: tc.name ?? null, tool_input: tc.args ?? {}, cwd: i.cwd ?? null };
  }
  return { session_id: i.session_id ?? null, tool_name: i.tool_name ?? null, tool_input: i.tool_input ?? {}, cwd: i.cwd ?? null };
}

/** What every refusal and question says it is: a safety net for agents, not a sandbox. */
export const LABEL = "agent-hub guardrails (not a sandbox)";

/** What the hook prints for a verdict, or null for nothing. */
export function render(cli, verdict, reason) {
  const text = reason ? `${LABEL}: ${reason}` : LABEL;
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
  const home = process.env.AGENT_HUB_HOME || hubDir();
  return arg("--policy") || process.env.AGENT_HUB_POLICY_FILE || path.join(home, "policy.json");
}

/**
 * The daemon did not decide. `why` says how:
 * - "slow": it took longer than DECIDE_TIMEOUT_MS. The whole policy is read here, with the hub's own evaluator, so a
 *   call that needs approval does not pass silently on a loaded machine: Claude asks, agy force-asks, Codex (which
 *   cannot ask) is denied, a hub-started one included: without the daemon its claim cannot be proved.
 * - "down" (unreachable or an error) and "404" (the daemon does not serve the policy): only a rule marked fail_closed
 *   denies; everything else is left to the CLI, as with no hub.
 * When the evaluator cannot be loaded and the file has fail_closed rules, every call is denied (that is fail closed).
 */
export async function offlineVerdict(cli, call_, file = policyFile(), why = "down") {
  const say = {
    down: "the hub cannot be reached",
    "404": "the hub does not serve the policy (restart its session daemon)",
    slow: `the hub did not answer within ${DECIDE_TIMEOUT_MS / 1000} s, so this hook read policy.json itself`,
  }[why] ?? why;
  let policy;
  try {
    policy = JSON.parse(fs.readFileSync(file, "utf8").replace(/^\uFEFF/, ""));
  } catch {
    return null;
  }
  const failClosed = Array.isArray(policy?.rules) && policy.rules.some((r) => r?.fail_closed === true);
  if (why !== "slow" && !failClosed) return null;
  let d;
  try {
    const mod = await import(pathToFileURL(path.resolve(here, "..", "..", "dist", "policy", "evaluate.js")).href);
    d = mod.evaluate(mod.validatePolicy(policy), { cli, tool: call_.tool_name ?? "", input: call_.tool_input, ...(call_.cwd ? { cwd: call_.cwd } : {}) });
  } catch (e) {
    trace("pre-tool-use", `offline evaluator unavailable: ${e instanceof Error ? e.message : String(e)}`);
    if (failClosed) return { verdict: "deny", reason: `${say}, its policy evaluator cannot be loaded, and policy.json has fail-closed rules` };
    // Unsure after a timeout: the CLI's own prompt (render turns an ask into a refusal for Codex, which cannot ask).
    return why === "slow" ? { verdict: "ask", reason: `${say}, and its evaluator cannot be loaded, so it cannot judge this call` } : null;
  }
  if (d.decision === "allow") return null;
  if (d.fail_closed) return { verdict: "deny", reason: `${say} and rule ${d.rule} fails closed (${d.reason})` };
  if (why !== "slow") return null;
  if (d.decision === "refuse") return { verdict: "deny", reason: `${say}: ${d.reason}` };
  if (cli === "codex") {
    // Without the daemon the hook cannot prove a hub-owned claim (the inherited env var is no proof), so it is refused.
    return { verdict: "deny", reason: `${say}: ${d.reason}. It needs approval, and a Codex hook cannot ask, so it is refused; run it yourself, or try again when the hub answers` };
  }
  return { verdict: "ask", reason: `${say}: ${d.reason}. It needs approval` };
}

/** POST /v1/hooks/decide: `{status, json}`, or `{failed: "slow" | "down"}`. A hung daemon is "slow", a refused one "down". */
export async function postDecide(target, body, timeoutMs = DECIDE_TIMEOUT_MS) {
  try {
    const res = await fetch(`${target.url}/v1/hooks/decide`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${target.token}`, connection: "close" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
    let json = null;
    try {
      json = await res.json();
    } catch {
      // No body.
    }
    trace("call", `POST /v1/hooks/decide -> ${res.status}`);
    return { status: res.status, json };
  } catch (e) {
    const slow = e instanceof Error && (e.name === "TimeoutError" || e.name === "AbortError");
    trace("call", `POST /v1/hooks/decide failed (${slow ? "slow" : "down"}): ${e instanceof Error ? e.message : String(e)}`);
    return { failed: slow ? "slow" : "down" };
  }
}

/** Ask the daemon; the verdict and reason, or null for "print nothing". */
export async function decide(cli, input, target = daemonTarget()) {
  const c = parseInput(cli, input);
  if (!c.tool_name) return null;
  const hubOwned = process.env.AGENT_HUB_OWNED_SESSION === "1";
  const claim = hubOwned && cli === "codex" && Boolean(process.env.AGENT_HUB_OWNED_TOKEN);
  const body = {
    cli,
    session_id: c.session_id,
    tool_name: c.tool_name,
    tool_input: c.tool_input,
    cwd: c.cwd,
    hub_owned: hubOwned,
    // The proof the daemon checks for a hub-owned claim: the adapter's token; the hook's place in the process tree is read from this connection's owner.
    ...(hubOwned && process.env.AGENT_HUB_OWNED_TOKEN ? { hub_owned_token: process.env.AGENT_HUB_OWNED_TOKEN } : {}),
    ...(cli === "claude" ? { attended: process.env.CLAUDE_CODE_SESSION_ATTENDED === "1" } : {}),
  };
  let res = await postDecide(target, body, claim ? claimWaitMs() : DECIDE_TIMEOUT_MS);
  // The daemon has no record of this session's token (it was restarted; the hub registers its adapters again within
  // seconds, W3): ask once more after a short wait, if the hook's time allows.
  if (claim && res.json?.owned === "unregistered" && claimWaitMs() > REGISTER_RETRY_MS + 2000) {
    await new Promise((r) => setTimeout(r, REGISTER_RETRY_MS));
    res = await postDecide(target, body, claimWaitMs());
  }
  if (res.status === 200 && res.json && typeof res.json.decision === "string") {
    // A verdict this hook does not know is unsure, not allowed: the CLI's own prompt (a refusal for Codex, via render).
    const known = ["allow", "deny", "ask"].includes(res.json.decision);
    return known ? { verdict: res.json.decision, reason: res.json.reason } : { verdict: "ask", reason: `the hub answered "${String(res.json.decision).slice(0, 40)}", which this hook does not know` };
  }
  // Anything else, a 404 included (a daemon that does not serve the policy), is a daemon that cannot decide.
  return offlineVerdict(cli, c, undefined, res.failed ?? (res.status === 404 ? "404" : "down"));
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
