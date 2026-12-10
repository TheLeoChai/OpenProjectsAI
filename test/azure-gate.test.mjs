// Design rule 9: the Azure classifier, the policy rule built on it, the gate's park, standing approvals and prod refusal, the
// one-time grant an approval leaves, and `setup.js azure`. No test runs the real az: the gate gets a fake runner.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { bangCommand, classifyAzure, validateAzureSettings } from "../dist/azure/classify.js";
import { AzureGate } from "../dist/azure/gate.js";
import { readContext, takeGrant, writeGrant } from "../dist/azure/store.js";
import { DEFAULT_POLICY, evaluate, hookVerdict, validatePolicy } from "../dist/policy/evaluate.js";
import { AgentRegistry } from "../dist/registry.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const fixture = path.join(root, "test", "fixtures", "fake-acp-agent.mjs");
const words = (line) => line.trim().split(/\s+/).map((w) => w.replace(/^"|"$/g, ""));

function tempDir(t, name) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `agent-hub-azure-${name}-`));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  return dir;
}

const SETTINGS = validateAzureSettings({
  dev_subscriptions: ["sub-dev-1", "Contoso Dev"],
  prod_subscriptions: ["11111111-prod-sub", "Contoso Live"],
  prod_names: ["customer-portal"],
  standing_approvals: [
    { id: "api-redeploy", service: "api-dev" },
    { id: "webapp-restarts", category: "webapp", operations: ["restart"] },
    { id: "web-pipeline", service: "deploy-web-dev", operations: ["deploy"] },
    { id: "expired", service: "old-app", expires_at: "2020-01-01T00:00:00Z" },
  ],
});

// ------------------------------------------------------------------ classifier table

const TABLE = [
  // Reads: Azure.
  ["account show", "read"],
  ["account list --output table", "read"],
  ["group list -o table", "read"],
  ["webapp list -g rg-api-dev -o json", "read"],
  ["webapp show -n api-prod -g rg-api-prod", "read"],
  ["webapp log tail -n api-dev -g rg-api-dev", "read"],
  ["containerapp logs show -n app -g rg-dev --follow", "read"],
  ["monitor log-analytics query -w ws-dev --analytics-query AppRequests", "read"],
  ["resource list --tag env=prod", "read"],
  ["graph query -q Resources", "read"],
  ["deployment group what-if -g rg-dev --template-file main.bicep", "read"],
  ["rest --method get --url https://management.azure.com/subscriptions/x/resourcegroups?api-version=2021-04-01", "read"],
  ["rest --url https://management.azure.com/subscriptions/x/providers", "read"],
  ["aks list", "read"],
  ["vm list-sizes -l eastus", "read"],
  ["storage account list -g rg-dev", "read"],
  ["keyvault secret list --vault-name kv-dev", "read"],
  ["webapp restart --help", "read"],
  // Reads: Azure DevOps.
  ["devops project list --org https://dev.azure.com/acme", "read"],
  ["pipelines runs list --pipeline-ids 12 --project Web", "read"],
  ["pipelines list --project Web", "read"],
  ["repos pr list --repository web --status active", "read"],
  ["boards work-item show --id 42", "read"],
  ["boards query --wiql SELECT", "read"],
  ["devops invoke --area build --resource builds", "read"],
  // Writes.
  ["group create -n rg-agenthub-test -l eastus", "write"],
  ["webapp restart -n api-dev -g rg-api-dev", "write"],
  ["webapp deploy -n api-dev -g rg-api-dev --src-path app.zip", "write"],
  ["webapp deployment source config-zip -n api-dev -g rg-dev --src app.zip", "write"],
  ["functionapp deployment source config-zip -n fn-dev -g rg-dev --src fn.zip", "write"],
  ["containerapp update -n app -g rg-dev --image acr.io/app:1", "write"],
  ["webapp restart -n product-api -g rg-dev", "write"],
  ["vm run-command invoke -g rg-dev -n vm1 --command-id RunShellScript --scripts ls", "write"],
  ["rest --method post --url https://management.azure.com/x", "write"],
  ["storage account keys list -n acct -g rg-dev", "write"],
  ["keyvault secret show --vault-name kv-dev -n db-pass", "write"],
  ["webapp config appsettings list -g rg-dev -n api-dev --subscription dev-sub", "write"],
  ["webapp config appsettings list -g rg-dev -n api-dev -o json --query [].value", "write"],
  ["functionapp config appsettings list -n fn -g rg-dev", "write"],
  ["signalr key list -n s -g rg-dev", "write"],
  ["webapp auth show -n api -g rg-dev", "write"],
  ["containerapp secret list -g rg-dev -n app --show-values", "write"],
  ["containerapp secret list -g rg-dev -n app", "write"],
  ["appconfig kv list -n cfg", "write"],
  ["webapp config show -n api -g rg-dev", "read"],
  ["aks get-credentials -n aks -g rg-dev", "write"],
  ["webapp deployment list-publishing-profiles -n api-dev -g rg-dev", "write"],
  ["storage account show-connection-string -n acct", "write"],
  ["pipelines run --name deploy-web-dev --branch main --project Web", "write"],
  ["repos pr create --title x --source-branch feat --target-branch main", "write"],
  ["boards work-item update --id 1 --state Done", "write"],
  ["devops invoke --area build --resource builds --http-method POST", "write"],
  ["something-new frobnicate", "write"],
  // Prod, by name.
  ["webapp restart -n api-prod -g rg-api-prod", "prod"],
  ["webapp restart -n ApiProd -g rg-shared", "prod"],
  ["group delete -n rg-web-prd --yes", "prod"],
  ["pipelines run --name deploy-api --parameters env=production", "prod"],
  ["containerapp update -n app -g rg-prod2 --image acr.io/app:2", "prod"],
  ["webapp deploy -n api --subscription Contoso-Production --src-path a.zip", "prod"],
  // Prod, by the configured lists.
  ["webapp restart -n api -g rg-shared --subscription 11111111-prod-sub", "prod"],
  ["webapp restart -n customer-portal -g rg-shared", "prod"],
  ["rest --method delete --url https://management.azure.com/subscriptions/11111111-prod-sub/resourceGroups/x", "prod"],
  // Login and token: never.
  ["login", "refuse"],
  ["logout", "refuse"],
  ["account set --subscription sub-dev-1", "refuse"],
  ["config set defaults.group=rg-dev", "refuse"],
  ["extension add -n azure-devops", "refuse"],
  ["devops configure --defaults organization=https://dev.azure.com/acme", "refuse"],
  ["devops login", "refuse"],
  ["account get-access-token", "refuse"],
];

test("classifier: real az and az devops spellings land in read, write, prod or refuse", () => {
  for (const [line, cls] of TABLE) {
    const c = classifyAzure(words(line), SETTINGS);
    assert.equal(c.cls, cls, `az ${line}: ${c.reason}`);
  }
});

test("classifier: prod by default subscription, and reads on prod pass", () => {
  const ctx = { defaultSubscription: { id: "22222222", name: "Contoso Live" } };
  assert.equal(classifyAzure(words("webapp restart -n api -g rg-x"), SETTINGS, ctx).cls, "prod");
  assert.equal(classifyAzure(words("webapp list"), SETTINGS, ctx).cls, "read");
  const named = classifyAzure(words("webapp restart -n api -g rg-x"), SETTINGS, { defaultSubscription: { id: "33", name: "Platform Prod" } });
  assert.equal(named.cls, "prod", "a default subscription whose name says prod");
});

test("classifier: standing approvals cover a named service or a category on a dev subscription only", () => {
  const c = (line, ctx = {}) => classifyAzure(words(line), SETTINGS, { now: Date.parse("2026-12-07T00:00:00Z"), ...ctx });
  assert.equal(c("webapp deploy -n api-dev -g rg --src-path a.zip --subscription sub-dev-1").approval, "api-redeploy");
  assert.equal(c("webapp deployment source config-zip -n api-dev -g rg --src a.zip --subscription sub-dev-1").approval, "api-redeploy");
  assert.equal(c("webapp restart -n other-app -g rg --subscription sub-dev-1").approval, "webapp-restarts");
  assert.equal(c("webapp delete -n api-dev -g rg --subscription sub-dev-1").approval, null, "delete is not a redeploy");
  assert.equal(c("webapp deploy -n api-dev -g rg --subscription sub-other").approval, null, "an unlisted subscription needs a person");
  assert.match(c("webapp deploy -n api-dev -g rg --subscription sub-other").reason, /not in the dev list/);
  assert.equal(c("webapp deploy -n api-dev -g rg").approval, null, "no subscription known");
  assert.equal(c("webapp deploy -n api-dev -g rg", { defaultSubscription: { id: "x", name: "Contoso Dev" } }).approval, "api-redeploy", "the default subscription is a dev one");
  assert.equal(c("webapp deploy -n old-app -g rg --subscription sub-dev-1").approval, null, "expired");
  assert.equal(c("pipelines run --name deploy-web-dev --project Web").approval, "web-pipeline", "DevOps has no subscription");
  const prod = validateAzureSettings({ dev_subscriptions: ["sub-dev-1"], standing_approvals: [{ id: "p", service: "api-prod" }] });
  assert.equal(classifyAzure(words("webapp deploy -n api-prod -g rg --subscription sub-dev-1"), prod).cls, "prod", "no approval reaches prod");
});

test("prod refusal carries a ! command the user can paste into their own session", () => {
  assert.equal(bangCommand(["webapp", "restart", "-n", "api-prod", "-g", "rg-prod"]), "! az webapp restart -n api-prod -g rg-prod");
  assert.equal(bangCommand(["monitor", "query", "--q", "it's a b"]), "! az monitor query --q 'it'\\''s a b'");
});

test("settings: a bad azure section is refused with what is wrong", () => {
  assert.throws(() => validateAzureSettings({ standing_approvals: [{ id: "x" }] }), /service or a category/);
  assert.throws(() => validateAzureSettings({ identity: { kind: "config_dir" } }), /azure_config_dir/);
  assert.throws(() => validateAzureSettings({ dev_subscriptions: "sub" }), /list/);
  assert.throws(() => validatePolicy({ ...DEFAULT_POLICY, rules: [{ id: "a", decision: "allow", classifier: "gcp" }] }), /classifier/);
  assert.deepEqual(validateAzureSettings({ identity: { kind: "config_dir", azure_config_dir: "C:/agents/az" } }).identity, { kind: "config_dir", azure_config_dir: "C:/agents/az" });
});

// ------------------------------------------------------------------ policy

test("policy: the azure rule reads shell az and the gate tool; reads pass, writes need a person, prod is refused", () => {
  const policy = { ...DEFAULT_POLICY, azure: SETTINGS };
  const ctx = { defaultSubscription: null };
  const bash = (command) => evaluate(policy, { cli: "claude", tool: "Bash", input: { command } }, ctx);
  assert.deepEqual([bash("az group list -o table").decision, bash("az group list").rule], ["allow", null]);
  const w = bash("az webapp restart -n api-dev -g rg-api-dev");
  assert.deepEqual([w.decision, w.rule], ["needs_human", "azure"]);
  assert.equal(hookVerdict(w, "claude"), "ask");
  assert.equal(hookVerdict(w, "codex"), "deny");
  const p = bash("cd infra && az webapp restart -n api-prod -g rg-api-prod");
  assert.equal(p.decision, "refuse");
  assert.match(p.reason, /! az webapp restart -n api-prod -g rg-api-prod/);
  assert.equal(bash("az account get-access-token").rule, "secrets-token", "the credential rule still comes first");
  assert.equal(bash("az login").decision, "refuse");
  assert.equal(bash("az webapp deploy -n api-dev -g rg --src-path a.zip --subscription sub-dev-1").decision, "allow", "standing approval");
  const gate = evaluate(policy, { cli: "claude", tool: "mcp__azure__az", input: { args: ["group", "create", "-n", "rg-x", "-l", "eastus"] } }, ctx);
  assert.deepEqual([gate.decision, gate.azure_args], ["needs_human", ["group", "create", "-n", "rg-x", "-l", "eastus"]]);
  assert.equal(evaluate(policy, { cli: "claude", tool: "mcp__azure__az", input: { command: "az group list" } }, ctx).decision, "allow");
  const agy = evaluate(policy, { cli: "agy", tool: "call_mcp_tool", input: { ServerName: "azure", ToolName: "az" } }, ctx);
  assert.equal(agy.decision, "allow", "agy's call_mcp_tool carries its arguments elsewhere; the gate itself still refuses a write");
});

// ------------------------------------------------------------------ the gate

function fakeAz(answers = {}) {
  const calls = [];
  const run = async (args, identity) => {
    calls.push({ args, identity });
    if (args[0] === "account" && args[1] === "show") return { code: 0, stdout: JSON.stringify(answers.account ?? { id: "sub-dev-1", name: "Contoso Dev" }), stderr: "" };
    return { code: 0, stdout: `ran ${args.join(" ")}`, stderr: "" };
  };
  return { run, calls };
}

test("gate: reads run, writes wait for approval, standing approvals run, prod and login changes never run", async (t) => {
  const dir = tempDir(t, "gate");
  const az = fakeAz();
  const audit = [];
  const gate = new AzureGate({ settings: () => SETTINGS, run: az.run, takeGrant: (a) => takeGrant(a, dir), saveContext: () => {}, audit: (e) => audit.push(e) });

  const read = await gate.call({ command: "az group list -o table" });
  assert.deepEqual([read.isError, read.ran, read.text], [false, true, "ran group list -o table"]);

  const parked = await gate.call({ args: ["group", "create", "-n", "rg-agenthub-test", "-l", "eastus"] });
  assert.deepEqual([parked.isError, parked.ran, parked.cls], [true, false, "write"]);
  assert.match(parked.text, /Not run, waiting for approval/);
  assert.match(parked.text, /agent_permission/);

  const standing = await gate.call({ command: "webapp restart -n other-app -g rg" });
  assert.equal(standing.ran, true, "default subscription read as Contoso Dev, so the webapp restart approval covers it");
  assert.match(standing.text, /approved: standing approval webapp-restarts/);

  const prod = await gate.call({ command: "webapp restart -n api-prod -g rg-api-prod" });
  assert.deepEqual([prod.isError, prod.ran, prod.cls], [true, false, "prod"]);
  assert.match(prod.text, /\n! az webapp restart -n api-prod -g rg-api-prod$/);

  for (const line of ["login", "account set --subscription x", "account get-access-token"]) {
    const r = await gate.call({ command: line });
    assert.deepEqual([r.ran, r.cls], [false, "refuse"], line);
  }
  const ranArgs = az.calls.map((c) => c.args.join(" "));
  assert.ok(!ranArgs.some((a) => /create|api-prod|login|account set|get-access-token/.test(a)), `never run: ${ranArgs.join(" | ")}`);
  assert.deepEqual(audit.map((e) => e.outcome), ["ran", "parked", "ran", "refused", "refused", "refused", "refused"]);
  assert.ok(audit.every((e) => !JSON.stringify(e).includes("rg-agenthub-test")), "the audit keeps command words, not values");
});

test("gate: an approval's one-time grant runs that exact call once; another call or a second run waits again", async (t) => {
  const dir = tempDir(t, "grant");
  const az = fakeAz();
  const gate = new AzureGate({ settings: () => SETTINGS, run: az.run, takeGrant: (a) => takeGrant(a, dir), saveContext: () => {}, audit: () => {} });
  const args = ["group", "create", "-n", "rg-agenthub-test", "-l", "eastus"];
  writeGrant(args, "agent_permission on agent test", dir);
  assert.equal((await gate.call({ args: [...args.slice(0, 3), "rg-other", "-l", "eastus"] })).ran, false, "a grant is for one exact call");
  const once = await gate.call({ args });
  assert.equal(once.ran, true);
  assert.match(once.text, /approved: agent_permission on agent test/);
  assert.equal((await gate.call({ args })).ran, false, "used up");
  writeGrant(args, "late", dir, Date.now() - 60 * 60_000);
  assert.equal((await gate.call({ args })).ran, false, "expired");
});

test("gate: a dedicated login (config_dir identity) is what az runs with", async () => {
  const az = fakeAz();
  const settings = validateAzureSettings({ identity: { kind: "config_dir", azure_config_dir: "C:/agents/azure" } });
  const gate = new AzureGate({ settings: () => settings, run: az.run, takeGrant: () => null, saveContext: () => {}, audit: () => {} });
  await gate.call({ command: "account show" });
  assert.deepEqual(az.calls[0].identity, { kind: "config_dir", azure_config_dir: "C:/agents/azure" });
});

// ------------------------------------------------------------------ the park of a hub-started agent

function hubConfig(dir, policyFile) {
  return {
    providers: { fake: { command: process.execPath, args: [fixture], env: { FAKE_ACP_STATE: path.join(dir, "fake-provider.json"), FAKE_ACP_MODES: "auto,default" } } },
    defaultProvider: "fake",
    permissionMode: "auto",
    policyFile,
    stateDir: path.join(dir, "runs"),
    maxEvents: 1000,
    eventsPort: 0,
    updateCheck: false,
    autoUpdate: false,
    hubDepth: 0,
    maxNestingDepth: 1,
  };
}

async function parked(run) {
  const deadline = Date.now() + 15_000;
  while (run.pendingPermissions.size === 0 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50));
  return [...run.pendingPermissions.keys()];
}

test("park: a hub-started agent's Azure write is parked; approve leaves a grant, decline leaves none; reads pass and prod is cancelled", async (t) => {
  const dir = tempDir(t, "park");
  const before = process.env.AGENT_HUB_AZURE_DIR;
  process.env.AGENT_HUB_AZURE_DIR = dir;
  t.after(() => (before === undefined ? delete process.env.AGENT_HUB_AZURE_DIR : (process.env.AGENT_HUB_AZURE_DIR = before)));
  const policyFile = path.join(dir, "policy.json");
  fs.writeFileSync(policyFile, JSON.stringify({ ...DEFAULT_POLICY, azure: SETTINGS }));
  const registry = new AgentRegistry(hubConfig(dir, policyFile));
  const run = await registry.spawn({ name: "az-worker" });
  t.after(() => run.stop());

  run.startTurn("RUN:az group list -o table\nRUN:az webapp restart -n api-prod -g rg-api-prod\nMCPAZ:az group create -n rg-declined -l eastus\nMCPAZ:az group create -n rg-approved -l eastus");
  let [id] = await parked(run);
  assert.equal(run.state, "awaiting_permission");
  assert.deepEqual(run.pendingPermissions.get(id).azureArgs, ["group", "create", "-n", "rg-declined", "-l", "eastus"]);
  assert.equal(run.resolvePermission(id, null), true, "declined");
  [id] = await parked(run);
  assert.deepEqual(run.pendingPermissions.get(id).azureArgs, ["group", "create", "-n", "rg-approved", "-l", "eastus"]);
  assert.equal(run.resolvePermission(id, "allow"), true);
  const r = await run.wait(15_000);
  assert.match(JSON.stringify(r), /run=allow run=cancelled az=cancelled az=allow/);
  assert.ok(run.events.some((e) => e.kind === "policy_decision" && /needs_human \(rule azure\)/.test(JSON.stringify(e))));
  assert.ok(run.events.some((e) => e.kind === "permission_denied" && /! az webapp restart -n api-prod/.test(JSON.stringify(e))));
  assert.equal(takeGrant(["group", "create", "-n", "rg-declined", "-l", "eastus"], dir), null, "a declined call leaves no grant");
  assert.equal(takeGrant(["group", "create", "-n", "rg-approved", "-l", "eastus"], dir)?.approved_by, `agent_permission on agent ${run.id}`);
});

test("park: a Claude-style permission request with no kind is still read as the shell command it carries", async (t) => {
  const dir = tempDir(t, "nokind");
  const before = process.env.AGENT_HUB_AZURE_DIR;
  process.env.AGENT_HUB_AZURE_DIR = dir;
  t.after(() => (before === undefined ? delete process.env.AGENT_HUB_AZURE_DIR : (process.env.AGENT_HUB_AZURE_DIR = before)));
  const policyFile = path.join(dir, "policy.json");
  fs.writeFileSync(policyFile, JSON.stringify(DEFAULT_POLICY));
  const registry = new AgentRegistry(hubConfig(dir, policyFile));
  const run = await registry.spawn({ name: "claude-shape" });
  t.after(() => run.stop());
  // Seen live: claude-agent-acp sent `az group create ...` with no kind, and the hub approved it as "other".
  run.startTurn("CLAUDECALL:az group create -n rg-x -l eastus --subscription 0000\nBARECALL:git push origin main\nCLAUDECALL:az group list");
  for (let i = 0; i < 2; i++) {
    const [id] = await parked(run);
    assert.ok(id, `request ${i + 1} parked`);
    run.resolvePermission(id, null);
  }
  const r = await run.wait(15_000);
  assert.match(JSON.stringify(r), /claude=cancelled bare=cancelled claude=allow/, `state ${run.state}, pending ${[...run.pendingPermissions.values()].map((p) => p.toolCall?.title)}, events ${run.events.slice(-6).map((e) => `${e.kind}:${e.text}`).join(" | ")}`);
  const decisions = run.events.filter((e) => e.kind === "policy_decision").map((e) => e.text);
  assert.match(decisions[0], /needs_human \(rule azure\)/);
  assert.match(decisions[1], /needs_supervisor \(rule git-push\)/);
});

// ------------------------------------------------------------------ setup

test("setup.js azure: writes the dev list into policy.json, adds the rule to an old file, refuses dev and prod overlap", (t) => {
  const home = tempDir(t, "setup");
  const hub = path.join(home, ".openprojects");
  fs.mkdirSync(hub);
  const old = { ...DEFAULT_POLICY, rules: DEFAULT_POLICY.rules.filter((r) => r.id !== "azure") };
  delete old.azure;
  fs.writeFileSync(path.join(hub, "policy.json"), JSON.stringify(old));
  // The Azure gate is a labs feature: `setup.js azure` refuses until labs is enabled.
  fs.writeFileSync(path.join(hub, "config.json"), JSON.stringify({ labs: true }));
  const setup = (args) => spawnSync(process.execPath, [path.join(root, "dist", "setup.js"), "azure", ...args, "--home", home], { encoding: "utf8", env: { ...process.env, AGENT_HUB_CONFIG: path.join(hub, "config.json") } });
  const r = setup(["--dev-subscription", "sub-dev-1", "--prod-subscription", "sub-prod-1"]);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /added the "azure" rule/);
  const written = JSON.parse(fs.readFileSync(path.join(hub, "policy.json"), "utf8"));
  assert.deepEqual(written.azure.dev_subscriptions, ["sub-dev-1"]);
  assert.equal(written.rules.findIndex((x) => x.id === "azure"), written.rules.findIndex((x) => x.id === "secrets-home-search-tool") + 1, "after the credential rules");
  assert.equal(setup(["--dev-subscription", "sub-dev-2"]).status, 0);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(hub, "policy.json"), "utf8")).azure.dev_subscriptions, ["sub-dev-1", "sub-dev-2"], "added to, not replaced");
  const bad = setup(["--dev-subscription", "sub-prod-1"]);
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /both dev and prod/);
  assert.equal(readContext(hub), null);
});
