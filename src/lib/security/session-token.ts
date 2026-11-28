/**
 * The two encrypted cookies (docs/PRIVACY_MODEL.md "Session"), as JWE compact tokens with
 * `alg: "dir"` and `enc: "A256GCM"` from `jose`. Each has its own key, derived from
 * AUTH_SECRET by `serverSecretKey` with a fixed HKDF label, and its own audience claim.
 *
 * - **Session token**: user id, role, session epoch, and the user's data key; seven days.
 *   The cookie is the only place outside the database (where it is wrapped) that the data key
 *   exists between requests.
 * - **Known-device token**: user id and session epoch only; one year. It marks a browser that
 *   has signed in to that account before, so sign-in throttling can treat it separately from
 *   unknown browsers (see `throttle.ts`). It carries no key and grants no access.
 *
 * Opening never throws: any failure (wrong key, tampering, expiry, wrong audience, malformed
 * claims) returns null, and nothing about the token is logged.
 *
 * ## AUTH_SECRET rotation
 *
 * AUTH_SECRET protects cookies only; no stored data depends on it. Rotating it (replace the
 * value and redeploy) makes every existing session and known-device cookie fail to open, so
 * every user signs in again with their password, and nothing else changes. There is no
 * previous-secret fallback on purpose: the usual reason to rotate is a suspected leak, and
 * accepting the old secret would keep stolen cookies working until they expire.
 */
import { EncryptJWT, jwtDecrypt } from "jose";
import { z } from "zod";
import type { UserRole } from "@prisma/client";
import { asDataKey, type DataKey, type ServerSecretKey } from "@/lib/vault/crypto";

export const SESSION_MAX_AGE_SECONDS = 60 * 60 * 24 * 7;
export const KNOWN_DEVICE_MAX_AGE_SECONDS = 60 * 60 * 24 * 365;

const ISSUER = "portfolytics";
const SESSION_AUDIENCE = "portfolytics:session";
const KNOWN_DEVICE_AUDIENCE = "portfolytics:known-device";
/** Far above a real token (about 400 characters); refuse anything larger before parsing. */
const MAX_TOKEN_CHARS = 4096;
const ALGORITHMS = { keyManagementAlgorithms: ["dir"], contentEncryptionAlgorithms: ["A256GCM"] };

export interface SessionClaims {
  readonly userId: string;
  readonly role: UserRole;
  readonly epoch: number;
  readonly dataKey: DataKey;
}

export interface KnownDeviceClaims {
  readonly userId: string;
  readonly epoch: number;
}

const userIdSchema = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);
const epochSchema = z.number().int().min(0);

const sessionPayloadSchema = z.object({
  sub: userIdSchema,
  role: z.enum(["ADMIN", "USER"]),
  epoch: epochSchema,
  dk: z.string().regex(/^[A-Za-z0-9_-]{43}$/)
});

const knownDevicePayloadSchema = z.object({ sub: userIdSchema, epoch: epochSchema });

function seconds(now: Date): number {
  return Math.floor(now.getTime() / 1000);
}

async function encrypt(payload: Record<string, unknown>, subject: string, audience: string, maxAge: number, key: ServerSecretKey, now: Date) {
  const iat = seconds(now);
  return new EncryptJWT(payload)
    .setProtectedHeader({ alg: "dir", enc: "A256GCM" })
    .setSubject(subject)
    .setIssuer(ISSUER)
    .setAudience(audience)
    .setIssuedAt(iat)
    .setExpirationTime(iat + maxAge)
    .encrypt(key);
}

async function decrypt(token: string | undefined | null, audience: string, key: ServerSecretKey, now: Date) {
  if (typeof token !== "string" || token.length === 0 || token.length > MAX_TOKEN_CHARS) return null;
  try {
    const { payload } = await jwtDecrypt(token, key, {
      ...ALGORITHMS,
      issuer: ISSUER,
      audience,
      currentDate: now,
      requiredClaims: ["sub", "iat", "exp"]
    });
    return payload as Record<string, unknown>;
  } catch {
    return null;
  }
}

export async function sealSessionToken(claims: SessionClaims, key: ServerSecretKey, now = new Date()): Promise<string> {
  const dk = Buffer.from(claims.dataKey).toString("base64url");
  return encrypt({ role: claims.role, epoch: claims.epoch, dk }, claims.userId, SESSION_AUDIENCE, SESSION_MAX_AGE_SECONDS, key, now);
}

export async function openSessionToken(token: string | undefined | null, key: ServerSecretKey, now = new Date()): Promise<SessionClaims | null> {
  const payload = await decrypt(token, SESSION_AUDIENCE, key, now);
  if (!payload) return null;
  const parsed = sessionPayloadSchema.safeParse(payload);
  if (!parsed.success) return null;
  const raw = Buffer.from(parsed.data.dk, "base64url");
  if (raw.byteLength !== 32) return null;
  const dataKey = asDataKey(raw);
  raw.fill(0);
  return { userId: parsed.data.sub, role: parsed.data.role, epoch: parsed.data.epoch, dataKey };
}

export async function sealKnownDeviceToken(claims: KnownDeviceClaims, key: ServerSecretKey, now = new Date()): Promise<string> {
  return encrypt({ epoch: claims.epoch }, claims.userId, KNOWN_DEVICE_AUDIENCE, KNOWN_DEVICE_MAX_AGE_SECONDS, key, now);
}

export async function openKnownDeviceToken(token: string | undefined | null, key: ServerSecretKey, now = new Date()): Promise<KnownDeviceClaims | null> {
  const payload = await decrypt(token, KNOWN_DEVICE_AUDIENCE, key, now);
  if (!payload) return null;
  const parsed = knownDevicePayloadSchema.safeParse(payload);
  return parsed.success ? { userId: parsed.data.sub, epoch: parsed.data.epoch } : null;
}
