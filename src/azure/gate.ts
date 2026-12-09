import { spawn } from "node:child_process";
import { tokenize } from "../policy/shell-parse.js";
import { cmdInvocation, cmdLine } from "../win-cmd.js";
import { azArgs, bangCommand, classifyAzure, DEFAULT_AZURE_SETTINGS, type AzureCall, type AzureIdentity, type AzureSettings, type SubscriptionRef } from "./classify.js";
import { auditAzure, takeGrant, writeContext } from "./store.js";

/**
 * The Azure gate (design rule 9): one MCP tool, `az`, that runs the Azure CLI with the configured identity (the user's own login by
 * default) and enforces the classifier itself, whatever the calling CLI's permission settings are:
 *
 * - a read runs;
 * - a write runs only under a standing approval or with a one-time grant a person's approval left (src/azure/store.ts);
 *   otherwise it is not run and the reply says how it gets approved;
 * - prod and login changes never run; for prod the reply carries the `! az ...` line the user can run themselves.
 *
 * The policy rule `azure` (src/policy/evaluate.ts) classifies the same calls before they reach the gate, so a hub-started
 * agent's write is parked for agent_permission, and a hand-started Claude or agy session asks through its hook.
 */

export interface AzResult {
  code: number | null;
  stdout: string;
  stderr: string;
  timedOut?: boolean;
}

export type AzRunner = (args: string[], identity: AzureIdentity) => Promise<AzResult>;

export interface GateDeps {
  settings: () => AzureSettings;
  run?: AzRunner;
  takeGrant?: (args: string[]) => { approved_by: string } | null;
  saveContext?: (sub: SubscriptionRef) => void;
  audit?: (entry: Record<string, unknown>) => void;
  now?: () => number;
}

export interface GateReply {
  isError: boolean;
  text: string;
  cls: AzureCall["cls"] | "invalid";
  ran: boolean;
}

const MAX_OUTPUT = 100_000;

/** Run `az` without a shell (through cmd.exe's exact quoting on Windows, where `az` is a `.cmd`). */
export const runAz: AzRunner = (args, identity) =>
  new Promise((resolve) => {
    const env: NodeJS.ProcessEnv = { ...process.env, AZURE_CORE_NO_COLOR: "1", AZURE_CORE_ONLY_SHOW_ERRORS: "1" };
    if (identity.kind === "config_dir") env.AZURE_CONFIG_DIR = identity.azure_config_dir;
    const bin = process.env.AGENT_HUB_AZ_BIN ?? "az";
    const inv = process.platform === "win32" ? cmdInvocation(cmdLine(bin, args)) : { command: bin, args, options: {} };
    const child = spawn(inv.command, inv.args, { env, windowsHide: true, stdio: ["ignore", "pipe", "pipe"], ...inv.options });
    let stdout = "";
    let stderr = "";
    const timeoutMs = Number(process.env.AGENT_HUB_AZURE_TIMEOUT_MS ?? 120_000);
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill();
    }, timeoutMs);
    child.stdout.on("data", (d) => {
      if (stdout.length < MAX_OUTPUT) stdout += d;
    });
    child.stderr.on("data", (d) => {
      if (stderr.length < MAX_OUTPUT) stderr += d;
    });
    child.on("error", (e) => {
      clearTimeout(timer);
      resolve({ code: null, stdout, stderr: `could not run az: ${e.message}` });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr, ...(timedOut ? { timedOut } : {}) });
    });
  });

function output(r: AzResult): string {
  const cut = (s: string) => (s.length >= MAX_OUTPUT ? `${s.slice(0, MAX_OUTPUT)}\n[output cut at ${MAX_OUTPUT} characters]` : s);
  const parts = [cut(r.stdout.trim())];
  if (r.stderr.trim()) parts.push(`[stderr]\n${cut(r.stderr.trim())}`);
  if (r.timedOut) parts.push("[az did not finish in time and was stopped]");
  return parts.filter(Boolean).join("\n") || `(az exited ${r.code} with no output)`;
}

export class AzureGate {
  private readonly run: AzRunner;
  private defaultSub: SubscriptionRef | null | undefined;

  constructor(private readonly deps: GateDeps) {
    this.run = deps.run ?? runAz;
  }

  /** The default subscription of the gate's identity, read once with `az account show` (a read). */
  private async defaultSubscription(identity: AzureIdentity): Promise<SubscriptionRef | null> {
    if (this.defaultSub !== undefined) return this.defaultSub;
    const r = await this.run(["account", "show", "--output", "json"], identity);
    try {
      const a = JSON.parse(r.stdout) as { id?: unknown; name?: unknown };
      this.defaultSub = { ...(typeof a.id === "string" ? { id: a.id } : {}), ...(typeof a.name === "string" ? { name: a.name } : {}) };
      (this.deps.saveContext ?? ((s) => writeContext(s)))(this.defaultSub);
    } catch {
      this.defaultSub = null;
    }
    return this.defaultSub;
  }

  async call(input: unknown): Promise<GateReply> {
    const args = azArgs(input, tokenize);
    if (!args) return { isError: true, text: "pass the az command as args (a list of words, without the leading az) or as command (one line)", cls: "invalid", ran: false };
    const settings = { ...DEFAULT_AZURE_SETTINGS, ...this.deps.settings() };
    const now = this.deps.now?.() ?? Date.now();
    let call = classifyAzure(args, settings, { now });
    // Which subscription a write runs on decides whether it is prod and whether a standing approval may cover it.
    if (call.cls === "write" && !call.subscription) {
      call = classifyAzure(args, settings, { now, defaultSubscription: await this.defaultSubscription(settings.identity) });
    }
    const audit = (outcome: string, extra: Record<string, unknown> = {}) =>
      (this.deps.audit ?? auditAzure)({ command: call.command, cls: call.cls, subscription: call.subscription, outcome, identity: settings.identity.kind, ...extra });

    if (call.cls === "refuse") {
      audit("refused");
      return { isError: true, text: `Refused: ${call.reason}.`, cls: call.cls, ran: false };
    }
    if (call.cls === "prod") {
      audit("refused");
      return { isError: true, text: `Refused: ${call.reason}. If it should happen, the user can run it themselves in their own session:\n${bangCommand(args)}`, cls: call.cls, ran: false };
    }
    let approvedBy: string | null = null;
    if (call.cls === "write") {
      approvedBy = call.approval ? `standing approval ${call.approval}` : ((this.deps.takeGrant ?? ((a) => takeGrant(a)))(args)?.approved_by ?? null);
      if (!approvedBy) {
        audit("parked");
        return {
          isError: true,
          text:
            `Not run, waiting for approval: ${call.reason}. ` +
            "In an agent the hub started, the hub parks this call for a person (agent_permission); once approved, call the gate again with the same command and it runs once. " +
            `Otherwise ask the user to approve it, or to run it themselves:\n${bangCommand(args)}`,
          cls: call.cls,
          ran: false,
        };
      }
    }
    const r = await this.run(args, settings.identity);
    audit(r.code === 0 ? "ran" : "failed", { exit: r.code, ...(approvedBy ? { approved_by: approvedBy } : {}) });
    const head = approvedBy ? `[approved: ${approvedBy}]\n` : "";
    return { isError: r.code !== 0, text: head + output(r), cls: call.cls, ran: true };
  }
}
