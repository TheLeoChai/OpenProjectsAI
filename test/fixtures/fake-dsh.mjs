// A fake `dsh acp` for token-free tests, shaped by what dsh 0.2.2-rc.5 does (read live):
//  - initialize advertises sessionCapabilities close, list and resume, and no loadSession;
//  - a permission request carries only a toolCallId: the tool's title and input came in an earlier tool_call update;
//  - session/list gives each session's recorded cwd, and session/resume takes it back;
//  - the model choice is a `model` select in configOptions.
// Sessions live in the JSON file FAKE_DSH_STATE. Every call is appended to FAKE_DSH_LOG (one JSON line each) with the
// params it came with, and the adapter's own environment is written to FAKE_DSH_ENV_OUT.
//
// Prompt scripts: `[perm:<command>]` runs a pwsh call that asks permission with the id only and reports the outcome;
// `[permunknown]` asks about an id no update described; `[edit:<path>]` the same for an edit; `[env]` reports
// DSH_PERMISSION_MODE; anything else answers `ok:<text>`.
import fs from "node:fs";
import readline from "node:readline";

const state = process.env.FAKE_DSH_STATE;
const log = (o) => process.env.FAKE_DSH_LOG && fs.appendFileSync(process.env.FAKE_DSH_LOG, JSON.stringify(o) + "\n");
if (process.env.FAKE_DSH_ENV_OUT) fs.writeFileSync(process.env.FAKE_DSH_ENV_OUT, JSON.stringify(process.env));
const load = () => (state && fs.existsSync(state) ? JSON.parse(fs.readFileSync(state, "utf8")) : { sessions: {} });
const save = (s) => state && fs.writeFileSync(state, JSON.stringify(s));
const send = (o) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...o }) + "\n");
const update = (sessionId, u) => send({ method: "session/update", params: { sessionId, update: u } });
const pending = new Map();
let nextId = 1000;
const ask = (params) => new Promise((resolve) => {
  const id = nextId++;
  pending.set(id, resolve);
  send({ id, method: "session/request_permission", params });
});
const configOptions = [
  // dsh groups the choices by provider and names each by a JSON array.
  { id: "model", name: "Model", category: "model", type: "select", currentValue: '["mock","mock-model"]', options: [{ group: "mock", name: "mock", options: [{ value: '["mock","mock-model"]', name: "mock-model" }, { value: '["mock","other-model"]', name: "other-model" }] }] },
];
let sessions = 0;

async function prompt(sessionId, text) {
  const perm = /\[perm:([^\]]*)\]/.exec(text);
  const edit = /\[edit:([^\]]*)\]/.exec(text);
  const unknown = /\[permunknown\]/.test(text);
  if (perm || edit || unknown) {
    const toolCallId = `call_${nextId++}`;
    if (!unknown) {
      update(sessionId, perm
        ? { sessionUpdate: "tool_call", toolCallId, title: "pwsh", kind: "execute", status: "pending", rawInput: { command: perm[1], description: "test", workdir: process.cwd() } }
        : { sessionUpdate: "tool_call", toolCallId, title: "edit", kind: "edit", status: "pending", rawInput: { file_path: edit[1], old_string: "a", new_string: "b" } });
    }
    const answer = await ask({
      sessionId,
      toolCall: { toolCallId },
      options: [{ optionId: "allow-once", name: "Allow", kind: "allow_once" }, { optionId: "reject-once", name: "Reject", kind: "reject_once" }],
    });
    const picked = answer?.outcome?.outcome === "selected" ? answer.outcome.optionId : answer?.outcome?.outcome;
    update(sessionId, { sessionUpdate: "tool_call_update", toolCallId, status: picked === "allow-once" ? "completed" : "failed" });
    update(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: `permission:${picked}` } });
    return;
  }
  const reply = /\[env\]/.test(text) ? `sandbox=${process.env.DSH_PERMISSION_MODE ?? "unset"}` : `ok:${text}`;
  update(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: reply } });
}

const handlers = {
  initialize: () => ({ protocolVersion: 1, agentInfo: { name: "deepseek-harness-acp", version: "0.0.1" }, agentCapabilities: { sessionCapabilities: { close: {}, list: {}, resume: {} } }, authMethods: [] }),
  "session/new": (p) => {
    const s = load();
    const sessionId = `00000000-0000-4000-8000-${String(++sessions).padStart(4, "0")}${String(process.pid).padStart(8, "0")}`.slice(0, 36);
    s.sessions[sessionId] = { sessionId, cwd: p.cwd };
    save(s);
    return { sessionId, configOptions };
  },
  "session/list": () => ({ sessions: Object.values(load().sessions) }),
  "session/resume": (p) => {
    if (!load().sessions[p.sessionId]) throw Object.assign(new Error("unknown session"), { code: -32602 });
    return { configOptions };
  },
  "session/set_config_option": () => ({ configOptions }),
  "session/close": () => ({}),
  "session/cancel": () => ({}),
  "session/prompt": async (p) => {
    const text = (p.prompt ?? []).map((b) => b.text ?? "").join("");
    await prompt(p.sessionId, text);
    return { stopReason: "end_turn" };
  },
};

readline.createInterface({ input: process.stdin }).on("line", async (line) => {
  let m;
  try { m = JSON.parse(line); } catch { return; }
  if (m.method === undefined && pending.has(m.id)) {
    pending.get(m.id)(m.result);
    pending.delete(m.id);
    return;
  }
  if (m.method === "session/cancel" && m.id === undefined) return;
  log({ method: m.method, params: m.params });
  const h = handlers[m.method];
  if (!h) return send({ id: m.id, error: { code: -32601, message: `no ${m.method}` } });
  try {
    send({ id: m.id, result: await h(m.params ?? {}) });
  } catch (e) {
    send({ id: m.id, error: { code: e.code ?? -32603, message: e.message } });
  }
});
process.stdin.on("end", () => process.exit(0));
