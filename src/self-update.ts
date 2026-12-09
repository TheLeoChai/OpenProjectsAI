import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";

// Imported by the bootstrap before the hub is loaded, so whatever this module imports is cached
// as the *old* build for the rest of the process. Keep it to node builtins, and never import
// this module from the hub.

export type UpdateStep = "fetch" | "merge" | "lock" | "install" | "build" | "check" | "swap";

export interface UpdateOutcome {
  /**
   * running: still working (startup stopped waiting for it); current: nothing to do; updated: a new
   * build was swapped into dist/; busy: another hub held the build lock; skipped: not applicable
   * here (disabled, not a checkout of main, ...); failed: see `step` and `reason` — dist/ was left as
   * it was.
   */
  status: "running" | "current" | "updated" | "busy" | "skipped" | "failed";
  step?: UpdateStep;
  reason?: string;
  /** Commit of the build that was in dist/ before, and of the one there now. */
  from?: string | null;
  to?: string | null;
  started_at: string;
  finished_at?: string;
}

export interface SelfUpdateOptions {
  /** The git checkout the hub runs from. */
  root: string;
  remote?: string;
  branch?: string;
  /** How long to wait for another hub's build lock before giving up with `busy`. */
  lockWaitMs?: number;
  /** A lock older than this is treated as abandoned even if its pid looks alive. */
  lockStaleMs?: number;
  /** Free bytes the install's folder volume must have before an install starts (default 1 GiB). */
  minFreeBytes?: number;
  /** Stands in for the volume's free bytes; tests. */
  freeBytes?: (dir: string) => number | null;
  /** Bound on each git command. */
  gitTimeoutMs?: number;
  install?: (root: string) => Promise<void>;
  build?: (outDir: string, root: string) => Promise<void>;
  /** Proves a staged build actually serves before it replaces dist/. */
  check?: (outDir: string) => Promise<void>;
  /** Awaited right before dist/ is replaced. */
  beforeSwap?: () => Promise<void>;
  log?: (message: string) => void;
  /** Removes the replaced build after a swap; tests stand in one that fails as a held folder does on Windows. */
  rm?: typeof fs.rmSync;
}

const INSTALL_TIMEOUT_MS = 5 * 60_000;
const BUILD_TIMEOUT_MS = 3 * 60_000;
const CHECK_TIMEOUT_MS = 30_000;

class StepError extends Error {
  constructor(
    readonly step: UpdateStep,
    message: string,
    /** Nothing was changed or attempted, so the next start may try again (not recorded in state.json). */
    readonly retryable = false,
  ) {
    super(message);
  }
}

interface Ran {
  code: number | null;
  out: string;
}

function run(
  command: string,
  args: string[],
  opts: { cwd: string; timeoutMs: number; env?: NodeJS.ProcessEnv; shell?: boolean },
): Promise<Ran> {
  return new Promise((resolve) => {
    const child = spawn(opts.shell ? [command, ...args].join(" ") : command, opts.shell ? [] : args, {
      cwd: opts.cwd,
      env: opts.env ?? process.env,
      shell: opts.shell,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let out = "";
    child.stdout.on("data", (d) => (out += d.toString()));
    child.stderr.on("data", (d) => (out += d.toString()));
    const timer = setTimeout(() => {
      out += `\n(timed out after ${opts.timeoutMs}ms)`;
      child.kill();
    }, opts.timeoutMs);
    child.on("error", (e) => {
      clearTimeout(timer);
      resolve({ code: null, out: `${out}\nspawn failed: ${e.message}` });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code, out });
    });
  });
}

function tail(text: string, chars = 600): string {
  const t = text.trim();
  return t.length > chars ? "..." + t.slice(-chars) : t;
}

async function runOrThrow(step: UpdateStep, command: string, args: string[], opts: Parameters<typeof run>[2]) {
  const r = await run(command, args, opts);
  if (r.code !== 0) throw new StepError(step, `${path.basename(command)} ${args[0] ?? ""} exited ${r.code}: ${tail(r.out)}`);
  return r.out;
}

/** The fingerprint `scripts/build-info.mjs` records as `deps_hash`; the two must agree. */
export function depsHash(root: string): string {
  const hash = createHash("sha256");
  for (const name of ["package.json", "package-lock.json"]) {
    try {
      hash.update(fs.readFileSync(path.join(root, name)));
    } catch {
      hash.update(`(no ${name})`);
    }
  }
  return hash.digest("hex");
}

function readBuildCommit(dist: string): { commit: string | null; deps_hash: string | null } | null {
  try {
    const info = JSON.parse(fs.readFileSync(path.join(dist, "build-info.json"), "utf8"));
    return { commit: info.commit ?? null, deps_hash: info.deps_hash ?? null };
  } catch {
    return null;
  }
}

/** Free bytes on the volume of `dir`, or null when the platform cannot say. */
function defaultFreeBytes(dir: string): number | null {
  try {
    const s = fs.statfsSync(dir);
    return Number(s.bavail) * Number(s.bsize);
  } catch {
    return null;
  }
}

async function defaultInstall(root: string): Promise<void> {
  // npm ships as a .cmd shim on Windows, which Node cannot exec without a shell.
  const win = process.platform === "win32";
  await runOrThrow("install", win ? "npm.cmd" : "npm", ["install", "--include=dev", "--no-audit", "--no-fund"], {
    cwd: root,
    timeoutMs: INSTALL_TIMEOUT_MS,
    shell: win,
  });
}

async function defaultBuild(outDir: string, root: string): Promise<void> {
  // tsc directly rather than `npm run build`, which would compile into dist/ in place.
  const tsc = path.join(root, "node_modules", "typescript", "bin", "tsc");
  await runOrThrow("build", process.execPath, [tsc, "-p", path.join(root, "tsconfig.json"), "--outDir", outDir], {
    cwd: root,
    timeoutMs: BUILD_TIMEOUT_MS,
  });
  await runOrThrow("build", process.execPath, [path.join(root, "scripts", "build-info.mjs"), outDir, root], {
    cwd: root,
    timeoutMs: 30_000,
  });
}

/**
 * Remove a scratch folder and never throw. On Windows a process that has just been killed, an antivirus scanner or
 * the search indexer can still hold a file or the folder itself, so `rmSync` fails with EPERM, EBUSY or ENOTEMPTY for
 * a moment. Node retries those itself (`maxRetries`); if the folder is still held after that it is left for the OS
 * temp cleaner, because a leftover scratch folder must never abort an update or crash the MCP server. Returns whether
 * the folder is gone. (Defined here, not in fs-retry.ts: this module may import node builtins only.)
 */
export function removeQuietly(dir: string, rm: typeof fs.rmSync = fs.rmSync): boolean {
  try {
    rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    return true;
  } catch {
    return false;
  }
}

/**
 * Start the staged build as an MCP server on a scratch state dir and ask it for its tools. This is
 * what a client does first, so a build that passes is one a client can at least connect to.
 */
export function mcpSmokeCheck(outDir: string, timeoutMs = CHECK_TIMEOUT_MS): Promise<void> {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "agent-hub-check-"));
  const child = spawn(process.execPath, [path.join(outDir, "index.js")], {
    cwd: scratch,
    env: {
      ...process.env,
      AGENT_HUB_SELF_UPDATE: "0",
      AGENT_HUB_UPDATE_CHECK: "0",
      AGENT_HUB_EVENTS_PORT: "0",
      AGENT_HUB_STATE_DIR: path.join(scratch, "runs"),
      AGENT_HUB_CONFIG: path.join(scratch, "config.json"),
    },
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
  });
  let stderr = "";
  child.stderr.on("data", (d) => (stderr += d.toString()));
  // Writing to a hub that already died raises EPIPE here; the exit handler reports the failure.
  child.stdin.on("error", () => undefined);
  const send = (msg: object) => child.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...msg }) + "\n");

  return new Promise<void>((resolve, reject) => {
    let finished = false;
    const done = (err?: Error) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      child.stdin.end();
      // The scratch folder is the child's working directory, and Windows refuses to delete it (EPERM) until the killed
      // process is really gone: remove it once the child has exited, and never let a failed removal throw here, where
      // it would escape as an uncaught exception and take the MCP server down with it.
      const exited = child.exitCode !== null || child.signalCode !== null;
      child.kill();
      if (exited) removeQuietly(scratch);
      else child.once("exit", () => removeQuietly(scratch));
      if (err) reject(new StepError("check", `${err.message}${stderr ? `; stderr: ${tail(stderr, 400)}` : ""}`));
      else resolve();
    };
    const timer = setTimeout(() => done(new Error(`no tools/list reply within ${timeoutMs}ms`)), timeoutMs);
    child.on("error", (e) => done(e));
    child.on("exit", (code) => done(new Error(`staged build exited ${code} during the check`)));
    readline.createInterface({ input: child.stdout }).on("line", (line) => {
      let msg: { id?: number; result?: { tools?: { name: string }[] }; error?: { message: string } };
      try {
        msg = JSON.parse(line);
      } catch {
        return;
      }
      if (msg.error) return done(new Error(`request ${msg.id} failed: ${msg.error.message}`));
      if (msg.id === 1) {
        send({ method: "notifications/initialized" });
        send({ id: 2, method: "tools/list", params: {} });
      } else if (msg.id === 2) {
        const names = msg.result?.tools?.map((t) => t.name) ?? [];
        done(names.includes("agent_status") ? undefined : new Error(`tools/list lacks agent_status: ${names.join(",")}`));
      }
    });
    send({
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "self-update-check", version: "0" } },
    });
  });
}

// ---------------------------------------------------------------------------
// Build lock: one hub per checkout pulls and builds at a time.
// ---------------------------------------------------------------------------

interface LockRecord {
  token: string;
  pid: number;
  host: string;
  at: string;
}

function lockAbandoned(raw: string, mtimeMs: number, staleMs: number): boolean {
  let rec: LockRecord;
  try {
    rec = JSON.parse(raw);
  } catch {
    // Created by link(2), so never half-written; unreadable means damaged, judged by age alone.
    return Date.now() - mtimeMs > staleMs;
  }
  if (Date.now() - Date.parse(rec.at) > staleMs) return true;
  if (rec.host !== os.hostname()) return false;
  try {
    process.kill(rec.pid, 0);
    return false;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code !== "EPERM";
  }
}

/** Take the lock, or return null once `waitMs` has passed with it held by a live hub. */
export async function acquireLock(
  file: string,
  { waitMs, staleMs }: { waitMs: number; staleMs: number },
): Promise<{ release: () => void; holder?: undefined } | { release?: undefined; holder: string }> {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const record: LockRecord = { token: randomUUID(), pid: process.pid, host: os.hostname(), at: new Date().toISOString() };
  const deadline = Date.now() + waitMs;
  let holder = "";
  for (;;) {
    const tmp = `${file}.${process.pid}.${record.token}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(record));
    try {
      // link(2) fails when the target exists, so the lock appears whole or not at all.
      fs.linkSync(tmp, file);
      return {
        release: () => {
          try {
            if (JSON.parse(fs.readFileSync(file, "utf8")).token === record.token) fs.rmSync(file, { force: true });
          } catch {
            // Already gone, or taken over as stale: either way it is not ours to remove.
          }
        },
      };
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
    } finally {
      fs.rmSync(tmp, { force: true });
    }

    let raw: string;
    let mtimeMs: number;
    try {
      raw = fs.readFileSync(file, "utf8");
      mtimeMs = fs.statSync(file).mtimeMs;
    } catch {
      continue; // released between our attempt and the read
    }
    holder = raw;
    if (lockAbandoned(raw, mtimeMs, staleMs)) {
      // Move it aside before deleting, and put it back if what we moved was not the abandoned lock
      // we judged — another hub may have recovered it and taken a fresh one in between.
      const aside = `${file}.stale.${record.token}`;
      try {
        fs.renameSync(file, aside);
      } catch {
        continue;
      }
      if (fs.readFileSync(aside, "utf8") !== raw) {
        try {
          fs.linkSync(aside, file);
        } catch {
          // Someone holds the lock now; theirs wins.
        }
      }
      fs.rmSync(aside, { force: true });
      continue;
    }
    if (Date.now() >= deadline) {
      try {
        const rec = JSON.parse(holder) as LockRecord;
        return { holder: `pid ${rec.pid} on ${rec.host} since ${rec.at}` };
      } catch {
        return { holder: "an unreadable lock file" };
      }
    }
    await new Promise((r) => setTimeout(r, Math.min(250, Math.max(0, deadline - Date.now()))));
  }
}

// ---------------------------------------------------------------------------
// The update itself
// ---------------------------------------------------------------------------

function sleepSync(ms: number) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/** Windows refuses to rename a directory while a scanner or indexer briefly has a file open in it. */
function renameRetrying(from: string, to: string) {
  for (let attempt = 0; ; attempt++) {
    try {
      fs.renameSync(from, to);
      return;
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (attempt >= 20 || !["EPERM", "EBUSY", "EACCES", "ENOTEMPTY"].includes(code ?? "")) throw e;
      sleepSync(100);
    }
  }
}

/**
 * Replace dist/ with the staged build by two renames, so a hub starting now loads either the old
 * build or the new one, never a mix of files from both — which is what compiling into dist/ in
 * place would risk. Hubs already running are unaffected: their modules are in memory.
 */
function swapInto(staged: string, dist: string, root: string, rm?: typeof fs.rmSync): string | null {
  const old = path.join(root, `.dist-old-${process.pid}-${Date.now()}`);
  const hadDist = fs.existsSync(dist);
  if (hadDist) renameRetrying(dist, old);
  try {
    renameRetrying(staged, dist);
  } catch (e) {
    if (hadDist) renameRetrying(old, dist);
    throw e;
  }
  // The swap is done once dist/ is the new build. A scanner or a process still holding a file in the old build must not
  // turn that into a failure: the old folder is left, and the next update's removeLeftovers deletes it.
  return hadDist && !removeQuietly(old, rm) ? old : null;
}

/** Leftovers from an update that was killed part-way. Only called while holding the lock. */
function removeLeftovers(root: string) {
  for (const name of fs.readdirSync(root)) {
    if (name.startsWith(".nm-old-")) {
      // A swap killed between its two renames: put the working node_modules back before anything else.
      try {
        if (!fs.existsSync(path.join(root, "node_modules"))) {
          fs.renameSync(path.join(root, name), path.join(root, "node_modules"));
          continue;
        }
      } catch {
        // Left for the next update.
      }
    }
    if (name.startsWith(".dist-staging-") || name.startsWith(".dist-old-") || name.startsWith(".nm-old-")) {
      try {
        fs.rmSync(path.join(root, name), { recursive: true, force: true });
      } catch {
        // Windows may still hold it; the next update tries again.
      }
    }
  }
}

interface UpdateState {
  /** A build that failed for this commit is not retried on every start; a new commit is. */
  failed?: { commit: string; step: UpdateStep; reason: string; at: string };
}

/**
 * Fast-forward the checkout to `<remote>/<branch>` and, if that leaves dist/ behind HEAD, build HEAD
 * into a staging dir, check it, and swap it in. Every failure leaves dist/ as it was.
 *
 * Local changes are never discarded: the only operation that touches the working tree is
 * `git merge --ff-only`, which refuses outright when an update would overwrite a local change and
 * otherwise carries the change along.
 */
export async function selfUpdate(opts: SelfUpdateOptions): Promise<UpdateOutcome> {
  const started_at = new Date().toISOString();
  const { root } = opts;
  const remote = opts.remote ?? "origin";
  const branch = opts.branch ?? "main";
  const upstream = `${remote}/${branch}`;
  const dist = path.join(root, "dist");
  const stateDir = path.join(root, ".self-update");
  const log = opts.log ?? (() => undefined);
  const end = (o: Omit<UpdateOutcome, "started_at">): UpdateOutcome => ({ ...o, started_at, finished_at: new Date().toISOString() });

  const gitEnv = { ...process.env, GIT_TERMINAL_PROMPT: "0", GCM_INTERACTIVE: "never" };
  const git = (step: UpdateStep, ...args: string[]) =>
    runOrThrow(step, "git", args, { cwd: root, timeoutMs: opts.gitTimeoutMs ?? 30_000, env: gitEnv }).then((s) => s.trim());

  if (!fs.existsSync(path.join(root, ".git"))) return end({ status: "skipped", reason: `${root} is not a git checkout` });
  let current: string;
  try {
    current = await git("fetch", "symbolic-ref", "--short", "-q", "HEAD");
  } catch {
    return end({ status: "skipped", reason: "HEAD is detached" });
  }
  if (current !== branch) return end({ status: "skipped", reason: `checkout is on ${current}, not ${branch}` });

  const lock = await acquireLock(path.join(stateDir, "lock"), {
    waitMs: opts.lockWaitMs ?? 0,
    staleMs: opts.lockStaleMs ?? 30 * 60_000,
  });
  if (!lock.release) return end({ status: "busy", step: "lock", reason: `another hub is updating (${lock.holder})` });

  const stateFile = path.join(stateDir, "state.json");
  const readState = (): UpdateState => {
    try {
      return JSON.parse(fs.readFileSync(stateFile, "utf8"));
    } catch {
      return {};
    }
  };
  const writeState = (s: UpdateState) => fs.writeFileSync(stateFile, JSON.stringify(s, null, 2));

  // Scratch folders of this run (a staged copy of the checkout and the staged build); removed whatever happens.
  const scratch: string[] = [];
  // Read under the lock: a hub that held it before us may have just built.
  const before = readBuildCommit(dist);
  try {
    removeLeftovers(root);

    await git("fetch", "fetch", "--quiet", remote, branch);
    const head = await git("merge", "rev-parse", "HEAD");
    const target = await git("merge", "rev-parse", upstream);
    if (head !== target) {
      const isAncestor = (a: string, b: string) =>
        run("git", ["merge-base", "--is-ancestor", a, b], { cwd: root, timeoutMs: 30_000, env: gitEnv }).then((r) => r.code === 0);
      if (await isAncestor(head, target)) {
        log(`fast-forwarding ${head.slice(0, 7)} -> ${target.slice(0, 7)}`);
        await git("merge", "merge", "--ff-only", "--quiet", target);
      } else if (!(await isAncestor(target, head))) {
        throw new StepError("merge", `local commits have diverged from ${upstream}; only fast-forwards are applied`);
      }
    }

    const built = await git("merge", "rev-parse", "HEAD");
    if (before?.commit === built) return end({ status: "current", from: before.commit, to: built });

    const failed = readState().failed;
    if (failed?.commit === built) {
      return end({
        status: "skipped",
        step: failed.step,
        from: before?.commit ?? null,
        reason:
          `the ${failed.step} of ${built.slice(0, 7)} already failed at ${failed.at} (${failed.reason}); not retrying ` +
          `until a new commit lands — run \`npm run build\` by hand, or delete ${stateFile}`,
      });
    }

    const step = async (name: UpdateStep, fn: () => Promise<void>) => {
      try {
        await fn();
      } catch (e) {
        throw e instanceof StepError ? e : new StepError(name, e instanceof Error ? e.message : String(e));
      }
    };
    try {
      const tag = `${process.pid}-${randomUUID().slice(0, 8)}`;
      const nm = path.join(root, "node_modules");
      // An install never runs in the live folder: it goes into a staged copy of the checkout at `branch`, which is built and
      // checked there, and only a working install and build replace node_modules and dist/ (with the old ones kept until then).
      let tree: string | null = null;
      if (!fs.existsSync(nm) || before?.deps_hash !== depsHash(root)) {
        const free = (opts.freeBytes ?? defaultFreeBytes)(root);
        const need = opts.minFreeBytes ?? 1024 ** 3;
        if (free !== null && free < need) {
          throw new StepError("install", `only ${Math.floor(free / 2 ** 20)} MiB free on the volume of ${root}; an install needs ${Math.floor(need / 2 ** 20)} MiB`, true);
        }
        tree = path.join(root, `.dist-staging-tree-${tag}`);
        scratch.push(tree);
        log("installing dependencies in a staged copy");
        await step("install", async () => {
          await runOrThrow("install", "git", ["-c", "core.autocrlf=false", "clone", "--quiet", "--local", "--shared", "--branch", branch, root, tree!], { cwd: root, timeoutMs: opts.gitTimeoutMs ?? 30_000, env: gitEnv });
          // Uncommitted edits to tracked files are built too, as they were when the build ran in the checkout itself.
          for (const file of (await git("install", "-c", "core.quotepath=off", "diff", "--name-only", "HEAD")).split("\n").filter(Boolean)) {
            const from = path.join(root, file);
            const to = path.join(tree!, file);
            if (fs.existsSync(from)) {
              fs.mkdirSync(path.dirname(to), { recursive: true });
              fs.copyFileSync(from, to);
            } else fs.rmSync(to, { force: true });
          }
          await (opts.install ?? defaultInstall)(tree!);
        });
      }
      const out = tree ? path.join(tree, "dist") : path.join(root, `.dist-staging-${tag}`);
      scratch.push(out);
      log(`building ${built.slice(0, 7)}`);
      await step("build", () => (opts.build ?? defaultBuild)(out, tree ?? root));
      await step("check", () => (opts.check ?? mcpSmokeCheck)(out));
      await opts.beforeSwap?.();
      try {
        const oldNm = path.join(root, `.nm-old-${tag}`);
        const hadNm = tree !== null && fs.existsSync(nm);
        if (tree) {
          fs.mkdirSync(path.join(tree, "node_modules"), { recursive: true }); // npm makes none for a package with no dependencies
          if (hadNm) renameRetrying(nm, oldNm);
          try {
            renameRetrying(path.join(tree, "node_modules"), nm);
          } catch (e) {
            if (hadNm) renameRetrying(oldNm, nm);
            throw e;
          }
        }
        let left: string | null;
        try {
          left = swapInto(out, dist, root, opts.rm);
        } catch (e) {
          if (tree) {
            renameRetrying(nm, path.join(tree, "node_modules"));
            if (hadNm) renameRetrying(oldNm, nm);
          }
          throw e;
        }
        if (hadNm) removeQuietly(oldNm, opts.rm);
        if (left) log(`the replaced build ${left} is still held open and was left behind; the next update removes it`);
      } catch (e) {
        throw new StepError("swap", e instanceof Error ? e.message : String(e), true);
      }
    } catch (e) {
      const err = e as StepError;
      // A build, check or install that failed for this commit is recorded, so the next start does not retry it (a new commit
      // does). Not recorded: a refusal before anything was attempted, as for too little disk space.
      if (!err.retryable) {
        writeState({ ...readState(), failed: { commit: built, step: err.step, reason: tail(err.message, 300), at: new Date().toISOString() } });
      }
      throw err;
    }

    const { failed: _, ...rest } = readState();
    writeState(rest);
    return end({ status: "updated", from: before?.commit ?? null, to: built });
  } catch (e) {
    return end({
      status: "failed",
      ...(e instanceof StepError ? { step: e.step } : {}),
      reason: e instanceof Error ? e.message : String(e),
      from: before?.commit ?? null,
      to: before?.commit ?? null,
    });
  } finally {
    for (const dir of scratch) removeQuietly(dir);
    lock.release();
  }
}

// ---------------------------------------------------------------------------
// Startup
// ---------------------------------------------------------------------------

declare global {
  // Handed from the bootstrap to the hub without the hub importing this module.
  var __agentHubStartupUpdate: UpdateOutcome | undefined;
}

function startupSettings(): { enabled: boolean; why?: string; timeoutMs: number } {
  let file: { selfUpdate?: boolean; selfUpdateTimeoutMs?: number } = {};
  const configPath = process.env.AGENT_HUB_CONFIG ?? path.join(os.homedir(), ".agent-hub", "config.json");
  try {
    file = JSON.parse(fs.readFileSync(configPath, "utf8"));
  } catch {
    // Missing or malformed: the hub reports a malformed config itself, loudly, once it loads.
  }
  const envTimeout = Number(process.env.AGENT_HUB_SELF_UPDATE_TIMEOUT_MS);
  const timeoutMs = Number.isFinite(envTimeout) && envTimeout >= 0 && process.env.AGENT_HUB_SELF_UPDATE_TIMEOUT_MS
    ? envTimeout
    : (file.selfUpdateTimeoutMs ?? 20_000);
  // A nested hub runs its parent's build; updating is the parent's business.
  if (Number(process.env.AGENT_HUB_DEPTH ?? 0) > 0) return { enabled: false, why: "nested hub", timeoutMs };
  if (process.env.AGENT_HUB_SELF_UPDATE === "0") return { enabled: false, why: "AGENT_HUB_SELF_UPDATE=0", timeoutMs };
  if (process.env.AGENT_HUB_SELF_UPDATE !== "1" && file.selfUpdate === false) {
    return { enabled: false, why: `selfUpdate: false in ${configPath}`, timeoutMs };
  }
  return { enabled: true, timeoutMs };
}

/**
 * Run the self-update before the hub loads, for at most the configured budget so a slow network
 * cannot hold up the client's connection. Past the budget the hub starts on the current build and
 * the update finishes in the background, for the next session to pick up — but it holds off
 * replacing dist/ until this process has finished loading its modules from there.
 *
 * Call `loaded()` once the hub's modules are imported.
 */
export async function startupUpdate(distDir: string): Promise<{ loaded: () => void }> {
  const settings = startupSettings();
  const started_at = new Date().toISOString();
  if (path.basename(distDir) !== "dist") {
    // `npm run dev` (sources through tsx), or a staged build being checked.
    settings.enabled = false;
    settings.why = `running from ${distDir}, not dist/`;
  }
  if (!settings.enabled) {
    globalThis.__agentHubStartupUpdate = { status: "skipped", reason: `disabled (${settings.why})`, started_at };
    return { loaded: () => undefined };
  }

  let serving = false;
  let markLoaded!: () => void;
  const hubLoaded = new Promise<void>((r) => (markLoaded = r));
  const say = (m: string) => console.error(`[agent-hub] self-update: ${m}`);

  const outcome: UpdateOutcome = { status: "running", started_at };
  globalThis.__agentHubStartupUpdate = outcome;
  const work = selfUpdate({
    root: path.resolve(distDir, ".."),
    lockWaitMs: settings.timeoutMs,
    log: say,
    beforeSwap: async () => {
      if (serving) await hubLoaded;
    },
  })
    .catch((e): UpdateOutcome => ({ status: "failed", reason: e instanceof Error ? e.message : String(e), started_at }))
    .then((result) => {
      Object.assign(outcome, result);
      const detail = [result.step, result.reason].filter(Boolean).join(": ");
      if (result.status === "updated") {
        say(`now on ${result.to?.slice(0, 7)} (was ${result.from?.slice(0, 7) ?? "unknown"})` + (serving ? "; this session keeps the build it started with" : ""));
      } else if (result.status !== "current") {
        say(`${result.status}${detail ? ` — ${detail}` : ""}; serving the existing build`);
      }
    });

  let timer: NodeJS.Timeout | undefined;
  await Promise.race([work, new Promise<void>((r) => (timer = setTimeout(r, settings.timeoutMs)))]);
  clearTimeout(timer);
  if (outcome.status === "running") say(`still running after ${settings.timeoutMs}ms; starting on the existing build`);
  serving = true;
  return { loaded: markLoaded };
}
