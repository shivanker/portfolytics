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
 *   account at its current epoch), the signed-in password re-checks (password change, a new
 *   recovery code), and recovery's new password. A flood of anonymous sign-ins fills the general
 *   slots and is refused, but cannot take this one, so the owner's own browser still signs in.
 * - **One trusted derivation in flight per account** (review 2, finding 9). A trusted caller may
 *   use any free slot, but never two at once for one account: an account holder signing in to
 *   their own account in a loop holds at most one slot, and the others stay free.
 * - **No queue to speak of, and two of them.** A caller waits at most `MAX_WAIT_MS` (250 ms) for
 *   a slot. General callers wait in a list of at most `MAX_WAITERS` (8); trusted callers in their
 *   own list of at most `TRUSTED_MAX_WAITERS` (4), at most one per account, so a general flood
 *   that fills its list never refuses a trusted caller, and one account cannot fill the trusted
 *   list. Otherwise a caller is refused at once with `ScryptBusyError`, which the auth routes
 *   answer with 429 and `Retry-After: 1`. Waiting longer would let a flood hold legitimate
 *   requests in line; refusing fast means a legitimate retry gets the next free slot as soon as
 *   the flood eases. A refusal happens before any throttle counter changes, and an unknown
 *   address and a known one are refused alike.
 *
 * A slot is held across the database calls inside the gated work, so a slow database lengthens
 * every hold. This is per process. The real limit against a distributed flood is the platform's
 * per-address and per-account rate limits (docs/PLAN.md WP7 checklist). The counters are plain
 * numbers and account ids held only while a derivation runs, not user data.
 */

export type ScryptLane = "general" | "trusted";

export const GENERAL_SLOTS = 2;
export const RESERVED_SLOTS = 1;
export const MAX_WAITERS = 8;
export const TRUSTED_MAX_WAITERS = 4;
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
  account: string | null;
  grant: () => void;
  timer: ReturnType<typeof setTimeout>;
}

let inUse = 0;
const generalWaiters: Waiter[] = [];
const trustedWaiters: Waiter[] = [];
/** Accounts with a trusted derivation in flight. */
const trustedInFlight = new Set<string>();

function canTake(lane: ScryptLane, account: string | null): boolean {
  if (lane === "general") return inUse < GENERAL_SLOTS;
  return inUse < GENERAL_SLOTS + RESERVED_SLOTS && !trustedInFlight.has(account!);
}

function take(lane: ScryptLane, account: string | null): void {
  inUse += 1;
  if (lane === "trusted") trustedInFlight.add(account!);
}

function release(lane: ScryptLane, account: string | null): void {
  inUse -= 1;
  if (lane === "trusted") trustedInFlight.delete(account!);
  // Trusted waiters first (they may use the reserved slot), then general ones, each in order.
  for (const list of [trustedWaiters, generalWaiters]) {
    const index = list.findIndex((waiter) => canTake(waiter.lane, waiter.account));
    if (index === -1) continue;
    const [waiter] = list.splice(index, 1);
    clearTimeout(waiter.timer);
    take(waiter.lane, waiter.account);
    waiter.grant();
    return;
  }
}

function acquire(lane: ScryptLane, account: string | null): Promise<void> {
  if (canTake(lane, account)) {
    take(lane, account);
    return Promise.resolve();
  }
  const list = lane === "trusted" ? trustedWaiters : generalWaiters;
  const limit = lane === "trusted" ? TRUSTED_MAX_WAITERS : MAX_WAITERS;
  if (list.length >= limit) return Promise.reject(new ScryptBusyError());
  if (lane === "trusted" && list.some((waiter) => waiter.account === account)) return Promise.reject(new ScryptBusyError());
  return new Promise<void>((resolve, reject) => {
    const waiter: Waiter = {
      lane,
      account,
      grant: resolve,
      timer: setTimeout(() => {
        const index = list.indexOf(waiter);
        if (index !== -1) list.splice(index, 1);
        reject(new ScryptBusyError());
      }, MAX_WAIT_MS)
    };
    list.push(waiter);
  });
}

/**
 * Runs `work` (which derives one or more password keys in sequence) holding one slot. A trusted
 * caller names the account it acts for, so one account never holds two slots.
 */
export async function withScryptSlot<T>(lane: ScryptLane, work: () => Promise<T>, account?: string): Promise<T> {
  if (lane === "trusted" && !account) throw new Error("A trusted derivation names its account");
  const key = lane === "trusted" ? account! : null;
  await acquire(lane, key);
  try {
    return await work();
  } finally {
    release(lane, key);
  }
}

/** For tests: the slots in use and the callers waiting. */
export function scryptGateState(): { inUse: number; waiting: number } {
  return { inUse, waiting: generalWaiters.length + trustedWaiters.length };
}
