import type { CliRunner } from "./exec.js";

/**
 * The shapes of comms-contract.md 1.3 and 1.8, for the cloud operations. A provider either
 * implements an operation (with the mechanism and whether it has been seen working) or declares
 * it unsupported and names the operation to use instead. The provider descriptors (WP1) wrap these.
 */
export type CloudOp<S, R> =
  | { supported: true; mechanism: string; verified: "confirmed" | "unverified"; run: (s: S) => Promise<R>; timeoutMs?: number }
  | { supported: false; fallback: "start_local" | "start_cloud" | "none"; reason: string };

export type CallbackKind = "mcp_over_tunnel" | "provider_push" | "webhook_relay" | "status_poll_bounded";

export interface StartCloudSpec {
  /** The finished prompt, envelope included (`buildLanePrompt`). Must begin with `[agent-hub]`. */
  prompt: string;
  account: string;
  /** A checkout of the repository the lane works in. */
  cwd: string;
  branch?: string;
  /** Provider's environment id: Codex Cloud `ENV_ID`, Claude self-hosted `ccpool_...`. */
  environmentId?: string;
}

export interface CloudStarted {
  ok: boolean;
  cloudSessionId: string | null;
  url: string | null;
  /** What the CLI printed, trimmed, so a surprise in its output format is visible rather than swallowed. */
  detail: string;
  /** The launch could not be attempted (CLI missing, not signed in): nothing was created on the provider. */
  unavailable?: boolean;
}

export interface CloudDeliverSpec {
  account: string;
  cloudSessionId: string;
  /** The envelope the lane should see. */
  message: string;
  /** The lane and the hub message id, for a provider that must find the conversation or the message again (agy). */
  session?: import("../session-db.js").SessionRecord;
  msgId?: string;
  signal?: AbortSignal;
}

/** A push's result, read by the ladder's cloud rung as a ChannelOutcome. */
export interface CloudDelivered {
  ok: boolean;
  detail: string;
  /** Refused for a reason no retry changes (a refused binary, a message too long for the only form the CLI takes): failed now, one notice. */
  permanent?: boolean;
  /** The CLI could not be started for a cause that may pass: retried inside the ladder's bound, then failed with one notice. */
  notStarted?: boolean;
  /** It may have arrived (the send was accepted but not yet seen, or its answer was lost): never sent again. */
  ambiguous?: boolean;
}

export interface CloudProvider {
  key: string;
  /** Accounts this provider can start sessions under, as the contract's account ids. */
  accounts: () => string[];
  start_cloud: CloudOp<StartCloudSpec, CloudStarted>;
  /** Push a message into a running cloud session (the ladder's `cloud_push`). */
  cloud_deliver: CloudOp<CloudDeliverSpec, CloudDelivered>;
  callback: CallbackKind;
  /**
   * Set when the hub has no way to read the lane's replies without a tunnel (AGENT_HUB_PUBLIC_URL): the words the summon
   * result, the lane's `channel_endpoint.reply_path_note` and `doctor` show.
   */
  noReplyPathWithoutTunnel?: string;
  /** What a human must set up, shown by `doctor`. */
  needs: string[];
  /**
   * The local profile an account's summon runs in (Claude: its CLAUDE_CONFIG_DIR). Recorded on the lane as
   * `channel_endpoint.config_dir`, so a follow-up runs in the same profile.
   */
  configDirFor?: (account: string) => string | undefined;
}

export interface CloudDeps {
  run: CliRunner;
}
