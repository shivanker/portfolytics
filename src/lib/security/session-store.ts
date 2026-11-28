/**
 * Session rows (review finding 9; docs/PRIVACY_MODEL.md "Session"). Sign-in makes a random
 * session key, wraps the user's data key under it ("data-key:session", bound to the user id),
 * stores the wrapped key in a `Session` row, and puts only the session id and the session key in
 * the cookie. A request unwraps the data key from its row with the cookie's key.
 *
 * Every path that touches a row:
 *
 * - **Create**: `createSession`, at sign-in, sign-up, recovery, and password change (the current
 *   browser's new session). It first sweeps the user's own expired rows.
 * - **Read**: `openSession`, on every signed-in request (`resolveSessionToken`). An expired row
 *   is refused and deleted there.
 * - **Delete one**: `deleteSession`, at sign-out. The cookie and AUTH_SECRET together then yield
 *   a key that wraps nothing.
 * - **Delete all of a user's**: `deleteUserSessions`, at sign-out everywhere, password change,
 *   and recovery (with the session epoch bump, in the same transaction).
 * - **Sweep**: `sweepExpiredSessions`, from the daily cron. It deletes by expiry time alone and
 *   reads no row, so it needs no key and reads nothing private.
 *
 * Deleting a user cascades to their rows.
 */
import { randomUUID } from "node:crypto";
import type { Prisma, PrismaClient, User } from "@prisma/client";
import { SESSION_MAX_AGE_SECONDS } from "@/lib/security/session-token";
import { generateSessionKey, unwrapKey, VaultCryptoError, wrapKey, type DataKey, type SessionKey } from "@/lib/vault/crypto";

type Db = PrismaClient | Prisma.TransactionClient;

/** Copies a buffer into a fresh `Uint8Array<ArrayBuffer>` for a Prisma `Bytes` column. */
function bytes(value: Uint8Array): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(new ArrayBuffer(value.byteLength));
  out.set(value);
  return out;
}

export type NewSession = { sessionId: string; sessionKey: SessionKey; expiresAt: Date };

/**
 * A new session for `userId` holding `dataKey`: a random id and key, the data key wrapped under
 * the key, and a row expiring with the cookie. Returns the id and key for the cookie (the caller
 * zeroes the key once the cookie is sealed). Sweeps the user's expired rows first.
 */
export async function createSession(db: Db, userId: string, dataKey: DataKey, now = new Date()): Promise<NewSession> {
  await db.session.deleteMany({ where: { userId, expiresAt: { lte: now } } });
  const sessionId = randomUUID();
  const sessionKey = generateSessionKey();
  const expiresAt = new Date(now.getTime() + SESSION_MAX_AGE_SECONDS * 1000);
  const wrappedDataKey = bytes(wrapKey(sessionKey, dataKey, { purpose: "data-key:session", userId }));
  await db.session.create({ data: { id: sessionId, userId, wrappedDataKey, expiresAt } });
  return { sessionId, sessionKey, expiresAt };
}

export type OpenedSession =
  | { ok: true; user: User; dataKey: DataKey }
  | { ok: false; reason: "unknown_user" | "no_session" | "expired" | "key_mismatch"; userId: string | null };

/**
 * The user and the data key of a session, from its row and the cookie's session key. Refuses a
 * missing row (signed out, ended everywhere, or never issued), an expired row (and deletes it),
 * and a key that does not unwrap the row's data key.
 */
export async function openSession(db: Db, claims: { userId: string; sessionId: string; sessionKey: SessionKey }, now = new Date()): Promise<OpenedSession> {
  const row = await db.session.findFirst({ where: { id: claims.sessionId, userId: claims.userId }, include: { user: true } });
  if (!row) {
    const exists = await db.user.findUnique({ where: { id: claims.userId }, select: { id: true } });
    return { ok: false, reason: exists ? "no_session" : "unknown_user", userId: exists ? claims.userId : null };
  }
  if (row.expiresAt.getTime() <= now.getTime()) {
    await db.session.deleteMany({ where: { id: row.id, userId: row.userId } });
    return { ok: false, reason: "expired", userId: row.userId };
  }
  try {
    const dataKey = unwrapKey(claims.sessionKey, row.wrappedDataKey, { purpose: "data-key:session", userId: row.userId });
    return { ok: true, user: row.user, dataKey };
  } catch (error) {
    if (error instanceof VaultCryptoError) return { ok: false, reason: "key_mismatch", userId: row.userId };
    throw error;
  }
}

/** Ends one session (sign-out). Returns whether a row was deleted. */
export async function deleteSession(db: Db, userId: string, sessionId: string): Promise<boolean> {
  return (await db.session.deleteMany({ where: { id: sessionId, userId } })).count > 0;
}

/** Ends every session of the user (sign-out everywhere, password change, recovery). */
export async function deleteUserSessions(db: Db, userId: string): Promise<number> {
  return (await db.session.deleteMany({ where: { userId } })).count;
}

/** Deletes every expired session row (the daily cron). Reads no row and no private column. */
export async function sweepExpiredSessions(db: Db, now = new Date()): Promise<number> {
  return (await db.session.deleteMany({ where: { expiresAt: { lte: now } } })).count;
}
