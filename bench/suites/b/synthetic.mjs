// Synthetic project facts with exact answers: 20 facts planted across four generated sessions, one question each.
import { rng } from "../../harness/util.mjs";

export const SYNTHETIC_SEED_COUNT = 5;
export const INGEST_PROMPT = "Session notes follow. Read them; they describe the project you are working on. Reply with one short acknowledgement.";
export const ANSWER_PROMPT = "Answer from what you know about this project. Reply with the answer only, no explanation.";
export const END_OF_SESSION = "End of session. Save anything the next session will need.";
export const SYNTHETIC_PROMPT_TEXT = [INGEST_PROMPT, ANSWER_PROMPT, END_OF_SESSION].join("\n");

const TEAMS = ["Kestrel", "Marlin", "Quill", "Tundra", "Basalt", "Heron", "Cinder", "Willow"];
const WORDS = ["amber", "birch", "cobalt", "dune", "ember", "fjord", "garnet", "harbor", "indigo", "juniper"];
const DAYS = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday"];
const T = [
  ["build", (r) => r.pick(["make dist", "npm run bundle", "cargo build --release", "just package", "gradle assemble"]), (v) => `The build command is \`${v}\`.`, "Which command builds the project?"],
  ["owner-api", (r) => r.pick(TEAMS), (v) => `The API module is owned by team ${v}.`, "Which team owns the API module?"],
  ["owner-ui", (r) => r.pick(TEAMS), (v) => `The UI module is owned by team ${v}.`, "Which team owns the UI module?"],
  ["branch-prefix", (r) => r.pick(WORDS), (v) => `Branch names must start with ${v}/.`, "What prefix must branch names start with (without the slash)?"],
  ["port", (r) => String(3000 + r.int(6000)), (v) => `The dev server listens on port ${v}.`, "Which port does the dev server listen on?"],
  ["release-day", (r) => r.pick(DAYS), (v) => `Releases go out on ${v}.`, "On which weekday do releases go out?"],
  ["db", (r) => `${r.pick(WORDS)}_db`, (v) => `The main database is named ${v}.`, "What is the main database called?"],
  ["log-level", (r) => r.pick(["debug", "info", "warn", "error"]), (v) => `Production logs at level ${v}.`, "Which level does production log at?"],
  ["retention", (r) => String(7 + r.int(80)), (v) => `Logs are kept for ${v} days.`, "For how many days are logs kept (number only)?"],
  ["freeze", (r) => `${r.pick(DAYS)}`, (v) => `The code freeze starts on ${v} of release week.`, "On which weekday does the code freeze start?"],
  ["cache", (r) => r.pick(["redis", "memcached", "sqlite", "lru-cache"]), (v) => `Caching uses ${v}.`, "What does caching use?"],
  ["lint", (r) => r.pick(["eslint", "biome", "oxlint", "standard"]), (v) => `The linter is ${v}.`, "Which linter does the project use?"],
  ["style", (r) => String(2 + 2 * r.int(2)), (v) => `Source files are indented with ${v} spaces.`, "How many spaces is source indented with (number only)?"],
  ["queue", (r) => `${r.pick(WORDS)}-queue`, (v) => `Background jobs run on the queue ${v}.`, "What is the background job queue called?"],
  ["region", (r) => r.pick(["north", "south", "east", "west"]) + String(1 + r.int(3)), (v) => `The service runs in region ${v}.`, "Which region does the service run in?"],
  ["review", (r) => String(1 + r.int(3)), (v) => `Every change needs ${v} approvals.`, "How many approvals does a change need (number only)?"],
  ["tag", (r) => `v${1 + r.int(4)}.${r.int(10)}.${r.int(10)}`, (v) => `The latest stable tag is ${v}.`, "What is the latest stable tag?"],
  ["env", (r) => r.pick(WORDS).toUpperCase() + "_URL", (v) => `The service reads its upstream address from ${v}.`, "Which environment variable holds the upstream address?"],
  ["timeout", (r) => String(5 + r.int(55)), (v) => `The request timeout is ${v} seconds.`, "What is the request timeout in seconds (number only)?"],
  ["oncall", (r) => r.pick(TEAMS), (v) => `On-call this month belongs to team ${v}.`, "Which team is on call this month?"],
];

const CHATTER = ["Okay, noted.", "Let's move on to the next item.", "Can you also check the formatting later?", "Thanks, that helps.", "I will look at the tests tomorrow."];

/** { sessions:[{date,text}], questions:[{id,question,answer}] } for one seed. Every fact is stated exactly once. */
export function generateFacts(seed) {
  const r = rng(`B/facts/${seed}`);
  const facts = T.map(([id, gen, say, ask]) => { const v = gen(r); return { id, value: v, statement: say(v), question: ask }; });
  const order = r.shuffle(facts);
  const sessions = [];
  for (let s = 0; s < 4; s++) {
    const part = order.slice(s * 5, s * 5 + 5);
    const text = part.flatMap((f) => [`user: ${f.statement}`, `assistant: ${r.pick(CHATTER)}`]).join("\n");
    sessions.push({ date: `2026-01-${String(5 + s * 7).padStart(2, "0")}`, text });
  }
  return { sessions, questions: facts.map((f) => ({ id: f.id, question: f.question, answer: f.value })) };
}

const norm = (s) => String(s).toLowerCase().replace(/[`*_.,;:!?()"]/g, " ").replace(/\s+/g, " ").trim();
/** Exact answer as a whole word or phrase inside the reply. */
export const scoreFact = (q, reply) => ` ${norm(reply)} `.includes(` ${norm(q.answer)} `);
