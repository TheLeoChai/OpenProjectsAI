// A local stand-in for the model behind `codex`: an OpenAI Responses API server that answers every
// request with a short assistant message and records what it was sent. It lets the Codex channel
// tests drive the real `codex` binary (app-server, `queue`, `exec resume`, hooks, `notify`) without
// a ChatGPT login or any network.
//
// Behaviour is chosen by the newest user message:
//   - contains "SLOW": the reply is held for `slowMs` (default 4000) so a turn stays running;
//   - otherwise it answers at once with "ack: <that message>".
// `requests` holds each request body, so a test can assert that a delivered message reached the model.
import http from "node:http";

export async function startMockResponses({ slowMs = 4000 } = {}) {
  const requests = [];
  const sse = (res, events) => {
    for (const [event, data] of events) res.write(`event: ${event}\ndata: ${JSON.stringify({ type: event, ...data })}\n\n`);
  };

  const server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", async () => {
      if (req.method !== "POST" || !/\/responses$/.test(req.url ?? "")) {
        res.writeHead(404).end();
        return;
      }
      const body = raw ? JSON.parse(raw) : {};
      const items = Array.isArray(body.input) ? body.input : [];
      const texts = (item) =>
        (Array.isArray(item.content) ? item.content : []).map((c) => c.text ?? "").join("");
      const user = items.filter((i) => i.type === "message" && i.role === "user").map(texts);
      const latest = user.at(-1) ?? "";
      requests.push({ at: Date.now(), user, latest, body });

      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
      const id = `resp_${requests.length}`;
      sse(res, [["response.created", { response: { id } }]]);
      if (latest.includes("SLOW")) await new Promise((r) => setTimeout(r, slowMs));
      const text = `ack: ${latest.slice(0, 200)}`;
      const message = { type: "message", role: "assistant", id: `msg_${requests.length}`, content: [{ type: "output_text", text }] };
      sse(res, [
        ["response.output_item.added", { output_index: 0, item: { ...message, content: [] } }],
        ["response.output_text.delta", { item_id: message.id, output_index: 0, content_index: 0, delta: text }],
        ["response.output_item.done", { output_index: 0, item: message }],
        [
          "response.completed",
          {
            response: {
              id,
              usage: { input_tokens: 1, input_tokens_details: null, output_tokens: 1, output_tokens_details: null, total_tokens: 2 },
            },
          },
        ],
      ]);
      res.end();
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const port = server.address().port;
  return {
    port,
    url: `http://127.0.0.1:${port}/v1`,
    requests,
    close: () => new Promise((r) => (server.closeAllConnections?.(), server.close(() => r()))),
  };
}

/**
 * The `config.toml` of a sandbox CODEX_HOME whose only model provider is a mock from `startMockResponses`.
 * `topLevel` is extra TOML placed before the first table (a `notify = [...]` line must be there).
 */
export function mockCodexConfig(mock, topLevel = "") {
  return [
    'model = "mock-model"',
    'model_provider = "mock"',
    'approval_policy = "never"',
    'sandbox_mode = "read-only"',
    topLevel,
    "",
    "[model_providers.mock]",
    'name = "mock"',
    `base_url = "${mock.url}"`,
    'wire_api = "responses"',
    "requires_openai_auth = false",
    "",
  ].join("\n");
}
