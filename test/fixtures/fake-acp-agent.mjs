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
// error — a provider failure that leaves unclear whether the turn happened.
// Every prompt received is appended to `<FAKE_ACP_STATE>.prompts`, one JSON line each: append
// survives several adapters sharing the state file, which their read-modify-write does not.
import fs from "node:fs";
import readline from "node:readline";

const stateFile = process.env.FAKE_ACP_STATE;
const load = () => (fs.existsSync(stateFile) ? JSON.parse(fs.readFileSync(stateFile, "utf8")) : { sessions: {}, calls: [] });
const save = (s) => fs.writeFileSync(stateFile, JSON.stringify(s));
const send = (msg) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...msg }) + "\n");
const modes = process.env.FAKE_ACP_MODES?.split(",");
const modeOption = (current) => ({
  id: "mode",
  name: "Mode",
  category: "mode",
  type: "select",
  currentValue: current,
  options: modes.map((value) => ({ value, name: value })),
});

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
  return outcomes.length ? ` [${outcomes.join(" ")}]` : "";
}

readline.createInterface({ input: process.stdin }).on("line", async (line) => {
  if (!line.trim()) return;
  const { id, method, params, result: answer } = JSON.parse(line);
  if (!method && pending.has(id)) {
    pending.get(id)(answer ?? {});
    pending.delete(id);
    return;
  }
  const state = load();
  state.calls.push({ method, sessionId: params?.sessionId, cwd: params?.cwd, modelId: params?.modelId, mcpServers: params?.mcpServers });
  let result;
  switch (method) {
    case "initialize":
      result = {
        protocolVersion: 1,
        agentCapabilities: {
          loadSession: true,
          sessionCapabilities: { resume: {}, close: {} },
          promptCapabilities: { embeddedContext: process.env.FAKE_ACP_EMBEDDED === "1" },
        },
        authMethods: [],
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
      const s = state.sessions[params.sessionId];
      const text = params.prompt
        .map((p) => (p.type === "resource" ? `[resource ${p.resource.uri} ${p.resource.text.length}]` : p.text))
        .join("");
      fs.appendFileSync(`${stateFile}.prompts`, JSON.stringify({ sessionId: params.sessionId, text }) + "\n");
      const permissions = await askPermissions(params.sessionId, text);
      const sleep = Number(/SLEEP:(\d+)/.exec(text)?.[1] ?? 0);
      if (sleep) await new Promise((r) => setTimeout(r, sleep));
      s.history.push(text);
      if (text.includes("FAIL:")) {
        save(state);
        return send({ id, error: { code: -32603, message: "fake provider failure" } });
      }
      const scripted = /REPLIES:(.*)$/m.exec(text);
      if (scripted) s.queue = JSON.parse(scripted[1]);
      const reply = s.queue?.length ? s.queue.shift() : `heard ${s.history.length}: ${s.history.join(" | ")}${permissions}`;
      send({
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
      break;
    }
    default:
      result = {};
  }
  save(state);
  if (id !== undefined) send({ id, result });
});
