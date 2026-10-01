// Minimal ACP agent over stdio for tests that must not spend tokens. Sessions are kept
// in a JSON file named by FAKE_ACP_STATE, so a "restarted" adapter can still resume them —
// the same thing a real provider does with its on-disk session store.
import fs from "node:fs";
import readline from "node:readline";

const stateFile = process.env.FAKE_ACP_STATE;
const load = () => (fs.existsSync(stateFile) ? JSON.parse(fs.readFileSync(stateFile, "utf8")) : { sessions: {}, calls: [] });
const save = (s) => fs.writeFileSync(stateFile, JSON.stringify(s));
const send = (msg) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...msg }) + "\n");

readline.createInterface({ input: process.stdin }).on("line", (line) => {
  if (!line.trim()) return;
  const { id, method, params } = JSON.parse(line);
  const state = load();
  state.calls.push({ method, sessionId: params?.sessionId, cwd: params?.cwd, mcpServers: params?.mcpServers });
  let result;
  switch (method) {
    case "initialize":
      result = {
        protocolVersion: 1,
        agentCapabilities: { loadSession: true, sessionCapabilities: { resume: {}, close: {} } },
        authMethods: [],
      };
      break;
    case "session/new": {
      const sessionId = `fake_${Math.random().toString(36).slice(2, 10)}`;
      state.sessions[sessionId] = { history: [] };
      result = { sessionId };
      break;
    }
    case "session/resume":
    case "session/load":
      if (!state.sessions[params.sessionId]) {
        save(state);
        return send({ id, error: { code: -32002, message: `session not found: ${params.sessionId}` } });
      }
      result = {};
      break;
    case "session/prompt": {
      const s = state.sessions[params.sessionId];
      const text = params.prompt.map((p) => p.text).join("");
      s.history.push(text);
      send({
        method: "session/update",
        params: {
          sessionId: params.sessionId,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: `heard ${s.history.length}: ${s.history.join(" | ")}` },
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
