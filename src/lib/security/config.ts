/**
 * Authentication settings: cookie keys and names, cookie attributes, and the sign-up gate.
 * Read per call, never cached in module state.
 *
 * Environment:
 *
 * - `AUTH_SECRET` (at least 32 characters; via `src/lib/env.ts`): the cookie keys are derived
 *   from it. A production server refuses the development default. See `session-token.ts` for
 *   rotation.
 * - `SIGNUP_MODE` (via `readSignUpEnv` in `src/lib/env.ts`): `closed` (default; only `scripts/bootstrap-user.ts` creates users),
 *   `invite` (sign-up needs `SIGNUP_INVITE_CODE`), or `open`.
 * - `SIGNUP_INVITE_CODE`: the shared invite code for `invite` mode, at least 16 characters.
 *   Invite mode without a valid code behaves as closed.
 */
import { z } from "zod";
import { env, readSignUpEnv, type SignUpEnv } from "@/lib/env";
import { serverSecretKey, type ServerSecretKey } from "@/lib/vault/crypto";
import { KNOWN_DEVICE_MAX_AGE_SECONDS, SESSION_MAX_AGE_SECONDS } from "@/lib/security/session-token";

/** The development default in `src/lib/env.ts`; public, so never acceptable in production. */
const DEVELOPMENT_AUTH_SECRET = "development-auth-secret-change-me-please";

function isProduction(): boolean {
  return process.env.NODE_ENV === "production";
}

function authSecret(): string {
  const secret = env.AUTH_SECRET;
  if (isProduction() && secret === DEVELOPMENT_AUTH_SECRET) {
    throw new Error("AUTH_SECRET is not set: refusing to issue or read sessions with the development default");
  }
  return secret;
}

export function sessionCookieKey(): ServerSecretKey {
  return serverSecretKey(authSecret(), "session-cookie");
}

export function knownDeviceCookieKey(): ServerSecretKey {
  return serverSecretKey(authSecret(), "known-device-cookie");
}

/**
 * The session cookie. In production it carries the `__Host-` prefix, so the browser accepts
 * it only over HTTPS, for this exact host, and for path "/".
 */
export function sessionCookieName(): string {
  return isProduction() ? "__Host-portfolytics_session" : "portfolytics_session";
}

/** Sent only to the auth routes, which are the only readers. */
export const KNOWN_DEVICE_COOKIE_PATH = "/api/auth";

export function knownDeviceCookieName(): string {
  return isProduction() ? "__Secure-portfolytics_device" : "portfolytics_device";
}

export interface CookieAttributes {
  httpOnly: true;
  sameSite: "lax";
  secure: boolean;
  path: string;
  maxAge: number;
}

export function sessionCookieAttributes(): CookieAttributes {
  return { httpOnly: true, sameSite: "lax", secure: isProduction(), path: "/", maxAge: SESSION_MAX_AGE_SECONDS };
}

export function knownDeviceCookieAttributes(): CookieAttributes {
  return { httpOnly: true, sameSite: "lax", secure: isProduction(), path: KNOWN_DEVICE_COOKIE_PATH, maxAge: KNOWN_DEVICE_MAX_AGE_SECONDS };
}

// ---------------------------------------------------------------------------------------
// Sign-up gate
// ---------------------------------------------------------------------------------------

export type SignUpMode = "closed" | "invite" | "open";

export interface SignUpPolicy {
  readonly mode: SignUpMode;
  /** Set only in invite mode with a usable code. */
  readonly inviteCode: string | null;
}

const modeSchema = z.preprocess((value) => (value === "" ? undefined : value), z.enum(["closed", "invite", "open"]).default("closed"));

/** The configured sign-up policy. A malformed `SIGNUP_MODE` reads as closed. */
export function signUpPolicy(source: SignUpEnv = readSignUpEnv()): SignUpPolicy {
  const parsed = modeSchema.safeParse(source.SIGNUP_MODE);
  const mode: SignUpMode = parsed.success ? parsed.data : "closed";
  if (mode !== "invite") return { mode, inviteCode: null };
  const code = source.SIGNUP_INVITE_CODE?.trim() ?? "";
  return code.length >= 16 ? { mode, inviteCode: code } : { mode: "closed", inviteCode: null };
}
