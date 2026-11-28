/**
 * An in-process cap on concurrent password derivations (review finding 5). Each derivation is
 * one scrypt at 128 MiB on Node's worker pool, which has four threads by default and also
 * serves DNS lookups, file reads, and zlib; a few dozen concurrent sign-ins would queue every
 * other pool user in the instance, database connections included.
 *
 * The cap:
 *
 * - **Two general slots**, for sign-in from a browser the account does not know, sign-in for
 *   an unknown address (the decoy derivation), sign-up, and recovery's new password. Two leave
 *   half the pool for everything else, and two derivations hold 256 MiB.
 * - **One reserved slot** that only a caller who already proved something may use: sign-in
 *   from a browser that signed in to that account before (its known-device cookie names the
 *   account at its current epoch) and the signed-in password re-checks (password change, a
 *   new recovery code). A flood of anonymous sign-ins fills the general slots and is refused,
 *   but cannot take this one, so the owner's own browser still signs in.
 * - **No queue to speak of.** A caller waits at most `MAX_WAIT_MS` (250 ms) for a slot, with at
 *   most `MAX_WAITERS` (8) waiting; otherwise it is refused at once with `ScryptBusyError`,
 *   which the auth routes answer with 429 and `Retry-After: 1`. Waiting longer would let a
 *   flood hold legitimate requests in line; refusing fast means a legitimate retry gets the
 *   next free slot as soon as the flood eases, and nothing is held for long. A refusal happens
 *   before any throttle counter changes, and an unknown address and a known one are refused
 *   alike.
 *
 * This is per process. The real limit against a distributed flood is the platform's per-address
 * rate limit (docs/PLAN.md WP7 checklist). The counters are plain numbers, not user data.
 */

export type ScryptLane = "general" | "trusted";

export const GENERAL_SLOTS = 2;
export const RESERVED_SLOTS = 1;
export const MAX_WAITERS = 8;
export const MAX_WAIT_MS = 250;
export const BUSY_RETRY_AFTER_SECONDS = 1;

export class ScryptBusyError extends Error {
  readonly status = 429;
  readonly retryAfterSeconds = BUSY_RETRY_AFTER_SECONDS;
  constructor() {
    super("The service is busy. Try again in a moment.");
    this.name = "ScryptBusyError";
  }
}

interface Waiter {
  lane: ScryptLane;
  grant: () => void;
  timer: ReturnType<typeof setTimeout>;
}

let inUse = 0;
const waiters: Waiter[] = [];

function canTake(lane: ScryptLane): boolean {
  return lane === "trusted" ? inUse < GENERAL_SLOTS + RESERVED_SLOTS : inUse < GENERAL_SLOTS;
}

function release(): void {
  inUse -= 1;
  const index = waiters.findIndex((waiter) => canTake(waiter.lane));
  if (index === -1) return;
  const [waiter] = waiters.splice(index, 1);
  clearTimeout(waiter.timer);
  inUse += 1;
  waiter.grant();
}

function acquire(lane: ScryptLane): Promise<void> {
  if (canTake(lane)) {
    inUse += 1;
    return Promise.resolve();
  }
  if (waiters.length >= MAX_WAITERS) return Promise.reject(new ScryptBusyError());
  return new Promise<void>((resolve, reject) => {
    const waiter: Waiter = {
      lane,
      grant: resolve,
      timer: setTimeout(() => {
        const index = waiters.indexOf(waiter);
        if (index !== -1) waiters.splice(index, 1);
        reject(new ScryptBusyError());
      }, MAX_WAIT_MS)
    };
    waiters.push(waiter);
  });
}

/** Runs `work` (which derives one or more password keys in sequence) holding one slot. */
export async function withScryptSlot<T>(lane: ScryptLane, work: () => Promise<T>): Promise<T> {
  await acquire(lane);
  try {
    return await work();
  } finally {
    release();
  }
}

/** For tests: the slots in use and the callers waiting. */
export function scryptGateState(): { inUse: number; waiting: number } {
  return { inUse, waiting: waiters.length };
}
