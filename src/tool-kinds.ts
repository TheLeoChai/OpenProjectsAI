/**
 * Per-agent tool allowlists, by ACP tool-call kind.
 *
 * The hub only sees the tool calls an adapter asks permission for, and adapters run a
 * good part of their work without asking. What each adapter asks for (claude-agent-acp
 * 0.84, codex-acp 2.0, checked against their sources):
 *
 *   - **Codex** starts in mode `agent` — workspace-write sandbox, auto review — where file
 *     edits inside cwd and sandboxed commands run unasked. Under mode `read-only` it asks
 *     before every edit, every command that needs more than the read-only sandbox, and
 *     network access. Reads and searches never ask.
 *   - **Claude** follows the user's `permissions.defaultMode`. Under `default` it asks
 *     before Edit/Write, Bash and WebFetch; Read/Grep/Glob never ask, and allow rules in
 *     the user's own Claude settings pre-approve whatever they match.
 *
 * So the hub switches the session into whichever of those "asks before changes" modes the
 * adapter offers, filters by kind in the permission handler, and reports anything it
 * still cannot guarantee as partial enforcement rather than claiming it.
 */

export const TOOL_KINDS = [
  "read",
  "edit",
  "delete",
  "move",
  "search",
  "execute",
  "think",
  "fetch",
  "other",
] as const;
export type ToolKind = (typeof TOOL_KINDS)[number];

export const TOOL_SHORTHANDS: Record<string, readonly ToolKind[]> = {
  "read-only": ["read", "search", "think", "fetch"],
  all: TOOL_KINDS,
};

/** Kinds adapters run without asking, so leaving them out of a list cannot be enforced. */
const UNASKED_KINDS: readonly ToolKind[] = ["read", "search", "think"];

/** Session modes under which an adapter asks before changing anything (Codex, Claude). */
export const ASKING_MODES = ["read-only", "default"];

/**
 * The session mode a `permission_mode: "ask"` agent is put in, in order of preference: the first the adapter offers.
 * Each one sends permission requests to the client instead of approving them itself. Codex's `workspace-write` asks
 * before writing outside the workspace (its default, `agent`, has an automatic reviewer answer instead); Claude's
 * `default` asks before edits and commands (the adapter otherwise starts in `auto`, or the profile's `defaultMode`).
 */
export const ASK_PERMISSION_MODES = ["workspace-write", "default"];
/** Modes that already ask, so a session in one is left as it is. */
const ALREADY_ASKING = new Set([...ASKING_MODES, ...ASK_PERMISSION_MODES, "plan"]);
export function askPermissionModeFor(offered: readonly string[], current: string | undefined): string | null {
  if (current !== undefined && ALREADY_ASKING.has(current)) return null;
  return ASK_PERMISSION_MODES.find((m) => offered.includes(m)) ?? null;
}

export interface ToolsEnforcement {
  level: "full" | "partial";
  /** Why the list cannot be guaranteed, when it cannot. */
  reasons?: string[];
}

/** Expand shorthands and reject unknown kinds, naming them. */
export function parseToolKinds(input: string | string[]): ToolKind[] {
  const out = new Set<ToolKind>();
  const unknown: string[] = [];
  for (const item of Array.isArray(input) ? input : [input]) {
    const expanded = TOOL_SHORTHANDS[item] ?? ((TOOL_KINDS as readonly string[]).includes(item) ? [item as ToolKind] : null);
    if (expanded) expanded.forEach((k) => out.add(k));
    else unknown.push(item);
  }
  if (unknown.length) {
    throw new Error(
      `unknown tool kind(s): ${unknown.join(", ")}. Use any of ${TOOL_KINDS.join(", ")}, ` +
        `or the shorthands ${Object.keys(TOOL_SHORTHANDS).join(", ")}.`,
    );
  }
  return TOOL_KINDS.filter((k) => out.has(k));
}

/** Excluded kinds that can only be filtered if the session is in an asking mode. */
export function needsAskingMode(allowed: readonly ToolKind[]): boolean {
  return TOOL_KINDS.some((k) => !allowed.includes(k) && !UNASKED_KINDS.includes(k));
}

/**
 * How far an allowlist is actually enforced. `askingMode` is whether the session was put
 * into a mode where the adapter asks before edits. Only edit/delete/move/fetch are always
 * asked for there: Codex still runs commands its read-only sandbox allows, and MCP tools
 * are not reliably routed through a permission request.
 */
export function assessEnforcement(
  allowed: readonly ToolKind[],
  provider: string,
  askingMode: boolean,
): ToolsEnforcement {
  const excluded = TOOL_KINDS.filter((k) => !allowed.includes(k));
  const reasons: string[] = [];

  const unasked = excluded.filter((k) => UNASKED_KINDS.includes(k));
  if (unasked.length) {
    reasons.push(`adapters run ${unasked.join("/")} tool calls without asking permission, so excluding them is not enforced`);
  }
  const asked = excluded.filter((k) => !UNASKED_KINDS.includes(k));
  if (asked.length && !askingMode) {
    reasons.push(
      `${provider} offers no session mode that asks before changes, so ${asked.join("/")} calls it ` +
        `runs without asking are not blocked — only those it asks permission for are denied`,
    );
  } else if (askingMode) {
    if (excluded.includes("execute")) {
      reasons.push(
        "commands the adapter treats as read-only (Codex's read-only sandbox) can still run without " +
          "asking; commands that write or reach the network are asked for and denied",
      );
    }
    if (excluded.includes("other")) {
      reasons.push("MCP and other miscellaneous tools are not always routed through a permission request");
    }
  }
  return reasons.length ? { level: "partial", reasons } : { level: "full" };
}
