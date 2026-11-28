/**
 * Per-account sign-in back-off, stored on `User`.
 *
 * Every password attempt against an existing account first claims a slot. Claiming counts
 * the attempt as a failure in advance and, from the fifth consecutive failure on, blocks the
 * next attempt for 1 s, 2 s, 4 s, ... up to 15 minutes. A successful sign-in clears the
 * counter. Because the claim is a compare-and-swap on the counter, concurrent attempts cannot
 * slip past the block: of several racing claims only one wins each count, and the losers see
 * the block it set.
 *
 * **Lockout resistance.** There are two independent counters:
 *
 * - `signInFailures` / `signInBlockedUntil` for browsers without a known-device cookie;
 * - `knownDeviceSignInFailures` / `knownDeviceBlockedUntil` for browsers that present a valid
 *   known-device cookie for this account (set at each successful sign-in; see
 *   `session-token.ts`).
 *
 * Someone guessing passwords from their own browser only ever advances the first counter, so
 * however cheaply and persistently they send requests, the account's owner can still sign in
 * from any browser they have used before. From a new browser the owner can always use their
 * recovery code, which is not throttled (it has 160 bits) and clears both counters. The
 * schedule's cap keeps even the first counter from blocking for more than 15 minutes at a
 * time.
 *
 * A blocked attempt is refused without running scrypt, so a flood costs the server nothing.
 * The refusal says the account is throttled, which reveals that it exists; that needs five
 * wrong guesses at a known address first and is accepted (email is metadata, and sign-up
 * already reveals whether an address is taken).
 */
import type { Prisma, PrismaClient } from "@prisma/client";

/** Consecutive failures allowed before the first delay. */
export const FREE_ATTEMPTS = 5;
export const BASE_DELAY_SECONDS = 1;
export const MAX_DELAY_SECONDS = 15 * 60;
const MAX_CLAIM_RETRIES = 8;

type Db = PrismaClient | Prisma.TransactionClient;

/** Which counter an attempt advances. */
export type ThrottleLane = "unknown-device" | "known-device";

const COLUMNS = {
  "unknown-device": { failures: "signInFailures", blockedUntil: "signInBlockedUntil" },
  "known-device": { failures: "knownDeviceSignInFailures", blockedUntil: "knownDeviceBlockedUntil" }
} as const;

/**
 * Seconds the next attempt must wait after `failures` consecutive failures (counting the one
 * just claimed): none before `FREE_ATTEMPTS`, then doubling from 1 s, capped at 15 minutes.
 */
export function backoffSeconds(failures: number): number {
  if (failures < FREE_ATTEMPTS) return 0;
  const exponent = Math.min(failures - FREE_ATTEMPTS, 30);
  return Math.min(MAX_DELAY_SECONDS, BASE_DELAY_SECONDS * 2 ** exponent);
}

const THROTTLE_SELECT = {
  signInFailures: true,
  signInBlockedUntil: true,
  knownDeviceSignInFailures: true,
  knownDeviceBlockedUntil: true
} as const;

export type ClaimResult = { ok: true } | { ok: false; retryAfterSeconds: number };

function retryAfter(blockedUntil: Date, now: Date): number {
  return Math.max(1, Math.ceil((blockedUntil.getTime() - now.getTime()) / 1000));
}

/** Claims one password attempt for `userId` in `lane`, or says how long to wait. */
export async function claimSignInAttempt(db: Db, userId: string, lane: ThrottleLane, now = new Date()): Promise<ClaimResult> {
  const { failures: failuresColumn, blockedUntil: blockedColumn } = COLUMNS[lane];
  for (let attempt = 0; attempt < MAX_CLAIM_RETRIES; attempt++) {
    const row = await db.user.findUnique({ where: { id: userId }, select: THROTTLE_SELECT });
    if (!row) return { ok: false, retryAfterSeconds: 1 };
    const failures = row[failuresColumn];
    const blockedUntil = row[blockedColumn];
    if (blockedUntil && blockedUntil.getTime() > now.getTime()) return { ok: false, retryAfterSeconds: retryAfter(blockedUntil, now) };

    const next = failures + 1;
    const delay = backoffSeconds(next);
    const claimed = await db.user.updateMany({
      where: { id: userId, [failuresColumn]: failures },
      data: { [failuresColumn]: next, [blockedColumn]: delay > 0 ? new Date(now.getTime() + delay * 1000) : null }
    });
    if (claimed.count === 1) return { ok: true };
  }
  return { ok: false, retryAfterSeconds: 1 };
}

/** Clears one lane's counter after a successful sign-in. */
export async function clearSignInFailures(db: Db, userId: string, lane: ThrottleLane): Promise<void> {
  const { failures, blockedUntil } = COLUMNS[lane];
  await db.user.update({ where: { id: userId }, data: { [failures]: 0, [blockedUntil]: null } });
}

/** The column values that clear both lanes (recovery, password change). */
export const CLEARED_THROTTLE = Object.freeze({
  signInFailures: 0,
  signInBlockedUntil: null,
  knownDeviceSignInFailures: 0,
  knownDeviceBlockedUntil: null
});
