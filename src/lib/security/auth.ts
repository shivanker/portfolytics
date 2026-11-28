/**
 * Authentication for pages and API routes, through the encrypted session cookie
 * (`session.ts`).
 *
 * - `requireVault()` (pages) and `requireApiVault()` (routes) return the request-scoped
 *   `VaultContext` `{ userId, role, keys, debug }`. New code uses these; WP5 moves the
 *   remaining call sites over as it converts them.
 * - `requireUser()` and `requireApiUser()` keep their old signatures for existing call sites
 *   and verify the same cookie the same way (epoch and data-key proof included), returning
 *   the user row.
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

/** The signed-in user, or null. */
export async function getCurrentUser(): Promise<User | null> {
  const session = await currentSession();
  return session.ok ? session.user : null;
}

export async function requireUser(): Promise<User> {
  const session = await currentSession();
  if (!session.ok) redirect("/login");
  return session.user;
}

export async function requireApiUser(): Promise<User> {
  const session = await currentSession();
  if (!session.ok) throw unauthorized();
  return session.user;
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
