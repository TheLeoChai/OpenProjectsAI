// example-218: the hub advertises a Node range, and the bundled adapters declare their own. A
// fake ACP adapter passing on Node 20 says nothing about whether the real ones can even start
// there, so this starts each bundled adapter for real and completes the ACP `initialize`
// handshake with it. No session, no prompt, no credentials and no tokens — initialize is the
// adapter telling us what it supports, which is exactly the part that needs the right runtime.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test, { describe } from "node:test";
import { createRequire } from "node:module";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const require_ = createRequire(import.meta.url);
const repoRoot = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const manifest = JSON.parse(fs.readFileSync(path.join(repoRoot, "package.json"), "utf8"));

/** The `>=x` floor of a semver range, as a major number. Null for anything else. */
function majorFloor(range) {
  const m = /^>=\s*v?(\d+)/.exec(range ?? "");
  return m ? Number(m[1]) : null;
}

function engineOf(specifier) {
  try {
    const pkg = require_.resolve(`${specifier}/package.json`);
    return JSON.parse(fs.readFileSync(pkg, "utf8")).engines?.node ?? null;
  } catch {
    return null;
  }
}

/** The adapters config.ts resolves out of our own dependency tree. */
const BUNDLED = [
  { name: "@agentclientprotocol/codex-acp" },
  { name: "@agentclientprotocol/claude-agent-acp" },
];

describe("advertised Node support", () => {
  test("the hub's floor is at least every bundled adapter's floor", () => {
    const ours = majorFloor(manifest.engines?.node);
    assert.ok(ours, `package.json engines.node must be a ">=x" range, got ${manifest.engines?.node}`);
    for (const { name } of BUNDLED) {
      const theirs = majorFloor(engineOf(name));
      if (theirs === null) continue; // Declares nothing, so it constrains nothing.
      assert.ok(
        ours >= theirs,
        `${name} needs Node >=${theirs} but this package advertises ${manifest.engines.node}. ` +
          "Either hold that adapter at a version that supports our range, or raise ours.",
      );
    }
  });

  test("the CI matrix runs nothing the hub does not claim to support", () => {
    const workflow = fs.readFileSync(path.join(repoRoot, ".github", "workflows", "ci.yml"), "utf8");
    const line = /^\s*node:\s*\[([^\]]+)\]/m.exec(workflow);
    assert.ok(line, "could not find the node matrix in .github/workflows/ci.yml");
    const versions = line[1].split(",").map((v) => Number(v.trim()));
    const ours = majorFloor(manifest.engines?.node);
    for (const v of versions) {
      assert.ok(v >= ours, `CI runs Node ${v}, below the advertised floor of ${manifest.engines.node}`);
    }
    assert.ok(
      versions.includes(ours),
      `CI should test the oldest supported runtime (Node ${ours}); matrix is ${versions.join(", ")}`,
    );
  });

  test("the README states the same floor and the same CI matrix", () => {
    const readme = fs.readFileSync(path.join(repoRoot, "README.md"), "utf8");
    const ours = majorFloor(manifest.engines?.node);

    // The Requirements bullet is the claim a reader acts on, so it is matched exactly rather
    // than scanning the whole file — prose elsewhere may well mention an older version to say
    // it is no longer supported.
    const requirement = /^- \*\*Node\.js (\d+)\+\*\*/m.exec(readme);
    assert.ok(requirement, "could not find the '- **Node.js N+**' requirement in README.md");
    assert.equal(
      Number(requirement[1]),
      ours,
      `README requires Node ${requirement[1]}+ while package.json says ${manifest.engines.node}`,
    );

    const workflow = fs.readFileSync(path.join(repoRoot, ".github", "workflows", "ci.yml"), "utf8");
    const matrix = /^\s*node:\s*\[([^\]]+)\]/m
      .exec(workflow)[1]
      .split(",")
      .map((v) => v.trim());
    // The README names the matrix in prose ("Node 22 and 24"), so build that phrase from the
    // workflow and require it verbatim — a version added to CI then has to be written down.
    const phrase = `Node ${matrix.slice(0, -1).join(", ")} and ${matrix.at(-1)}`;
    assert.ok(
      // Line wrapping may fall anywhere inside it.
      new RegExp(phrase.replace(/ /g, "\\s+")).test(readme),
      `the README should say "${phrase}", matching the CI matrix`,
    );
  });
});

/**
 * Really start each bundled adapter and complete `initialize`. This is the check a fake
 * adapter cannot stand in for: an adapter whose engines exceed the running Node either fails
 * to parse its own syntax or dies on a missing built-in, and either way never answers.
 */
describe("bundled adapters start on this runtime", () => {
  for (const { name } of BUNDLED) {
    test(`${name} answers initialize`, async (t) => {
      let resolved;
      try {
        // Same route config.ts takes: the manifest's bin, since deep imports are not exported.
        const manifest = require_.resolve(`${name}/package.json`);
        const { bin } = JSON.parse(fs.readFileSync(manifest, "utf8"));
        resolved = path.resolve(path.dirname(manifest), typeof bin === "string" ? bin : Object.values(bin)[0]);
      } catch {
        t.skip(`${name} is not installed in this tree`);
        return;
      }

      const child = spawn(process.execPath, [resolved], {
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
        cwd: repoRoot,
      });
      t.after(() => {
        if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      });

      let stderr = "";
      child.stderr.on("data", (d) => (stderr += d.toString()));
      child.stdin.write(
        JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: {
            protocolVersion: 1,
            clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
          },
        }) + "\n",
      );

      const reply = await new Promise((resolve, reject) => {
        let buffered = "";
        const timer = setTimeout(
          () => reject(new Error(`no initialize reply in 30 s. stderr: ${stderr.slice(-800)}`)),
          30_000,
        );
        child.stdout.on("data", (d) => {
          buffered += d.toString();
          for (const line of buffered.split("\n").slice(0, -1)) {
            if (!line.trim()) continue;
            try {
              const message = JSON.parse(line);
              if (message.id === 1) {
                clearTimeout(timer);
                resolve(message);
                return;
              }
            } catch {
              // A partial or non-JSON line; keep reading.
            }
          }
          buffered = buffered.slice(buffered.lastIndexOf("\n") + 1);
        });
        child.on("exit", (code) => {
          clearTimeout(timer);
          reject(new Error(`exited with ${code} before answering initialize. stderr: ${stderr.slice(-800)}`));
        });
      });

      assert.equal(reply.error, undefined, JSON.stringify(reply.error));
      assert.ok(reply.result, `initialize returned no result: ${JSON.stringify(reply)}`);
      // The handshake is what the hub relies on: the protocol version and the capabilities.
      assert.equal(reply.result.protocolVersion, 1);
      assert.ok(reply.result.agentCapabilities, "no agentCapabilities in the handshake");
    });
  }
});
