import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import { VaultCryptoError, secretsEqual, serverSecretKey, type ServerSecretPurpose } from "@/lib/vault/crypto";

// Synthetic test secret; never a real AUTH_SECRET.
const SECRET = "synthetic-auth-secret-for-tests-only-0123456789";

/** RFC 5869 HKDF with an empty salt and a 32-byte output, written out by hand. */
function referenceHkdf(ikm: Buffer, info: string): Buffer {
  const prk = createHmac("sha256", Buffer.alloc(32)).update(ikm).digest();
  return createHmac("sha256", prk).update(Buffer.concat([Buffer.from(info, "utf8"), Buffer.from([1])])).digest();
}

describe("serverSecretKey", () => {
  it("is HKDF-SHA256 of the secret with a per-purpose label", () => {
    for (const purpose of ["session-cookie", "known-device-cookie"] as const) {
      const expected = referenceHkdf(Buffer.from(SECRET, "utf8"), `portfolytics/v1/server-secret/${purpose}`);
      expect(serverSecretKey(SECRET, purpose).equals(expected)).toBe(true);
    }
  });

  it("regression vectors (cookies issued before a change would stop opening)", () => {
    expect(serverSecretKey(SECRET, "session-cookie").toString("hex")).toBe("c9fc9997c2f8afb05787d7a267a7dc08aad230e06b5952e95a9b0f91b456bad6");
    expect(serverSecretKey(SECRET, "known-device-cookie").toString("hex")).toBe("378ffb76e19b65ec61c60ad5615fc2e70b7a07a01119a9a01ca20f829948136a");
  });

  it("gives unrelated keys for different purposes and secrets", () => {
    const a = serverSecretKey(SECRET, "session-cookie");
    const b = serverSecretKey(SECRET, "known-device-cookie");
    const c = serverSecretKey(`${SECRET}x`, "session-cookie");
    expect(a.equals(b)).toBe(false);
    expect(a.equals(c)).toBe(false);
  });

  it("refuses a short secret or an unknown purpose", () => {
    expect(() => serverSecretKey("too-short", "session-cookie")).toThrow(VaultCryptoError);
    expect(() => serverSecretKey(SECRET, "payload" as ServerSecretPurpose)).toThrow(VaultCryptoError);
  });
});

describe("secretsEqual", () => {
  it("compares content, including different lengths", () => {
    expect(secretsEqual("invite-code-synthetic-1", "invite-code-synthetic-1")).toBe(true);
    expect(secretsEqual("invite-code-synthetic-1", "invite-code-synthetic-2")).toBe(false);
    expect(secretsEqual("short", "a-much-longer-value")).toBe(false);
    expect(secretsEqual("", "")).toBe(true);
    expect(secretsEqual(undefined as unknown as string, "x")).toBe(false);
  });
});
