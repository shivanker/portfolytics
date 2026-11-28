import { createHmac, randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  DEFAULT_MAX_INFLATED_BYTES,
  PayloadAad,
  SCRYPT_DEFAULTS,
  VaultCryptoError,
  asDataKey,
  authVerifierMatches,
  asSessionKey,
  blindIndex,
  generateSessionKey,
  deriveVaultKeys,
  derivePasswordKeys,
  generateDataKey,
  generateRecoveryCode,
  generateSalt,
  generateUserKeyPair,
  internalsForTesting,
  kdfParamsBelowDefaults,
  open,
  openWithPrivateKey,
  parseKdfParams,
  parseRecoveryCode,
  payloadAad,
  recoveryKey,
  seal,
  sealToPublicKey,
  unwrapKey,
  wrapKey,
  type BlindIndexDomain,
  type KdfParams,
  type PasswordWrappingKey,
  type PayloadBinding,
  type UserPrivateKey,
  type VaultCryptoErrorCode,
  prepareIndexKey,
  preparePayloadKey
} from "@/lib/vault/crypto";

// All keys and values here are synthetic test constants.

const hex = (value: string) => Buffer.from(value.replace(/\s+/g, ""), "hex");
const seq = (start: number, length = 32) => Buffer.from(Array.from({ length }, (_, i) => (start + i) & 0xff));

const FAST: KdfParams = { kdf: "scrypt", N: 1024, r: 8, p: 1 };
const TINY: KdfParams = { kdf: "scrypt", N: 16, r: 1, p: 1 };

const FIXED_DATA_KEY = asDataKey(seq(0x00));
const FIXED_VAULT_KEYS = deriveVaultKeys(FIXED_DATA_KEY);
const FIXED_BINDING: PayloadBinding = { table: "Transaction", column: "payload", rowId: "row_test_1", userId: "user_test_1" };
const FIXED_PLAINTEXT = Buffer.from("synthetic payload v1: 12.3400 units", "utf8");

function expectCryptoError(fn: () => unknown, code: VaultCryptoErrorCode): VaultCryptoError {
  let caught: unknown;
  try {
    fn();
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(VaultCryptoError);
  expect((caught as VaultCryptoError).code).toBe(code);
  return caught as VaultCryptoError;
}

async function expectCryptoRejection(promise: Promise<unknown>, code: VaultCryptoErrorCode): Promise<void> {
  await expect(promise).rejects.toBeInstanceOf(VaultCryptoError);
  await expect(promise).rejects.toMatchObject({ code });
}

function flipBit(buffer: Buffer, byteIndex: number, bit: number): Buffer {
  const copy = Buffer.from(buffer);
  copy[byteIndex] ^= 1 << bit;
  return copy;
}

/** RFC 5869 HKDF-SHA256 written directly from HMAC, independent of the module under test. */
function referenceHkdf(ikm: Buffer, salt: Buffer, info: Buffer, length: number): Buffer {
  const prk = createHmac("sha256", salt.byteLength > 0 ? salt : Buffer.alloc(32)).update(ikm).digest();
  const blocks: Buffer[] = [];
  let previous = Buffer.alloc(0);
  for (let i = 1; Buffer.concat(blocks).byteLength < length; i += 1) {
    previous = createHmac("sha256", prk).update(Buffer.concat([previous, info, Buffer.from([i])])).digest();
    blocks.push(previous);
  }
  return Buffer.concat(blocks).subarray(0, length);
}

describe("published vectors", () => {
  it("scrypt matches RFC 7914 section 12", async () => {
    const vectors: Array<[string, string, KdfParams, string]> = [
      [
        "",
        "",
        { kdf: "scrypt", N: 16, r: 1, p: 1 },
        `77d6576238657b203b19ca42c18a0497f16b4844e3074ae8dfdffa3fede21442
         fcd0069ded0948f8326a753a0fc81f17e8d3e0fb2e0d3628cf35e20c38d18906`
      ],
      [
        "password",
        "NaCl",
        { kdf: "scrypt", N: 1024, r: 8, p: 16 },
        `fdbabe1c9d3472007856e7190d01e9fe7c6ad7cbc8237830e77376634b373162
         2eaf30d92e22a3886ff109279d9830dac727afb94a83ee6d8360cbdfa2cc0640`
      ],
      [
        "pleaseletmein",
        "SodiumChloride",
        { kdf: "scrypt", N: 16384, r: 8, p: 1 },
        `7023bdcb3afd7348461c06cd81fd38ebfda8fbba904f8e3ea9b543f6545da1f2
         d5432955613f0fcf62d49705242a9af9e61e85dc0d651e40dfcf017b45575887`
      ]
    ];
    for (const [password, salt, params, expected] of vectors) {
      const derived = await internalsForTesting.scryptMasterKey(Buffer.from(password), Buffer.from(salt), params);
      expect(derived.toString("hex")).toBe(hex(expected).toString("hex"));
    }
  });

  it("the reference HKDF used below matches RFC 5869 test cases 1 to 3", () => {
    const ikm = Buffer.alloc(22, 0x0b);
    expect(referenceHkdf(ikm, seq(0x00, 13), seq(0xf0, 10), 42).toString("hex")).toBe(
      "3cb25f25faacd57a90434f64d0362f2a2d2d0a90cf1a5a4c5db02d56ecc4c5bf34007208d5b887185865"
    );
    expect(referenceHkdf(seq(0x00, 80), seq(0x60, 80), seq(0xb0, 80), 82).toString("hex")).toBe(
      hex(`b11e398dc80327a1c8e7f78c596a49344f012eda2d4efad8a050cc4c19afa97c
           59045a99cac7827271cb41c65e590e09da3275600c2f09b8367793a9aca3db71
           cc30c58179ec3e87c14c01d5c1f3434f1d87`).toString("hex")
    );
    expect(referenceHkdf(ikm, Buffer.alloc(0), Buffer.alloc(0), 42).toString("hex")).toBe(
      "8da4e775a563c18f715f802a063c5a31b8a11f5c5ee1879ec3454e5f3c738d2d9d201395faa4b61a96c8"
    );
  });

  it("deriveVaultKeys is HKDF-SHA256 with an empty salt and the documented labels", () => {
    const info = (label: string) => Buffer.from(label, "utf8");
    const empty = Buffer.alloc(0);
    expect(FIXED_VAULT_KEYS.payloadKey.equals(referenceHkdf(FIXED_DATA_KEY, empty, info("portfolytics/v1/payload-key"), 32))).toBe(true);
    expect(FIXED_VAULT_KEYS.indexKey.equals(referenceHkdf(FIXED_DATA_KEY, empty, info("portfolytics/v1/blind-index-key"), 32))).toBe(true);
    expect(
      FIXED_VAULT_KEYS.privateKeyWrappingKey.equals(
        referenceHkdf(FIXED_DATA_KEY, empty, info("portfolytics/v1/private-key-wrapping-key"), 32)
      )
    ).toBe(true);
  });

  it("recoveryKey is HKDF-SHA256 of the code's 20 bytes with the recovery salt", () => {
    const code = "0123-4567-89AB-CDEF-GHJK-MNPQ-RSTV-WXYZ";
    const salt = seq(0x80, 16);
    const expected = referenceHkdf(parseRecoveryCode(code), salt, Buffer.from("portfolytics/v1/recovery-key"), 32);
    expect(recoveryKey(code, salt).equals(expected)).toBe(true);
  });

  it("the blind index is HMAC-SHA256 over the documented length-prefixed fields, truncated to 16 bytes", () => {
    const message = internalsForTesting.encodeFields(["portfolytics/blind-index/v1", "instrument", "s", "instr_test_1"]);
    const expected = createHmac("sha256", FIXED_VAULT_KEYS.indexKey).update(message).digest().subarray(0, 16);
    expect(blindIndex(FIXED_VAULT_KEYS.indexKey, "instrument", "instr_test_1")).toBe(expected.toString("base64url"));
  });
});

describe("regression vectors (stored data depends on these formats never changing)", () => {
  it("derived subkeys", () => {
    expect(FIXED_VAULT_KEYS.payloadKey.toString("hex")).toBe("8637164398674d6837cc5d8b0254e5b1a00cc321b41ec9e894e770a4a59fe6c8");
    expect(FIXED_VAULT_KEYS.indexKey.toString("hex")).toBe("15fbaa0de60ef9409e26849e6467deacc42750a2b473ea0c0051f91e0bbe8409");
    expect(FIXED_VAULT_KEYS.privateKeyWrappingKey.toString("hex")).toBe(
      "68a5ca20e412d9b7fea0368e85c1ae6a6cea3ddffc342e9860190745bd2eabea"
    );
  });

  it("password keys", async () => {
    const keys = await derivePasswordKeys("correct horse battery staple", seq(0xa0, 16), FAST);
    expect(keys.authVerifierHash.toString("hex")).toBe("476a43feb6bf9f6f3d52253849fa08aab6900063639af5d4c31824525c727a33");
    expect(keys.wrappingKey.toString("hex")).toBe("13d7317ad019a4b6994f3c210f20303a902301f7af60bc990941c474bc669f85");
  });

  it("a stored wrapped data key still unwraps", () => {
    const wrapped = hex(
      `0215c4f2a72a5fc763d63f0b24de8190e59e0b1449d700ab696e8a89b1bc8dbbc90ca66093a0469e62cfb9d535
       94b5c50bc7801a880ff790f7a978670b`
    );
    const key = unwrapKey(seq(0x40) as PasswordWrappingKey, wrapped, { purpose: "data-key:password", userId: "user_test_1" });
    expect(key.equals(FIXED_DATA_KEY)).toBe(true);
  });

  // WP9 (review finding 9): the session row's wrapped data key. A new purpose; no existing format changed.
  it("a stored session-wrapped data key still unwraps, and only for its purpose and user", () => {
    const wrapped = hex(
      `0261045c7ee4b50c9be3025d41b8eee1c1c1d7068a3404e22a3d09706e7d92ee3c9b24f73b5438641260981dcbce2859d5ec23cab84eb3bfe19c7a9541`
    );
    const sessionKey = asSessionKey(seq(0x60));
    expect(unwrapKey(sessionKey, wrapped, { purpose: "data-key:session", userId: "user_test_1" }).equals(FIXED_DATA_KEY)).toBe(true);
    expectCryptoError(() => unwrapKey(sessionKey as never, wrapped, { purpose: "data-key:password", userId: "user_test_1" }), "DECRYPT_FAILED");
    expectCryptoError(() => unwrapKey(sessionKey, wrapped, { purpose: "data-key:session", userId: "user_test_2" }), "DECRYPT_FAILED");
    expectCryptoError(() => unwrapKey(asSessionKey(seq(0x61)), wrapped, { purpose: "data-key:session", userId: "user_test_1" }), "DECRYPT_FAILED");
    expect(generateSessionKey()).toHaveLength(32);
    expect(generateSessionKey().equals(generateSessionKey())).toBe(false);
  });

  it("stored payloads (plain and compressed) still open", () => {
    const aad = payloadAad(FIXED_BINDING);
    const plain = hex(
      `018a1ea74911cfb10f1d46abbb947ddae9764f51354dcabc1271fe03338c2af8729611d374c3ac28bc0b844b539c
       7d744d50041c7d5b13b40b49c69f2165e0fa`
    );
    const compressed = hex(
      `81bb89c15acefe5e22a8a9d87f4bf7c90fadc1f01112571952f3a0be31368b3b8d2405690e98c0214ae8d71609
       3d868facdf8839ef409f3474cc5b5b1a62b9095c92`
    );
    expect(open(FIXED_VAULT_KEYS.payloadKey, plain, aad).equals(FIXED_PLAINTEXT)).toBe(true);
    expect(open(FIXED_VAULT_KEYS.payloadKey, compressed, aad).equals(FIXED_PLAINTEXT)).toBe(true);
  });

  it("a stored sealed box opens with the RFC 7748 section 6.1 key pair", () => {
    // Bob's private key from RFC 7748; the box was sealed to Bob's published public key, so
    // this also proves raw keys use the RFC 7748 encoding.
    const bobPrivate = hex("5dab087e624a8a4b79e17f8b83800ee66f3bb1292618b6fd1c2f8b27ff88e0eb") as UserPrivateKey;
    const box = hex(
      `031a280b43bda5b0ba6730be631da8f19ee71b080f3ef23f896974b6e3e42f2a230a4af0d7807aa07d57268100
       553f6a8618e3ca54ffad047f048a2be7a6c39cfee99897edc02e2eed45e35b511eeb362980c21b1c866676f440
       a79bea6a48ba`
    );
    expect(openWithPrivateKey(bobPrivate, box, { purpose: "inbox", userId: "user_test_1" }).equals(FIXED_PLAINTEXT)).toBe(true);
  });

  it("blind indexes", () => {
    const cases: Array<[BlindIndexDomain, string, string]> = [
      ["instrument", "instr_test_1", "6Ho3ZtCZVf03h2EQozjCsA"],
      ["import-identity", "acct:2024-01-02:BUY:10", "dYaJ77VNPtLOeQUGIKXLcg"],
      ["account-identity", "synthetic-broker:ACC-0001", "BPYEgf6lAJWiTInZ73eIqQ"],
      ["content-identity", "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855", "vSvIni67CGP1_xomjWilTg"],
      ["valuation-fingerprint", "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855", "uf2KktIikH9u0fgR8W8ACg"],
      ["debug-window", "user_test_1|2026-01-02T03:04:05.000Z", "dQ_v_tRmhWO_8-WPpXzbqg"]
    ];
    for (const [domain, value, expected] of cases) expect(blindIndex(FIXED_VAULT_KEYS.indexKey, domain, value)).toBe(expected);
    expect(blindIndex(FIXED_VAULT_KEYS.indexKey, "content-identity", Buffer.from("instr_test_1"))).toBe("2POf-2GkP4mfHmG9noiVKQ");
  });

  it("recovery code parsing", () => {
    expect(parseRecoveryCode("0123-4567-89AB-CDEF-GHJK-MNPQ-RSTV-WXYZ").toString("hex")).toBe(
      "00443214c74254b635cf84653a56d7c675be77df"
    );
    expect(recoveryKey("0123-4567-89AB-CDEF-GHJK-MNPQ-RSTV-WXYZ", seq(0x80, 16)).toString("hex")).toBe(
      "a4ece5cde36bbbe9f843415159a72cbf3abd555d4931578f3ef3639a515bb468"
    );
  });
});

describe("derivePasswordKeys", () => {
  it("is deterministic and splits the 64-byte scrypt output", async () => {
    const salt = generateSalt();
    const a = await derivePasswordKeys("synthetic-password", salt, FAST);
    const b = await derivePasswordKeys("synthetic-password", salt, FAST);
    expect(a.authVerifierHash.equals(b.authVerifierHash)).toBe(true);
    expect(a.wrappingKey.equals(b.wrappingKey)).toBe(true);
    expect(a.authVerifierHash).toHaveLength(32);
    expect(a.wrappingKey).toHaveLength(32);
    expect(a.params).toEqual(FAST);
  });

  it("honours the parameters it is given", async () => {
    const salt = generateSalt();
    const tiny = await derivePasswordKeys("synthetic-password", salt, TINY);
    const fast = await derivePasswordKeys("synthetic-password", salt, FAST);
    const otherR = await derivePasswordKeys("synthetic-password", salt, { ...TINY, r: 2 });
    const otherP = await derivePasswordKeys("synthetic-password", salt, { ...TINY, p: 2 });
    const all = [tiny, fast, otherR, otherP].map((keys) => keys.wrappingKey.toString("hex"));
    expect(new Set(all).size).toBe(4);
    expect(tiny.params).toEqual(TINY);
    expect(otherP.params).toEqual({ ...TINY, p: 2 });
    const master = await internalsForTesting.scryptMasterKey(Buffer.from("synthetic-password"), salt, FAST);
    expect(fast.wrappingKey.equals(master.subarray(32))).toBe(true);
  });

  it("differs by password and by salt", async () => {
    const salt = generateSalt();
    const base = await derivePasswordKeys("synthetic-password", salt, TINY);
    const otherPassword = await derivePasswordKeys("synthetic-passwore", salt, TINY);
    const otherSalt = await derivePasswordKeys("synthetic-password", generateSalt(), TINY);
    expect(base.wrappingKey.equals(otherPassword.wrappingKey)).toBe(false);
    expect(base.wrappingKey.equals(otherSalt.wrappingKey)).toBe(false);
    expect(base.authVerifierHash.equals(otherPassword.authVerifierHash)).toBe(false);
  });

  it("normalises the password to NFC", async () => {
    const salt = generateSalt();
    const composed = await derivePasswordKeys("café-synthetic", salt, TINY);
    const decomposed = await derivePasswordKeys("café-synthetic", salt, TINY);
    expect(composed.wrappingKey.equals(decomposed.wrappingKey)).toBe(true);
  });

  it("rejects empty or oversized passwords and short salts", async () => {
    await expectCryptoRejection(derivePasswordKeys("", generateSalt(), TINY), "INVALID_INPUT");
    await expectCryptoRejection(derivePasswordKeys("x".repeat(4097), generateSalt(), TINY), "INVALID_INPUT");
    await expectCryptoRejection(derivePasswordKeys("synthetic", Buffer.alloc(15), TINY), "INVALID_INPUT");
    await expectCryptoRejection(derivePasswordKeys(42 as unknown as string, generateSalt(), TINY), "INVALID_INPUT");
  });

  it("rejects malformed or excessive parameters", async () => {
    const bad: unknown[] = [
      { kdf: "scrypt", N: 1000, r: 8, p: 1 },
      { kdf: "scrypt", N: 1, r: 8, p: 1 },
      { kdf: "scrypt", N: 2 ** 21, r: 1, p: 1 },
      { kdf: "scrypt", N: 2 ** 18, r: 16, p: 1 },
      { kdf: "scrypt", N: 1024, r: 0, p: 1 },
      { kdf: "scrypt", N: 1024, r: 8, p: 17 },
      { kdf: "scrypt", N: 1024, r: 8.5, p: 1 },
      { kdf: "argon2id", N: 1024, r: 8, p: 1 },
      null,
      "scrypt"
    ];
    for (const params of bad) {
      await expectCryptoRejection(derivePasswordKeys("synthetic", generateSalt(), params as KdfParams), "INVALID_KDF_PARAMS");
      expectCryptoError(() => parseKdfParams(params), "INVALID_KDF_PARAMS");
    }
  });

  it("uses the production default when no parameters are given (one real 128 MiB derivation)", async () => {
    expect(SCRYPT_DEFAULTS).toEqual({ kdf: "scrypt", N: 131072, r: 8, p: 1 });
    expect(Object.isFrozen(SCRYPT_DEFAULTS)).toBe(true);
    const keys = await derivePasswordKeys("synthetic-password", generateSalt());
    expect(keys.params).toEqual(SCRYPT_DEFAULTS);
    expect(keys.wrappingKey).toHaveLength(32);
    // Raising N to 2^18 must stay possible.
    expect(internalsForTesting.scryptMaxmem({ kdf: "scrypt", N: 2 ** 18, r: 8, p: 1 })).toBeGreaterThan(128 * 2 ** 18 * 8);
  }, 20_000);

  it("reports parameters weaker than the default", () => {
    expect(kdfParamsBelowDefaults(FAST)).toBe(true);
    expect(kdfParamsBelowDefaults(SCRYPT_DEFAULTS)).toBe(false);
    expect(kdfParamsBelowDefaults({ kdf: "scrypt", N: 2 ** 18, r: 8, p: 1 })).toBe(false);
    expect(parseKdfParams({ kdf: "scrypt", N: 2 ** 17, r: 8, p: 1, extra: true })).toEqual(SCRYPT_DEFAULTS);
  });
});

describe("authVerifierMatches", () => {
  it("compares hashes", async () => {
    const salt = generateSalt();
    const stored = (await derivePasswordKeys("synthetic-password", salt, TINY)).authVerifierHash;
    const right = (await derivePasswordKeys("synthetic-password", salt, TINY)).authVerifierHash;
    const wrong = (await derivePasswordKeys("synthetic-wrong", salt, TINY)).authVerifierHash;
    expect(authVerifierMatches(stored, right)).toBe(true);
    expect(authVerifierMatches(stored, wrong)).toBe(false);
    expect(authVerifierMatches(stored, right.subarray(0, 31))).toBe(false);
    expect(authVerifierMatches(Buffer.alloc(0), Buffer.alloc(0))).toBe(false);
  });
});

describe("data key wrapping", () => {
  it("round-trips for every purpose", async () => {
    const dataKey = generateDataKey();
    const { wrappingKey } = await derivePasswordKeys("synthetic-password", generateSalt(), TINY);
    const recovery = recoveryKey(generateRecoveryCode(), generateSalt());
    const { privateKeyWrappingKey } = deriveVaultKeys(dataKey);
    const { privateKey } = generateUserKeyPair();

    const byPassword = wrapKey(wrappingKey, dataKey, { purpose: "data-key:password", userId: "user_a" });
    const byRecovery = wrapKey(recovery, dataKey, { purpose: "data-key:recovery", userId: "user_a" });
    const priv = wrapKey(privateKeyWrappingKey, privateKey, { purpose: "user-private-key", userId: "user_a" });
    expect(byPassword).toHaveLength(61);
    expect(unwrapKey(wrappingKey, byPassword, { purpose: "data-key:password", userId: "user_a" }).equals(dataKey)).toBe(true);
    expect(unwrapKey(recovery, byRecovery, { purpose: "data-key:recovery", userId: "user_a" }).equals(dataKey)).toBe(true);
    expect(unwrapKey(privateKeyWrappingKey, priv, { purpose: "user-private-key", userId: "user_a" }).equals(privateKey)).toBe(true);
    expect(byPassword.equals(wrapKey(wrappingKey, dataKey, { purpose: "data-key:password", userId: "user_a" }))).toBe(false);
  });

  it("fails with the wrong key, purpose, or user", () => {
    const dataKey = generateDataKey();
    const kek = seq(0x40) as PasswordWrappingKey;
    const wrapped = wrapKey(kek, dataKey, { purpose: "data-key:password", userId: "user_a" });
    expectCryptoError(
      () => unwrapKey(seq(0x41) as PasswordWrappingKey, wrapped, { purpose: "data-key:password", userId: "user_a" }),
      "DECRYPT_FAILED"
    );
    expectCryptoError(
      () => unwrapKey(kek as never, wrapped, { purpose: "data-key:recovery", userId: "user_a" }),
      "DECRYPT_FAILED"
    );
    expectCryptoError(() => unwrapKey(kek, wrapped, { purpose: "data-key:password", userId: "user_b" }), "DECRYPT_FAILED");
  });

  it("fails on any single-bit change", () => {
    const kek = seq(0x40) as PasswordWrappingKey;
    const binding = { purpose: "data-key:password", userId: "user_a" } as const;
    const wrapped = wrapKey(kek, generateDataKey(), binding);
    for (let i = 0; i < wrapped.length; i += 1) {
      for (let bit = 0; bit < 8; bit += 1) {
        expect(() => unwrapKey(kek, flipBit(wrapped, i, bit), binding)).toThrow(VaultCryptoError);
      }
    }
    expectCryptoError(() => unwrapKey(kek, wrapped.subarray(0, 60), binding), "MALFORMED_ENVELOPE");
  });

  it("validates inputs", () => {
    expectCryptoError(() => wrapKey(Buffer.alloc(16) as PasswordWrappingKey, generateDataKey(), { purpose: "data-key:password", userId: "u" }), "INVALID_KEY");
    expectCryptoError(() => wrapKey(seq(0) as PasswordWrappingKey, generateDataKey(), { purpose: "data-key:password", userId: "" }), "INVALID_INPUT");
    expectCryptoError(
      () => wrapKey(seq(0) as PasswordWrappingKey, generateDataKey(), { purpose: "other" as "data-key:password", userId: "u" }),
      "INVALID_INPUT"
    );
    expectCryptoError(() => asDataKey(Buffer.alloc(31)), "INVALID_KEY");
  });

  it("asDataKey copies its input", () => {
    const source = seq(0x10);
    const key = asDataKey(source);
    source.fill(0);
    expect(key.equals(seq(0x10))).toBe(true);
  });
});

describe("recovery codes", () => {
  it("are 160 bits in 8 groups of 4 Crockford base32 symbols", () => {
    const seen = new Set<string>();
    for (let i = 0; i < 200; i += 1) {
      const code = generateRecoveryCode();
      expect(code).toMatch(/^[0-9A-HJKMNP-TV-Z]{4}(-[0-9A-HJKMNP-TV-Z]{4}){7}$/);
      expect(parseRecoveryCode(code)).toHaveLength(20);
      seen.add(code);
    }
    expect(seen.size).toBe(200);
  });

  it("parse tolerantly", () => {
    const code = generateRecoveryCode();
    const bytes = parseRecoveryCode(code);
    const variants = [
      code.toLowerCase(),
      code.replace(/-/g, ""),
      code.replace(/-/g, " "),
      `  ${code.replace(/-/g, "_")}\n`,
      code.replace(/0/g, "O").replace(/1/g, "l"),
      code.replace(/1/g, "I").toLowerCase()
    ];
    for (const variant of variants) expect(parseRecoveryCode(variant).equals(bytes)).toBe(true);
    const salt = generateSalt();
    expect(recoveryKey(variants[4], salt).equals(recoveryKey(code, salt))).toBe(true);
  });

  it("reject malformed input", () => {
    const code = generateRecoveryCode();
    const bad = ["", code.slice(0, -1), `${code}A`, code.replace(/^./, "U"), code.replace(/^./, "*"), "x".repeat(300)];
    for (const input of bad) expectCryptoError(() => parseRecoveryCode(input), "INVALID_RECOVERY_CODE");
    expectCryptoError(() => recoveryKey("not-a-code", generateSalt()), "INVALID_RECOVERY_CODE");
    expectCryptoError(() => recoveryKey(code, Buffer.alloc(8)), "INVALID_INPUT");
  });

  it("give different keys for different codes or salts", () => {
    const code = generateRecoveryCode();
    const salt = generateSalt();
    expect(recoveryKey(code, salt).equals(recoveryKey(generateRecoveryCode(), salt))).toBe(false);
    expect(recoveryKey(code, salt).equals(recoveryKey(code, generateSalt()))).toBe(false);
  });
});

describe("deriveVaultKeys", () => {
  it("gives three distinct 32-byte keys, stable per data key and different across data keys", () => {
    const dataKey = generateDataKey();
    const a = deriveVaultKeys(dataKey);
    const b = deriveVaultKeys(dataKey);
    const c = deriveVaultKeys(generateDataKey());
    expect(a.payloadKey.equals(b.payloadKey) && a.indexKey.equals(b.indexKey)).toBe(true);
    expect(new Set([a.payloadKey, a.indexKey, a.privateKeyWrappingKey, dataKey].map((k) => k.toString("hex"))).size).toBe(4);
    expect(a.payloadKey.equals(c.payloadKey)).toBe(false);
    for (const key of Object.values(a)) expect(key).toHaveLength(32);
  });

  it("rejects a key of the wrong length", () => {
    expectCryptoError(() => deriveVaultKeys(Buffer.alloc(16) as never), "INVALID_KEY");
  });
});

describe("seal and open", () => {
  const { payloadKey } = deriveVaultKeys(generateDataKey());
  const binding: PayloadBinding = { table: "Transaction", column: "payload", rowId: "row_1", userId: "user_a" };

  it("round-trips, compressed or not, with a fresh nonce each time", () => {
    const aad = payloadAad(binding);
    for (const plaintext of [Buffer.alloc(0), Buffer.from("synthetic"), randomBytes(100_000), Buffer.alloc(200_000, 7)]) {
      for (const compress of [false, true]) {
        const sealed = seal(payloadKey, plaintext, aad, { compress });
        expect(open(payloadKey, sealed, aad).equals(plaintext)).toBe(true);
        expect(sealed[0]).toBe(compress ? 0x81 : 0x01);
      }
    }
    const once = seal(payloadKey, FIXED_PLAINTEXT, aad);
    const twice = seal(payloadKey, FIXED_PLAINTEXT, aad);
    expect(once.equals(twice)).toBe(false);
    expect(once.subarray(1, 13).equals(twice.subarray(1, 13))).toBe(false);
    expect(once).toHaveLength(1 + 12 + FIXED_PLAINTEXT.length + 16);
    expect(seal(payloadKey, Buffer.alloc(200_000, 7), aad, { compress: true }).length).toBeLessThan(2_000);
  });

  it("accepts a Uint8Array that is not a Buffer", () => {
    const aad = payloadAad(binding);
    const bytes = new Uint8Array([1, 2, 3, 4]);
    expect(open(payloadKey, new Uint8Array(seal(payloadKey, bytes, aad)), aad).equals(Buffer.from(bytes))).toBe(true);
  });

  it("fails on a bit flip anywhere: header, nonce, ciphertext, or tag", () => {
    const aad = payloadAad(binding);
    for (const compress of [false, true]) {
      const sealed = seal(payloadKey, Buffer.from("synthetic tamper target"), aad, { compress });
      const regions = { header: [0], nonce: [1, 6, 12], ciphertext: [13, 20], tag: [sealed.length - 16, sealed.length - 1] };
      for (const indices of Object.values(regions)) {
        for (const index of indices) {
          for (let bit = 0; bit < 8; bit += 1) {
            expect(() => open(payloadKey, flipBit(sealed, index, bit), aad)).toThrow(VaultCryptoError);
          }
        }
      }
      // Every byte, every bit.
      for (let index = 0; index < sealed.length; index += 1) {
        expect(() => open(payloadKey, flipBit(sealed, index, index % 8), aad)).toThrow(VaultCryptoError);
      }
    }
  });

  it("authenticates the compression flag rather than trusting it", () => {
    const aad = payloadAad(binding);
    const plain = seal(payloadKey, Buffer.from("synthetic"), aad);
    const compressed = seal(payloadKey, Buffer.from("synthetic"), aad, { compress: true });
    expectCryptoError(() => open(payloadKey, flipBit(plain, 0, 7), aad), "DECRYPT_FAILED");
    expectCryptoError(() => open(payloadKey, flipBit(compressed, 0, 7), aad), "DECRYPT_FAILED");
    expectCryptoError(() => open(payloadKey, flipBit(plain, 0, 1), aad), "UNSUPPORTED_FORMAT");
  });

  it("fails when any part of the binding differs: table, column, row, or user", () => {
    const sealed = seal(payloadKey, Buffer.from("synthetic"), payloadAad(binding));
    const others: PayloadBinding[] = [
      { ...binding, table: "Account" },
      { ...binding, column: "metadata" },
      { ...binding, rowId: "row_2" },
      { ...binding, userId: "user_b" },
      // Moving characters across field boundaries must not produce the same AAD.
      { ...binding, rowId: "row_1u", userId: "ser_a" }
    ];
    for (const other of others) expectCryptoError(() => open(payloadKey, sealed, payloadAad(other)), "DECRYPT_FAILED");
  });

  it("fails with another user's key", () => {
    const aad = payloadAad(binding);
    const sealed = seal(payloadKey, Buffer.from("synthetic"), aad);
    const other = deriveVaultKeys(generateDataKey()).payloadKey;
    expectCryptoError(() => open(other, sealed, aad), "DECRYPT_FAILED");
  });

  it("does not open a wrapped key or a sealed box as a payload", () => {
    const aad = payloadAad(binding);
    const wrapped = wrapKey(payloadKey as never, generateDataKey(), { purpose: "data-key:password", userId: "user_a" });
    expectCryptoError(() => open(payloadKey, wrapped, aad), "UNSUPPORTED_FORMAT");
    const box = sealToPublicKey(generateUserKeyPair().publicKey, Buffer.from("synthetic"), { purpose: "inbox", userId: "user_a" });
    expectCryptoError(() => open(payloadKey, box, aad), "UNSUPPORTED_FORMAT");
    expectCryptoError(() => open(payloadKey, Buffer.alloc(28, 1), aad), "MALFORMED_ENVELOPE");
  });

  it("rejects a compression bomb", () => {
    const aad = payloadAad(binding);
    const bomb = seal(payloadKey, Buffer.alloc(16 * 1024 * 1024), aad, { compress: true });
    expect(bomb.length).toBeLessThan(64 * 1024);
    expectCryptoError(() => open(payloadKey, bomb, aad, { maxInflatedBytes: 1024 * 1024 }), "INFLATE_LIMIT_EXCEEDED");
    expect(open(payloadKey, bomb, aad, { maxInflatedBytes: 16 * 1024 * 1024 })).toHaveLength(16 * 1024 * 1024);
    expectCryptoError(() => open(payloadKey, bomb, aad, { maxInflatedBytes: 0 }), "INVALID_INPUT");
  });

  it("applies a 64 MiB inflate limit by default", () => {
    expect(DEFAULT_MAX_INFLATED_BYTES).toBe(64 * 1024 * 1024);
    const aad = payloadAad(binding);
    const bomb = seal(payloadKey, Buffer.alloc(DEFAULT_MAX_INFLATED_BYTES + 1), aad, { compress: true });
    expectCryptoError(() => open(payloadKey, bomb, aad), "INFLATE_LIMIT_EXCEEDED");
  }, 20_000);

  it("only accepts an AAD built by payloadAad, from a valid binding", () => {
    const fake = { bytes: Buffer.from("x") } as unknown as PayloadAad;
    expectCryptoError(() => seal(payloadKey, Buffer.from("synthetic"), fake), "INVALID_INPUT");
    expectCryptoError(() => open(payloadKey, Buffer.alloc(40), fake), "INVALID_INPUT");
    const bad: unknown[] = [
      { ...binding, table: "" },
      { ...binding, table: "Trans action" },
      { ...binding, column: "1payload" },
      { ...binding, rowId: "" },
      { ...binding, userId: "user a" },
      { ...binding, userId: undefined },
      { ...binding, rowId: "r".repeat(129) },
      null
    ];
    for (const binding of bad) expectCryptoError(() => payloadAad(binding as PayloadBinding), "INVALID_INPUT");
    expect(JSON.stringify({ aad: payloadAad(binding) })).toBe('{"aad":"[PayloadAad]"}');
  });

  it("rejects keys of the wrong length and non-byte plaintext", () => {
    const aad = payloadAad(binding);
    expectCryptoError(() => seal(Buffer.alloc(16) as never, Buffer.from("x"), aad), "INVALID_KEY");
    expectCryptoError(() => seal(payloadKey, "synthetic" as unknown as Buffer, aad), "INVALID_INPUT");
  });

  it("type-checks against misuse", () => {
    const { indexKey } = deriveVaultKeys(generateDataKey());
    const aad = payloadAad(binding);
    // These lines exist for `npm run typecheck`; each must be a compile error.
    const misuse = () => {
      // @ts-expect-error an index key is not a payload key
      seal(indexKey, Buffer.from("x"), aad);
      // @ts-expect-error a plain binding is not an AAD
      seal(payloadKey, Buffer.from("x"), binding);
      // @ts-expect-error a raw Buffer is not a payload key
      open(Buffer.alloc(32), Buffer.alloc(40), aad);
      // @ts-expect-error the recovery purpose needs a RecoveryKey, not a PasswordWrappingKey
      wrapKey(seq(0) as PasswordWrappingKey, generateDataKey(), { purpose: "data-key:recovery", userId: "u" });
      // @ts-expect-error blind-index domains are a closed set
      blindIndex(indexKey, "email", "x");
    };
    expect(typeof misuse).toBe("function");
  });
});

describe("blind indexes", () => {
  it("are stable for one user and differ across users, domains, and value types", () => {
    const userA = deriveVaultKeys(generateDataKey()).indexKey;
    const userB = deriveVaultKeys(generateDataKey()).indexKey;
    const a1 = blindIndex(userA, "instrument", "instr_test_1");
    expect(blindIndex(userA, "instrument", "instr_test_1")).toBe(a1);
    expect(a1).toMatch(/^[A-Za-z0-9_-]{22}$/);
    expect(blindIndex(userB, "instrument", "instr_test_1")).not.toBe(a1);
    expect(blindIndex(userA, "import-identity", "instr_test_1")).not.toBe(a1);
    expect(blindIndex(userA, "instrument", "instr_test_2")).not.toBe(a1);
    expect(blindIndex(userA, "instrument", Buffer.from("instr_test_1"))).not.toBe(a1);
    expect(blindIndex(userA, "instrument", "")).toMatch(/^[A-Za-z0-9_-]{22}$/);
  });

  it("validates its inputs", () => {
    const key = deriveVaultKeys(generateDataKey()).indexKey;
    expectCryptoError(() => blindIndex(key, "email" as BlindIndexDomain, "x"), "INVALID_INPUT");
    expectCryptoError(() => blindIndex(key, "instrument", 42 as unknown as string), "INVALID_INPUT");
    expectCryptoError(() => blindIndex(Buffer.alloc(8) as never, "instrument", "x"), "INVALID_KEY");
  });
});

describe("user key pair and sealed boxes", () => {
  it("round-trips and uses a fresh ephemeral key each time", () => {
    const { publicKey, privateKey } = generateUserKeyPair();
    expect(publicKey).toHaveLength(32);
    expect(privateKey).toHaveLength(32);
    const binding = { purpose: "inbox", userId: "user_a" } as const;
    const a = sealToPublicKey(publicKey, FIXED_PLAINTEXT, binding);
    const b = sealToPublicKey(publicKey, FIXED_PLAINTEXT, binding);
    expect(a.subarray(1, 33).equals(b.subarray(1, 33))).toBe(false);
    expect(openWithPrivateKey(privateKey, a, binding).equals(FIXED_PLAINTEXT)).toBe(true);
    expect(openWithPrivateKey(privateKey, b, binding).equals(FIXED_PLAINTEXT)).toBe(true);
    expect(openWithPrivateKey(privateKey, sealToPublicKey(publicKey, Buffer.alloc(0), binding), binding)).toHaveLength(0);
  });

  it("fails with another private key or another user binding", () => {
    const recipient = generateUserKeyPair();
    const binding = { purpose: "inbox", userId: "user_a" } as const;
    const box = sealToPublicKey(recipient.publicKey, FIXED_PLAINTEXT, binding);
    expectCryptoError(() => openWithPrivateKey(generateUserKeyPair().privateKey, box, binding), "DECRYPT_FAILED");
    expectCryptoError(() => openWithPrivateKey(recipient.privateKey, box, { purpose: "inbox", userId: "user_b" }), "DECRYPT_FAILED");
  });

  it("fails on a bit flip anywhere, including the ephemeral public key", () => {
    const { publicKey, privateKey } = generateUserKeyPair();
    const binding = { purpose: "inbox", userId: "user_a" } as const;
    const box = sealToPublicKey(publicKey, Buffer.from("synthetic"), binding);
    for (let index = 0; index < box.length; index += 1) {
      for (let bit = 0; bit < 8; bit += 1) {
        expect(() => openWithPrivateKey(privateKey, flipBit(box, index, bit), binding)).toThrow(VaultCryptoError);
      }
    }
  });

  it("refuses a low-order recipient key", () => {
    // The all-zero point is of low order; agreement would give an all-zero secret.
    expectCryptoError(
      () => sealToPublicKey(Buffer.alloc(32), Buffer.from("synthetic"), { purpose: "inbox", userId: "user_a" }),
      "KEY_AGREEMENT_FAILED"
    );
  });

  it("validates inputs", () => {
    const { publicKey, privateKey } = generateUserKeyPair();
    expectCryptoError(() => sealToPublicKey(publicKey.subarray(0, 31), Buffer.from("x"), { purpose: "inbox", userId: "u" }), "INVALID_KEY");
    expectCryptoError(
      () => sealToPublicKey(publicKey, Buffer.from("x"), { purpose: "other" as "inbox", userId: "u" }),
      "INVALID_INPUT"
    );
    expectCryptoError(() => openWithPrivateKey(privateKey, Buffer.alloc(60), { purpose: "inbox", userId: "u" }), "MALFORMED_ENVELOPE");
  });
});

describe("errors never carry input bytes", () => {
  it("uses fixed messages and no cause", () => {
    const dataKey = generateDataKey();
    const { payloadKey } = deriveVaultKeys(dataKey);
    const aad = payloadAad({ table: "Transaction", column: "payload", rowId: "row_canary", userId: "user_canary" });
    const canary = "CANARY-7f3a9c-synthetic-amount-98765.4321";
    const sealed = seal(payloadKey, Buffer.from(canary), aad);
    const errors = [
      expectCryptoError(() => open(deriveVaultKeys(generateDataKey()).payloadKey, sealed, aad), "DECRYPT_FAILED"),
      expectCryptoError(() => open(payloadKey, flipBit(sealed, 20, 0), aad), "DECRYPT_FAILED"),
      expectCryptoError(() => parseRecoveryCode(`${canary}-XXXX`), "INVALID_RECOVERY_CODE"),
      expectCryptoError(() => payloadAad({ table: "T", column: "c", rowId: canary, userId: "u" }), "INVALID_INPUT")
    ];
    const secrets = [canary, dataKey.toString("hex"), dataKey.toString("base64"), payloadKey.toString("hex"), "row_canary"];
    for (const error of errors) {
      const rendered = `${error.message} ${error.stack ?? ""} ${JSON.stringify(error)} ${String(error.cause)}`;
      for (const secret of secrets) expect(rendered).not.toContain(secret);
      expect(error.cause).toBeUndefined();
      expect(error.name).toBe("VaultCryptoError");
    }
  });
});

describe("prepared keys", () => {
  const keys = deriveVaultKeys(generateDataKey());
  const payloadKey = preparePayloadKey(keys.payloadKey);
  const indexKey = prepareIndexKey(keys.indexKey);
  const aad = payloadAad({ table: "Transaction", column: "payload", rowId: "row-1", userId: "user-1" });

  it("give exactly the output of the raw keys", () => {
    for (const value of ["", "inst-1", "e:0123456789abcdef", "ünïcödé"]) {
      expect(blindIndex(indexKey, "import-identity", value)).toBe(blindIndex(keys.indexKey, "import-identity", value));
    }
    const plaintext = Buffer.from("synthetic payload");
    expect(open(keys.payloadKey, seal(payloadKey, plaintext, aad), aad).equals(plaintext)).toBe(true);
    expect(open(payloadKey, seal(keys.payloadKey, plaintext, aad, { compress: true }), aad).equals(plaintext)).toBe(true);
  });

  it("are refused where the other kind of key belongs, and fail under another binding", () => {
    expect(() => seal(indexKey as never, Buffer.from("x"), aad)).toThrowError(expect.objectContaining({ code: "INVALID_KEY" }));
    expect(() => blindIndex(payloadKey as never, "instrument", "x")).toThrowError(expect.objectContaining({ code: "INVALID_KEY" }));
    const other = payloadAad({ table: "Transaction", column: "payload", rowId: "row-2", userId: "user-1" });
    expect(() => open(payloadKey, seal(payloadKey, Buffer.from("x"), aad), other)).toThrowError(expect.objectContaining({ code: "DECRYPT_FAILED" }));
  });

  it("never serialise their key", () => {
    expect(JSON.stringify({ payloadKey, indexKey })).toBe('{"payloadKey":"[PreparedKey]","indexKey":"[PreparedKey]"}');
    expect(Object.keys(payloadKey)).toEqual([]);
  });
});
