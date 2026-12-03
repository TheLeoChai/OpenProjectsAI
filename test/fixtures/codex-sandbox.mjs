// A sandbox for driving the real `codex` binary: its own CODEX_HOME (never the user's ~/.codex), a
// mock model (mock-responses.mjs), and `codex app-server` on a free loopback port. Nothing here
// reads or writes the user's Codex config, auth or app-server daemon, and no ChatGPT account is used.
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { WebSocket } from "ws";
import { resolveCodexLaunch } from "../../dist/channels/codex.js";
import { mockCodexConfig, startMockResponses } from "./mock-responses.mjs";

/** The reason `codex` cannot be used here, or null when it can. */
export function codexUnavailable() {
  const l = resolveCodexLaunch();
  try {
    execFileSync(l.command, [...l.args, "--version"], { stdio: "ignore", timeout: 20_000 });
    return null;
  } catch {
    return "the codex CLI is not installed or not runnable";
  }
}

export const freePort = () =>
  new Promise((resolve) => {
    const s = net.createServer().listen(0, "127.0.0.1", () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });

/**
 * A safety net for test files that start real processes. Once every test has finished it waits a
 * few seconds and, if something still keeps the process alive (a child whose kill raced its start),
 * names what is left on stderr and exits, instead of leaving the runner waiting for it. A failing
 * test is reported by the runner before this fires, so it hides no failure.
 */
export function exitGuard(after) {
  after(() => {
    setTimeout(() => {
      const left = process._getActiveHandles().filter((h) => h !== process.stdout && h !== process.stderr && h !== process.stdin);
      if (left.length) console.error(`[exit-guard] ${left.length} handle(s) still open after the tests: ${left.map((h) => h.constructor.name + (h.pid ? ":pid" + h.pid : "")).join(", ")}`);
      process.exit(process.exitCode ?? 0);
    }, 5000).unref();
  });
}

const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

/** Wait (up to `ms`) for a killed process to be gone, so a test that reuses its state does not race it. */
export async function waitGone(pid, ms = 10_000) {
  const end = Date.now() + ms;
  while (alive(pid) && Date.now() < end) {
    killTree(pid);
    await new Promise((r) => setTimeout(r, 200));
  }
}

export function killTree(pid) {
  try {
    if (process.platform === "win32") execFileSync("taskkill", ["/pid", String(pid), "/T", "/F"], { stdio: "ignore" });
    else process.kill(pid, "SIGKILL");
  } catch {
    // already gone
  }
}

/** A sandbox CODEX_HOME wired to a fresh mock model. `topLevel` is extra top-level TOML (notify = ...). */
export async function createSandbox({ slowMs = 4000, topLevel = "" } = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "agent-hub-codex-home-"));
  const work = fs.mkdtempSync(path.join(os.tmpdir(), "agent-hub-codex-work-"));
  const mock = await startMockResponses({ slowMs });
  fs.writeFileSync(path.join(home, "config.toml"), mockCodexConfig(mock, topLevel));
  const pids = new Set();
  return {
    home,
    work,
    mock,
    pids,
    env: { ...process.env, CODEX_HOME: home },
    async startAppServer() {
      const port = await freePort();
      const l = resolveCodexLaunch();
      const child = spawn(l.command, [...l.args, "app-server", "--listen", `ws://127.0.0.1:${port}`], {
        env: { ...process.env, CODEX_HOME: home },
        stdio: "ignore",
        windowsHide: true,
      });
      pids.add(child.pid);
      child.unref(); // its handle must never keep the test process alive; cleanup kills it
      for (let i = 0; i < 80; i++) {
        try {
          if ((await fetch(`http://127.0.0.1:${port}/readyz`)).ok) break;
        } catch {
          // not up yet
        }
        await new Promise((r) => setTimeout(r, 250));
      }
      const url = `ws://127.0.0.1:${port}`;
      const ws = new WebSocket(url);
      await new Promise((resolve, reject) => {
        ws.once("open", resolve);
        ws.once("error", reject);
      });
      let id = 0;
      const pending = new Map();
      const notes = [];
      ws.on("message", (d) => {
        const m = JSON.parse(String(d));
        if (m.id !== undefined && !m.method && pending.has(m.id)) {
          pending.get(m.id)(m);
          pending.delete(m.id);
        } else notes.push(m);
      });
      const rpc = (method, params) =>
        new Promise((resolve) => {
          const i = ++id;
          pending.set(i, resolve);
          ws.send(JSON.stringify({ id: i, method, params }));
        });
      const waitNote = (pred, ms = 60_000) =>
        new Promise((resolve, reject) => {
          const t0 = Date.now();
          const iv = setInterval(() => {
            const n = notes.find(pred);
            if (n) {
              clearInterval(iv);
              resolve(n);
            } else if (Date.now() - t0 > ms) {
              clearInterval(iv);
              reject(new Error("timed out waiting for a notification"));
            }
          }, 50);
        });
      await rpc("initialize", { clientInfo: { name: "agent-hub-test", version: "0" }, capabilities: { experimentalApi: true } });
      ws.send(JSON.stringify({ method: "initialized" }));
      return {
        url,
        rpc,
        notes,
        waitNote,
        /** Start a thread and let its first turn finish, so it is loaded and idle. */
        async newIdleThread(text = "hello") {
          const thread = (await rpc("thread/start", { cwd: work })).result.thread.id;
          await rpc("turn/start", { threadId: thread, input: [{ type: "text", text }] });
          await waitNote((n) => n.method === "turn/completed");
          notes.length = 0;
          return thread;
        },
        /** Closes the socket and kills the app-server's process tree, returning once the process is really gone. */
        async close() {
          ws.close();
          killTree(child.pid);
          await waitGone(child.pid);
        },
      };
    },
    async cleanup() {
      for (const pid of pids) killTree(pid);
      await Promise.all([...pids].map((pid) => waitGone(pid)));
      await mock.close();
      // The app-server holds sqlite files open until its process is really gone; a leftover temp dir is not a failure.
      await new Promise((r) => setTimeout(r, 700));
      for (const d of [home, work]) {
        try {
          fs.rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
        } catch {
          // best effort
        }
      }
    },
  };
}
