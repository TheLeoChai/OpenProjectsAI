// Guards against a stale model catalogue. The list an agent advertises comes from its
// adapter's vendor SDK, so an out-of-date adapter silently hides new models — that is
// exactly how GPT-6 and Opus 5 went missing. This asserts the newest families are
// visible and that selecting one actually binds.
//
// Adapters publish models two different ways: Codex sends a `models` block on
// session/new, the Claude adapter sends a `model` entry in `configOptions`. Both are
// covered here.
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const data = (r) => JSON.parse(r.content.map((c) => c.text).join("\n"));

const transport = new StdioClientTransport({
  command: process.execPath,
  args: [path.join(root, "dist", "index.js")],
  cwd: root,
  stderr: "inherit",
  env: process.env,
});
const client = new Client({ name: "models-test", version: "0" });
await client.connect(transport);

const BLOCKING = { timeout: 600_000, resetTimeoutOnProgress: true, onprogress: () => {} };

async function catalogue(provider) {
  const res = data(
    await client.callTool({ name: "agent_models", arguments: { provider } }, undefined, BLOCKING),
  );
  const ids = res.models.map((m) => m.modelId);
  const label = res.agent_info?.title ?? res.agent_info?.name ?? provider;
  console.log(`\n=== ${provider} (${label} ${res.agent_info?.version ?? ""}) ===`);
  console.log("current:", res.current_model);
  console.log("models :", ids.join(", "));
  const opts = (res.config_options ?? []).map((o) => `${o.id}=${o.current}`);
  if (opts.length) console.log("config :", opts.join("  "));
  return { ids, res };
}

// --- codex: newest family present, reasoning tiers in the model id -------------
const codex = await catalogue("codex");
const gpt6 = codex.ids.filter((m) => m.startsWith("gpt-6"));
if (gpt6.length === 0) {
  throw new Error(
    `no gpt-6 model advertised — @agentclientprotocol/codex-acp is probably stale. Got: ${codex.ids.join(", ")}`,
  );
}
for (const tier of ["[low]", "[high]", "[max]"]) {
  if (!gpt6.some((m) => m.endsWith(tier))) throw new Error(`gpt-6 is missing a ${tier} tier`);
}

// --- claude: newest models present --------------------------------------------
const claude = await catalogue("claude");
for (const want of ["opus", "fable"]) {
  if (!claude.ids.some((m) => m.toLowerCase().includes(want))) {
    throw new Error(
      `no "${want}" model advertised — the Claude adapter is probably stale. Got: ${claude.ids.join(", ")}`,
    );
  }
}
const effort = (claude.res.config_options ?? []).find((o) => o.id === "effort");
if (!effort) throw new Error("claude no longer exposes an effort (thinking level) option");
for (const level of ["low", "max"]) {
  if (!effort.values?.includes(level)) throw new Error(`effort is missing "${level}"`);
}

// --- antigravity: Gemini 4 Argon + thought_level present -----------------------
const antigravity = await catalogue("antigravity");
for (const want of ["gemini-4-argon", "gemini-4-argon-low", "gemini-4-argon-medium", "gemini-4-argon-high"]) {
  if (!antigravity.ids.includes(want)) {
    throw new Error(
      `no "${want}" model advertised by antigravity. Got: ${antigravity.ids.join(", ")}`,
    );
  }
}
const thoughtLevel = (antigravity.res.config_options ?? []).find((o) => o.id === "thought_level");
if (!thoughtLevel) throw new Error("antigravity no longer exposes a thought_level option");
for (const level of ["low", "medium", "high"]) {
  if (!thoughtLevel.values?.includes(level)) throw new Error(`thought_level is missing "${level}"`);
}

// --- selection actually binds, on all shapes -----------------------------------
console.log("\n=== binding a model on each provider ===");
const fable = claude.ids.find((m) => m.toLowerCase().includes("fable"));
const astra = gpt6.find((m) => m.endsWith("[low]"));

for (const [agent, provider, model, extra] of [
  ["gpt6", "codex", astra, {}],
  ["fab", "claude", fable, { effort: "max" }],
  ["agy", "antigravity", "gemini-4-argon", { effort: "high" }],
]) {
  const res = data(
    await client.callTool(
      {
        name: "agent_ask",
        arguments: { agent, provider, model, ...extra, message: "Reply with exactly: BOUND.", timeout_s: 300 },
      },
      undefined,
      BLOCKING,
    ),
  );
  const st = data(await client.callTool({ name: "agent_status", arguments: { agent_id: agent } }));
  console.log(`${agent.padEnd(5)} asked for ${model}${extra.effort ? ` effort=${extra.effort}` : ""} -> bound ${st.model}`);
  if (st.model !== model) throw new Error(`${agent}: asked for ${model}, session reports ${st.model}`);
  if (!res.reply?.trim()) throw new Error(`${agent}: empty reply`);
  await client.callTool({ name: "agent_stop", arguments: { agent_id: agent } });
}

// --- an unknown model fails loudly rather than silently falling back ------------
const bad = await client.callTool({
  name: "agent_ask",
  arguments: { agent: "bogus", provider: "codex", model: "gpt-9-nope[max]", message: "hi" },
});
if (!bad.isError) throw new Error("an unknown model id was accepted instead of rejected");
console.log("\nunknown model rejected:", bad.content[0].text.slice(0, 110) + "…");

await client.close();
console.log("\nMODELS OK");
process.exit(0);
