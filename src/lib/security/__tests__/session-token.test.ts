import { CompactEncrypt, EncryptJWT } from "jose";
import { describe, expect, it } from "vitest";
import {
  KNOWN_DEVICE_MAX_AGE_SECONDS,
  SESSION_MAX_AGE_SECONDS,
  openKnownDeviceToken,
  openSessionToken,
  sealKnownDeviceToken,
  sealSessionToken
} from "@/lib/security/session-token";
import { generateSessionKey, serverSecretKey } from "@/lib/vault/crypto";

// Synthetic secrets only.
const KEY = serverSecretKey("synthetic-auth-secret-for-session-tests-0001", "session-cookie");
const OTHER_KEY = serverSecretKey("synthetic-auth-secret-for-session-tests-0002", "session-cookie");
const DEVICE_KEY = serverSecretKey("synthetic-auth-secret-for-session-tests-0001", "known-device-cookie");
const NOW = new Date("2026-11-28T12:00:00Z");

const SESSION_ID = "0192f3a4-5b6c-7d8e-9f01-23456789abcd";

function claims() {
  return { userId: "user-session-1", sessionId: SESSION_ID, epoch: 3, sessionKey: generateSessionKey() };
}

function flipChar(token: string, index: number): string {
  const c = token[index];
  return token.slice(0, index) + (c === "A" ? "B" : "A") + token.slice(index + 1);
}

describe("session token", () => {
  it("round-trips the user id, session id, epoch, and session key (and carries no data key)", async () => {
    const input = claims();
    const token = await sealSessionToken(input, KEY, NOW);
    const opened = await openSessionToken(token, KEY, NOW);
    expect(opened).not.toBeNull();
    expect(opened!.userId).toBe(input.userId);
    expect(opened!.sessionId).toBe(SESSION_ID);
    expect(opened!.epoch).toBe(3);
    expect(opened!.sessionKey.equals(input.sessionKey)).toBe(true);
    expect(Object.keys(opened!).sort()).toEqual(["epoch", "sessionId", "sessionKey", "userId"]);
  });

  it("is a dir/A256GCM JWE whose text does not contain the session key or user id", async () => {
    const input = claims();
    const token = await sealSessionToken(input, KEY, NOW);
    const header = JSON.parse(Buffer.from(token.split(".")[0], "base64url").toString());
    expect(header).toEqual({ alg: "dir", enc: "A256GCM" });
    expect(token.split(".")[1]).toBe("");
    expect(token).not.toContain(Buffer.from(input.sessionKey).toString("base64url"));
    expect(token).not.toContain(input.userId);
  });

  it("fails when any part is tampered with", async () => {
    const token = await sealSessionToken(claims(), KEY, NOW);
    const [header, , iv, ciphertext, tag] = token.split(".");
    const tampered = [
      flipChar(token, header.length + 3 + iv.length + 5),
      [header, "", iv, ciphertext, flipChar(tag, 2)].join("."),
      [header, "", flipChar(iv, 1), ciphertext, tag].join("."),
      token.slice(0, -1)
    ];
    for (const value of tampered) expect(await openSessionToken(value, KEY, NOW)).toBeNull();
  });

  it("fails under another AUTH_SECRET (a foreign cookie) and as a known-device token", async () => {
    const token = await sealSessionToken(claims(), KEY, NOW);
    expect(await openSessionToken(token, OTHER_KEY, NOW)).toBeNull();
    expect(await openKnownDeviceToken(token, DEVICE_KEY, NOW)).toBeNull();
    expect(await openKnownDeviceToken(token, KEY, NOW)).toBeNull();
  });

  it("expires after seven days", async () => {
    const token = await sealSessionToken(claims(), KEY, NOW);
    const justBefore = new Date(NOW.getTime() + (SESSION_MAX_AGE_SECONDS - 60) * 1000);
    const after = new Date(NOW.getTime() + (SESSION_MAX_AGE_SECONDS + 60) * 1000);
    expect(await openSessionToken(token, KEY, justBefore)).not.toBeNull();
    expect(await openSessionToken(token, KEY, after)).toBeNull();
  });

  it("refuses well-encrypted tokens with the wrong claims", async () => {
    const base = () =>
      new EncryptJWT({ sid: SESSION_ID, epoch: 0, sk: Buffer.alloc(32, 1).toString("base64url") })
        .setProtectedHeader({ alg: "dir", enc: "A256GCM" })
        .setIssuer("portfolytics")
        .setAudience("portfolytics:session")
        .setSubject("user-session-1")
        .setIssuedAt(Math.floor(NOW.getTime() / 1000))
        .setExpirationTime(Math.floor(NOW.getTime() / 1000) + 60);
    expect(await openSessionToken(await base().encrypt(KEY), KEY, NOW)).not.toBeNull();
    const variants = [
      base().setAudience("portfolytics:known-device"),
      base().setIssuer("someone-else"),
      base().setSubject("user with spaces"),
      // A session id that is not one the server makes.
      new EncryptJWT({ sid: "not-a-session-id", epoch: 0, sk: Buffer.alloc(32, 1).toString("base64url") })
        .setProtectedHeader({ alg: "dir", enc: "A256GCM" })
        .setIssuer("portfolytics")
        .setAudience("portfolytics:session")
        .setSubject("user-session-1")
        .setIssuedAt()
        .setExpirationTime("1m"),
      new EncryptJWT({ sid: SESSION_ID, epoch: 0, sk: Buffer.alloc(16, 1).toString("base64url") })
        .setProtectedHeader({ alg: "dir", enc: "A256GCM" })
        .setIssuer("portfolytics")
        .setAudience("portfolytics:session")
        .setSubject("user-session-1")
        .setIssuedAt()
        .setExpirationTime("1m"),
      // The old format, which carried the data key itself.
      new EncryptJWT({ role: "USER", epoch: 0, dk: Buffer.alloc(32, 1).toString("base64url") })
        .setProtectedHeader({ alg: "dir", enc: "A256GCM" })
        .setIssuer("portfolytics")
        .setAudience("portfolytics:session")
        .setSubject("user-session-1")
        .setIssuedAt()
        .setExpirationTime("1m"),
      // No expiry at all.
      new EncryptJWT({ sid: SESSION_ID, epoch: 0, sk: Buffer.alloc(32, 1).toString("base64url") })
        .setProtectedHeader({ alg: "dir", enc: "A256GCM" })
        .setIssuer("portfolytics")
        .setAudience("portfolytics:session")
        .setSubject("user-session-1")
        .setIssuedAt()
    ];
    for (const variant of variants) expect(await openSessionToken(await variant.encrypt(KEY), KEY, NOW)).toBeNull();
  });

  it("refuses other algorithms, garbage, and oversized input", async () => {
    const a128 = await new CompactEncrypt(new TextEncoder().encode("{}")).setProtectedHeader({ alg: "dir", enc: "A128GCM" }).encrypt(KEY.subarray(0, 16));
    expect(await openSessionToken(a128, KEY, NOW)).toBeNull();
    expect(await openSessionToken("not-a-token", KEY, NOW)).toBeNull();
    expect(await openSessionToken("", KEY, NOW)).toBeNull();
    expect(await openSessionToken(undefined, KEY, NOW)).toBeNull();
    expect(await openSessionToken("a".repeat(5000), KEY, NOW)).toBeNull();
  });
});

describe("known-device token", () => {
  it("round-trips the user id and epoch for a year, and carries no key", async () => {
    const token = await sealKnownDeviceToken({ userId: "user-session-1", epoch: 2 }, DEVICE_KEY, NOW);
    expect(await openKnownDeviceToken(token, DEVICE_KEY, NOW)).toEqual({ userId: "user-session-1", epoch: 2 });
    expect(await openSessionToken(token, KEY, NOW)).toBeNull();
    const later = new Date(NOW.getTime() + (KNOWN_DEVICE_MAX_AGE_SECONDS + 60) * 1000);
    expect(await openKnownDeviceToken(token, DEVICE_KEY, later)).toBeNull();
  });
});
