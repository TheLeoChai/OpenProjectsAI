import fs from "node:fs";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { defaultConfigPath } from "../remote/callers.js";
import type { SubscriptionRef } from "./classify.js";

/**
 * The small amount of state the Azure gate shares with the hub, in files next to the hub config:
 *
 * - `azure-grants/<sha256>.json`: a one-time approval for one exact `az` call. The hub writes it when a person approves
 *   the parked call (agent_permission, src/agent-run.ts); the gate takes it (rename, then delete) and runs the call once.
 *   This is the seam the approvals store of design rule 8 replaces: anything that records "a person approved this call" can
 *   write the same file.
 * - `azure-context.json`: the default subscription the gate last read with `az account show`, so the policy can tell
 *   whether a call that names no subscription runs on a dev one.
 *
 * Like every file under the hub's folder, these guard against a careless or prompt-injected agent, not against a process
 * running with the person's rights (docs/reference.md, "Setup steps"). Prod is refused by the classifier, which no file
 * here can change.
 */

export const GRANT_TTL_MS = 15 * 60_000;
export const CONTEXT_TTL_MS = 60 * 60_000;

export function azureStateDir(env: NodeJS.ProcessEnv = process.env): string {
  return env.AGENT_HUB_AZURE_DIR ?? path.dirname(defaultConfigPath(env));
}

export function callKey(args: readonly string[]): string {
  return createHash("sha256").update(JSON.stringify(args.map(String)), "utf8").digest("hex");
}

const grantDir = (dir: string) => path.join(dir, "azure-grants");

/** Record that a person approved this exact call once. */
export function writeGrant(args: readonly string[], approvedBy: string, dir = azureStateDir(), now = Date.now()): string {
  fs.mkdirSync(grantDir(dir), { recursive: true });
  const file = path.join(grantDir(dir), `${callKey(args)}.json`);
  const tmp = `${file}.${randomUUID()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify({ approved_by: approvedBy, approved_at: new Date(now).toISOString(), expires_at: new Date(now + GRANT_TTL_MS).toISOString() }));
  fs.renameSync(tmp, file);
  return file;
}

/** Take the one-time approval for this call, if there is a live one. Only one taker wins the rename. */
export function takeGrant(args: readonly string[], dir = azureStateDir(), now = Date.now()): { approved_by: string } | null {
  const file = path.join(grantDir(dir), `${callKey(args)}.json`);
  const taken = `${file}.taken-${randomUUID()}`;
  try {
    fs.renameSync(file, taken);
  } catch {
    return null;
  }
  try {
    const g = JSON.parse(fs.readFileSync(taken, "utf8")) as { approved_by?: string; expires_at?: string };
    if (!(Date.parse(g.expires_at ?? "") > now)) return null;
    return { approved_by: g.approved_by ?? "unknown" };
  } catch {
    return null;
  } finally {
    fs.rmSync(taken, { force: true });
  }
}

export function writeContext(sub: SubscriptionRef, dir = azureStateDir(), now = Date.now()): void {
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, "azure-context.json");
  const tmp = `${file}.${randomUUID()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify({ default_subscription: { id: sub.id, name: sub.name }, read_at: new Date(now).toISOString() }));
  fs.renameSync(tmp, file);
}

/** The default subscription the gate read within the last hour, or null. */
export function readContext(dir = azureStateDir(), now = Date.now()): SubscriptionRef | null {
  try {
    const c = JSON.parse(fs.readFileSync(path.join(dir, "azure-context.json"), "utf8")) as { default_subscription?: SubscriptionRef; read_at?: string };
    if (!(now - Date.parse(c.read_at ?? "") < CONTEXT_TTL_MS)) return null;
    return c.default_subscription ?? null;
  } catch {
    return null;
  }
}

/** One line per gate decision. Command words and the class only: option values can hold a password. */
export function auditAzure(entry: Record<string, unknown>, dir = azureStateDir()): void {
  try {
    fs.mkdirSync(dir, { recursive: true });
    fs.appendFileSync(path.join(dir, "azure-audit.jsonl"), JSON.stringify({ ts: new Date().toISOString(), ...entry }) + "\n");
  } catch {
    // The audit never stops a call.
  }
}
