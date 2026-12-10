// A fake agent for the benchmark harness tests. It "remembers" a planted decision only if the decision text is in
// its session or in the text injected in front of its prompt, which is exactly the property the arms differ on.
import fs from "node:fs";
import path from "node:path";
import { makeSpec, initialFiles, stepPrompt, solutionFiles } from "../../bench/suites/a/index.mjs";
import { stepBrief, WRONG_KEYS } from "../../bench/suites/a/engine.mjs";

export const PINNED = { claude: "claude-sonnet-5-5", codex: "gpt-6.1-terra" };
export const CFG = JSON.parse(fs.readFileSync(new URL("../../bench/harness/frozen-config.json", import.meta.url), "utf8"));

/** @param {{opts?:object, model?:Function, failAt?:{n:number,error:Error}, text?:string}} o `opts` are the suite's spec options. */
export function fakeAgent({ opts = {}, model = (h) => PINNED[h], failAt = null, text = "done", answer = null } = {}) {
  const sessions = new Map();
  const calls = [];
  let n = 0;
  const specFor = (ws) => {
    const pkg = path.join(ws, "package.json");
    if (!fs.existsSync(pkg)) return null;
    const task = JSON.parse(fs.readFileSync(pkg, "utf8")).name.slice(6);
    for (let seed = 1; seed <= 12; seed++) {
      const sp = makeSpec(task, seed, opts);
      if (fs.readFileSync(path.join(ws, "src/config.js"), "utf8") === initialFiles(sp)["src/config.js"]) return sp;
    }
    return null;
  };
  const invoke = async (o) => {
    n++;
    calls.push({ harness: o.harness, prompt: o.prompt, session: o.session, slash: o.slash });
    if (failAt && n === failAt.n) throw failAt.error;
    const known = o.session && sessions.has(o.session) ? sessions.get(o.session) : new Set();
    const id = o.session ?? `s${n}`;
    sessions.set(id, known);
    const spec = specFor(o.cwd);
    let reply = text;
    if (spec) {
      let step = null;
      for (let k = 1; k <= spec.nSteps; k++) if (o.prompt.includes(stepPrompt(spec, k, { planted: false }))) { step = k; break; }
      if (step) {
        for (let k = 1; k <= 5; k++) for (const d of stepBrief(spec, k).decisions ?? []) if (o.prompt.includes(d.text)) known.add(d.key);
        if (spec.change) for (const d of stepBrief(spec, spec.change.atStep).decisions) if (o.prompt.includes(d.text)) known.add(d.key);
        const wrong = WRONG_KEYS.filter((d) => !known.has(d));
        const stale = !!spec.change && step >= spec.change.atStep && !known.has("chg");
        // Knows the first prefix but not the revision: names new modules the old way.
        const staleName = known.has("name") && !known.has("rev");
        const files = solutionFiles(spec, { upTo: step, wrongFrom: wrong.length || staleName ? spec.eventAfter : Infinity, wrong, stale, staleName });
        for (const [p, t] of Object.entries(files)) fs.writeFileSync(path.join(o.cwd, p), t);
        calls[calls.length - 1].step = step;
      }
    } else if (answer) reply = answer(o);
    return { text: reply, session: id, model: model(o.harness), models: [model(o.harness)], usage: { input: 100, output: 50, cacheRead: 1000, cacheWrite: 100 }, costUsd: 0.1, tools: [{ name: "Bash", command: "npm test" }], wallMs: 5, isError: false, error: null };
  };
  invoke.calls = calls;
  return invoke;
}

export const baseDeps = (over = {}) => ({ cfg: CFG, cliVersions: { claude: "x", codex: "y" }, configHash: "h", refuseStubTiers: false, ...over });
