// The install settings in docs/install/cli-settings.md, as scripts/sync-cli-configs.mjs applies them with --compact:
// dry run diff, backups, the undo manifest and --undo. Every test works in a fresh sandbox home under the OS temp
// directory and passes it explicitly, so no real vendor profile is read or written.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  COMPACT_PERCENT,
  backupManifestDir,
  codexContextWindow,
  lineDiff,
  syncCliConfigs,
  undoLastRun,
  withClaudeCompaction,
  withCodexCompaction,
} from "../scripts/sync-cli-configs.mjs";

const script = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "scripts", "sync-cli-configs.mjs");

/** A sandbox home with two Claude profiles (one with settings, one without), a Codex home with a model cache, and agy. */
function sandbox() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "agent-hub-install-settings-"));
  assert.notEqual(path.resolve(home), path.resolve(os.homedir()));
  const main = path.join(home, ".claude");
  const second = path.join(home, ".claude-second");
  fs.mkdirSync(main, { recursive: true });
  fs.mkdirSync(second, { recursive: true });
  fs.writeFileSync(path.join(main, "settings.json"), '{\n    "model": "opus",\n    "env": { "FOO": "1" }\n}\n');
  fs.mkdirSync(path.join(home, ".codex"), { recursive: true });
  fs.writeFileSync(path.join(home, ".codex", "config.toml"), 'model = "gpt-test"\nmodel_reasoning_effort = "medium"\n\n[features]\nhooks = true\n');
  fs.writeFileSync(
    path.join(home, ".codex", "models_cache.json"),
    JSON.stringify({ models: [{ slug: "gpt-test", context_window: 500000 }, { slug: "gpt-small", context_window: 272000 }] }),
  );
  fs.mkdirSync(path.join(home, ".gemini"), { recursive: true });
  return { home, profiles: [main, second], main, second };
}

const snapshot = (home) => {
  const out = {};
  const walk = (d) => {
    for (const n of fs.readdirSync(d)) {
      const p = path.join(d, n);
      if (fs.statSync(p).isDirectory()) walk(p);
      else out[path.relative(home, p)] = fs.readFileSync(p, "utf8");
    }
  };
  walk(home);
  return out;
};

test("the compaction percent is 70", () => {
  assert.equal(COMPACT_PERCENT, 70);
});

test("withClaudeCompaction sets the env variable as a string and keeps every other key", () => {
  const next = withClaudeCompaction({ model: "opus", env: { FOO: "1" }, hooks: { Stop: [] } });
  assert.deepEqual(next, { model: "opus", env: { FOO: "1", CLAUDE_AUTOCOMPACT_PCT_OVERRIDE: "70" }, hooks: { Stop: [] } });
  assert.deepEqual(withClaudeCompaction({}), { env: { CLAUDE_AUTOCOMPACT_PCT_OVERRIDE: "70" } });
  assert.throws(() => withClaudeCompaction({ env: [] }), /"env" must be an object/);
});

test("withCodexCompaction adds a top-level key before the first table, and replaces an earlier value", () => {
  const added = withCodexCompaction('model = "x"\n\n[features]\nhooks = true\n', 350000);
  assert.equal(added, 'model = "x"\n\nmodel_auto_compact_token_limit = 350000\n[features]\nhooks = true\n');
  assert.ok(added.indexOf("model_auto_compact_token_limit") < added.indexOf("[features]"));
  assert.equal(withCodexCompaction("", 10), "model_auto_compact_token_limit = 10\n");
  assert.equal(withCodexCompaction("[a]\nb = 1\n", 10), "model_auto_compact_token_limit = 10\n\n[a]\nb = 1\n");
  const replaced = withCodexCompaction('model_auto_compact_token_limit = 1\nmodel = "x"\n', 20);
  assert.equal(replaced, 'model_auto_compact_token_limit = 20\nmodel = "x"\n');
  // A key of the same name inside a table belongs to that table and is left alone.
  const inTable = withCodexCompaction("[profiles.a]\nmodel_auto_compact_token_limit = 5\n", 20);
  assert.match(inTable, /^model_auto_compact_token_limit = 20\n/);
  assert.match(inTable, /\[profiles\.a\]\nmodel_auto_compact_token_limit = 5\n/);
});

test("codexContextWindow prefers model_context_window, then the model cache, else null", () => {
  const { home } = sandbox();
  const codexHome = path.join(home, ".codex");
  assert.deepEqual(codexContextWindow('model = "gpt-test"\n', codexHome), {
    tokens: 500000,
    source: "context_window of gpt-test in models_cache.json",
    model: "gpt-test",
  });
  assert.equal(codexContextWindow('model = "gpt-test"\nmodel_context_window = 400000\n', codexHome).tokens, 400000);
  assert.equal(codexContextWindow('model = "unknown"\n', codexHome), null);
  assert.equal(codexContextWindow("", codexHome), null);
});

test("lineDiff shows only the changed lines", () => {
  assert.deepEqual(lineDiff("a\nb\nc\n", "a\nB\nc\n"), ["@@ line 2", "- b", "+ B"]);
  assert.deepEqual(lineDiff("same\n", "same\n"), []);
});

test("a --compact dry run writes nothing and shows each change as a diff", () => {
  const { home, profiles } = sandbox();
  const before = snapshot(home);
  const results = syncCliConfigs({ home, apply: false, compact: true, claudeProfiles: profiles });
  assert.deepEqual(snapshot(home), before);
  const by = Object.fromEntries(results.map((r) => [r.target, r]));
  assert.equal(by["claude-code-compaction"].status, "would_update");
  assert.ok(by["claude-code-compaction"].diff.some((l) => l.includes('"CLAUDE_AUTOCOMPACT_PCT_OVERRIDE": "70"')));
  assert.equal(by["claude-code:second-compaction"].status, "would_update");
  assert.equal(by["codex-compaction"].status, "would_update");
  assert.ok(by["codex-compaction"].diff.includes("+ model_auto_compact_token_limit = 350000"));
  assert.match(by["codex-compaction"].note, /70% of 500000 tokens/);
  assert.equal(by["antigravity-compaction"].status, "no_setting");
  assert.ok(!results.some((r) => r.target === "undo-manifest"));
});

test("without --compact nothing about compaction is touched", () => {
  const { home, profiles } = sandbox();
  const results = syncCliConfigs({ home, apply: true, claudeProfiles: profiles });
  assert.ok(!results.some((r) => /compaction/.test(r.target)));
  assert.doesNotMatch(fs.readFileSync(path.join(home, ".codex", "config.toml"), "utf8"), /auto_compact/);
  assert.doesNotMatch(fs.readFileSync(path.join(profiles[0], "settings.json"), "utf8"), /AUTOCOMPACT/);
});

test("--compact --apply sets both Claude profiles and Codex, backs up, records a manifest, and is idempotent", () => {
  const { home, profiles, main, second } = sandbox();
  const results = syncCliConfigs({ home, apply: true, compact: true, claudeProfiles: profiles });
  const mainSettings = JSON.parse(fs.readFileSync(path.join(main, "settings.json"), "utf8"));
  assert.deepEqual(mainSettings, { model: "opus", env: { FOO: "1", CLAUDE_AUTOCOMPACT_PCT_OVERRIDE: "70" } });
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(second, "settings.json"), "utf8")), { env: { CLAUDE_AUTOCOMPACT_PCT_OVERRIDE: "70" } });
  const toml = fs.readFileSync(path.join(home, ".codex", "config.toml"), "utf8");
  assert.match(toml, /^model_auto_compact_token_limit = 350000$/m);
  assert.ok(toml.indexOf("model_auto_compact_token_limit") < toml.indexOf("[features]"));

  const mainResult = results.find((r) => r.target === "claude-code-compaction");
  assert.ok(mainResult.backup && fs.existsSync(mainResult.backup));
  assert.equal(results.find((r) => r.target === "claude-code:second-compaction").backup, null); // there was no file to back up
  const manifestResult = results.find((r) => r.target === "undo-manifest");
  const manifest = JSON.parse(fs.readFileSync(manifestResult.file, "utf8"));
  const files = manifest.files.map((f) => f.file);
  assert.ok(files.includes(path.join(main, "settings.json")));
  assert.ok(files.includes(path.join(second, "settings.json")));
  assert.ok(files.includes(path.join(home, ".codex", "config.toml")));

  const again = syncCliConfigs({ home, apply: true, compact: true, claudeProfiles: profiles });
  assert.ok(again.filter((r) => /compaction/.test(r.target) && r.target !== "antigravity-compaction").every((r) => r.status === "unchanged"));
  assert.ok(!again.some((r) => r.target === "undo-manifest"));
  assert.equal(fs.readdirSync(backupManifestDir(home)).length, 1);
});

test("Codex: an explicit window wins, and with no window known the file is left alone and the flag is asked for", () => {
  const { home, profiles } = sandbox();
  const r1 = syncCliConfigs({ home, apply: true, compact: true, claudeProfiles: profiles, codexContextWindowTokens: "272000" });
  assert.match(r1.find((r) => r.target === "codex-compaction").note, /190400/);
  assert.match(fs.readFileSync(path.join(home, ".codex", "config.toml"), "utf8"), /^model_auto_compact_token_limit = 190400$/m);

  const other = sandbox();
  fs.writeFileSync(path.join(other.home, ".codex", "config.toml"), 'model = "unknown-model"\n');
  const r2 = syncCliConfigs({ home: other.home, apply: true, compact: true, claudeProfiles: other.profiles });
  const codex = r2.find((r) => r.target === "codex-compaction");
  assert.equal(codex.status, "needs_context_window");
  assert.match(codex.note, /--codex-context-window/);
  assert.doesNotMatch(fs.readFileSync(path.join(other.home, ".codex", "config.toml"), "utf8"), /auto_compact/);
});

test("an unreadable Claude settings.json is reported and left alone; the rest is still done", () => {
  const { home, profiles, second } = sandbox();
  fs.writeFileSync(path.join(second, "settings.json"), "{ not json");
  const results = syncCliConfigs({ home, apply: true, compact: true, claudeProfiles: profiles });
  assert.equal(results.find((r) => r.target === "claude-code:second-compaction").status, "skipped_invalid_json");
  assert.equal(fs.readFileSync(path.join(second, "settings.json"), "utf8"), "{ not json");
  assert.equal(results.find((r) => r.target === "claude-code-compaction").status, "updated");
});

test("--undo puts every file of the newest run back byte for byte and deletes the files it created", () => {
  const { home, profiles } = sandbox();
  const before = snapshot(home);
  syncCliConfigs({ home, apply: true, compact: true, claudeProfiles: profiles });

  const dry = undoLastRun({ home, apply: false });
  assert.ok(dry.some((r) => r.status === "would_restore"));
  assert.ok(dry.some((r) => r.status === "would_delete"));
  assert.equal(fs.readdirSync(backupManifestDir(home)).filter((n) => n.endsWith(".json")).length, 1);

  const undone = undoLastRun({ home, apply: true });
  assert.ok(undone.every((r) => r.status !== "backup_missing"));
  const after = snapshot(home);
  for (const [rel, text] of Object.entries(before)) assert.equal(after[rel], text, rel);
  // Created by the run, so gone again: the second profile's settings.json and ~/.agent-hub/config.json.
  assert.ok(!fs.existsSync(path.join(profiles[1], "settings.json")));
  assert.ok(!fs.existsSync(path.join(home, ".agent-hub", "config.json")));
  // The manifest is used up, so a second undo has nothing left.
  assert.deepEqual(undoLastRun({ home, apply: true }).map((r) => r.status), ["nothing_to_undo"]);
});

test("a run that fails part way still records what it wrote, and --undo restores that run, not the one before", () => {
  const { home, profiles, main } = sandbox();
  syncCliConfigs({ home, apply: true, compact: true, claudeProfiles: profiles });
  const settings = path.join(main, "settings.json");
  const changedByHand = '{\n  "env": { "CLAUDE_AUTOCOMPACT_PCT_OVERRIDE": "50" }\n}\n';
  fs.writeFileSync(settings, changedByHand);
  // Cursor comes after the compaction section. A directory where its temp file goes passes the dry run and makes the
  // write throw, as a renameSync EPERM does on Windows while Cursor holds the file.
  const cursor = path.join(home, ".cursor", "mcp.json");
  fs.mkdirSync(path.dirname(cursor), { recursive: true });
  fs.writeFileSync(cursor, "{}\n");
  fs.mkdirSync(`${cursor}.${process.pid}.tmp`);

  assert.throws(() => syncCliConfigs({ home, apply: true, compact: true, claudeProfiles: profiles }));
  assert.match(fs.readFileSync(settings, "utf8"), /"70"/);
  const names = fs.readdirSync(backupManifestDir(home)).filter((n) => n.endsWith(".json")).sort();
  assert.equal(names.length, 2);
  const partial = JSON.parse(fs.readFileSync(path.join(backupManifestDir(home), names[1]), "utf8"));
  assert.equal(partial.status, "partial");
  // The file whose write failed is journaled too (before its write), so undo can clean up after it.
  assert.deepEqual(partial.files.map((f) => f.file), [settings, cursor]);

  fs.rmdirSync(`${cursor}.${process.pid}.tmp`); // Cursor lets go of its file
  undoLastRun({ home, apply: true });
  assert.equal(fs.readFileSync(settings, "utf8"), changedByHand);
  assert.equal(fs.readFileSync(cursor, "utf8"), "{}\n");
});

test("the command line: --compact is a dry run without --apply, and --undo --apply restores", () => {
  const { home } = sandbox();
  const before = snapshot(home);
  const run = (...args) => {
    const r = spawnSync(process.execPath, [script, "--home", home, ...args], { encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr);
    return JSON.parse(r.stdout);
  };
  const dry = run("--compact");
  assert.equal(dry.mode, "dry-run");
  assert.deepEqual(snapshot(home), before);
  // Profiles are discovered in the sandbox home: ~/.claude and ~/.claude-second.
  assert.ok(dry.results.some((r) => r.target === "claude-code:second-compaction" && r.status === "would_update"));

  const applied = run("--compact", "--apply");
  assert.equal(applied.mode, "apply");
  assert.match(fs.readFileSync(path.join(home, ".codex", "config.toml"), "utf8"), /model_auto_compact_token_limit = 350000/);

  assert.equal(run("--undo").mode, "undo-dry-run");
  assert.equal(run("--undo", "--apply").mode, "undo");
  const after = snapshot(home);
  for (const [rel, text] of Object.entries(before)) assert.equal(after[rel], text, rel);
});

// Audit round 9 P-a: Cursor's ~/.cursor/mcp.json was read with readJson, so a 0-byte file (as Cursor leaves one) or a
// whitespace-only one stopped the whole install with "not valid JSON, nothing was changed".
test("an empty or whitespace-only Cursor mcp.json is an empty config, and --undo puts it back byte for byte", () => {
  for (const original of ["", "  \r\n\t\n"]) {
    const { home, profiles } = sandbox();
    const cursor = path.join(home, ".cursor", "mcp.json");
    fs.mkdirSync(path.dirname(cursor), { recursive: true });
    fs.writeFileSync(cursor, original);
    const label = JSON.stringify(original);

    const dry = syncCliConfigs({ home, claudeProfiles: profiles });
    assert.equal(dry.find((r) => r.target === "cursor").status, "would_update", label);
    assert.equal(fs.readFileSync(cursor, "utf8"), original, `${label}: a dry run writes nothing`);

    syncCliConfigs({ home, apply: true, claudeProfiles: profiles });
    assert.equal(JSON.parse(fs.readFileSync(cursor, "utf8")).mcpServers["agent-hub"].env.AGENT_HUB_CLIENT_CLI, "cursor", label);

    undoLastRun({ home, apply: true });
    assert.deepEqual(fs.readFileSync(cursor), Buffer.from(original, "utf8"), `${label}: restored byte for byte`);
  }
});

// Audit round 9 P-a: `--help` is not a flag, and it ran a dry run against the real home. Unknown arguments, and a value
// flag with nothing after it (which fell back to the real home for --home), now print the usage and exit non-zero
// before anything runs. The command-line case passes a sandbox --home, so even the old script never read the real home.
test("an unknown argument or a value flag without its value prints the usage and runs nothing", async () => {
  const { home } = sandbox();
  const before = snapshot(home);
  for (const args of [["--help"], ["-h"], ["--compact", "--aply"], ["stray"]]) {
    const r = spawnSync(process.execPath, [script, ...args, "--home", home], { encoding: "utf8" });
    assert.notEqual(r.status, 0, `${args.join(" ")}: exits non-zero`);
    assert.equal(r.stdout, "", `${args.join(" ")}: no dry run report`);
    assert.match(r.stderr, /unknown argument: .*\n.*usage: node scripts\/sync-cli-configs\.mjs/s);
  }
  assert.deepEqual(snapshot(home), before);
  const { badArgument } = await import("../scripts/sync-cli-configs.mjs");
  assert.equal(badArgument(["--compact", "--home"]), "--home needs a value");
  assert.equal(badArgument(["--home", "--apply"]), "--home needs a value");
  assert.equal(badArgument(["--claude-profile", "a", "--claude-profile", "b", "--apply", "--home", "x"]), null);
  assert.equal(badArgument(["--undo", "--apply", "--home", "x"]), null);
  // Audit round 10 F4: an empty --home made every target relative to the current folder.
  assert.equal(badArgument(["--home", ""]), "--home needs a value");
  assert.equal(badArgument(["--undo", "--home", "  "]), "--home needs a value");
  assert.equal(badArgument(["--token-file", ""]), "--token-file needs a value");
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "audit10-emptyhome-"));
  try {
    for (const args of [["--home", ""], ["--home", "", "--apply"], ["--undo", "--home", ""]]) {
      const r = spawnSync(process.execPath, [script, ...args], { encoding: "utf8", cwd: scratch });
      assert.equal(r.status, 2, `${JSON.stringify(args)}: exit 2`);
      assert.equal(r.stdout, "");
      assert.match(r.stderr, /--home needs a value\n.*usage: node scripts\/sync-cli-configs\.mjs/s);
    }
    assert.deepEqual(fs.readdirSync(scratch), [], "nothing written to the current folder");
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
});

// Audit round 8, I1: with CODEX_HOME set (and no --home), the Codex MCP entry goes where the hooks and the compaction
// limit go, not to ~/.codex.
test("CODEX_HOME moves the Codex MCP entry with the hooks and the compaction limit", () => {
  const { home } = sandbox();
  const alt = path.join(home, "codexalt");
  fs.renameSync(path.join(home, ".codex"), alt);
  const env = { ...process.env, USERPROFILE: home, HOME: home, CODEX_HOME: alt };
  const r = spawnSync(process.execPath, [script, "--hooks", "--compact"], { encoding: "utf8", env });
  assert.equal(r.status, 0, r.stderr);
  const by = Object.fromEntries(JSON.parse(r.stdout).results.map((x) => [x.target, x]));
  for (const t of ["codex", "codex-notify", "codex-hooks", "codex-compaction"]) {
    assert.equal(by[t].status, "would_update", t);
    assert.ok(path.resolve(by[t].file).startsWith(path.resolve(alt)), `${t}: ${by[t].file}`);
  }
});

// Audit round 8, I2: a write that fails leaves no <file>.<pid>.tmp, and --undo removes one a killed run left behind.
test("a failed write removes its temp file, and --undo removes a temp file a run left behind", async () => {
  const { atomicWrite } = await import("../scripts/sync-cli-configs.mjs");
  const { home, profiles } = sandbox();
  const target = path.join(home, "occupied");
  fs.mkdirSync(path.join(target, "inner"), { recursive: true }); // renaming a file onto a non-empty directory fails
  assert.throws(() => atomicWrite(target, "x"));
  assert.deepEqual(fs.readdirSync(home).filter((n) => n.endsWith(".tmp")), []);

  syncCliConfigs({ home, apply: true, compact: true, claudeProfiles: profiles });
  const leftover = path.join(home, ".codex", "config.toml.424242.tmp");
  fs.writeFileSync(leftover, "half written");
  undoLastRun({ home, apply: true });
  assert.ok(!fs.existsSync(leftover));
});

// Audit round 8, I3: a CRLF file keeps its CRLF line endings, so the dry run diff is the whole change.
test("a CRLF file is written back with CRLF line endings", () => {
  const { home, profiles, main } = sandbox();
  const claudeJson = path.join(home, ".claude.json");
  fs.writeFileSync(claudeJson, '{\r\n  "mcpServers": {\r\n    "other": { "command": "x" }\r\n  }\r\n}\r\n');
  fs.writeFileSync(path.join(main, "settings.json"), '{\r\n  "model": "opus"\r\n}\r\n');
  syncCliConfigs({ home, apply: true, compact: true, claudeHooks: true, claudeProfiles: profiles });
  for (const f of [claudeJson, path.join(main, "settings.json")]) {
    const text = fs.readFileSync(f, "utf8");
    assert.match(text, /agent-hub|AUTOCOMPACT/);
    assert.doesNotMatch(text, /[^\r]\n/, f);
  }
});

// Audit round 8, I4: a byte-order mark in the Codex or agy hooks file does not stop the run, and is kept.
test("a byte-order mark in a Codex or agy hooks file is read past and kept on write", () => {
  const { home, profiles } = sandbox();
  const user = { hooks: { Stop: [{ hooks: [{ type: "command", command: "echo mine" }] }] } };
  const codexHooks = path.join(home, ".codex", "hooks.json");
  const agyHooks = path.join(home, ".gemini", "config", "hooks.json");
  fs.mkdirSync(path.dirname(agyHooks), { recursive: true });
  for (const f of [codexHooks, agyHooks]) fs.writeFileSync(f, "﻿" + JSON.stringify(user, null, 2) + "\n");
  const results = syncCliConfigs({ home, apply: true, hooks: true, claudeProfiles: profiles });
  assert.equal(results.find((r) => r.target === "codex-hooks").status, "updated");
  assert.equal(results.find((r) => r.target === "antigravity-hooks").status, "updated");
  for (const f of [codexHooks, agyHooks]) {
    const text = fs.readFileSync(f, "utf8");
    assert.ok(text.startsWith("﻿") && !text.startsWith("﻿﻿"), f);
    const parsed = JSON.parse(text.slice(1));
    assert.ok(parsed.hooks.Stop.some((g) => g.hooks.some((h) => h.command === "echo mine")), f);
  }
});

test("the config file's archiveDir defaults to a folder under the sandbox home, never a fixed drive", () => {
  const { home } = sandbox();
  syncCliConfigs({ home, apply: true });
  const cfg = JSON.parse(fs.readFileSync(path.join(home, ".agent-hub", "config.json"), "utf8"));
  assert.equal(cfg.archiveDir, path.join(home, ".agent-hub", "archive"));
});
