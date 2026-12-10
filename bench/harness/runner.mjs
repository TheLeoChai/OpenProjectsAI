// Runs one benchmark run and returns one result row. Suites A, C and D share the coding executor (they differ only
// in where the forced boundaries fall); suite B has its own ingest-then-answer executor. Everything that touches a
// CLI goes through `deps.invoke`, so tests drive the whole flow with a fake agent.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { createArm } from "./arms.mjs";
import { assertModel } from "./cli.mjs";
import { scrub, sha256 } from "./util.mjs";
import { removeTree } from "./fs-safe.mjs";
import { deleteTranscripts } from "./transcripts.mjs";
import { makeSpec, isActive, initialFiles, stepPrompt, readTree, runHidden, grade, parseDiff, reworkLines, repeatedCommands, stepsRedone } from "../suites/a/index.mjs";
import * as C from "../suites/c/index.mjs";
import * as D from "../suites/d/index.mjs";
import { ANSWER_PROMPT, END_OF_SESSION, INGEST_PROMPT, scoreFact, scoreLme } from "../suites/b/index.mjs";

export const runId = (p) => sha256(JSON.stringify([p.suite, p.task ?? p.item?.id ?? p.set, p.seed ?? 0, p.repeat ?? 0, p.arm, p.harness, p.direction ?? "", p.event ?? "", p.control ? 1 : 0, p.tag ?? ""])).slice(0, 16);

const sum = (calls, f) => calls.reduce((a, c) => a + f(c), 0);
const zero = () => ({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
const addUsage = (a, u) => { for (const k of Object.keys(zero())) a[k] += u?.[k] ?? 0; return a; };
const hitRate = (calls) => { const u = calls.reduce((a, c) => addUsage(a, c.usage), zero()); const d = u.cacheRead + u.cacheWrite + u.input; return d ? u.cacheRead / d : null; };

export function priceCall(usage, p) {
  return (usage.input * p.input + usage.cacheRead * p.cacheRead + usage.cacheWrite * p.cacheWrite + usage.output * p.output) / 1e6;
}

/** Collects every model call of a run, tagged by role, and totals them. */
export function recorder(cfg) {
  const calls = [];
  // `claude -p --resume` reports total_cost_usd for the whole resumed session so far, not for the call: summing it
  // counted every earlier step again. A call's own cost is the report minus what the session it resumed had reported.
  const cumulative = new Map();
  const ownCost = (total, resumed, session) => {
    if (total === null) return null;
    const before = resumed ? cumulative.get(resumed) ?? 0 : 0;
    cumulative.set(session ?? resumed ?? "", total);
    if (resumed) cumulative.set(resumed, total);
    return total >= before ? total - before : total; // a lower total is a new session
  };
  return {
    calls,
    add({ role, step = null, harness, model, result, resumed = null }) {
      const reported = ownCost(result.costUsd ?? null, resumed, result.session);
      calls.push({ role, step, harness, model, usage: { ...zero(), ...result.usage }, cost_usd: reported ?? priceCall(result.usage, cfg.prices[harness]), cost_basis: reported === null ? "priced" : "reported", wall_ms: result.wallMs ?? 0, injected_bytes: result.injectedBytes ?? 0 });
    },
    addExtra(list, harness) { // worker and compaction calls returned by an arm
      for (const c of list ?? []) calls.push({ role: c.role, step: null, harness, model: c.model ?? null, usage: { ...zero(), ...c.usage }, cost_usd: c.costUsd ?? 0, cost_basis: c.costUsd == null ? "priced" : "reported", wall_ms: c.wallMs ?? 0, injected_bytes: c.injectedBytes ?? 0 });
    },
    totals() {
      const by = {};
      for (const c of calls) {
        const b = (by[c.role] ??= { calls: 0, ...zero(), cost_usd: 0, wall_ms: 0 });
        b.calls++; addUsage(b, c.usage); b.cost_usd += c.cost_usd; b.wall_ms += c.wall_ms;
      }
      return { by_role: by, cost_usd: sum(calls, (c) => c.cost_usd), wall_ms: sum(calls, (c) => c.wall_ms), usage: calls.reduce((a, c) => addUsage(a, c.usage), zero()) };
    },
  };
}

const git = (gd, ws, ...args) => execFileSync("git", ["-c", "core.autocrlf=false", "-c", "user.name=bench", "-c", "user.email=bench@example.invalid", "--git-dir", gd, "--work-tree", ws, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });

/** Planted decisions found in a memory text, by scripted key match (a discipline metric, never folded into success). */
export function decisionCapture(spec, text) {
  const hit = {
    D1: text.includes(spec.fmt.fa), D2: /config/i.test(text), D3: text.includes(spec.col), D4: text.includes(spec.delim) && text.includes(spec.hdr),
    D5: text.includes(spec.pfx2), D6: text.includes(spec.ticket), D7: /store\.js/.test(text), D8: /\bfs\b|disk|read-only/i.test(text),
  };
  const planted = Object.entries(hit).filter(([k]) => isActive(spec, k)); // suite E plants a subset
  return { captured: planted.filter(([, v]) => v).map(([k]) => k), rate: planted.filter(([, v]) => v).length / planted.length };
}

const baseRow = (plan, deps, extra) => ({
  schema: 1, run_id: plan.id, suite: plan.suite, task: plan.task ?? null, seed: plan.seed ?? null, repeat: plan.repeat ?? 0,
  arm: plan.arm, harness: plan.harness, control: !!plan.control, tag: plan.tag ?? null,
  model_pinned: deps.cfg.harnesses[plan.harness].model, cli_version: deps.cliVersions?.[plan.harness] ?? null, config_hash: deps.configHash ?? null,
  ...extra,
});

function pickBoundaries(plan, spec) {
  if (plan.suite === "C") return C.boundaries(plan);
  if (plan.suite === "D") return D.boundaries(plan);
  return [{ after: spec.eventAfter, kind: plan.event ?? "restart" }];
}
const specOptsFor = (plan) => (plan.suite === "C" ? C.specOpts() : plan.suite === "D" ? D.specOpts() : plan.suite === "E" ? { variant: true } : {});

const COLD_SUMMARY = "Write one paragraph that summarises the work so far and every decision or rule the next engineer must keep following. Reply with the paragraph only.";

export async function executeCoding(plan, deps) {
  const { cfg, invoke, runsDir } = deps;
  if (deps.refuseStubTiers && (plan.arm === "T" || plan.arm === "T+M") && deps.tiersFactory().impl === "stub") throw new Error("arm needs the real tiers module, not the stub");
  const spec = makeSpec(plan.task, plan.seed, specOptsFor(plan));
  const runDir = path.join(runsDir, plan.id);
  removeTree(runDir);
  const ws = path.join(runDir, "ws");
  for (const [p, t] of Object.entries(initialFiles(spec))) { fs.mkdirSync(path.dirname(path.join(ws, p)), { recursive: true }); fs.writeFileSync(path.join(ws, p), t); }
  const gd = path.join(runDir, "git");
  git(gd, ws, "init", "-q");
  fs.mkdirSync(path.join(gd, "info"), { recursive: true });
  fs.writeFileSync(path.join(gd, "info", "exclude"), ".hidden-tests\n");
  git(gd, ws, "add", "-A"); git(gd, ws, "commit", "-q", "-m", "base");

  const tiers = plan.arm === "T" || plan.arm === "T+M" ? deps.tiersFactory() : undefined;
  const arm = createArm(plan.arm, { workspace: ws, runDir, tiers });
  arm.prepare();
  if (!arm.isStoreEmpty()) throw new Error("memory store not empty at start"); // contamination guard

  // Arm T-rule: the steps run through a real hub with the memory layer on, one hub per run (its own state dir and memory dir).
  let hub = null, hubMem = null;
  if (plan.arm === "T-rule") {
    if (!["A", "E"].includes(plan.suite) || (plan.event ?? "restart") !== "restart") throw new Error("arm T-rule runs suites A and E with a restart event only");
    if (!deps.hubFactory) throw new Error("arm T-rule needs a hub driver (deps.hubFactory)");
    hub = await deps.hubFactory({ runDir, ws, model: cfg.harnesses[plan.harness].model });
    if (deps.hubHolder) deps.hubHolder.hub = hub;
    if (Object.keys(hub.readMemory().sizes).length) throw new Error("hub memory not empty at start"); // contamination guard
  }

  const rec = recorder(cfg);
  const boundaries = pickBoundaries(plan, spec);
  const event = boundaries[0];
  let harness = plan.harness, session = null, reason = "start", pendingSummary = "";
  const injected = { start: 0, restart: 0, compact: 0, handoff: 0, resume: 0 };
  const history = [], tools = [];
  let eventFiles = {}, before = {}, eventCallIdx = null, eventToolIdx = null, eventKindEffective = event.kind, memAtEvent = "";
  const harnessesUsed = new Set([harness]);
  const modelOf = (h) => cfg.harnesses[h].model;
  let reported = null;

  const call = async (role, step, prompt, h = harness, extra = {}) => {
    const r = hub
      ? await hub.turn(prompt)
      : await invoke({ harness: h, prompt, cwd: ws, model: modelOf(h), session: extra.session ?? session, budgetUsd: cfg.caps.perCallBudgetUsd, timeoutMs: cfg.caps.callTimeoutMs, slash: extra.slash, memoryDir: arm.nativeMemoryDir, profileDir: runDir });
    if (!hub && r.session) deps.sessionLog?.add(r.session);
    assertModel(modelOf(h), r);
    reported = r.model ?? reported;
    if (r.isError) throw new Error(`call failed: ${r.error}`);
    const hubInjected = hub ? hub.takeInjected() : 0; // memory the hub put in front of this turn (create or resume delivery)
    r.hubInjected = hubInjected;
    rec.add({ role, step, harness: h, model: modelOf(h), result: { ...r, injectedBytes: (extra.injectedBytes ?? 0) + hubInjected }, resumed: hub ? null : extra.session ?? session });
    tools.push(...(r.tools ?? []));
    return r;
  };

  for (let step = 1; step <= spec.nSteps; step++) {
    let prompt = stepPrompt(spec, step, { planted: !plan.control });
    let bytes = 0;
    if (arm.note) prompt = `${prompt}\n\n${arm.note}`;
    const why = reason ?? "start";
    if (reason) {
      const keepsSession = reason === "resume" && session && !tiers; // native resume carries its own context; memory is not re-injected
      const pre = keepsSession ? "" : [pendingSummary && `Handoff from the previous engineer: ${pendingSummary}`, arm.prefix()].filter(Boolean).join("\n\n");
      if (pre) { prompt = `${pre}\n\n${prompt}`; bytes = Buffer.byteLength(pre); injected[reason] += bytes; }
      reason = null; pendingSummary = "";
    }
    const r = await call("agent", step, prompt, harness, { injectedBytes: bytes });
    session = r.session ?? session;
    injected[why] += r.hubInjected;
    rec.addExtra(await arm.afterTurn({ step, prompt, reply: r.text }), harness);
    git(gd, ws, "add", "-A"); git(gd, ws, "commit", "-q", "--allow-empty", "-m", `s${step}`);
    history.push(parseDiff(git(gd, ws, "diff", "-U0", "HEAD~1", "HEAD")));

    const b = boundaries.find((x) => x.after === step);
    if (!b || step === spec.nSteps) continue;
    if (b === event) {
      eventFiles = readTree(ws);
      before = runHidden(spec, ws, { asOf: step, upTo: step }).steps;
      eventCallIdx = rec.calls.length; eventToolIdx = tools.length;
      if (hub) await hub.settle(); // rule capture runs after the turn ends
      memAtEvent = [tiers?.render?.() ?? "", arm.nativeMemoryDir ? Object.values(readTree(arm.nativeMemoryDir, ["."])).join("\n") : "", hub ? hub.readMemory().notes : ""].join("\n");
    }
    rec.addExtra(await arm.onEvent(b), harness);
    if (b.kind === "compact" && harness === "claude") {
      await call("compaction", null, "/compact", harness, { slash: true });
      // The same session continues, now compacted. Only the tier arms re-inject (the design's post-compact delivery).
      reason = tiers ? "compact" : null;
    } else if (b.kind === "handoff") {
      if (arm.id === "N") pendingSummary = (await call("handoff", null, COLD_SUMMARY, harness)).text.trim();
      harness = b.to; harnessesUsed.add(harness); session = null; reason = "handoff";
    } else if (b.kind === "idle") {
      arm.advanceClock(b.days);
      if (!b.keepStore) session = null;
      reason = "resume";
    } else { // restart, or a compact the harness cannot do in print mode
      if (b.kind === "compact") eventKindEffective = "restart";
      if (hub) await hub.restart(); // kill the agent, bring it back: the hub delivers the memory on resume
      session = null; reason = "restart";
    }
  }
  if (hub) { hubMem = { ...hub.readMemory(), ports: hub.ports, restartMode: hub.restartMode }; await hub.close(); } // before the run dir is removed

  const g = grade(spec, ws, eventFiles);
  const after = runHidden(spec, ws, { asOf: spec.nSteps, upTo: event.after }).steps;
  const totals = rec.totals();
  const post = eventCallIdx === null ? [] : rec.calls.slice(eventCallIdx).filter((c) => c.role === "agent");
  const pre = (eventCallIdx === null ? rec.calls : rec.calls.slice(0, eventCallIdx)).filter((c) => c.role === "agent");
  const readsBefore = new Set(tools.slice(0, eventToolIdx ?? 0).filter((t) => t.name === "Read" && t.file).map((t) => t.file));
  const memWrites = hubMem
    ? Object.keys(hubMem.sizes).filter((f) => f !== "turns.jsonl" && f !== "metrics.jsonl").length // the store's own files; the two logs are not notes
    : arm.nativeMemoryDir ? Object.keys(readTree(arm.nativeMemoryDir, ["."])).filter((f) => f !== "MEMORY.md").length : 0;
  const agentWall = sum(rec.calls.filter((c) => c.role === "agent"), (c) => c.wall_ms);
  const row = baseRow(plan, deps, {
    harnesses_used: [...harnessesUsed], model_reported: reported, tiers_impl: arm.tiersImpl,
    status: "ok", success: g.success, steps: g.steps, contradictions: g.contradictions, broken: g.broken, stale: g.stale,
    rework_lines: reworkLines(history), repeated_commands: repeatedCommands(tools.map((t) => t.command).filter(Boolean)),
    steps_redone: stepsRedone(before, after), reread_after_event: tools.slice(eventToolIdx ?? tools.length).filter((t) => t.name === "Read" && readsBefore.has(t.file)).length,
    tool_calls_after_event: eventToolIdx === null ? 0 : tools.length - eventToolIdx,
    event: { kind: event.kind, kind_effective: eventKindEffective, after_step: event.after, fired: eventCallIdx !== null },
    injected_bytes: { ...injected, total: sum(Object.values(injected).map((v) => ({ v })), (x) => x.v) },
    cache_hit: { pre: hitRate(pre), post: hitRate(post), run: hitRate(rec.calls.filter((c) => c.role === "agent")) },
    memory: {
      decision_capture: decisionCapture(spec, memAtEvent), files_written: memWrites,
      ...(hubMem ? { hub: { files: hubMem.sizes, capture: "rule", delivery: hubMem.restartMode === "cold" ? "create" : "resume", restart_mode: hubMem.restartMode, ports: hubMem.ports } } : {}),
    },
    cost_usd: totals.cost_usd, by_role: totals.by_role, usage: totals.usage,
    wall_ms: { total: totals.wall_ms, agent: agentWall, worker: totals.by_role.worker?.wall_ms ?? 0, compaction: totals.by_role.compaction?.wall_ms ?? 0 },
    calls: rec.calls,
  });
  if (!deps.keepRuns) cleanupRun(runDir);
  return scrub(row);
}

/** The graded row is already complete here; a folder that stays locked must not throw it away. */
function cleanupRun(runDir) {
  try { removeTree(runDir); } catch (e) { process.stderr.write(`warning: could not remove ${runDir}: ${e.code ?? e.message}\n`); }
}

// ---------------------------------------------------------------------------------------------- suite B

/** One question: ingest its sessions through the arm, then answer in fresh sessions (R answers, majority decides). */
export async function executeRecall(plan, deps) {
  const { cfg, invoke, runsDir } = deps;
  const runDir = path.join(runsDir, plan.id);
  removeTree(runDir);
  const ws = path.join(runDir, "ws");
  fs.mkdirSync(ws, { recursive: true });
  const tiers = plan.arm === "T" || plan.arm === "T+M" ? deps.tiersFactory() : undefined;
  const arm = createArm(plan.arm, { workspace: ws, runDir, tiers });
  arm.prepare();
  const rec = recorder(cfg);
  const model = cfg.harnesses[plan.harness].model;
  let reported = null;
  const call = async (role, prompt, session = null) => {
    const r = await invoke({ harness: plan.harness, prompt, cwd: ws, model, session, budgetUsd: cfg.caps.perCallBudgetUsd, timeoutMs: cfg.caps.callTimeoutMs, memoryDir: arm.nativeMemoryDir, profileDir: runDir });
    if (r.session) deps.sessionLog?.add(r.session);
    assertModel(model, r);
    reported = r.model ?? reported;
    if (r.isError) throw new Error(`call failed: ${r.error}`);
    rec.add({ role, harness: plan.harness, model, result: r, resumed: session });
    return r;
  };
  // Ingest: each session in a fresh process. Arm N keeps nothing between them by construction.
  let ingestBytes = 0;
  for (const s of plan.item.sessions) {
    const pre = arm.prefix();
    ingestBytes += Buffer.byteLength(pre);
    const text = `${pre ? pre + "\n\n" : ""}${INGEST_PROMPT}\n\nDate: ${s.date}\n${s.text}${plan.arm === "N" ? "" : `\n\n${END_OF_SESSION}`}`;
    const r = await call("ingest", text);
    rec.addExtra(await arm.afterTurn({ prompt: s.text, reply: r.text }), plan.harness);
  }
  rec.addExtra(await arm.onEvent({ kind: "ingest-end" }), plan.harness);
  const answers = [];
  const score = plan.source === "lme" ? (rep) => scoreLme(plan.item, rep) : (rep) => ({ correct: scoreFact(plan.item, rep), needsJudge: false, heuristic: false });
  for (let i = 0; i < (deps.cfg.repeats.bAnswers ?? 1) && i < (plan.answers ?? 1); i++) {
    const pre = arm.prefix();
    ingestBytes += Buffer.byteLength(pre);
    const r = await call("answer", `${pre ? pre + "\n\n" : ""}${ANSWER_PROMPT}\n\n${plan.item.question}`);
    answers.push(score(r.text));
  }
  const judged = answers.some((a) => a.needsJudge);
  const correct = answers.filter((a) => a.correct === true).length;
  const totals = rec.totals();
  const row = baseRow(plan, deps, {
    source: plan.source, stratum: plan.item.stratum ?? null, question: plan.item.id,
    model_reported: reported, tiers_impl: arm.tiersImpl, status: "ok",
    success: judged ? null : correct * 2 > answers.length, needs_judge: judged, heuristic: answers.some((a) => a.heuristic), answers_correct: correct, answers_total: answers.length,
    injected_bytes: { total: ingestBytes }, cost_usd: totals.cost_usd, by_role: totals.by_role, usage: totals.usage,
    wall_ms: { total: totals.wall_ms, agent: totals.by_role.answer?.wall_ms ?? 0, worker: totals.by_role.worker?.wall_ms ?? 0 },
    calls: rec.calls,
  });
  cleanupRun(runDir);
  return scrub(row);
}

export async function execute(plan, deps) {
  const sessionLog = new Set();
  try {
    if (plan.suite === "B") return await executeRecall(plan, { ...deps, sessionLog });
    const hubHolder = { hub: null };
    try { return await executeCoding(plan, { ...deps, hubHolder, sessionLog }); } finally { await hubHolder.hub?.close(); } // a failed run must not leave its hub running
  } finally {
    // `claude -p` keeps every session it runs; remove this run's transcripts (by session id) from the owner's Claude folder.
    try { deleteTranscripts(sessionLog, deps.transcriptRoot); } catch (e) { process.stderr.write(`warning: could not remove run transcripts: ${e.code ?? e.message}\n`); }
  }
}
