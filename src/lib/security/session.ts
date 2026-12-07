/**
 * Turning a session cookie into a signed-in user and vault context, and setting or clearing
 * the cookies on a response. Every request that needs a user goes through
 * `resolveSessionToken`:
 *
 *   1. open the JWE with the session-cookie key (`openSessionToken`; expiry, audience, and
 *      claim shapes are checked there): user id, session id, epoch, and the session key;
 *   2. load the session row with its user (`openSession`): a missing row (signed out, ended
 *      everywhere, never issued) or an expired one (deleted on the spot) is refused, and the
 *      row's wrapped data key must unwrap under the cookie's session key;
 *   3. require the cookie's epoch to equal the row's `sessionEpoch` (defence in depth: every
 *      epoch bump also deletes the user's session rows), deleting the session row otherwise;
 *   4. derive the subkeys from the data key and prove them by unwrapping the user's private key
 *      (`verifyDataKey`);
 *   5. build the `VaultContext` with `debug` from the user's `debugUntil`, honoured only when
 *      its keyed tag verifies under the user's index key and it ends at most 120 minutes ahead.
 *
 * AUTH_SECRET alone signs nobody in: a forged cookie names no row, or a row whose wrapped key
 * its invented session key cannot unwrap.
 */
import { NextResponse as NextResponseClass, type NextResponse } from "next/server";
import type { PrismaClient, User } from "@prisma/client";
import { PRIVATE_NO_STORE } from "@/lib/api/response";
import { log } from "@/lib/log";
import { debugActive } from "@/lib/security/accounts";
import { verifyDataKey } from "@/lib/security/ceremony";
import {
  knownDeviceCookieAttributes,
  knownDeviceCookieKey,
  knownDeviceCookieName,
  sessionCookieAttributes,
  sessionCookieKey,
  sessionCookieName
} from "@/lib/security/config";
import { createSession, deleteSession, openSession } from "@/lib/security/session-store";
import { openKnownDeviceToken, openSessionToken, sealKnownDeviceToken, sealSessionToken, type KnownDeviceClaims } from "@/lib/security/session-token";
import { VaultContext } from "@/lib/vault/context";
import type { DataKey } from "@/lib/vault/crypto";

export type SessionRejection = "no_cookie" | "bad_token" | "unknown_user" | "no_session" | "expired" | "stale_epoch" | "key_mismatch";

export type ResolvedSession = { ok: true; user: User; context: VaultContext } | { ok: false; reason: SessionRejection };

export async function resolveSessionToken(db: PrismaClient, token: string | undefined | null, now = new Date()): Promise<ResolvedSession> {
  if (!token) return { ok: false, reason: "no_cookie" };
  const claims = await openSessionToken(token, sessionCookieKey(), now);
  if (!claims) return reject("bad_token", null);
  try {
    const opened = await openSession(db, claims, now);
    if (!opened.ok) return reject(opened.reason, opened.userId);
    const { user, dataKey } = opened;
    try {
      if (user.sessionEpoch !== claims.epoch) {
        // A row the epoch no longer admits opens nothing: delete it (review 2, finding 6).
        await deleteSession(db, user.id, claims.sessionId);
        return reject("stale_epoch", user.id);
      }
      const keys = verifyDataKey(user, dataKey);
      if (!keys) return reject("key_mismatch", user.id);
      return { ok: true, user, context: new VaultContext({ userId: user.id, role: user.role, keys, debug: debugActive(user, keys.indexKey, now), movedAt: user.docMigratedAt }) };
    } finally {
      dataKey.fill(0);
    }
  } finally {
    claims.sessionKey.fill(0);
  }
}

function reject(reason: Exclude<SessionRejection, "no_cookie">, userId: string | null): ResolvedSession {
  log.event("auth.session_rejected", { reason, userId });
  return { ok: false, reason };
}

/** Reads one cookie from a request's `Cookie` header. */
export function readCookie(request: Request, name: string): string | undefined {
  const header = request.headers.get("cookie");
  if (!header) return undefined;
  for (const part of header.split(";")) {
    const index = part.indexOf("=");
    if (index === -1) continue;
    if (part.slice(0, index).trim() === name) {
      const value = part.slice(index + 1).trim();
      try {
        return decodeURIComponent(value);
      } catch {
        return value;
      }
    }
  }
  return undefined;
}

export function readSessionToken(request: Request): string | undefined {
  return readCookie(request, sessionCookieName());
}

/** The known-device claims of this request's browser, or null. */
export async function readKnownDevice(request: Request, now = new Date()): Promise<KnownDeviceClaims | null> {
  return openKnownDeviceToken(readCookie(request, knownDeviceCookieName()), knownDeviceCookieKey(), now);
}

/**
 * Starts a session for this browser: a session row holding the data key wrapped under a new
 * random session key, the session cookie (user id, session id, epoch, session key), and a
 * refreshed known-device cookie for this account. Call only right after the user proved their
 * password or recovery code, with the epoch now stored on their row.
 */
export async function issueSession(
  db: PrismaClient,
  response: NextResponse,
  user: Pick<User, "id" | "sessionEpoch">,
  dataKey: DataKey,
  now = new Date()
): Promise<void> {
  const created = await createSession(db, user.id, dataKey, user.sessionEpoch, now);
  try {
    const session = await sealSessionToken({ userId: user.id, sessionId: created.sessionId, epoch: user.sessionEpoch, sessionKey: created.sessionKey }, sessionCookieKey(), now);
    const device = await sealKnownDeviceToken({ userId: user.id, epoch: user.sessionEpoch }, knownDeviceCookieKey(), now);
    response.cookies.set(sessionCookieName(), session, sessionCookieAttributes());
    response.cookies.set(knownDeviceCookieName(), device, knownDeviceCookieAttributes());
  } finally {
    created.sessionKey.fill(0);
  }
}

/**
 * Sign-out of this browser: deletes the session's row (so the cookie, even with AUTH_SECRET,
 * opens nothing again) when the cookie names one. Returns whether a row was deleted.
 */
export async function endSession(db: PrismaClient, token: string | undefined | null, now = new Date()): Promise<boolean> {
  const claims = await openSessionToken(token, sessionCookieKey(), now);
  if (!claims) return false;
  try {
    return await deleteSession(db, claims.userId, claims.sessionId);
  } finally {
    claims.sessionKey.fill(0);
  }
}

/** Expires the session cookie. The known-device cookie stays: it grants nothing. */
export function clearSession(response: NextResponse): void {
  response.cookies.set(sessionCookieName(), "", { ...sessionCookieAttributes(), maxAge: 0 });
}

/** The answer when the scrypt gate is full (`scrypt-gate.ts`): 429 with a short Retry-After. */
export function busyResponse(retryAfterSeconds: number): NextResponse {
  return noStore(
    NextResponseClass.json(
      { error: "The service is busy. Try again in a moment.", retryAfterSeconds },
      { status: 429, headers: { "Retry-After": String(retryAfterSeconds) } }
    )
  );
}

/** Responses that carry session state must never be cached. */
export function noStore(response: NextResponse): NextResponse {
  response.headers.set("Cache-Control", PRIVATE_NO_STORE);
  return response;
}
