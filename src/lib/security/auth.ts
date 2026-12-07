/**
 * Authentication for pages and API routes, through the encrypted session cookie
 * (`session.ts`).
 *
 * - `requireVault()` (pages) and `requireApiVault()` (routes) return the request-scoped
 *   `VaultContext` `{ userId, role, keys, debug }`. Everything that reads or writes a user's
 *   private rows takes it.
 * - `requirePageSession()` returns the context together with the signed-in identity, for pages
 *   that also show the navigation bar or settings.
 * - `requireUser()` and `requireApiUser()` return the identity only (`SessionUser`: id, email,
 *   role, base currency, debug window), for pages and routes that touch no private rows (the
 *   not-found page, `/api/auth/me`, and the ADMIN check on shared market links). They verify
 *   the same cookie the same way (epoch and data-key proof included).
 *
 * - The context and the identity carry `movedAt`, set once the user has moved to the new version:
 *   a route that writes refuses them first (`refuseMovedWrite`, 409 `USER_MOVED`), and
 *   `currentMove()` gives the page layout the date, to show the read-only page. That is the early
 *   answer; the lock every writer takes (`move-lock.ts`) is the freeze itself.
 *
 * Pages redirect to /login when there is no valid session; routes throw a 401 error that
 * `jsonError` turns into a response. Resolution is memoised per request with React's
 * `cache` (scoped to one server render; no state survives the request).
 */
import { cache } from "react";
import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import type { User } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { sessionCookieName } from "@/lib/security/config";
import { resolveSessionToken, type ResolvedSession } from "@/lib/security/session";
import type { VaultContext } from "@/lib/vault/context";

export type { VaultContext } from "@/lib/vault/context";

const currentSession = cache(async (): Promise<ResolvedSession> => {
  const token = (await cookies()).get(sessionCookieName())?.value;
  return resolveSessionToken(prisma, token);
});

function unauthorized(): Error {
  return Object.assign(new Error("Unauthorized"), { status: 401 });
}

/**
 * Who is signed in: identity and preferences (metadata), never key material. `debugUntil` is
 * the end of the debug window only when the window is honoured (its tag verified), else null.
 */
export type SessionUser = Pick<User, "id" | "email" | "role" | "baseCurrency" | "debugUntil"> & { movedAt: Date | null };

function identityOf(session: Extract<ResolvedSession, { ok: true }>): SessionUser {
  const { user, context } = session;
  return { id: user.id, email: user.email, role: user.role, baseCurrency: user.baseCurrency, debugUntil: context.debug ? user.debugUntil : null, movedAt: user.docMigratedAt };
}

/** The signed-in user, or null. */
export async function getCurrentUser(): Promise<SessionUser | null> {
  const session = await currentSession();
  return session.ok ? identityOf(session) : null;
}

/** The signed-in identity for a page that reads no private rows; redirects to /login without a session. */
export async function requireUser(): Promise<SessionUser> {
  const session = await currentSession();
  if (!session.ok) redirect("/login");
  return identityOf(session);
}

/** The signed-in identity for a route that reads no private rows; throws a 401 error without a session. */
export async function requireApiUser(): Promise<SessionUser> {
  const session = await currentSession();
  if (!session.ok) throw unauthorized();
  return identityOf(session);
}

/** The identity and the vault context of this page request; redirects to /login without a session. */
export async function requirePageSession(): Promise<{ user: SessionUser; vault: VaultContext }> {
  const session = await currentSession();
  if (!session.ok) redirect("/login");
  return { user: identityOf(session), vault: session.context };
}

/** The vault context of this page request; redirects to /login without a valid session. */
export async function requireVault(): Promise<VaultContext> {
  const session = await currentSession();
  if (!session.ok) redirect("/login");
  return session.context;
}

/** The vault context of this API request; throws a 401 error without a valid session. */
export async function requireApiVault(): Promise<VaultContext> {
  const session = await currentSession();
  if (!session.ok) throw unauthorized();
  return session.context;
}

/** The user row and the context together, for the auth routes that need both. */
export async function requireApiSession(): Promise<{ user: User; context: VaultContext }> {
  const session = await currentSession();
  if (!session.ok) throw unauthorized();
  return { user: session.user, context: session.context };
}

/** When the signed-in user moved to the new version, or null (no session, or not moved). */
export async function currentMove(): Promise<Date | null> {
  const session = await currentSession();
  return session.ok ? session.user.docMigratedAt : null;
}
