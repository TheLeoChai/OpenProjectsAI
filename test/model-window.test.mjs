// example's example 4: with hub memory on, refuse to start an agent whose model has under a 1M token window; otherwise warn
// once. Windows come from each CLI's own data, and an unknown window is warned about, never refused.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { removeDir } from "./fixtures/hub-client.mjs";
import { claudeWindow, codexWindow, modelWindow, windowVerdict } from "../dist/model-window.js";
import { startHub } from "./fixtures/hub-client.mjs";

function tmp(t, prefix) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  // An adapter still exiting on Windows can hold the folder for a moment: report, do not fail the test.
  t.after(() => removeDir(dir));
  return dir;
}

/** A Codex home with a models cache (the shape of ~/.codex/models_cache.json) and a config.toml. */
function codexHome(t, toml = 'model = "gpt-small"\n') {
  const home = tmp(t, "model-window-codex-");
  fs.writeFileSync(
    path.join(home, "models_cache.json"),
    JSON.stringify({ models: [{ slug: "gpt-small", context_window: 272000, max_context_window: 872000 }, { slug: "gpt-big", context_window: 1_050_000 }] }),
  );
  fs.writeFileSync(path.join(home, "config.toml"), toml);
  return home;
}

test("Claude windows: [1m] ids, the known model table, agy's tier suffixes and dated ids; aliases and unlisted ids are unknown", () => {
  for (const id of ["claude-opus-5-5", "claude-opus-5", "claude-sonnet-5-5", "claude-fable-5-2", "claude-haiku-5-5", "claude-opus-5-5-high", "opus[1m]", "claude-sonnet-4-6[1m]"]) {
    assert.equal(claudeWindow(id)?.tokens, 1_000_000, id);
  }
  assert.equal(claudeWindow("claude-haiku-4-5")?.tokens, 200_000);
  assert.equal(claudeWindow("claude-haiku-4-5-20251001")?.tokens, 200_000);
  for (const id of ["opus", "sonnet", "default", "claude-opus-4-5", "claude-sonnet-4-5", "gemini-4-neon-high"]) assert.equal(claudeWindow(id), null, id);
});

test("Codex windows: model_context_window when set for that model, else the models cache; effort suffixes are ignored", (t) => {
  const home = codexHome(t);
  assert.equal(codexWindow("gpt-small", home).tokens, 272000);
  assert.equal(codexWindow("gpt-big[high]", home).tokens, 1_050_000);
  assert.equal(codexWindow("gpt-big/high", home).tokens, 1_050_000);
  assert.equal(codexWindow(undefined, home).tokens, 272000, "the default model is config.toml's");
  assert.equal(codexWindow("gpt-none", home), null);
  fs.writeFileSync(path.join(home, "config.toml"), 'model = "gpt-small"\nmodel_context_window = 1200000\n');
  assert.equal(codexWindow("gpt-small", home).tokens, 1_200_000);
  assert.equal(codexWindow("gpt-big", home).tokens, 1_050_000, "the override belongs to config.toml's model only");
  const unknown = modelWindow("codex", { command: "x", args: ["codex-acp"], env: { CODEX_HOME: home } }, "gpt-none");
  assert.equal(unknown.tokens, null);
  assert.match(unknown.source, /^UNKNOWN/);
  assert.match(modelWindow("antigravity", { command: "agy", args: ["acp"] }, "gemini-4-neon-high").source, /^UNKNOWN: antigravity publishes no context window/);
  assert.equal(modelWindow("antigravity", { command: "agy", args: ["acp"] }, "claude-opus-5-5-high").tokens, 1_000_000);
});

test("the verdict: nothing at 1M, refuse under 1M with memory on, warn otherwise, and only warn on an unknown window", () => {
  assert.equal(windowVerdict("codex", "gpt-big", { tokens: 1_050_000, source: "s" }, true), null);
  assert.match(windowVerdict("codex", "gpt-small", { tokens: 272000, source: "s" }, true).refuse, /hub memory is on .* 272,000 tokens/);
  assert.match(windowVerdict("codex", "gpt-small", { tokens: 272000, source: "s" }, false).warn, /under 1M/);
  const unknown = windowVerdict("antigravity", "gemini", { tokens: null, source: "UNKNOWN: x" }, true);
  assert.ok(!("refuse" in unknown));
  assert.match(unknown.warn, /UNKNOWN/);
});

test("the hub refuses an under-1M model with memory on, named or picked by default, and warns once with memory off", async (t) => {
  const home = codexHome(t);
  const providers = { codex: { CODEX_HOME: home } };
  const on = await startHub(t, { providers, setup: { advancedTools: true, memory: true } });
  const named = await on.call("agent_dispatch", { prompt: "hi", model: "gpt-small", name: "a" });
  assert.match(named.error, /hub memory is on .*codex model gpt-small has 272,000 tokens/);
  // No model named: the adapter's default (config.toml's) is checked once the session is open, and the agent is stopped.
  const byDefault = await on.call("agent_dispatch", { prompt: "hi", name: "b" });
  assert.match(byDefault.error, /hub memory is on .*gpt-small/);
  assert.deepEqual((await on.call("agent_status", {})).agents, [], "the refused agent is not left running");
  const big = await on.call("agent_dispatch", { prompt: "hi", model: "gpt-big", name: "c" });
  assert.ok(big.agent_id, JSON.stringify(big));
  assert.equal(big.context_window_warning, undefined);
  await on.call("agent_stop", { agent_id: "c" });

  const off = await startHub(t, { providers });
  const first = await off.call("agent_dispatch", { prompt: "hi", model: "gpt-small", name: "d" });
  assert.match(first.context_window_warning, /gpt-small has a context window of 272,000 tokens .*under 1M/);
  const second = await off.call("agent_dispatch", { prompt: "hi", model: "gpt-small", name: "e" });
  assert.ok(second.agent_id);
  assert.equal(second.context_window_warning, undefined, "warned once per model");
  await off.call("agent_stop", { agent_id: "d" });
  await off.call("agent_stop", { agent_id: "e" });

  // An unknown window is never refused, even with memory on.
  const fake = await startHub(t, { setup: { memory: true } });
  const unknown = await fake.call("agent_dispatch", { prompt: "hi", name: "f" });
  assert.ok(unknown.agent_id, JSON.stringify(unknown));
  assert.match(unknown.context_window_warning, /UNKNOWN/);
  await fake.call("agent_stop", { agent_id: "f" });
});
