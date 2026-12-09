import fs from "node:fs";
import { DEFAULT_POLICY, validatePolicy, writeDefaultPolicy } from "../policy/evaluate.js";
import { DEFAULT_AZURE_SETTINGS, validateAzureSettings, type AzureSettings } from "./classify.js";

export interface AzureSetupOptions {
  devSubscriptions?: string[];
  prodSubscriptions?: string[];
  prodNames?: string[];
  identity?: AzureSettings["identity"];
}

/**
 * `node dist/setup.js azure ...` (design rule 9): writes the setup values of the Azure gate into policy.json's `azure` section
 * (the dev and prod subscription lists, prod names, the identity) and adds the default `azure` rule to a policy file
 * written before the rule existed. Lists given are added to, never replaced; nothing else in the file changes.
 */
export function applyAzureSetup(file: string, opts: AzureSetupOptions): string[] {
  const lines: string[] = [];
  if (writeDefaultPolicy(file)) lines.push(`wrote the default policy to ${file}`);
  const raw = JSON.parse(fs.readFileSync(file, "utf8").replace(/^﻿/, "")) as Record<string, unknown> & { rules: Record<string, unknown>[] };
  validatePolicy(raw);
  if (!raw.rules.some((r) => r.classifier === "azure")) {
    const rule = DEFAULT_POLICY.rules.find((r) => r.classifier === "azure")!;
    // After the credential rules, so `az account get-access-token` keeps its own refusal; before everything else.
    const at = raw.rules.findIndex((r) => typeof r.decision === "string" && r.decision !== "refuse");
    raw.rules.splice(at < 0 ? raw.rules.length : at, 0, { ...rule });
    lines.push(`added the "${rule.id}" rule to ${file}`);
  }
  const current = validateAzureSettings(raw.azure ?? DEFAULT_AZURE_SETTINGS);
  const add = (have: string[], more: string[] | undefined) => [...new Set([...have, ...(more ?? []).map((s) => s.trim()).filter(Boolean)])];
  const next: AzureSettings = {
    ...current,
    dev_subscriptions: add(current.dev_subscriptions, opts.devSubscriptions),
    prod_subscriptions: add(current.prod_subscriptions, opts.prodSubscriptions),
    prod_names: add(current.prod_names, opts.prodNames),
    ...(opts.identity ? { identity: opts.identity } : {}),
  };
  const overlap = next.dev_subscriptions.filter((d) => next.prod_subscriptions.some((p) => p.toLowerCase() === d.toLowerCase()));
  if (overlap.length) throw new Error(`a subscription cannot be both dev and prod: ${overlap.join(", ")}`);
  raw.azure = next;
  validatePolicy(raw);
  fs.writeFileSync(file, JSON.stringify(raw, null, 2) + "\n");
  lines.push(`dev subscriptions: ${next.dev_subscriptions.join(", ") || "none (every write needs a person; no standing approval applies)"}`);
  lines.push(`prod subscriptions: ${next.prod_subscriptions.join(", ") || "none listed (prod is still told by name)"}`);
  lines.push(`identity: ${next.identity.kind === "user" ? "your own az login" : `the az login in ${next.identity.azure_config_dir}`}`);
  return lines;
}
