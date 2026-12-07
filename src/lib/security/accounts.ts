/**
 * The account operations behind the auth routes and the bootstrap script: sign-up, sign-in,
 * password change, a new recovery code, recovery, sign-out everywhere, and the debug switch. Each takes the
 * Prisma client so tests can run it against the test database.
 *
 * The key work is in `ceremony.ts`; this module adds the reads, the conditional writes that
 * keep concurrent operations from overwriting each other's keys, the session epoch, and
 * throttling. Nothing here logs secrets: callers log ids and outcomes only.
 */
import { withUserWriteLock } from "@/lib/security/move-lock";
import { randomUUID } from "node:crypto";
import { Prisma, type PrismaClient, type User, type UserRole } from "@prisma/client";
import {
  createAccountKeys,
  newPasswordProblem,
  passwordColumns,
  publicKeyMatches,
  recoveryColumns,
  unlockUnknownAccount,
  unlockUnknownAccountRecovery,
  unlockWithPassword,
  unlockWithRecoveryCode,
  verifyDataKey
} from "@/lib/security/ceremony";
import { secretsEqual, type DataKey, type IndexKey, type RecoveryCode } from "@/lib/vault/crypto";
import type { VaultContext } from "@/lib/vault/context";
import { debugWindowTag } from "@/lib/vault/indexes";
import type { SignUpPolicy } from "@/lib/security/config";
import type { KnownDeviceClaims } from "@/lib/security/session-token";
import { ScryptBusyError, withScryptSlot, type ScryptLane } from "@/lib/security/scrypt-gate";
import { deleteUserSessions } from "@/lib/security/session-store";
import { CLEARED_THROTTLE, claimSignInAttempt, clearSignInFailures, type ThrottleLane } from "@/lib/security/throttle";

type Db = PrismaClient;

/** Thrown when a user row's keys are inconsistent (a verifier that matches but keys that do not open). */
export class DamagedKeysError extends Error {
  constructor() {
    super("Stored keys for this account are inconsistent");
    this.name = "DamagedKeysError";
  }
}

/**
 * Thrown at sign-in or recovery when the stored public key is not the one the user's private key
 * gives: the row was changed outside the application. Sign-in is refused (fail closed) rather
 * than letting anything be sealed to a substituted key later.
 */
export class PublicKeyMismatchError extends DamagedKeysError {
  constructor() {
    super();
    this.name = "PublicKeyMismatchError";
  }
}

/** Every operation that derives a password key can be refused while the scrypt gate is full. */
export type BusyOutcome = { kind: "busy"; retryAfterSeconds: number };

/**
 * Runs `work` holding a scrypt slot (`scrypt-gate.ts`); a full gate gives the busy outcome.
 * Take the slot before any throttle counter changes, so a refusal leaves no trace.
 */
async function gated<T>(lane: ScryptLane, work: () => Promise<T>, account?: string): Promise<T | BusyOutcome> {
  try {
    return await withScryptSlot(lane, work, account);
  } catch (error) {
    if (error instanceof ScryptBusyError) return { kind: "busy", retryAfterSeconds: error.retryAfterSeconds };
    throw error;
  }
}

export function normalizeEmail(raw: string): string {
  return raw.trim().toLowerCase();
}

const EMAIL_PATTERN = /^[^\s@]{1,64}@[^\s@]{1,255}$/;

export function isPlausibleEmail(email: string): boolean {
  return email.length <= 320 && EMAIL_PATTERN.test(email);
}

// ---------------------------------------------------------------------------------------
// Sign-up
// ---------------------------------------------------------------------------------------

export type CreateUserOutcome =
  | { kind: "ok"; user: User; dataKey: DataKey; recoveryCode: RecoveryCode }
  | { kind: "invalid_email" }
  | { kind: "weak_password"; message: string }
  | { kind: "email_taken" }
  | BusyOutcome;

export interface CreateUserInput {
  email: string;
  password: string;
  role?: UserRole;
  baseCurrency?: string;
}

/**
 * The sign-up ceremony without the gate (the bootstrap script calls this directly): a new
 * user id, every key from `createAccountKeys`, and one insert. Returns the recovery code to
 * show once.
 */
export async function createUserWithKeys(db: Db, input: CreateUserInput): Promise<CreateUserOutcome> {
  const email = normalizeEmail(input.email);
  if (!isPlausibleEmail(email)) return { kind: "invalid_email" };
  const problem = newPasswordProblem(input.password);
  if (problem) return { kind: "weak_password", message: problem };
  if (await db.user.findUnique({ where: { email }, select: { id: true } })) return { kind: "email_taken" };

  const id = randomUUID();
  const keys = await gated("general", () => createAccountKeys(id, input.password));
  if ("kind" in keys) return keys;
  const { columns, recoveryCode, dataKey } = keys;
  try {
    const user = await db.user.create({
      data: { id, email, role: input.role ?? "USER", baseCurrency: input.baseCurrency ?? "GBP", ...columns }
    });
    return { kind: "ok", user, dataKey, recoveryCode };
  } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") return { kind: "email_taken" };
    throw error;
  }
}

export type SignUpOutcome = CreateUserOutcome | { kind: "closed" } | { kind: "bad_invite" };

/** Sign-up through the web: checks the gate, then runs the ceremony as a USER. */
export async function signUp(db: Db, input: { email: string; password: string; inviteCode?: string | null }, policy: SignUpPolicy): Promise<SignUpOutcome> {
  if (policy.mode === "closed") return { kind: "closed" };
  if (policy.mode === "invite") {
    if (!policy.inviteCode || !secretsEqual(input.inviteCode?.trim() ?? "", policy.inviteCode)) return { kind: "bad_invite" };
  }
  return createUserWithKeys(db, { email: input.email, password: input.password, role: "USER" });
}

// ---------------------------------------------------------------------------------------
// Sign-in
// ---------------------------------------------------------------------------------------

export type SignInOutcome =
  | { kind: "ok"; user: User; dataKey: DataKey; lane: ThrottleLane; rewrapped: boolean }
  | { kind: "invalid"; userId: string | null }
  | { kind: "throttled"; userId: string; retryAfterSeconds: number }
  | BusyOutcome;

/**
 * Sign-in: an unknown email costs the same scrypt derivation as a wrong password; a known one
 * claims a throttle slot (in the known-device lane when the browser's known-device cookie
 * names this account at its current epoch), checks the verifier, unwraps the data key, proves
 * it against the wrapped private key, and re-wraps under the current scrypt cost when the
 * stored parameters are weaker. The derivations hold a scrypt slot, taken before the throttle
 * slot: the reserved one is open to a known-device sign-in (`scrypt-gate.ts`).
 */
export async function signIn(
  db: Db,
  input: { email: string; password: string; knownDevice: KnownDeviceClaims | null },
  now = new Date()
): Promise<SignInOutcome> {
  const email = normalizeEmail(input.email);
  const user = await db.user.findUnique({ where: { email } });
  if (!user) {
    const decoy = await gated("general", () => unlockUnknownAccount(input.password));
    return "kind" in decoy ? decoy : { kind: "invalid", userId: null };
  }

  const known = input.knownDevice;
  const lane: ThrottleLane = known && known.userId === user.id && known.epoch === user.sessionEpoch ? "known-device" : "unknown-device";
  return gated(lane === "known-device" ? "trusted" : "general", async (): Promise<SignInOutcome> => {
    const claim = await claimSignInAttempt(db, user.id, lane, now);
    if (!claim.ok) return { kind: "throttled", userId: user.id, retryAfterSeconds: claim.retryAfterSeconds };

    const unlocked = await unlockWithPassword(user, input.password);
    if (!unlocked.ok) return { kind: "invalid", userId: user.id };
    if (!verifyDataKey(user, unlocked.dataKey)) throw new DamagedKeysError();
    if (!publicKeyMatches(user, unlocked.dataKey)) throw new PublicKeyMismatchError();

    await clearSignInFailures(db, user.id, lane);
    let rewrapped = false;
    if (unlocked.needsRewrap) {
      const columns = await passwordColumns(user.id, input.password, unlocked.dataKey);
      // Conditional on the verifier, so a concurrent password change is never overwritten.
      const updated = await db.user.updateMany({ where: { id: user.id, authVerifierHash: { equals: user.authVerifierHash } }, data: columns });
      rewrapped = updated.count === 1;
    }
    return { kind: "ok", user, dataKey: unlocked.dataKey, lane, rewrapped };
  }, user.id);
}

// ---------------------------------------------------------------------------------------
// Password change
// ---------------------------------------------------------------------------------------

export type ChangePasswordOutcome =
  | { kind: "ok"; user: User; dataKey: DataKey }
  | { kind: "signed_out" }
  | { kind: "weak_password"; message: string }
  | { kind: "invalid" }
  | { kind: "throttled"; retryAfterSeconds: number }
  | { kind: "conflict" }
  | BusyOutcome;

/**
 * Password change for a signed-in user: re-checks the current password (throttled in the
 * known-device lane), re-wraps the same data key under the new password, and bumps the
 * session epoch so every other session ends. The recovery code is unchanged. Nothing is
 * re-encrypted.
 */
export async function changePassword(
  db: Db,
  session: { userId: string; epoch: number },
  input: { currentPassword: string; newPassword: string },
  now = new Date()
): Promise<ChangePasswordOutcome> {
  const user = await db.user.findUnique({ where: { id: session.userId } });
  if (!user || user.sessionEpoch !== session.epoch) return { kind: "signed_out" };
  const problem = newPasswordProblem(input.newPassword);
  if (problem) return { kind: "weak_password", message: problem };

  const checked = await gated("trusted", async () => {
    const claim = await claimSignInAttempt(db, user.id, "known-device", now);
    if (!claim.ok) return { kind: "throttled", retryAfterSeconds: claim.retryAfterSeconds } as const;
    const unlocked = await unlockWithPassword(user, input.currentPassword);
    if (!unlocked.ok) return { kind: "invalid" } as const;
    if (!verifyDataKey(user, unlocked.dataKey)) throw new DamagedKeysError();
    return { kind: "unlocked", dataKey: unlocked.dataKey, columns: await passwordColumns(user.id, input.newPassword, unlocked.dataKey) } as const;
  }, user.id);
  if (checked.kind !== "unlocked") return checked;
  const { columns } = checked;
  const unlocked = { dataKey: checked.dataKey };
  // The epoch bump and the deletion of every session row (this browser gets a new one) together.
  const updated = await db.$transaction(async (tx) => {
    const result = await tx.user.updateMany({
      where: { id: user.id, sessionEpoch: user.sessionEpoch, authVerifierHash: { equals: user.authVerifierHash } },
      data: { ...columns, ...CLEARED_THROTTLE, sessionEpoch: { increment: 1 } }
    });
    if (result.count === 1) await deleteUserSessions(tx, user.id);
    return result;
  });
  if (updated.count !== 1) return { kind: "conflict" };
  const fresh = await db.user.findUniqueOrThrow({ where: { id: user.id } });
  return { kind: "ok", user: fresh, dataKey: unlocked.dataKey };
}

// ---------------------------------------------------------------------------------------
// A new recovery code for a signed-in user
// ---------------------------------------------------------------------------------------

export type ReissueRecoveryCodeOutcome =
  | { kind: "ok"; recoveryCode: RecoveryCode }
  | { kind: "signed_out" }
  | { kind: "invalid" }
  | { kind: "throttled"; retryAfterSeconds: number }
  | { kind: "conflict" }
  | BusyOutcome;

/**
 * A new recovery code while signed in (review finding 3: a code whose response was lost could
 * never be replaced). Re-checks the current password in the password-change throttle lane
 * (known-device), re-wraps the same data key under a new code with an update conditional on the
 * old recovery wrapping (so a concurrent recovery or reissue is never overwritten), and returns
 * the code once. The old code stops working; the password and every session are unchanged.
 */
export async function reissueRecoveryCode(
  db: Db,
  session: { userId: string; epoch: number },
  input: { currentPassword: string },
  now = new Date()
): Promise<ReissueRecoveryCodeOutcome> {
  const user = await db.user.findUnique({ where: { id: session.userId } });
  if (!user || user.sessionEpoch !== session.epoch) return { kind: "signed_out" };
  const checked = await gated("trusted", async () => {
    const claim = await claimSignInAttempt(db, user.id, "known-device", now);
    if (!claim.ok) return { kind: "throttled", retryAfterSeconds: claim.retryAfterSeconds } as const;
    const unlocked = await unlockWithPassword(user, input.currentPassword);
    if (!unlocked.ok) return { kind: "invalid" } as const;
    if (!verifyDataKey(user, unlocked.dataKey)) throw new DamagedKeysError();
    await clearSignInFailures(db, user.id, "known-device");
    return { kind: "unlocked", dataKey: unlocked.dataKey } as const;
  }, user.id);
  if (checked.kind !== "unlocked") return checked;
  try {
    const recovery = recoveryColumns(user.id, checked.dataKey);
    const updated = await db.user.updateMany({
      where: { id: user.id, sessionEpoch: user.sessionEpoch, recoveryWrappedDataKey: { equals: user.recoveryWrappedDataKey } },
      data: recovery.columns
    });
    if (updated.count !== 1) return { kind: "conflict" };
    return { kind: "ok", recoveryCode: recovery.recoveryCode };
  } finally {
    checked.dataKey.fill(0);
  }
}

// ---------------------------------------------------------------------------------------
// Recovery
// ---------------------------------------------------------------------------------------

export type RecoverOutcome =
  | { kind: "ok"; user: User; dataKey: DataKey; recoveryCode: RecoveryCode }
  | { kind: "weak_password"; message: string }
  | { kind: "invalid"; userId: string | null }
  | { kind: "conflict" }
  | BusyOutcome;

/**
 * Recovery after a forgotten password: the recovery code unwraps the data key, which is
 * re-wrapped under the new password and under a newly issued recovery code (the old code
 * stops working). The session epoch is bumped and both throttle lanes are cleared.
 */
export async function recoverAccount(db: Db, input: { email: string; recoveryCode: string; newPassword: string }): Promise<RecoverOutcome> {
  const problem = newPasswordProblem(input.newPassword);
  if (problem) return { kind: "weak_password", message: problem };
  const user = await db.user.findUnique({ where: { email: normalizeEmail(input.email) } });
  if (!user) return { kind: "invalid", userId: unlockUnknownAccountRecovery(input.recoveryCode) };

  const dataKey = unlockWithRecoveryCode(user, input.recoveryCode);
  if (!dataKey) return { kind: "invalid", userId: user.id };
  if (!verifyDataKey(user, dataKey)) throw new DamagedKeysError();
  if (!publicKeyMatches(user, dataKey)) throw new PublicKeyMismatchError();

  // Holding the code is proof enough for the reserved scrypt slot.
  const password = await gated("trusted", () => passwordColumns(user.id, input.newPassword, dataKey), user.id);
  if ("kind" in password) return password;
  const recovery = recoveryColumns(user.id, dataKey);
  const updated = await db.$transaction(async (tx) => {
    const result = await tx.user.updateMany({
      where: { id: user.id, recoveryWrappedDataKey: { equals: user.recoveryWrappedDataKey } },
      data: { ...password, ...recovery.columns, ...CLEARED_THROTTLE, sessionEpoch: { increment: 1 } }
    });
    if (result.count === 1) await deleteUserSessions(tx, user.id);
    return result;
  });
  if (updated.count !== 1) return { kind: "conflict" };
  const fresh = await db.user.findUniqueOrThrow({ where: { id: user.id } });
  return { kind: "ok", user: fresh, dataKey, recoveryCode: recovery.recoveryCode };
}

// ---------------------------------------------------------------------------------------
// Sign out everywhere and the debug switch
// ---------------------------------------------------------------------------------------

/**
 * Ends every session: deletes all of the user's session rows (each cookie then opens nothing,
 * even with AUTH_SECRET) and bumps the session epoch, in one transaction.
 */
export async function signOutEverywhere(db: Db, userId: string): Promise<number> {
  return db.$transaction(async (tx) => {
    const user = await tx.user.update({ where: { id: userId }, data: { sessionEpoch: { increment: 1 } }, select: { sessionEpoch: true } });
    await deleteUserSessions(tx, userId);
    return user.sessionEpoch;
  });
}

export const DEBUG_DEFAULT_MINUTES = 30;
export const DEBUG_MAX_MINUTES = 120;

/**
 * Opens (for `minutes`, default 30, at most 120) or closes (`null`) this user's debug window.
 * Only the signed-in user calls this, for themselves; there is no global or operator switch.
 * The window is stored with a keyed tag over the user id and its end
 * (`debugWindowTag`, under the user's index key), so a window a database writer sets is not
 * honoured (`debugActive`).
 */
export async function setDebugWindow(db: Db, vault: VaultContext, minutes: number | null, now = new Date()): Promise<Date | null> {
  const until = minutes === null ? null : new Date(now.getTime() + Math.min(Math.max(1, Math.floor(minutes)), DEBUG_MAX_MINUTES) * 60_000);
  const debugTag = until === null ? null : debugWindowTag(vault.keys.indexKey, vault.userId, until);
  // A private write of the user's own row: refused once the user has moved (move-lock.ts).
  await withUserWriteLock(db, vault.userId, (tx) => tx.user.update({ where: { id: vault.userId }, data: { debugUntil: until, debugTag } }));
  return until;
}

/**
 * Whether the debug window is open at `now`: it ends in the future, no more than 120 minutes
 * ahead, and its tag is the one this user's index key gives for that end. A window without a
 * tag, with a tag made for another user or end, or reaching further ahead is closed.
 */
export function debugActive(user: Pick<User, "id" | "debugUntil" | "debugTag">, indexKey: IndexKey, now = new Date()): boolean {
  const until = user.debugUntil;
  if (until === null || user.debugTag === null) return false;
  const remaining = until.getTime() - now.getTime();
  if (remaining <= 0 || remaining > DEBUG_MAX_MINUTES * 60_000) return false;
  return secretsEqual(user.debugTag, debugWindowTag(indexKey, user.id, until));
}
