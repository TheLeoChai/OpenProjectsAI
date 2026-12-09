import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  DESCRIPTORS,
  OP_NAMES,
  acpDescriptor,
  channelView,
  defineProvider,
  listCapabilities,
  no,
  ok,
  providerCapabilitiesEnabled,
  resolveProvider,
  summarize,
  validateDescriptor,
} from "../dist/providers/index.js";
import { claudeAccounts } from "../dist/providers/claude.js";
import { stampSetup } from "../dist/setup-stamp.js";

const ALL = [...Object.values(DESCRIPTORS), acpDescriptor];
const providersWithClaudeB = {
  claude: { command: "node", args: ["claude-agent-acp"] },
  "claude-2": { command: "node", args: ["claude-agent-acp"], env: { CLAUDE_CONFIG_DIR: "C:/Users/someone/.claude-second" } },
  codex: { command: "node", args: ["codex-acp"] },
};

test("every provider the hub ships has a descriptor", () => {
  for (const key of ["claude", "codex", "antigravity", "gemini", "cursor", "opencode"]) {
    assert.ok(DESCRIPTORS[key], `descriptor for ${key}`);
    assert.equal(DESCRIPTORS[key].key, key);
  }
  assert.equal(acpDescriptor.key, "acp");
});

test("every descriptor declares all nine operations and validates", () => {
  assert.deepEqual([...OP_NAMES], [
    "start_local", "start_cloud", "resume", "wake_idle", "deliver_running", "send", "notify", "status", "stop",
  ]);
  for (const d of ALL) {
    for (const op of OP_NAMES) assert.ok(d.ops[op], `${d.key} declares ${op}`);
    assert.deepEqual(validateDescriptor(d), [], d.key);
  }
});

test("every unsupported op names a fallback that is supported or none", () => {
  for (const d of ALL) {
    for (const [name, op] of Object.entries(d.ops)) {
      if (op.supported) continue;
      assert.ok(op.fallback, `${d.key}.${name} names a fallback`);
      assert.ok(op.reason, `${d.key}.${name} gives a reason`);
      if (op.fallback !== "none") assert.equal(d.ops[op.fallback].supported, true, `${d.key}.${name} -> ${op.fallback}`);
    }
  }
});

test("every supported op names its mechanism and whether it is verified", () => {
  for (const d of ALL) {
    for (const [name, op] of Object.entries(d.ops)) {
      if (!op.supported) continue;
      assert.ok(op.mechanism.trim(), `${d.key}.${name} mechanism`);
      assert.ok(["confirmed", "unverified"].includes(op.verified), `${d.key}.${name} verified`);
      if (op.verified === "unverified") assert.ok(op.test, `${d.key}.${name} names the test that settles it`);
    }
  }
});

test("deliver_running declares in advance whether it can steer", () => {
  for (const d of ALL) {
    const op = d.ops.deliver_running;
    if (!op.supported) continue;
    assert.ok(op.steer, `${d.key} declares steer`);
    if (!op.steer.supported) assert.ok(["queue", "cancel_and_reprompt"].includes(op.steer.fallback));
  }
  assert.equal(DESCRIPTORS.claude.ops.deliver_running.steer.supported, false);
  assert.equal(DESCRIPTORS.claude.ops.deliver_running.steer.fallback, "cancel_and_reprompt");
  assert.equal(DESCRIPTORS.codex.ops.deliver_running.steer.supported, true);
});

test("the contract's matrix is encoded where it says unsupported", () => {
  assert.deepEqual(
    { supported: DESCRIPTORS.gemini.ops.start_cloud.supported, fallback: DESCRIPTORS.gemini.ops.start_cloud.fallback },
    { supported: false, fallback: "none" },
  );
  assert.equal(DESCRIPTORS.codex.cloud.deliver.supported, false);
  assert.equal(DESCRIPTORS.codex.cloud.deliver.fallback, "start_cloud");
  assert.equal(DESCRIPTORS.codex.ops.start_cloud.verified, "unverified");
  const agyWake = DESCRIPTORS.antigravity.ops.wake_idle;
  assert.equal(agyWake.scope, "hub_started");
  assert.equal(agyWake.elsewhere.fallback, "deliver_running");
  assert.equal(DESCRIPTORS.claude.ops.start_cloud.supported, true);
  assert.equal(DESCRIPTORS.claude.cloud.callback, "mcp_over_tunnel");
  assert.equal(DESCRIPTORS.opencode.ops.wake_idle.supported, true);
  assert.equal(DESCRIPTORS.opencode.ops.start_local.supported, false);
});

test("send is derived from the ladder rungs the provider has", () => {
  assert.match(DESCRIPTORS.claude.ops.send.mechanism, /resume \| wake_idle \| deliver_running/);
  assert.match(DESCRIPTORS.opencode.ops.send.mechanism, /^daemon ladder, by session state: wake_idle \| deliver_running$/);
  const none = defineProvider({
    key: "mute",
    label: "Mute",
    register: { hooks: [] },
    ops: {
      start_local: ok("x", "confirmed"),
      start_cloud: no("none", "no"),
      resume: no("none", "no"),
      wake_idle: no("none", "no"),
      deliver_running: no("none", "no"),
      notify: no("none", "no"),
      status: no("none", "no"),
      stop: no("none", "no"),
    },
  });
  assert.equal(none.ops.send.supported, false);
  assert.equal(none.ops.send.fallback, "none");
  assert.deepEqual(validateDescriptor(none), []);
});

test("the validator rejects an incomplete descriptor", () => {
  const good = DESCRIPTORS.gemini;
  const clone = () => ({ ...good, ops: { ...good.ops } });

  const missing = clone();
  delete missing.ops.stop;
  assert.match(validateDescriptor(missing).join("\n"), /ops\.stop: missing/);

  const noFallback = clone();
  noFallback.ops.start_cloud = { supported: false, reason: "r" };
  assert.match(validateDescriptor(noFallback).join("\n"), /start_cloud.*fallback/);

  const noReason = clone();
  noReason.ops.start_cloud = { supported: false, fallback: "none" };
  assert.match(validateDescriptor(noReason).join("\n"), /gives no reason/);

  const toUnsupported = clone();
  toUnsupported.ops.start_cloud = no("resume", "r");
  toUnsupported.ops.resume = no("none", "r");
  assert.match(validateDescriptor(toUnsupported).join("\n"), /itself unsupported/);

  const selfRef = clone();
  selfRef.ops.stop = no("stop", "r");
  assert.match(validateDescriptor(selfRef).join("\n"), /falls back to itself/);

  const noMechanism = clone();
  noMechanism.ops.stop = ok(" ", "confirmed");
  assert.match(validateDescriptor(noMechanism).join("\n"), /no mechanism/);

  const noTest = clone();
  noTest.ops.stop = ok("kill", "unverified");
  assert.match(validateDescriptor(noTest).join("\n"), /names no test/);

  const noVerified = clone();
  noVerified.ops.stop = { supported: true, mechanism: "kill" };
  assert.match(validateDescriptor(noVerified).join("\n"), /verified must be/);

  const noElsewhere = clone();
  noElsewhere.ops.stop = ok("kill", "confirmed", { scope: "hub_started" });
  assert.match(validateDescriptor(noElsewhere).join("\n"), /needs an `elsewhere`/);

  const noSteer = clone();
  noSteer.ops.deliver_running = ok("hook", "confirmed");
  assert.match(validateDescriptor(noSteer).join("\n"), /needs a `steer`/);

  const cloudMismatch = clone();
  cloudMismatch.ops.start_cloud = ok("x", "confirmed");
  assert.match(validateDescriptor(cloudMismatch).join("\n"), /no cloud block/);
});

test("claude lists both accounts when config.json has claude-2", () => {
  const accounts = claudeAccounts(providersWithClaudeB);
  assert.deepEqual(accounts.map((a) => a.id), ["main", "claude-2"]);
  assert.equal(accounts[0].providerKey, "claude");
  assert.deepEqual(accounts[0].env, {});
  assert.deepEqual(accounts[1].env, { CLAUDE_CONFIG_DIR: "C:/Users/someone/.claude-second" });
  assert.equal(accounts[1].providerKey, "claude-2");
});

test("claude lists only main when no other account is configured, and does not duplicate a directory", () => {
  assert.deepEqual(claudeAccounts({ claude: { command: "n", args: [] } }).map((a) => a.id), ["main"]);
  const same = {
    claude: { command: "n", args: [], env: { CLAUDE_CONFIG_DIR: "C:/x/.claude" } },
    twin: { command: "n", args: [], env: { CLAUDE_CONFIG_DIR: "C:\\x\\.claude\\" } },
  };
  assert.deepEqual(claudeAccounts(same).map((a) => a.id), ["main"]);
  const defaultDir = path.join(os.homedir(), ".claude");
  const dup = { claude: { command: "n", args: [] }, twin: { command: "n", args: [], env: { CLAUDE_CONFIG_DIR: defaultDir } } };
  assert.deepEqual(claudeAccounts(dup).map((a) => a.id), ["main"]);
});

test("a second Claude account resolves to the Claude descriptor with its account", () => {
  const r = resolveProvider("claude-2", providersWithClaudeB);
  assert.equal(r.descriptor.key, "claude");
  assert.equal(r.account.id, "claude-2");
  assert.equal(resolveProvider("claude", providersWithClaudeB).account.id, "main");
});

test("an unknown ACP provider gets the generic descriptor and a descriptor in config replaces it", () => {
  const providers = { "my-cli": { command: "my-cli", args: ["acp"] } };
  assert.equal(resolveProvider("my-cli", providers).descriptor.key, "acp");
  assert.equal(resolveProvider("not-configured", providers).descriptor.key, "acp");

  // A future CLI, declared as data only: no edit under src/.
  const capabilities = JSON.parse(JSON.stringify({ ...acpDescriptor, key: "my-cli", label: "My CLI" }));
  capabilities.ops.start_cloud = { supported: true, mechanism: "my-cli --cloud", verified: "unverified", test: "run it" };
  capabilities.cloud = { callback: "webhook_relay", callbackVerified: "unverified", callbackTest: "t", deliver: { supported: false, fallback: "start_cloud", reason: "r" }, needs: [] };
  const r = resolveProvider("my-cli", { "my-cli": { command: "my-cli", args: [], capabilities } });
  assert.equal(r.descriptor.key, "my-cli");
  assert.equal(r.descriptor.ops.start_cloud.mechanism, "my-cli --cloud");

  const broken = JSON.parse(JSON.stringify(capabilities));
  delete broken.ops.stop;
  // A broken block is logged and ignored, not thrown: the shipped or generic descriptor stands.
  const logged = [];
  const fell = resolveProvider("my-cli", { "my-cli": { command: "x", args: [], capabilities: broken } }, (m) => logged.push(m));
  assert.equal(fell.descriptor.key, "acp");
  assert.equal(fell.descriptor.origin, undefined);
  assert.equal(logged.length, 1);
  assert.match(logged[0], /ignoring the capabilities block of provider "my-cli"[\s\S]*ops\.stop: missing/);
  const codexBroken = resolveProvider("codex", { codex: { command: "x", args: [], capabilities: broken } }, () => {});
  assert.equal(codexBroken.descriptor.key, "codex");
  assert.deepEqual(
    listCapabilities({ comms: true, providers: { "my-cli": { command: "x", args: [], capabilities: broken } } }, () => {}).map((c) => c.descriptor),
    ["acp"],
  );
});

test("claims in a config.json descriptor are never read as confirmed", () => {
  const capabilities = JSON.parse(JSON.stringify({ ...DESCRIPTORS.codex, key: "mine", label: "Mine" }));
  assert.ok(Object.values(capabilities.ops).some((o) => o.verified === "confirmed"), "the source claims confirmed");
  capabilities.ops.stop = { supported: false, fallback: "none", reason: "r" }; // a negative is a claim too
  const { descriptor } = resolveProvider("mine", { mine: { command: "x", args: [], capabilities } });
  assert.equal(descriptor.origin, "config");
  const seen = [];
  const walk = (m, where) => {
    seen.push(where);
    assert.equal(m.verified, "unverified", where);
    assert.ok(m.test, `${where} names a test`);
    for (const [i, a] of (m.alternatives ?? []).entries()) walk(a, `${where}.alternatives[${i}]`);
    if (m.steer) walk(m.steer, `${where}.steer`);
  };
  for (const [name, op] of Object.entries(descriptor.ops)) walk(op, name);
  for (const [i, h] of descriptor.register.hooks.entries()) walk(h, `hooks[${i}]`);
  assert.equal(descriptor.cloud.callbackVerified, "unverified");
  walk(descriptor.cloud.deliver, "cloud.deliver");
  // the source object is not changed, and the channel view cannot report it confirmed
  assert.ok(Object.values(capabilities.ops).some((o) => o.verified === "confirmed"));
  for (const hubStarted of [true, false]) {
    for (const op of Object.values(channelView(descriptor, { hubStarted }).ops)) {
      if (op.supported) assert.equal(op.verified, "unverified");
    }
  }
  assert.equal(summarize("mine", { mine: { command: "x", args: [], capabilities } }).origin, "config");
  assert.equal(summarize("codex", {}).origin, undefined);
});

test("capabilities are off by default and listCapabilities answers nothing then", () => {
  assert.equal(providerCapabilitiesEnabled({}), false);
  assert.equal(providerCapabilitiesEnabled({ comms: false }), false);
  assert.equal(listCapabilities({ providers: providersWithClaudeB }), undefined);
  assert.equal(listCapabilities({ providers: providersWithClaudeB, comms: false }), undefined);
});

test("with the switch on, capabilities list every provider as plain JSON", () => {
  const list = listCapabilities({ providers: providersWithClaudeB, comms: true });
  assert.deepEqual(list.map((c) => c.provider), ["claude", "claude-2", "codex"]);
  const copy = JSON.parse(JSON.stringify(list));
  assert.deepEqual(copy, list);
  const claude = list[0];
  assert.deepEqual(claude.accounts.map((a) => a.id), ["main", "claude-2"]);
  assert.equal(list[1].account.id, "claude-2");
  assert.equal(list[1].accounts, undefined);
  for (const op of OP_NAMES) assert.ok(claude.ops[op], op);
  assert.equal(summarize("codex", providersWithClaudeB).ops.start_cloud.verified, "unverified");
});

function loadSwitch(env, configJson) {
  const { AGENT_HUB_COMMS: _unset, ...inherited } = process.env;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-hub-caps-"));
  try {
    const cfg = path.join(dir, "config.json");
    if (configJson !== undefined) fs.writeFileSync(cfg, JSON.stringify(stampSetup(configJson)));
    const out = execFileSync(
      process.execPath,
      ["--input-type=module", "-e", 'import { loadConfig } from "./dist/config.js"; console.log(String(loadConfig().comms));'],
      {
        cwd: path.join(path.dirname(fileURLToPath(import.meta.url)), ".."),
        env: { ...inherited, AGENT_HUB_CONFIG: cfg, AGENT_HUB_STATE_DIR: path.join(dir, "runs"), ...env },
        encoding: "utf8",
      },
    );
    return out.trim();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test("the config switch is off unless the environment or config.json turns it on", () => {
  assert.equal(loadSwitch({}), "false");
  assert.equal(loadSwitch({}, {}), "false");
  assert.equal(loadSwitch({ AGENT_HUB_COMMS: "1" }), "true");
  assert.equal(loadSwitch({}, { comms: true }), "true");
  assert.equal(loadSwitch({ AGENT_HUB_COMMS: "0" }, { comms: true }), "false");
});

test("the channel view maps descriptor operations onto the delivery ladder's v2 op set", () => {
  const LADDER = ["cloud_push", "deliver", "interrupt", "notify", "resume", "start", "steer", "stop", "wake"];
  const claude = channelView(DESCRIPTORS.claude, { hubStarted: false });
  assert.equal(claude.key, "claude");
  assert.deepEqual(Object.keys(claude.ops).sort(), LADDER);
  assert.match(claude.ops.wake.mechanism, /inbox socket/);
  assert.equal(claude.ops.wake.verified, "unverified");
  assert.match(claude.ops.deliver.mechanism, /socket message/);
  assert.match(claude.ops.start.mechanism, /ACP/);
  assert.match(claude.ops.notify.mechanism, /Stop hook/);
  assert.match(claude.ops.stop.mechanism, /claude stop/);
  // resume of a session the hub does not hold goes through the CLI, not ACP
  assert.match(claude.ops.resume.mechanism, /--bg --resume/);
  assert.match(claude.ops.cloud_push.mechanism, /--cloud/);
  assert.match(channelView(DESCRIPTORS.claude, { hubStarted: true }).ops.resume.mechanism, /ACP session\/resume/);

  // Claude cannot steer; the ladder is told to interrupt, and the hub can only interrupt what it holds
  assert.deepEqual([claude.ops.steer.supported, claude.ops.steer.fallback], [false, "interrupt"]);
  assert.deepEqual([claude.ops.interrupt.supported, claude.ops.interrupt.fallback], [false, "deliver"]);
  const claudeHub = channelView(DESCRIPTORS.claude, { hubStarted: true });
  assert.equal(claudeHub.ops.interrupt.supported, true);
  assert.equal(claudeHub.ops.steer.fallback, "interrupt");

  // Codex steers on a held session, and otherwise falls back to deliver
  assert.equal(channelView(DESCRIPTORS.codex, { hubStarted: true }).ops.steer.supported, true);
  const codexOut = channelView(DESCRIPTORS.codex, { hubStarted: false });
  assert.deepEqual([codexOut.ops.steer.supported, codexOut.ops.steer.fallback], [false, "deliver"]);

  // Antigravity: ACP wake needs a hub-held session; otherwise the ladder falls back to deliver
  assert.equal(channelView(DESCRIPTORS.antigravity, { hubStarted: true }).ops.wake.supported, true);
  const agyOut = channelView(DESCRIPTORS.antigravity, { hubStarted: false });
  assert.equal(agyOut.ops.wake.supported, false);
  assert.equal(agyOut.ops.wake.fallback, "deliver");
  assert.equal(agyOut.ops.stop.supported, false);

  // A fallback outside the ladder's operations becomes "none", with the reason kept
  const codex = channelView(DESCRIPTORS.codex, { hubStarted: false });
  assert.equal(codex.ops.cloud_push.supported, false);
  assert.equal(codex.ops.cloud_push.fallback, "none");
  assert.match(codex.ops.cloud_push.reason, /new task/);

  // No cloud, no cloud_push; an OpenCode session has no start, no stop, and cannot steer
  const gemini = channelView(DESCRIPTORS.gemini, { hubStarted: true });
  assert.deepEqual([gemini.ops.cloud_push.supported, gemini.ops.cloud_push.fallback], [false, "none"]);
  const oc = channelView(DESCRIPTORS.opencode, { hubStarted: false });
  assert.deepEqual([oc.ops.start.supported, oc.ops.stop.supported, oc.ops.steer.supported, oc.ops.wake.supported], [false, false, false, true]);

  // every declaration is JSON; every unsupported fallback is a ladder op that is present in the view
  for (const d of ALL) {
    for (const hubStarted of [true, false]) {
      const view = JSON.parse(JSON.stringify(channelView(d, { hubStarted })));
      for (const [name, op] of Object.entries(view.ops)) {
        if (op.supported) {
          assert.ok(op.mechanism, `${d.key}.${name}`);
          assert.equal("run" in op, false);
          continue;
        }
        assert.ok(op.reason, `${d.key}.${name}`);
        if (op.fallback !== "none") assert.ok(view.ops[op.fallback], `${d.key}.${name} -> ${op.fallback}`);
      }
    }
  }
});
