#!/usr/bin/env node
// Manage the bearer tokens of remote callers (the cloud lanes that reach the hub MCP).
//
//   node scripts/remote-caller.mjs add <id> --tools a,b --projects x,y [--expires 90d] [--rate 60] [--label "..."]
//   node scripts/remote-caller.mjs list
//   node scripts/remote-caller.mjs revoke <id>
//
// `add` prints the token once, on stdout, and stores only its SHA-256 in ~/.openprojects/config.json
// (or OPENPROJECTS_CONFIG). Put the token in the cloud environment's secrets as OPENPROJECTS_REMOTE_TOKEN;
// it cannot be shown again. Needs a build first: it uses dist/remote/callers.js.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const dist = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "dist", "remote", "callers.js");
if (!fs.existsSync(dist)) {
  console.error("run `npm run build` first: this script uses dist/remote/callers.js");
  process.exit(2);
}
const {
  DEFAULT_RATE_LIMIT_PER_MIN,
  REMOTE_TOOLS,
  defaultConfigPath,
  generateToken,
  hashToken,
  loadRemoteConfig,
  parseExpiry,
  updateConfigFile,
  validateCaller,
} = await import(new URL(`file:///${dist.replace(/\\/g, "/")}`).href);

const [command, ...rest] = process.argv.slice(2);
const flags = {};
const positional = [];
for (let i = 0; i < rest.length; i++) {
  if (rest[i].startsWith("--")) flags[rest[i].slice(2)] = rest[++i];
  else positional.push(rest[i]);
}
const configPath = defaultConfigPath();
const csv = (v) => (v ?? "").split(",").map((s) => s.trim()).filter(Boolean);

function usage(code) {
  console.error(
    `usage:\n  remote-caller.mjs add <id> --tools <list> --projects <list> [--expires 90d] [--rate ${DEFAULT_RATE_LIMIT_PER_MIN}] [--label "..."]\n  remote-caller.mjs list\n  remote-caller.mjs revoke <id>\nremote tools: ${REMOTE_TOOLS.join(", ")}`,
  );
  process.exit(code);
}

try {
  if (command === "add") {
    const [id] = positional;
    if (!id || !flags.tools || !flags.projects) usage(2);
    const existing = loadRemoteConfig(configPath, {}).callers;
    if (existing.some((c) => c.id === id)) throw new Error(`a remote caller "${id}" already exists; revoke it first`);
    const token = generateToken();
    const caller = validateCaller({
      id,
      label: flags.label ?? id,
      token_sha256: hashToken(token),
      tools: csv(flags.tools),
      projects: csv(flags.projects),
      rate_limit_per_min: flags.rate ? Number(flags.rate) : DEFAULT_RATE_LIMIT_PER_MIN,
      // Every token expires: a forgotten one is the one that leaks.
      expires_at: parseExpiry(flags.expires ?? "90d"),
    });
    updateConfigFile(configPath, (raw) => {
      raw.remote_callers = [...(Array.isArray(raw.remote_callers) ? raw.remote_callers : []), caller];
    });
    console.error(`added "${id}" to ${configPath} (expires ${caller.expires_at}); the token below is shown once:`);
    console.log(token);
  } else if (command === "list") {
    const cfg = loadRemoteConfig(configPath, {});
    console.error(`${configPath}: remote access is ${cfg.enabled ? "ON" : "off"} in this file`);
    for (const c of cfg.callers) {
      const expired = c.expires_at && Date.parse(c.expires_at) <= Date.now();
      console.log(`${c.id}\t${c.label}\ttools=${c.tools.join(",")}\tprojects=${c.projects.join(",")}\trate=${c.rate_limit_per_min}/min\texpires=${c.expires_at ?? "never"}${expired ? " (EXPIRED)" : ""}`);
    }
    if (!cfg.callers.length) console.error("no remote callers");
  } else if (command === "revoke") {
    const [id] = positional;
    if (!id) usage(2);
    let found = false;
    updateConfigFile(configPath, (raw) => {
      const before = Array.isArray(raw.remote_callers) ? raw.remote_callers : [];
      raw.remote_callers = before.filter((c) => c.id !== id);
      found = raw.remote_callers.length !== before.length;
    });
    if (!found) throw new Error(`no remote caller "${id}"`);
    console.error(`revoked "${id}"; the daemon stops accepting its token on the next request`);
  } else {
    usage(command ? 2 : 0);
  }
} catch (e) {
  console.error(`error: ${e instanceof Error ? e.message : e}`);
  process.exit(1);
}
