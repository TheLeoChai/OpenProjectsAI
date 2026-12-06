import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { retrying } from "./fs-retry.js";

export type RefusalCode = "busy" | "session_mismatch" | "turn_mismatch" | "claim_pending" | "claim_failed";

/** A turn the hub declined to start. Nothing was sent to the provider. */
export class TurnRefused extends Error {
  constructor(
    readonly code: RefusalCode,
    detail: string,
  ) {
    // The code leads the message so an MCP client can branch on it without parsing prose.
    super(`${code}: ${detail}`);
  }
}

/** What a pinned send insists on before its turn may start. */
export interface TurnExpectation {
  sessionId?: string;
  /** Turns already taken on the session — the index the new turn will get. */
  completedTurns?: number;
}

/**
 * A provider session reserved for one turn, from before its prompt is sent until its outcome is
 * known. `unknown` means the turn ended in a way that does not say whether the provider acted on
 * the prompt (a protocol error, a dead adapter, a hub that exited mid-turn).
 */
export interface Claim {
  claim_id: string;
  session_id: string;
  agent_id: string;
  /** Unset only in the instant between taking the claim and counting the session's turns. */
  turn_index?: number;
  status: "in_flight" | "unknown";
  host: string;
  pid: number;
  /** The gate (one per live agent run) that took the claim. */
  holder: string;
  claimed_at: string;
  error?: string;
  /** What `error` most likely means (auth_required, rate_limited), guessed from its text; advisory only. */
  error_kind?: string;
}

/** Write via a synced temp file, so a reader never sees a half-written record. */
function writeDurable(file: string, data: string): string {
  const tmp = `${file}.${process.pid}.${randomUUID()}.tmp`;
  const fd = fs.openSync(tmp, "w");
  try {
    fs.writeSync(fd, data);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  return tmp;
}

function replaceDurable(file: string, data: string): void {
  const tmp = writeDurable(file, data);
  try {
    retrying(() => fs.renameSync(tmp, file));
  } catch (e) {
    fs.rmSync(tmp, { force: true });
    throw e;
  }
}

/** Whether the hub that took a claim may still be running its turn. */
function holderAlive(claim: Claim): boolean {
  if (claim.host !== os.hostname() || claim.pid === process.pid) return true;
  try {
    process.kill(claim.pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

/**
 * Per-session turn reservations and turn counts in `<stateDir>/claims/`, shared by every hub using
 * the state dir. `<key>.claim` is created with link(2), which fails if the file exists, so exactly
 * one hub holds a session at a time; `<key>.json` counts the turns sent to the session and is only
 * written by the holder. A claim whose turn ended ambiguously stays on disk, so no hub — this one
 * after a restart included — sends into that session again until someone releases it by hand.
 */
export class ClaimStore {
  constructor(readonly dir: string) {}

  private base(sessionId: string): string {
    return path.join(this.dir, createHash("sha256").update(sessionId).digest("hex").slice(0, 32));
  }

  read(sessionId: string): Claim | null {
    let raw: string;
    try {
      raw = retrying(() => fs.readFileSync(`${this.base(sessionId)}.claim`, "utf8"));
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw e;
    }
    try {
      return JSON.parse(raw) as Claim;
    } catch {
      // Still a claim: a session nobody can account for is not free.
      return {
        claim_id: "unreadable",
        session_id: sessionId,
        agent_id: "",
        status: "unknown",
        host: "",
        pid: 0,
        holder: "",
        claimed_at: "",
        error: "claim file is unreadable",
      };
    }
  }

  /** Take the session. False when it is already claimed; throws when the claim cannot be written. */
  create(claim: Claim): boolean {
    fs.mkdirSync(this.dir, { recursive: true });
    const tmp = writeDurable(`${this.base(claim.session_id)}.claim`, JSON.stringify(claim, null, 2));
    try {
      retrying(() => fs.linkSync(tmp, `${this.base(claim.session_id)}.claim`));
      return true;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "EEXIST") return false;
      throw e;
    } finally {
      fs.rmSync(tmp, { force: true });
    }
  }

  /** Only for the holder of `claim`. */
  rewrite(claim: Claim): void {
    replaceDurable(`${this.base(claim.session_id)}.claim`, JSON.stringify(claim, null, 2));
  }

  /** Drop a claim, but only the one named — never a claim taken since it was read. */
  remove(sessionId: string, claimId: string): boolean {
    const current = this.read(sessionId);
    if (!current || current.claim_id !== claimId) return false;
    retrying(() => fs.rmSync(`${this.base(sessionId)}.claim`, { force: true }));
    return true;
  }

  /** Turns sent to the session, or undefined before the hub has counted any. */
  turns(sessionId: string): number | undefined {
    try {
      const raw = JSON.parse(retrying(() => fs.readFileSync(`${this.base(sessionId)}.json`, "utf8"))) as {
        turns?: unknown;
      };
      if (typeof raw.turns !== "number") throw new Error("no turn count");
      return raw.turns;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw new Error(`turn count for session ${sessionId} is unreadable: ${(e as Error).message}`);
    }
  }

  /** Only for the holder of the session's claim. */
  setTurns(sessionId: string, turns: number): void {
    replaceDurable(
      `${this.base(sessionId)}.json`,
      JSON.stringify({ session_id: sessionId, turns, updated_at: new Date().toISOString() }, null, 2),
    );
  }

  /**
   * Release a claim by hand once its outcome has been checked. A claim whose turn may still be
   * running elsewhere is refused: releasing it would let a second prompt in beside the first.
   */
  release(sessionId: string, claimId: string, runningHere: boolean): Claim {
    const claim = this.read(sessionId);
    if (!claim) throw new Error(`no pending claim on session ${sessionId}`);
    if (claim.claim_id !== claimId) {
      throw new Error(`the pending claim on session ${sessionId} is ${claim.claim_id}, not ${claimId}`);
    }
    const elsewhere = claim.pid !== process.pid && holderAlive(claim);
    if (claim.status === "in_flight" && (runningHere || elsewhere)) {
      throw new TurnRefused(
        "busy",
        `claim ${claimId} belongs to a turn still running (hub pid ${claim.pid} on ${claim.host}); ` +
          "wait for it to end",
      );
    }
    if (!this.remove(sessionId, claimId)) throw new Error(`claim ${claimId} changed while releasing it`);
    return claim;
  }
}

/**
 * One live agent run's door into its session's claims. Every turn the run starts goes through
 * `acquire`, whichever tool asked for it, and the turn's end goes through `settle`.
 */
export class TurnGate {
  private readonly holder = randomUUID();
  private claim: Claim | null = null;

  constructor(
    readonly claims: ClaimStore,
    /** Turns recorded for the session elsewhere, for a session the claim store has not counted yet. */
    private readonly recordedTurns: (sessionId: string) => number,
  ) {}

  pending(sessionId: string): Claim | null {
    try {
      return this.claims.read(sessionId);
    } catch {
      return null;
    }
  }

  /**
   * Reserve the session for one new turn and count it as sent. Returns the turns taken on the
   * session before it, which is the new turn's index. On a TurnRefused nothing is reserved.
   */
  acquire(agentId: string, sessionId: string, localTurns: number, expectedTurns?: number): number {
    const claim: Claim = {
      claim_id: randomUUID(),
      session_id: sessionId,
      agent_id: agentId,
      status: "in_flight",
      host: os.hostname(),
      pid: process.pid,
      holder: this.holder,
      claimed_at: new Date().toISOString(),
    };
    try {
      if (!this.claims.create(claim)) throw this.refuseHeld(sessionId);
    } catch (e) {
      if (e instanceof TurnRefused) throw e;
      throw new TurnRefused("claim_failed", `could not record a claim on session ${sessionId}: ${(e as Error).message}`);
    }

    let taken: number;
    try {
      taken = Math.max(this.claims.turns(sessionId) ?? this.recordedTurns(sessionId), localTurns);
      if (expectedTurns !== undefined && expectedTurns !== taken) {
        throw new TurnRefused(
          "turn_mismatch",
          `session ${sessionId} has ${taken} turn(s) taken, not the expected ${expectedTurns}`,
        );
      }
      claim.turn_index = taken;
      this.claims.rewrite(claim);
      this.claims.setTurns(sessionId, taken + 1);
    } catch (e) {
      try {
        this.claims.remove(sessionId, claim.claim_id);
      } catch {
        // Left on disk it reads as pending, which still sends nothing.
      }
      if (e instanceof TurnRefused) throw e;
      throw new TurnRefused("claim_failed", `could not record the turn on session ${sessionId}: ${(e as Error).message}`);
    }
    this.claim = claim;
    return taken;
  }

  private refuseHeld(sessionId: string): TurnRefused {
    const held = this.claims.read(sessionId);
    if (held && held.status === "in_flight" && held.holder !== this.holder && holderAlive(held)) {
      return new TurnRefused(
        "busy",
        `session ${sessionId} is mid-turn in another hub (pid ${held.pid}, claim ${held.claim_id})`,
      );
    }
    const cause =
      held?.error_kind === "rate_limited"
        ? " It looks like a usage or rate limit, so the turn may not have run; that is a reading of the error text, not proof."
        : held?.error_kind === "auth_required"
          ? " It looks like an authentication failure, so the turn may not have run; that is a reading of the error text, not proof."
          : "";
    const release = held
      ? ` Check what the provider did, then release deliberately with agent_release_claim(${JSON.stringify({ agent_id: held.agent_id, claim_id: held.claim_id })}).`
      : "";
    return new TurnRefused(
      "claim_pending",
      `session ${sessionId} has an unresolved claim ${held?.claim_id ?? "(vanished; retry)"}` +
        (held?.turn_index !== undefined ? ` for turn ${held.turn_index}` : "") +
        (held?.error ? ` (${held.error})` : "") +
        `.${cause} Its outcome is unknown, so nothing is sent until it is checked and released.${release}`,
    );
  }

  /**
   * The claimed turn (and any correction turns it ran) ended. A clean end frees the session; an
   * error leaves the claim pending, since the provider may or may not have acted on the prompt.
   * `failure.release` is set only when it is provable the provider never ran the turn (see
   * `refusedBeforeRun`): the claim is then released, because resending cannot do the work twice.
   * Every other error stays unknown, with `failure.kind` recorded so the refusal that follows can
   * say what it probably was, and a person releases it after checking.
   */
  settle(sessionId: string, totalTurns: number, error?: string, failure?: { release: boolean; kind?: string }): void {
    const claim = this.claim;
    if (!claim) return;
    this.claim = null;
    let reason = error;
    try {
      // Correction turns ran under the same claim; count them too.
      if (totalTurns > (this.claims.turns(sessionId) ?? 0)) this.claims.setTurns(sessionId, totalTurns);
    } catch (e) {
      reason ??= `could not record the turn count: ${(e as Error).message}`;
    }
    try {
      if (reason === undefined || (failure?.release && error !== undefined && reason === error)) {
        this.claims.remove(sessionId, claim.claim_id);
        return;
      }
      this.claims.rewrite({
        ...claim,
        status: "unknown",
        error: reason,
        ...(failure?.kind && failure.kind !== "turn_failed" ? { error_kind: failure.kind } : {}),
      });
    } catch (e) {
      console.error(`[agent-hub] could not settle claim ${claim.claim_id} on session ${sessionId}:`, e);
    }
  }
}
