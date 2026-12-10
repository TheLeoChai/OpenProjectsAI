// Minimal ACP agent over stdio for tests that must not spend tokens. Sessions are kept
// in a JSON file named by FAKE_ACP_STATE, so a "restarted" adapter can still resume them —
// the same thing a real provider does with its on-disk session store.
//
// FAKE_ACP_MODES="agent,read-only" advertises a `mode` config option (first value current),
// and a prompt containing `TOOL:<kind>` asks the client's permission for a tool call of that
// kind before replying, reporting each outcome in the reply. `SLEEP:<ms>` delays the reply.
// `REPLIES:["a","b"]` (to the end of its line) scripts this and the following replies.
// FAKE_ACP_EMBEDDED=1 advertises embedded-context support; resource blocks are echoed back
// as `[resource <uri> <chars>]`. `FAIL:` records the prompt, then answers with a JSON-RPC
// error — a provider failure that leaves unclear whether the turn happened. `AUTHFAIL:` answers
// with the `authRequired` error (-32000) instead, and `STDERR:` writes an API error to stderr.
// `LEAK:` writes request headers and environment with credentials to stderr. `ERRCODE:<code>:<message>`
// (to the end of its line) answers with that JSON-RPC error; `PARTIAL:` sends a reply chunk first,
// so the turn fails after it produced output. `ERRDATA:{json}` (before ERRCODE) puts that object in the
// error's `data`. `PEM:` writes a private key, as multi-line PEM and as a GCP JSON key, to stderr.
// Every prompt received is appended to `<FAKE_ACP_STATE>.prompts`, one JSON line each: append
// survives several adapters sharing the state file, which their read-modify-write does not.
//
// `BGTASK:<ms>:<label>` starts a background task during the turn and finishes it <ms> after the reply,
// reported as `async_task_*` session updates to a client that advertised the `asyncTasks` capability
// (claude-agent-acp 0.114.0). Like that adapter it never starts a turn of its own afterwards. Add `REPEAT` to publish the
// terminal state twice more, `MONITOR` to make it a monitor, `CHAIN` to start another such task after every hub wake prompt.
//
// Process-lifetime knobs, for the shutdown tests: FAKE_ACP_PID_DIR records `<pid>.json`
// there (with the grandchild's pid, if any); FAKE_ACP_GRANDCHILD=1 starts a child process
// of its own that never exits; FAKE_ACP_HANG_CLOSE=1 never answers session/close;
// FAKE_ACP_IGNORE_SIGTERM=1 survives SIGTERM, so only a hard kill ends it; and
// FAKE_ACP_EXIT_ON_EOF=1 / FAKE_ACP_EXIT_ON_CLOSE=1 exit cleanly when stdin ends or after
// answering session/close — leaving any grandchild behind, as a careless adapter would.
// FAKE_ACP_CRASH_AFTER_MS=<n> dies of its own accord after n ms with nobody asking, which is
// the one case taskkill cannot clean up afterwards; and FAKE_ACP_KEEPALIVE=1 holds
// a timer open so losing stdin is not enough to end it, which is what makes it a real orphan
// when its hub is killed outright.
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

// The grandchild only has to exist; it inherits the env, so it must not act on the knobs.
/**
 * Windows refuses a write, a rename or a directory creation while another process holds the
 * target open — even for the instant of a read — and returns EPERM, EACCES or EBUSY. Several
 * fakes share this file's state file and pid directory, and three adapters starting at once
 * hit it often enough to have been the suite's main flake: the throw killed the fake
 * mid-handshake, and the hub reported it as
 * `failed to start provider "fake": ACP connection closed`.
 *
 * Same idea as the hub's own state writes (src/fs-retry.ts), kept separate and tiny on
 * purpose: a fixture that imported the code under test could hide a bug in it.
 *
 * Deliberately *much* shorter than the hub's two seconds. The wait is synchronous, so while it
 * runs this fake answers nothing — and an adapter that stops answering is indistinguishable
 * from one that has hung, which is precisely what several of these tests assert about. Measured
 * with four processes racing over one file: a collision takes up to about 150 ms to clear, so
 * the budget is ~300 ms — enough to cover it twice over, and far enough inside the hub's
 * 500 ms stop budget to be invisible to the timing tests. On Windows no save happens on the
 * stop path at all (it sends no session/close there), and off Windows this never retries.
 */
const transient = new Set(process.platform === "win32" ? ["EPERM", "EACCES", "EBUSY"] : []);
const pause = new Int32Array(new SharedArrayBuffer(4));
const retrying = (op) => {
  for (let attempt = 0; ; attempt++) {
    try {
      return op();
    } catch (e) {
      if (attempt >= 15 || !transient.has(e?.code)) throw e;
      Atomics.wait(pause, 0, 0, 20);
    }
  }
};

const isGrandchild = process.argv.includes("--grandchild");
if (isGrandchild) {
  setInterval(() => {}, 1 << 30);
} else {
  if (process.env.FAKE_ACP_IGNORE_SIGTERM === "1") process.on("SIGTERM", () => {});
  const grandchild =
    process.env.FAKE_ACP_GRANDCHILD === "1"
      ? spawn(process.execPath, [fileURLToPath(import.meta.url), "--grandchild"], { stdio: "ignore", windowsHide: true }).pid
      : undefined;
  if (process.env.FAKE_ACP_PID_DIR) {
    // Concurrent creation of the same directory is itself a Windows race, and this runs in
    // the handshake window where a throw looks to the hub like the adapter never starting.
    retrying(() => fs.mkdirSync(process.env.FAKE_ACP_PID_DIR, { recursive: true }));
    retrying(() =>
      fs.writeFileSync(
        path.join(process.env.FAKE_ACP_PID_DIR, `${process.pid}.json`),
        JSON.stringify({ pid: process.pid, grandchild }),
      ),
    );
  }
  // Not unref'd: the point is to outlive the hub, as an adapter that polls or holds a socket does.
  if (process.env.FAKE_ACP_KEEPALIVE === "1") setInterval(() => {}, 1 << 30);
  const crashAfter = Number(process.env.FAKE_ACP_CRASH_AFTER_MS ?? 0);
  // process.exit, not an error: a crash the hub was not told about and cannot have caused.
  if (crashAfter > 0) setTimeout(() => process.exit(7), crashAfter).unref();
}

// FAKE_ACP_ENV_OUT=<file>: write the environment this adapter was started with, for tests of what the hub passes down.
if (process.env.FAKE_ACP_ENV_OUT) fs.writeFileSync(process.env.FAKE_ACP_ENV_OUT, JSON.stringify(process.env));
const stateFile = process.env.FAKE_ACP_STATE;

// Every fake sharing a state file does load → change → save, and rename makes each write whole
// but not the three steps: two fakes that load before either saves lose one of the changes. The
// loser's session vanishes from the file, and on its next prompt `state.sessions[id]` is
// undefined and the fake dies with a TypeError, which the hub reports as a failed agent. Three
// agents dispatched back to back hit it often enough to fail test/wait.test.mjs on macOS. So
// `load` takes a lock that only `save` releases; the two are always called as a pair, in one
// synchronous stretch (the prompt handler saves before it awaits and loads again after).
// mkdir fails if the directory exists, on every OS. The lock is held for a read and a write;
// one older than STALE_MS belongs to a fake that was killed inside that stretch.
const lockDir = `${stateFile}.lock`;
const STALE_MS = 2000;
const lock = () => {
  for (;;) {
    try {
      fs.mkdirSync(lockDir);
      return;
    } catch (e) {
      // EPERM/EACCES: Windows, while the previous holder's directory is still being removed.
      if (!["EEXIST", "EPERM", "EACCES", "EBUSY"].includes(e?.code)) throw e;
      try {
        if (Date.now() - fs.statSync(lockDir).mtimeMs > STALE_MS) fs.rmSync(lockDir, { recursive: true, force: true });
      } catch {}
      Atomics.wait(pause, 0, 0, 2);
    }
  }
};
const unlock = () => retrying(() => fs.rmSync(lockDir, { recursive: true, force: true }));

const load = () => {
  lock();
  try {
    return fs.existsSync(stateFile)
      ? JSON.parse(retrying(() => fs.readFileSync(stateFile, "utf8")))
      : { sessions: {}, calls: [] };
  } catch (e) {
    unlock();
    throw e;
  }
};
// Write-then-rename, so a reader never sees half a write.
const save = (s) => {
  try {
    fs.writeFileSync(`${stateFile}.${process.pid}`, JSON.stringify(s));
    retrying(() => fs.renameSync(`${stateFile}.${process.pid}`, stateFile));
  } finally {
    unlock();
  }
};
const send = (msg) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...msg }) + "\n");
// Writes to a pipe are asynchronous on macOS; exiting straight away could drop the last reply.
const exitAfterFlush = () => process.stdout.write("", () => process.exit(0));
const modes = process.env.FAKE_ACP_MODES?.split(",");
const modeOption = (current) => ({
  id: "mode",
  name: "Mode",
  category: "mode",
  type: "select",
  currentValue: current,
  options: modes.map((value) => ({ value, name: value })),
});

let asyncTasks = false;
/** Set by a BGTASK prompt that also says CHAIN: every hub wake prompt after it starts another such task. */
let chain = null;
let nextRequestId = 1000;
const pending = new Map();
/** Ask the client something and wait for its answer, as an adapter's permission check does. */
const request = (method, params) =>
  new Promise((resolve) => {
    const id = nextRequestId++;
    pending.set(id, resolve);
    send({ id, method, params });
  });

async function askPermissions(sessionId, text) {
  const outcomes = [];
  for (const [, kind] of text.matchAll(/TOOL:(\w+)/g)) {
    const res = await request("session/request_permission", {
      sessionId,
      toolCall: { toolCallId: `call_${kind}`, title: `fake ${kind}`, kind },
      options: [
        { optionId: "allow", name: "Allow", kind: "allow_once" },
        { optionId: "reject", name: "Reject", kind: "reject_once" },
      ],
    });
    outcomes.push(`${kind}=${res.outcome?.outcome === "selected" ? res.outcome.optionId : "cancelled"}`);
  }
  // `CODEXRUN:<command>` (to the end of its line): a command approval as codex-acp sends it: no `kind`, the command in a
  // PowerShell wrapper string, and an "allow always" option that would become a stored rule.
  for (const [, command] of text.matchAll(/CODEXRUN:([^\n]+)/g)) {
    const res = await request("session/request_permission", {
      sessionId,
      toolCall: { toolCallId: `call_codex_${outcomes.length}`, title: command.trim(), rawInput: { command: `"C:\\Program Files\\PowerShell\\7\\pwsh.exe" -Command '${command.trim()}'`, cwd: "C:\\w" } },
      options: [
        { optionId: "allow_once", name: "Yes", kind: "allow_once" },
        { optionId: "accept_execpolicy_amendment", name: "Yes, and don't ask again", kind: "allow_always" },
        { optionId: "cancel", name: "No", kind: "reject_once" },
      ],
    });
    outcomes.push(`codexrun=${res.outcome?.outcome === "selected" ? res.outcome.optionId : "cancelled"}`);
  }
  // `RUN:<command>` (to the end of its line): an execute call with that command as its raw input, as Claude's adapter sends.
  for (const [, command] of text.matchAll(/(?<![A-Z])RUN:([^\n]+)/g)) {
    const res = await request("session/request_permission", {
      sessionId,
      toolCall: { toolCallId: `call_run_${outcomes.length}`, title: command.trim(), kind: "execute", rawInput: { command: command.trim() } },
      options: [
        { optionId: "allow", name: "Allow", kind: "allow_once" },
        { optionId: "reject", name: "Reject", kind: "reject_once" },
      ],
    });
    outcomes.push(`run=${res.outcome?.outcome === "selected" ? res.outcome.optionId : "cancelled"}`);
  }
  // `CLAUDECALL:<command>`: as claude-agent-acp really sends a Bash call: a tool_call update with the kind, then a
  // permission request with no kind. `BARECALL:<command>`: the request alone, no kind anywhere.
  for (const [, how, command] of text.matchAll(/(CLAUDE|BARE)CALL:([^\n]+)/g)) {
    const toolCallId = `call_claude_${outcomes.length}`;
    if (how === "CLAUDE") send({ method: "session/update", params: { sessionId, update: { sessionUpdate: "tool_call", toolCallId, title: command.trim(), kind: "execute", status: "pending", rawInput: { command: command.trim() } } } });
    const res = await request("session/request_permission", {
      sessionId,
      toolCall: { toolCallId, title: command.trim(), rawInput: { command: command.trim(), description: "run it" } },
      options: [
        { optionId: "allow", name: "Allow", kind: "allow_once" },
        { optionId: "reject", name: "Reject", kind: "reject_once" },
      ],
    });
    outcomes.push(`${how.toLowerCase()}=${res.outcome?.outcome === "selected" ? res.outcome.optionId : "cancelled"}`);
  }
  // `MCPAZ:<command>`: a call of the Azure gate's MCP tool, as Claude's adapter names an MCP tool.
  for (const [, command] of text.matchAll(/MCPAZ:([^\n]+)/g)) {
    const res = await request("session/request_permission", {
      sessionId,
      toolCall: { toolCallId: `call_az_${outcomes.length}`, title: "mcp__azure__az", kind: "other", rawInput: { command: command.trim() } },
      options: [
        { optionId: "allow", name: "Allow", kind: "allow_once" },
        { optionId: "reject", name: "Reject", kind: "reject_once" },
      ],
    });
    outcomes.push(`az=${res.outcome?.outcome === "selected" ? res.outcome.optionId : "cancelled"}`);
  }
  // MCP:<server> asks about an MCP call, and PATH:<tool>:<path> about a file tool, in the shapes agy 1.5.25 sends.
  for (const [, server] of text.matchAll(/MCP:([\w-]+)/g)) {
    const res = await request("session/request_permission", {
      sessionId,
      toolCall: { toolCallId: `call_mcp_${server}`, title: "MCP Tool probe_ping", kind: "execute", name: "call_mcp_tool", rawInput: { Arguments: {}, ServerName: server, ToolName: "probe_ping" } },
      options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }, { optionId: "deny", name: "Deny", kind: "reject_once" }],
    });
    outcomes.push(`mcp:${server}=${res.outcome?.outcome === "selected" ? res.outcome.optionId : "cancelled"}`);
  }
  for (const [, tool, file] of text.matchAll(/PATH:(\w+):(\S+)/g)) {
    const res = await request("session/request_permission", {
      sessionId,
      toolCall: { toolCallId: `call_${tool}`, title: `File ${file}`, kind: tool === "read_file" ? "read" : "edit", name: tool, rawInput: { Path: file } },
      options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }, { optionId: "deny", name: "Deny", kind: "reject_once" }],
    });
    outcomes.push(`${tool}=${res.outcome?.outcome === "selected" ? res.outcome.optionId : "cancelled"}`);
  }
  // FAKE_ACP_SILENT_REJECT: like agy, a refused call ends the turn with no text.
  if (process.env.FAKE_ACP_SILENT_REJECT === "1" && outcomes.some((o) => /=(deny|reject|cancelled)$/.test(o))) return null;
  return outcomes.length ? ` [${outcomes.join(" ")}]` : "";
}

const rl = isGrandchild ? null : readline.createInterface({ input: process.stdin });
if (process.env.FAKE_ACP_EXIT_ON_EOF === "1") rl?.on("close", exitAfterFlush);
rl?.on("line", async (line) => {
  if (!line.trim()) return;
  const { id, method, params, result: answer } = JSON.parse(line);
  if (!method && pending.has(id)) {
    pending.get(id)(answer ?? {});
    pending.delete(id);
    return;
  }
  let state = load();
  state.calls.push({ method, sessionId: params?.sessionId, cwd: params?.cwd, modelId: params?.modelId, mcpServers: params?.mcpServers, ...(params?._meta !== undefined ? { meta: params._meta } : {}) });
  let result;
  switch (method) {
    case "initialize":
      asyncTasks = params?.clientCapabilities?._meta?.jetbrains?.air?.capabilities?.includes("asyncTasks") === true;
      result = {
        protocolVersion: 1,
        agentCapabilities: {
          loadSession: true,
          sessionCapabilities: { resume: {}, close: {} },
          promptCapabilities: { embeddedContext: process.env.FAKE_ACP_EMBEDDED === "1" },
        },
        authMethods: [],
        ...(process.env.FAKE_ACP_AGENT_NAME ? { agentInfo: { name: process.env.FAKE_ACP_AGENT_NAME, version: "0" } } : {}),
      };
      break;
    case "session/new": {
      const sessionId = `fake_${Math.random().toString(36).slice(2, 10)}`;
      state.sessions[sessionId] = { history: [] };
      result = { sessionId, ...(modes ? { configOptions: [modeOption(modes[0])] } : {}) };
      break;
    }
    case "session/resume":
    case "session/load":
      if (!state.sessions[params.sessionId]) {
        save(state);
        return send({ id, error: { code: -32002, message: `session not found: ${params.sessionId}` } });
      }
      result = modes ? { configOptions: [modeOption(state.sessions[params.sessionId].mode ?? modes[0])] } : {};
      break;
    case "session/set_config_option":
      state.calls.at(-1).config = { [params.configId]: params.value };
      if (params.configId === "mode") state.sessions[params.sessionId].mode = params.value;
      result = { configOptions: modes ? [modeOption(params.value)] : [] };
      break;
    case "session/prompt": {
      save(state); // the permission round-trip below can interleave with other lines
      const text = params.prompt
        .map((p) => (p.type === "resource" ? `[resource ${p.resource.uri} ${p.resource.text.length}]` : p.text))
        .join("");
      fs.appendFileSync(`${stateFile}.prompts`, JSON.stringify({ sessionId: params.sessionId, text }) + "\n");
      // A provider retrying a failing API call: it writes to stderr and says nothing else.
      if (text.includes("STDERR:")) process.stderr.write("api_error: getaddrinfo ENOTFOUND api.anthropic.com\n");
      if (text.includes("PEM:")) {
        process.stderr.write(
          "loading key\n-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC7PEMBODYONE\nabcdEFGHijklMNOPqrstUVWXyz0123456789PEMBODYTWO+/abcdEFGHijklMNOPqr\n-----END PRIVATE KEY-----\n" +
            '{"type":"service_account","private_key":"-----BEGIN PRIVATE KEY-----\\nGCPBODYONEabcdefgh\\nGCPBODYTWOijklmnop\\n-----END PRIVATE KEY-----\\n"}\n' +
            "key loaded\n",
        );
      }
      if (text.includes("LEAK:")) {
        process.stderr.write(
          "POST /v1/messages Authorization: Bearer sk-ant-api03-SECRETSECRETSECRET\n" +
            "env ANTHROPIC_API_KEY=sk-ant-oat01-ENVENVENVENV GITHUB_TOKEN=ghp_abcdefghijklmnopqrstuvwxyz0123\n" +
            "Cookie: session=COOKIEVALUE123; other=1\nrequest failed\n",
        );
      }
      const permissions = await askPermissions(params.sessionId, text);
      // FAKE_ACP_HUB_SLEEP_MS slows the turns the hub sends by itself (wakes, follow-ups, retries: "[agent-hub] ...").
      const sleep = Number(/SLEEP:(\d+)/.exec(text)?.[1] ?? (text.startsWith("[agent-hub]") ? process.env.FAKE_ACP_HUB_SLEEP_MS ?? 0 : 0));
      if (sleep) await new Promise((r) => setTimeout(r, sleep));
      // Other fakes sharing the file may have saved meanwhile; writing back the copy loaded
      // before the wait would drop the sessions they created, and crash them on their next prompt.
      state = load();
      const s = state.sessions[params.sessionId];
      s.history.push(text);
      const errdata = /ERRDATA:(\{[^}]*\})/.exec(text);
      // `ERRAFTER:<code>:<message>` in an earlier prompt of the session fails only the structured-output
      // correction turn that follows it, after the first turn replied.
      const errcode =
        /ERRCODE:(-?\d+):(.*)$/m.exec(text) ??
        (text.startsWith("Your reply did not end with JSON") ? /ERRAFTER:(-?\d+):(.*)$/m.exec(s.history.join("\n")) : null);
      if (errcode) {
        if (text.includes("PARTIAL:")) {
          send({
            method: "session/update",
            params: {
              sessionId: params.sessionId,
              update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "half a reply" } },
            },
          });
        }
        save(state);
        return send({
          id,
          error: { code: Number(errcode[1]), message: errcode[2], ...(errdata ? { data: JSON.parse(errdata[1]) } : {}) },
        });
      }
      // `RATELIMIT:<resetsAt epoch s>` fails the turn as claude-agent-acp 0.114.0 does when the account is capped
      // (result-end.js turnErrorData: errorKind plus the turn's last rate_limit_event); `RATELIMIT:none` gives no reset.
      // `CODEXLIMIT:` fails it as codex-acp 2.13.0 does (createTurnErrorData with codexErrorInfo usageLimitExceeded).
      const rl = /RATELIMIT:(\d+|none)/.exec(text);
      if (rl) {
        save(state);
        const rateLimit = rl[1] === "none" ? undefined : { status: "rejected", resetsAt: Number(rl[1]), rateLimitType: "five_hour" };
        return send({ id, error: { code: -32603, message: "Internal error", data: { errorKind: "rate_limit", ...(rateLimit ? { rateLimit } : {}) } } });
      }
      if (text.includes("CODEXLIMIT:")) {
        save(state);
        return send({
          id,
          error: {
            code: -32603,
            message: "Internal error",
            data: { message: "You've hit your usage limit. Try again in 2 hours 5 minutes.", codexErrorInfo: "usageLimitExceeded" },
          },
        });
      }
      // `TOOLRUNNING:<title>` reports a tool call in progress and ends the turn without ever reporting it finished.
      const running = /TOOLRUNNING:(.*)$/m.exec(text);
      if (running) {
        send({
          method: "session/update",
          params: { sessionId: params.sessionId, update: { sessionUpdate: "tool_call", toolCallId: "call_bg1", title: running[1], kind: "execute", status: "in_progress" } },
        });
      }
      if (text.includes("AUTHFAIL:")) {
        save(state);
        return send({ id, error: { code: -32000, message: "Authentication required: OAuth access token has been revoked." } });
      }
      if (text.includes("FAIL:")) {
        save(state);
        return send({ id, error: { code: -32603, message: "fake provider failure" } });
      }
      const scripted = /REPLIES:(.*)$/m.exec(text);
      if (scripted) s.queue = JSON.parse(scripted[1]);
      const reply = s.queue?.length ? s.queue.shift() : `heard ${s.history.length}: ${s.history.join(" | ")}${permissions}`;
      if (permissions !== null) send({
        method: "session/update",
        params: {
          sessionId: params.sessionId,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: reply },
          },
        },
      });
      result = { stopReason: "end_turn" };
      // FAKE_ACP_USED_PER_TURN=<n>: report a context that grows by n tokens with every prompt of the session, as usage_update does.
      if (process.env.FAKE_ACP_USED_PER_TURN) {
        send({ method: "session/update", params: { sessionId: params.sessionId, update: { sessionUpdate: "usage_update", used: Number(process.env.FAKE_ACP_USED_PER_TURN) * s.history.length, size: 200000 } } });
      }
      let bg = /BGTASK:(\d+):(.*)$/m.exec(text);
      if (bg && /CHAIN/.test(text)) chain = { ms: bg[1], label: bg[2] };
      if (!bg && chain && /^\[agent-hub\] (A background task|\d+ background tasks)/.test(text)) bg = [null, chain.ms, chain.label];
      const taskType = /MONITOR/.test(text) ? "monitor" : "shell";
      const repeat = /REPEAT/.test(text);
      if (bg && asyncTasks) {
        const taskId = `task_${Math.random().toString(36).slice(2, 8)}`;
        const note = (update) => send({ method: "session/update", params: { sessionId: params.sessionId, update } });
        note({ sessionUpdate: "async_task_spawned", asyncTaskId: taskId, name: bg[2], taskType, description: bg[2], showInTranscript: false, canStop: true });
        const autonomous = /AUTONOMOUS:(.*)$/m.exec(text);
        setTimeout(() => {
          note({ sessionUpdate: "async_task_state_update", asyncTaskId: taskId, state: "completed", summary: `${bg[2]} done`, outputFilePath: `/tmp/${taskId}.output` });
          if (repeat) {
            // The adapter republishes a corrected terminal state on purpose: the same task, completed again and then stopped.
            note({ sessionUpdate: "async_task_state_update", asyncTaskId: taskId, state: "completed", summary: `${bg[2]} done` });
            note({ sessionUpdate: "async_task_state_update", asyncTaskId: taskId, state: "stopped" });
          }
          if (!autonomous) return;
          // As 0.114.0 does: the notification starts a turn of its own, reported as an autonomous-turn task.
          const turnId = `autonomous-turn-${Math.random().toString(36).slice(2, 10)}`;
          note({ sessionUpdate: "async_task_spawned", asyncTaskId: turnId, name: "Claude is working", taskType: "agent", description: `Background command "${bg[2]}" completed`, showInTranscript: false, canStop: false });
          note({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: autonomous[1] } });
          note({ sessionUpdate: "async_task_state_update", asyncTaskId: turnId, state: "completed" });
        }, Number(bg[1]));
      }
      break;
    }
    case "session/close":
      if (process.env.FAKE_ACP_HANG_CLOSE === "1") return save(state);
      if (process.env.FAKE_ACP_EXIT_ON_CLOSE === "1") {
        save(state);
        send({ id, result: {} });
        return exitAfterFlush();
      }
      result = {};
      break;
    default:
      // FAKE_ACP_NO_STEER=1: like agy, no `_session/steering`, so the hub falls back to cancel and re-prompt.
      if (method === "_session/steering" && process.env.FAKE_ACP_NO_STEER === "1") {
        return send({ id, error: { code: -32601, message: "Method not found: _session/steering" } });
      }
      result = {};
  }
  save(state);
  if (id !== undefined) send({ id, result });
});
