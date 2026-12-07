/**
 * WP4 end to end against Postgres: sign-up, sign-in, throttling, sessions, password change,
 * recovery, sign-out everywhere, and the debug window, through the real route handlers.
 * scrypt runs at a cheap test cost (the ceremony's default is mocked); everything else is the
 * production code path. Synthetic credentials only.
 */
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { isTestDatabase } from "./helpers/test-database";
import { NextResponse as NextResponseClass, type NextResponse } from "next/server";
import { POST as debugRoute } from "@/app/api/auth/debug/route";
import { POST as loginRoute } from "@/app/api/auth/login/route";
import { POST as logoutEverywhereRoute } from "@/app/api/auth/logout-everywhere/route";
import { POST as logoutRoute } from "@/app/api/auth/logout/route";
import { POST as passwordRoute } from "@/app/api/auth/password/route";
import { POST as recoverRoute } from "@/app/api/auth/recover/route";
import { POST as recoveryCodeRoute } from "@/app/api/auth/recovery-code/route";
import { POST as signupRoute } from "@/app/api/auth/signup/route";
import { log, setLogSink } from "@/lib/log";
import { prisma } from "@/lib/prisma";
import { changePassword, createUserWithKeys, recoverAccount, signIn, signOutEverywhere } from "@/lib/security/accounts";
import { requireApiUser, requireApiVault, requireUser, requireVault } from "@/lib/security/auth";
import { knownDeviceCookieName, sessionCookieKey, sessionCookieName } from "@/lib/security/config";
import { issueSession, resolveSessionToken } from "@/lib/security/session";
import { sealSessionToken } from "@/lib/security/session-token";
import { createSession, MAX_LIVE_SESSIONS, SessionEndedError, sweepExpiredSessions } from "@/lib/security/session-store";
import { unlockWithPassword } from "@/lib/security/ceremony";
import { randomUUID } from "node:crypto";
import { jwtDecrypt } from "jose";
import { FREE_ATTEMPTS } from "@/lib/security/throttle";
import { derivePasswordKeys, generateSalt, generateSessionKey, open, payloadAad, seal, serverSecretKey, wrapKey, type VaultKeys } from "@/lib/vault/crypto";
import { FAST_KDF, TINY_KDF } from "@/lib/security/__tests__/fast-kdf";
import { debugWindowTag } from "@/lib/vault/indexes";

vi.mock("@/lib/vault/crypto", async (importOriginal) => (await import("@/lib/security/__tests__/fast-kdf")).fastKdfCryptoMock(importOriginal as never));

const jar = vi.hoisted(() => ({ session: undefined as string | undefined }));
vi.mock("next/headers", () => ({
  cookies: async () => ({ get: (name: string) => (jar.session !== undefined && name.endsWith("portfolytics_session") ? { name, value: jar.session } : undefined) })
}));

const testDatabaseUrl = process.env.TEST_DATABASE_URL;
if (!testDatabaseUrl) throw new Error("TEST_DATABASE_URL must point to a dedicated integration-test database");
if (!isTestDatabase(new URL(testDatabaseUrl).pathname.replace(/^\//, ""))) throw new Error("Refusing to run against a non-test database");

const DOMAIN = "@auth.example.test";
const ORIGIN = "http://localhost";
const PASSWORD = "synthetic passphrase alpha";
const NEW_PASSWORD = "synthetic passphrase bravo";
const INVITE = "synthetic-invite-code-0001";

const email = (name: string) => `${name}${DOMAIN}`;

async function cleanUp() {
  await prisma.user.deleteMany({ where: { email: { endsWith: DOMAIN } } });
}

beforeEach(async () => {
  await cleanUp();
  jar.session = undefined;
  vi.unstubAllEnvs();
  vi.mocked(derivePasswordKeys).mockClear();
});

afterEach(() => {
  vi.unstubAllEnvs();
});

afterAll(async () => {
  await cleanUp();
  await prisma.$disconnect();
});

function post(path: string, body: unknown, cookies: Record<string, string | undefined> = {}): Request {
  const cookie = Object.entries(cookies)
    .filter(([, value]) => value !== undefined)
    .map(([name, value]) => `${name}=${value}`)
    .join("; ");
  return new Request(`${ORIGIN}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: ORIGIN, ...(cookie ? { cookie } : {}) },
    body: JSON.stringify(body)
  });
}

function cookie(response: Response, name: string): string | undefined {
  return (response as NextResponse).cookies.get(name)?.value;
}

const sessionOf = (response: Response) => cookie(response, sessionCookieName());
const deviceOf = (response: Response) => cookie(response, knownDeviceCookieName());

async function signUpUser(name: string, password = PASSWORD) {
  const outcome = await createUserWithKeys(prisma, { email: email(name), password });
  if (outcome.kind !== "ok") throw new Error(`setup failed: ${outcome.kind}`);
  return { user: outcome.user, recoveryCode: outcome.recoveryCode as string };
}

async function login(name: string, password: string, device?: string) {
  return loginRoute(post("/api/auth/login", { email: email(name), password }, { [knownDeviceCookieName()]: device }));
}

async function contextFor(token: string | undefined, now = new Date()) {
  const resolved = await resolveSessionToken(prisma, token, now);
  return resolved;
}

/** The user's data key, unwrapped with their password (to check that no cookie holds it). */
async function unlockForTest(user: Parameters<typeof unlockWithPassword>[0], password: string) {
  const unlocked = await unlockWithPassword(user, password);
  if (!unlocked.ok) throw new Error("setup");
  return unlocked.dataKey;
}

function sealSample(keys: VaultKeys, userId: string) {
  const aad = payloadAad({ table: "Transaction", column: "payload", rowId: "row-auth-1", userId });
  return { sealed: seal(keys.payloadKey, Buffer.from("synthetic amount 1234.56"), aad), aad };
}

function opens(keys: VaultKeys, sample: ReturnType<typeof sealSample>): boolean {
  try {
    return open(keys.payloadKey, sample.sealed, sample.aad).toString() === "synthetic amount 1234.56";
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------------------

describe("sign-up", () => {
  it("is closed by default and creates nothing", async () => {
    const response = await signupRoute(post("/api/auth/signup", { email: email("closed"), password: PASSWORD }));
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ error: "Sign-up is closed." });
    expect(sessionOf(response)).toBeUndefined();
    expect(await prisma.user.count({ where: { email: email("closed") } })).toBe(0);
  });

  it("in invite mode needs the right code", async () => {
    vi.stubEnv("SIGNUP_MODE", "invite");
    vi.stubEnv("SIGNUP_INVITE_CODE", INVITE);
    const wrong = await signupRoute(post("/api/auth/signup", { email: email("invitee"), password: PASSWORD, inviteCode: "synthetic-invite-code-0002" }));
    expect(wrong.status).toBe(403);
    const missing = await signupRoute(post("/api/auth/signup", { email: email("invitee"), password: PASSWORD }));
    expect(missing.status).toBe(403);
    const right = await signupRoute(post("/api/auth/signup", { email: email("invitee"), password: PASSWORD, inviteCode: INVITE }));
    expect(right.status).toBe(201);
  });

  it("creates every key, signs the user in, and returns the recovery code once", async () => {
    vi.stubEnv("SIGNUP_MODE", "open");
    const response = await signupRoute(post("/api/auth/signup", { email: `  New.User${DOMAIN.toUpperCase()} `, password: PASSWORD }));
    expect(response.status).toBe(201);
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    const body = (await response.json()) as { recoveryCode: string };
    expect(body.recoveryCode).toMatch(/^[0-9A-Z]{4}(-[0-9A-Z]{4}){7}$/);

    const user = await prisma.user.findUniqueOrThrow({ where: { email: email("new.user") } });
    expect(user.role).toBe("USER");
    expect(user.sessionEpoch).toBe(0);
    expect(user.kdfParams).toEqual({ ...FAST_KDF });
    expect(user.passwordWrappedDataKey.byteLength).toBe(61);
    expect(user.recoveryWrappedDataKey.byteLength).toBe(61);
    expect(user.wrappedPrivateKey.byteLength).toBe(61);
    expect(user.debugUntil).toBeNull();

    const session = await contextFor(sessionOf(response));
    expect(session.ok && session.context.userId).toBe(user.id);
    expect(deviceOf(response)).toBeTruthy();
  });

  it("refuses a taken email, an implausible email, and a short password", async () => {
    vi.stubEnv("SIGNUP_MODE", "open");
    await signUpUser("taken");
    expect((await signupRoute(post("/api/auth/signup", { email: email("taken"), password: PASSWORD }))).status).toBe(409);
    expect((await signupRoute(post("/api/auth/signup", { email: "not-an-email", password: PASSWORD }))).status).toBe(400);
    const weak = await signupRoute(post("/api/auth/signup", { email: email("weak"), password: "short" }));
    expect(weak.status).toBe(400);
    expect(await weak.json()).toEqual({ error: "Use at least 12 characters." });
  });

  it("refuses a body that is not JSON", async () => {
    vi.stubEnv("SIGNUP_MODE", "open");
    const form = new Request(`${ORIGIN}/api/auth/signup`, { method: "POST", headers: { origin: ORIGIN }, body: new URLSearchParams({ email: email("form") }) });
    expect((await signupRoute(form)).status).toBe(415);
  });
});

describe("sign-in", () => {
  it("unwraps the same data key as sign-up and sets both cookies", async () => {
    vi.stubEnv("SIGNUP_MODE", "open");
    const signup = await signupRoute(post("/api/auth/signup", { email: email("alice"), password: PASSWORD }));
    const first = await contextFor(sessionOf(signup));
    const response = await login("alice", PASSWORD);
    expect(response.status).toBe(200);
    const second = await contextFor(sessionOf(response));
    expect(first.ok && second.ok).toBe(true);
    if (first.ok && second.ok) {
      expect(second.context.keys.payloadKey.equals(first.context.keys.payloadKey)).toBe(true);
      expect(second.context.keys.indexKey.equals(first.context.keys.indexKey)).toBe(true);
    }
    expect(deviceOf(response)).toBeTruthy();
  });

  it("answers a wrong password and an unknown email identically, with the same derivation", async () => {
    const { user } = await signUpUser("bob");
    vi.mocked(derivePasswordKeys).mockClear();
    const wrong = await login("bob", "synthetic wrong passphrase");
    expect(vi.mocked(derivePasswordKeys).mock.calls.map((call) => call[2])).toEqual([FAST_KDF]);
    vi.mocked(derivePasswordKeys).mockClear();
    const unknown = await login("nobody", "synthetic wrong passphrase");
    expect(vi.mocked(derivePasswordKeys).mock.calls.map((call) => call[2])).toEqual([FAST_KDF]);

    expect(wrong.status).toBe(401);
    expect(unknown.status).toBe(401);
    expect(await wrong.json()).toEqual(await unknown.json());
    expect(sessionOf(wrong)).toBeUndefined();
    expect(sessionOf(unknown)).toBeUndefined();
    expect((await prisma.user.findUniqueOrThrow({ where: { id: user.id } })).signInFailures).toBe(1);
  });

  it("re-wraps under the current scrypt cost when the stored parameters are weaker, keeping the data key", async () => {
    const { user } = await signUpUser("legacy");
    const before = await contextFor(sessionOf(await login("legacy", PASSWORD)));
    if (!before.ok) throw new Error("setup");
    const sample = sealSample(before.context.keys, user.id);

    // Re-wrap the same data key under TINY parameters, as an old row would have.
    const unlocked = await (await import("@/lib/security/ceremony")).unlockWithPassword(user, PASSWORD);
    if (!unlocked.ok) throw new Error("setup");
    const salt = generateSalt();
    const weak = await derivePasswordKeys(PASSWORD, salt, TINY_KDF);
    await prisma.user.update({
      where: { id: user.id },
      data: {
        kdfSalt: Uint8Array.from(salt),
        kdfParams: { ...TINY_KDF },
        authVerifierHash: Uint8Array.from(weak.authVerifierHash),
        passwordWrappedDataKey: Uint8Array.from(wrapKey(weak.wrappingKey, unlocked.dataKey, { purpose: "data-key:password", userId: user.id }))
      }
    });

    const response = await login("legacy", PASSWORD);
    expect(response.status).toBe(200);
    const row = await prisma.user.findUniqueOrThrow({ where: { id: user.id } });
    expect(row.kdfParams).toEqual({ ...FAST_KDF });
    const after = await contextFor(sessionOf(response));
    expect(after.ok && opens(after.context.keys, sample)).toBe(true);
    expect((await login("legacy", PASSWORD)).status).toBe(200);
  });
});

describe("sign-in throttling", () => {
  it("blocks after the free attempts without running scrypt, then lets the owner in once it expires", async () => {
    const { user } = await signUpUser("carol");
    for (let i = 0; i < FREE_ATTEMPTS; i++) expect((await login("carol", "synthetic wrong passphrase")).status).toBe(401);

    vi.mocked(derivePasswordKeys).mockClear();
    const blocked = await login("carol", PASSWORD);
    expect(blocked.status).toBe(429);
    expect(Number(blocked.headers.get("retry-after"))).toBeGreaterThanOrEqual(1);
    expect(((await blocked.json()) as { error: string }).error).toMatch(/recovery code/);
    expect(derivePasswordKeys).not.toHaveBeenCalled();

    await prisma.user.update({ where: { id: user.id }, data: { signInBlockedUntil: new Date(Date.now() - 1000) } });
    expect((await login("carol", PASSWORD)).status).toBe(200);
    const row = await prisma.user.findUniqueOrThrow({ where: { id: user.id } });
    expect(row.signInFailures).toBe(0);
    expect(row.signInBlockedUntil).toBeNull();
  });

  it("cannot lock the owner out of a browser that signed in before", async () => {
    await signUpUser("dave");
    const device = deviceOf(await login("dave", PASSWORD));
    expect(device).toBeTruthy();
    // Someone else hammers the account from their own browser.
    for (let i = 0; i < FREE_ATTEMPTS + 3; i++) await login("dave", "synthetic wrong passphrase");
    expect((await login("dave", PASSWORD)).status).toBe(429);
    // The owner's known browser is in its own lane.
    const owner = await login("dave", PASSWORD, device);
    expect(owner.status).toBe(200);
  });

  it("does not let a known-device cookie for another account skip the block", async () => {
    await signUpUser("erin");
    await signUpUser("frank");
    const erinDevice = deviceOf(await login("erin", PASSWORD));
    for (let i = 0; i < FREE_ATTEMPTS; i++) await login("frank", "synthetic wrong passphrase", erinDevice);
    expect((await login("frank", PASSWORD, erinDevice)).status).toBe(429);
  });

  it("does not let concurrent attempts slip past the block", async () => {
    await signUpUser("grace");
    const results = await Promise.all(Array.from({ length: 12 }, () => login("grace", "synthetic wrong passphrase")));
    const statuses = results.map((r) => r.status).sort();
    expect(statuses.filter((s) => s === 401)).toHaveLength(FREE_ATTEMPTS);
    expect(statuses.filter((s) => s === 429)).toHaveLength(12 - FREE_ATTEMPTS);
  });
});

describe("scrypt concurrency cap (review finding 5)", () => {
  it("refuses a flood fast with 429, changes no counter, and keeps a slot for the owner's known browser", async () => {
    const { user } = await signUpUser("xavier");
    const device = deviceOf(await login("xavier", PASSWORD));
    const actual = vi.mocked(derivePasswordKeys).getMockImplementation()!;
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    // Two anonymous sign-ins whose derivations hang hold both general slots.
    vi.mocked(derivePasswordKeys)
      .mockImplementationOnce(async (...args) => (await held, actual(...args)))
      .mockImplementationOnce(async (...args) => (await held, actual(...args)));
    const flood = [login("nobody-1", PASSWORD), login("nobody-2", PASSWORD)];
    await vi.waitFor(() => expect(vi.mocked(derivePasswordKeys).mock.calls.length).toBeGreaterThanOrEqual(2));

    const started = Date.now();
    const [unknownAddress, knownAddress] = await Promise.all([login("nobody-3", PASSWORD), login("xavier", "synthetic wrong passphrase")]);
    expect(Date.now() - started).toBeLessThan(2000);
    for (const busy of [unknownAddress, knownAddress]) {
      expect(busy.status).toBe(429);
      expect(busy.headers.get("retry-after")).toBe("1");
      expect(busy.headers.get("cache-control")).toBe("private, no-store");
      expect(sessionOf(busy)).toBeUndefined();
    }
    // An unknown address and a known one are refused alike, and no failure was counted.
    expect(await unknownAddress.json()).toEqual(await knownAddress.json());
    const row = await prisma.user.findUniqueOrThrow({ where: { id: user.id } });
    expect([row.signInFailures, row.knownDeviceSignInFailures]).toEqual([0, 0]);

    // The owner's browser is in the reserved slot.
    const owner = await login("xavier", PASSWORD, device);
    expect(owner.status).toBe(200);

    release();
    expect((await Promise.all(flood)).map((r) => r.status)).toEqual([401, 401]);
    expect((await login("xavier", PASSWORD)).status).toBe(200);
  });
});

describe("sessions", () => {
  it("requireVault and requireUser accept the cookie; the old helpers keep their shape", async () => {
    const { user } = await signUpUser("heidi");
    jar.session = sessionOf(await login("heidi", PASSWORD));
    const context = await requireVault();
    expect(context.userId).toBe(user.id);
    expect(context.role).toBe("USER");
    expect(context.debug).toBe(false);
    expect((await requireApiVault()).userId).toBe(user.id);
    expect((await requireUser()).id).toBe(user.id);
    expect((await requireApiUser()).email).toBe(email("heidi"));
  });

  it("without a valid cookie, pages redirect to /login and routes throw 401", async () => {
    jar.session = undefined;
    await expect(requireVault()).rejects.toMatchObject({ digest: expect.stringContaining("NEXT_REDIRECT") });
    await expect(requireUser()).rejects.toMatchObject({ digest: expect.stringContaining("/login") });
    await expect(requireApiVault()).rejects.toMatchObject({ status: 401 });
    await expect(requireApiUser()).rejects.toMatchObject({ status: 401 });
  });

  it("an old cookie fails after sign-out everywhere: every session row is gone", async () => {
    const { user } = await signUpUser("ivan");
    const first = sessionOf(await login("ivan", PASSWORD));
    const second = sessionOf(await login("ivan", PASSWORD));
    expect(await prisma.session.count({ where: { userId: user.id } })).toBe(2);
    jar.session = second;
    const response = await logoutEverywhereRoute();
    expect(response.status).toBe(200);
    expect(cookie(response, sessionCookieName())).toBe("");
    expect(await prisma.session.count({ where: { userId: user.id } })).toBe(0);
    expect(await contextFor(first)).toEqual({ ok: false, reason: "no_session" });
    expect(await contextFor(second)).toEqual({ ok: false, reason: "no_session" });
    expect((await contextFor(sessionOf(await login("ivan", PASSWORD)))).ok).toBe(true);
  });

  // Review finding 9: the cookie used to carry the data key, so any cookie ever issued, with
  // AUTH_SECRET, yielded it for good. Now the cookie holds a session key that wraps the data key
  // only in the session's row.
  it("plain sign-out ends that session for good: the cookie and AUTH_SECRET together yield nothing", async () => {
    const { user } = await signUpUser("gina");
    const token = sessionOf(await login("gina", PASSWORD))!;
    const other = sessionOf(await login("gina", PASSWORD))!;
    const live = await contextFor(token);
    if (!live.ok) throw new Error("setup");
    const dataKey = (await unlockForTest(user, PASSWORD));

    const response = await logoutRoute(post("/api/auth/logout", {}, { [sessionCookieName()]: token }));
    expect(response.status).toBe(303);
    expect(await contextFor(token)).toEqual({ ok: false, reason: "no_session" });
    // The other browser's session is untouched.
    expect((await contextFor(other)).ok).toBe(true);

    // Whoever holds the cookie and AUTH_SECRET can open the cookie: it names a row that no longer
    // exists, and nothing in it is the data key.
    const { payload } = await jwtDecrypt(token, sessionCookieKey(), { keyManagementAlgorithms: ["dir"], contentEncryptionAlgorithms: ["A256GCM"] });
    expect(Object.keys(payload).sort()).toEqual(["aud", "epoch", "exp", "iat", "iss", "sid", "sk", "sub"]);
    for (const value of Object.values(payload)) {
      if (typeof value !== "string") continue;
      const decoded = Buffer.from(value, "base64url");
      expect(decoded.equals(dataKey)).toBe(false);
    }
    expect(await prisma.session.count({ where: { id: String(payload.sid) } })).toBe(0);
    // Even a restored copy of another row cannot be opened with this cookie's key.
    const remaining = await prisma.session.findFirstOrThrow({ where: { userId: user.id } });
    await prisma.session.create({ data: { id: String(payload.sid), userId: user.id, wrappedDataKey: remaining.wrappedDataKey, expiresAt: remaining.expiresAt } });
    expect(await contextFor(token)).toEqual({ ok: false, reason: "key_mismatch" });
  });

  it("an expired session row is refused and swept; sign-in sweeps the user's expired rows; the cron sweeps everyone's", async () => {
    const { user } = await signUpUser("hank");
    const token = sessionOf(await login("hank", PASSWORD))!;
    const row = await prisma.session.findFirstOrThrow({ where: { userId: user.id } });
    await prisma.session.update({ where: { id: row.id }, data: { expiresAt: new Date(Date.now() - 1000) } });
    expect(await contextFor(token)).toEqual({ ok: false, reason: "expired" });
    expect(await prisma.session.count({ where: { id: row.id } })).toBe(0);

    // Two more sessions; one expires; the next sign-in removes it.
    sessionOf(await login("hank", PASSWORD));
    const kept = sessionOf(await login("hank", PASSWORD))!;
    const [stale] = await prisma.session.findMany({ where: { userId: user.id }, orderBy: { createdAt: "asc" } });
    await prisma.session.update({ where: { id: stale.id }, data: { expiresAt: new Date(Date.now() - 1000) } });
    sessionOf(await login("hank", PASSWORD));
    expect(await prisma.session.count({ where: { id: stale.id } })).toBe(0);
    expect((await contextFor(kept)).ok).toBe(true);

    // The daily cron deletes expired rows of every user, by expiry alone.
    const { user: other } = await signUpUser("iris");
    sessionOf(await login("iris", PASSWORD));
    await prisma.session.updateMany({ where: { userId: { in: [user.id, other.id] } }, data: { expiresAt: new Date(Date.now() - 1000) } });
    expect(await sweepExpiredSessions(prisma)).toBeGreaterThanOrEqual(3);
    expect(await prisma.session.count({ where: { userId: { in: [user.id, other.id] } } })).toBe(0);
  });

  it("a tampered, foreign, or forged cookie fails", async () => {
    const { user } = await signUpUser("judy");
    const token = sessionOf(await login("judy", PASSWORD))!;
    const tampered = token.slice(0, -3) + (token.endsWith("AAA") ? "BBB" : "AAA");
    expect(await contextFor(tampered)).toEqual({ ok: false, reason: "bad_token" });

    const foreignKey = serverSecretKey("a-different-synthetic-auth-secret-000000", "session-cookie");
    const foreign = await sealSessionToken({ userId: user.id, sessionId: randomUUID(), epoch: 0, sessionKey: generateSessionKey() }, foreignKey);
    expect(await contextFor(foreign)).toEqual({ ok: false, reason: "bad_token" });

    // Someone holding AUTH_SECRET but not a session's key cannot mint a working session: an
    // invented session id names no row, and a real one (ids are plaintext in the database)
    // holds a data key their invented key does not unwrap.
    const invented = await sealSessionToken({ userId: user.id, sessionId: randomUUID(), epoch: 0, sessionKey: generateSessionKey() }, sessionCookieKey());
    expect(await contextFor(invented)).toEqual({ ok: false, reason: "no_session" });
    const realRow = await prisma.session.findFirstOrThrow({ where: { userId: user.id } });
    const forged = await sealSessionToken({ userId: user.id, sessionId: realRow.id, epoch: 0, sessionKey: generateSessionKey() }, sessionCookieKey());
    expect(await contextFor(forged)).toEqual({ ok: false, reason: "key_mismatch" });
    // A real session presented as another user's.
    const { user: other } = await signUpUser("judy-other");
    const crossed = await sealSessionToken({ userId: other.id, sessionId: realRow.id, epoch: 0, sessionKey: generateSessionKey() }, sessionCookieKey());
    expect(await contextFor(crossed)).toEqual({ ok: false, reason: "no_session" });

    const deleted = await sealSessionToken({ userId: "user-that-does-not-exist", sessionId: randomUUID(), epoch: 0, sessionKey: generateSessionKey() }, sessionCookieKey());
    expect(await contextFor(deleted)).toEqual({ ok: false, reason: "unknown_user" });
  });

  // Review 2, finding 6: sign-in read the user (and its epoch) before the derivation and created
  // the row afterwards, so an ending that committed in between left a row behind.
  it("a sign-in that overlaps sign-out everywhere, a password change, or recovery leaves no session row", async () => {
    const endings: Array<[string, (user: { id: string; sessionEpoch: number }, recoveryCode: string) => Promise<unknown>]> = [
      ["sign-out everywhere", (user) => signOutEverywhere(prisma, user.id)],
      ["password change", (user) => changePassword(prisma, { userId: user.id, epoch: user.sessionEpoch }, { currentPassword: PASSWORD, newPassword: NEW_PASSWORD })],
      ["recovery", (_user, recoveryCode) => recoverAccount(prisma, { email: email("overlap-recovery"), recoveryCode, newPassword: NEW_PASSWORD })]
    ];
    for (const [name, end] of endings) {
      const { user, recoveryCode } = await signUpUser(name === "recovery" ? "overlap-recovery" : `overlap-${name.replaceAll(" ", "-")}`);
      const signedIn = await signIn(prisma, { email: user.email, password: PASSWORD, knownDevice: null });
      if (signedIn.kind !== "ok") throw new Error("setup");
      await end(user, recoveryCode);
      const before = await prisma.session.count({ where: { userId: user.id } });
      const response = NextResponseClass.json({ ok: true });
      await expect(issueSession(prisma, response, signedIn.user, signedIn.dataKey), name).rejects.toBeInstanceOf(SessionEndedError);
      expect(await prisma.session.count({ where: { userId: user.id } }), name).toBe(before);
      expect(sessionOf(response), name).toBeUndefined();
    }
  });

  it("a session row is never created while an ending is committing, whichever commits first", async () => {
    const { user } = await signUpUser("overlap-live");
    const dataKey = await unlockForTest(user, PASSWORD);
    let updated!: () => void;
    let release!: () => void;
    const didUpdate = new Promise<void>((resolve) => (updated = resolve));
    const gate = new Promise<void>((resolve) => (release = resolve));
    // An ending that has bumped the epoch but not yet deleted rows or committed.
    const ending = prisma.$transaction(async (tx) => {
      await tx.user.update({ where: { id: user.id }, data: { sessionEpoch: { increment: 1 } } });
      updated();
      await gate;
      await tx.session.deleteMany({ where: { userId: user.id } });
    });
    await didUpdate;
    const creating = createSession(prisma, user.id, dataKey, user.sessionEpoch);
    await new Promise((resolve) => setTimeout(resolve, 150));
    release();
    await ending;
    await expect(creating).rejects.toBeInstanceOf(SessionEndedError);
    expect(await prisma.session.count({ where: { userId: user.id } })).toBe(0);
  });

  it("a request refused for a stale epoch deletes its session row", async () => {
    const { user } = await signUpUser("stale-epoch");
    const token = sessionOf(await login("stale-epoch", PASSWORD))!;
    // An epoch bump whose row deletion did not happen (a database writer, or an older build).
    await prisma.user.update({ where: { id: user.id }, data: { sessionEpoch: { increment: 1 } } });
    expect(await prisma.session.count({ where: { userId: user.id } })).toBe(1);
    expect(await contextFor(token)).toEqual({ ok: false, reason: "stale_epoch" });
    expect(await prisma.session.count({ where: { userId: user.id } })).toBe(0);
  });

  // Review 2, finding 9: rows were bounded only by expiry.
  it("keeps at most twenty live sessions per user, deleting the oldest first", async () => {
    const { user } = await signUpUser("many-sessions");
    const tokens: string[] = [];
    for (let i = 0; i < MAX_LIVE_SESSIONS + 1; i += 1) tokens.push(sessionOf(await login("many-sessions", PASSWORD))!);
    expect(MAX_LIVE_SESSIONS).toBe(20);
    expect(await prisma.session.count({ where: { userId: user.id } })).toBe(20);
    expect(await contextFor(tokens[0])).toEqual({ ok: false, reason: "no_session" });
    expect((await contextFor(tokens[1])).ok).toBe(true);
    expect((await contextFor(tokens[20])).ok).toBe(true);
  }, 60_000);

  it("an expired cookie fails", async () => {
    await signUpUser("ken");
    const token = sessionOf(await login("ken", PASSWORD));
    expect(await contextFor(token, new Date(Date.now() + 8 * 24 * 3600 * 1000))).toEqual({ ok: false, reason: "bad_token" });
  });

  it("the role comes from the user row, not the cookie", async () => {
    const { user } = await signUpUser("leo");
    const token = sessionOf(await login("leo", PASSWORD));
    await prisma.user.update({ where: { id: user.id }, data: { role: "ADMIN" } });
    const session = await contextFor(token);
    expect(session.ok && session.context.role).toBe("ADMIN");
  });

  it("sign-out expires this browser's cookie and redirects to /login", async () => {
    const response = await logoutRoute(post("/api/auth/logout", {}));
    expect(response.status).toBe(303);
    expect(response.headers.get("location")).toBe(`${ORIGIN}/login`);
    expect(response.headers.get("set-cookie")).toMatch(/portfolytics_session=;.*Max-Age=0/i);
  });
});

describe("the stored public key (review finding 10)", () => {
  it("sign-in and recovery refuse a public key the user's private key does not give", async () => {
    const { user, recoveryCode } = await signUpUser("bertha");
    const { user: other } = await signUpUser("cecil");
    expect((await login("bertha", PASSWORD)).status).toBe(200);
    // A database writer substitutes another key, which would read anything later sealed to it.
    await prisma.user.update({ where: { id: user.id }, data: { publicKey: other.publicKey } });
    const lines: string[] = [];
    const restore = setLogSink((line) => lines.push(line));
    try {
      const refused = await login("bertha", PASSWORD);
      expect(refused.status).toBe(500);
      expect(sessionOf(refused)).toBeUndefined();
      const recovered = await recoverRoute(post("/api/auth/recover", { email: email("bertha"), recoveryCode, newPassword: NEW_PASSWORD }));
      expect(recovered.status).toBe(500);
      expect(sessionOf(recovered)).toBeUndefined();
    } finally {
      restore();
    }
    expect(lines.map((line) => JSON.parse(line) as { error?: { class: string } }).filter((r) => r.error?.class === "PublicKeyMismatchError")).toHaveLength(2);
    // The recovery code was not rotated by the refused attempt.
    await prisma.user.update({ where: { id: user.id }, data: { publicKey: user.publicKey } });
    expect((await recoverRoute(post("/api/auth/recover", { email: email("bertha"), recoveryCode, newPassword: NEW_PASSWORD }))).status).toBe(200);
  });
});

describe("password change", () => {
  it("re-wraps the same data key, ends other sessions, and keeps the recovery code", async () => {
    const { user, recoveryCode } = await signUpUser("mallory");
    const oldSession = sessionOf(await login("mallory", PASSWORD));
    const before = await contextFor(oldSession);
    if (!before.ok) throw new Error("setup");
    const sample = sealSample(before.context.keys, user.id);

    jar.session = oldSession;
    const response = await passwordRoute(post("/api/auth/password", { currentPassword: PASSWORD, newPassword: NEW_PASSWORD }));
    expect(response.status).toBe(200);

    expect(await contextFor(oldSession)).toEqual({ ok: false, reason: "no_session" });
    const fresh = await contextFor(sessionOf(response));
    expect(fresh.ok && opens(fresh.context.keys, sample)).toBe(true);

    expect((await login("mallory", PASSWORD)).status).toBe(401);
    const viaNew = await contextFor(sessionOf(await login("mallory", NEW_PASSWORD)));
    expect(viaNew.ok && opens(viaNew.context.keys, sample)).toBe(true);

    const recovered = await recoverRoute(post("/api/auth/recover", { email: email("mallory"), recoveryCode, newPassword: PASSWORD }));
    expect(recovered.status).toBe(200);
    const viaRecovery = await contextFor(sessionOf(recovered));
    expect(viaRecovery.ok && opens(viaRecovery.context.keys, sample)).toBe(true);
  });

  it("refuses a wrong current password (throttled in the known-device lane) and a weak new one", async () => {
    const { user } = await signUpUser("nina");
    jar.session = sessionOf(await login("nina", PASSWORD));
    const wrong = await passwordRoute(post("/api/auth/password", { currentPassword: "synthetic wrong passphrase", newPassword: NEW_PASSWORD }));
    expect(wrong.status).toBe(400);
    expect((await prisma.user.findUniqueOrThrow({ where: { id: user.id } })).knownDeviceSignInFailures).toBe(1);
    const weak = await passwordRoute(post("/api/auth/password", { currentPassword: PASSWORD, newPassword: "short" }));
    expect(weak.status).toBe(400);
    expect((await login("nina", PASSWORD)).status).toBe(200);
  });

  it("needs a session", async () => {
    jar.session = undefined;
    expect((await passwordRoute(post("/api/auth/password", { currentPassword: PASSWORD, newPassword: NEW_PASSWORD }))).status).toBe(401);
  });
});

describe("recovery", () => {
  it("restores the data key under a new password, rotates the code, and ends other sessions", async () => {
    const { user, recoveryCode } = await signUpUser("oscar");
    const oldSession = sessionOf(await login("oscar", PASSWORD));
    const before = await contextFor(oldSession);
    if (!before.ok) throw new Error("setup");
    const sample = sealSample(before.context.keys, user.id);
    // Throttled from a stranger's attempts: recovery still works and clears both lanes.
    for (let i = 0; i < FREE_ATTEMPTS + 1; i++) await login("oscar", "synthetic wrong passphrase");

    const response = await recoverRoute(post("/api/auth/recover", { email: email("oscar"), recoveryCode: recoveryCode.toLowerCase(), newPassword: NEW_PASSWORD }));
    expect(response.status).toBe(200);
    const { recoveryCode: newCode } = (await response.json()) as { recoveryCode: string };
    expect(newCode).not.toBe(recoveryCode);

    const fresh = await contextFor(sessionOf(response));
    expect(fresh.ok && opens(fresh.context.keys, sample)).toBe(true);
    expect(await contextFor(oldSession)).toEqual({ ok: false, reason: "no_session" });

    const row = await prisma.user.findUniqueOrThrow({ where: { id: user.id } });
    expect(row.signInFailures).toBe(0);
    expect(row.signInBlockedUntil).toBeNull();

    expect((await recoverRoute(post("/api/auth/recover", { email: email("oscar"), recoveryCode, newPassword: PASSWORD }))).status).toBe(401);
    expect((await login("oscar", PASSWORD)).status).toBe(401);
    const viaNew = await contextFor(sessionOf(await login("oscar", NEW_PASSWORD)));
    expect(viaNew.ok && opens(viaNew.context.keys, sample)).toBe(true);
    const again = await recoverRoute(post("/api/auth/recover", { email: email("oscar"), recoveryCode: newCode, newPassword: PASSWORD }));
    expect(again.status).toBe(200);
  });

  it("answers an unknown email and a wrong code identically", async () => {
    await signUpUser("peggy");
    const { recoveryCode: otherCode } = await signUpUser("quentin");
    const wrong = await recoverRoute(post("/api/auth/recover", { email: email("peggy"), recoveryCode: otherCode, newPassword: NEW_PASSWORD }));
    const unknown = await recoverRoute(post("/api/auth/recover", { email: email("nobody"), recoveryCode: otherCode, newPassword: NEW_PASSWORD }));
    const malformed = await recoverRoute(post("/api/auth/recover", { email: email("peggy"), recoveryCode: "1234", newPassword: NEW_PASSWORD }));
    for (const response of [wrong, unknown, malformed]) {
      expect(response.status).toBe(401);
      expect(await response.json()).toEqual({ error: "That email and recovery code do not match." });
    }
    expect((await login("peggy", PASSWORD)).status).toBe(200);
  });
});

describe("a new recovery code while signed in (review finding 3)", () => {
  it("re-checks the password, replaces the code, and leaves the password and sessions alone", async () => {
    const { user, recoveryCode: first } = await signUpUser("yolanda");
    const token = sessionOf(await login("yolanda", PASSWORD));
    const before = await contextFor(token);
    if (!before.ok) throw new Error("setup");
    const sample = sealSample(before.context.keys, user.id);
    jar.session = token;

    const wrong = await recoveryCodeRoute(post("/api/auth/recovery-code", { currentPassword: "synthetic wrong passphrase" }));
    expect(wrong.status).toBe(400);
    expect((await prisma.user.findUniqueOrThrow({ where: { id: user.id } })).knownDeviceSignInFailures).toBe(1);

    const issued = await recoveryCodeRoute(post("/api/auth/recovery-code", { currentPassword: PASSWORD }));
    expect(issued.status).toBe(200);
    expect(issued.headers.get("cache-control")).toBe("private, no-store");
    const { recoveryCode: second } = (await issued.json()) as { recoveryCode: string };
    expect(second).toMatch(/^[0-9A-Z]{4}(-[0-9A-Z]{4}){7}$/);
    expect(second).not.toBe(first);
    const row = await prisma.user.findUniqueOrThrow({ where: { id: user.id } });
    expect(row.knownDeviceSignInFailures).toBe(0);
    expect(row.sessionEpoch).toBe(before.user.sessionEpoch);

    // This session and the password still work; the old code is dead, the new one opens the same key.
    expect((await contextFor(token)).ok).toBe(true);
    expect((await login("yolanda", PASSWORD)).status).toBe(200);
    expect((await recoverRoute(post("/api/auth/recover", { email: email("yolanda"), recoveryCode: first, newPassword: NEW_PASSWORD }))).status).toBe(401);
    const recovered = await recoverRoute(post("/api/auth/recover", { email: email("yolanda"), recoveryCode: second, newPassword: NEW_PASSWORD }));
    expect(recovered.status).toBe(200);
    const viaSecond = await contextFor(sessionOf(recovered));
    expect(viaSecond.ok && opens(viaSecond.context.keys, sample)).toBe(true);
  });

  it("recovers from a recovery response that never arrived: sign in with the new password and issue another code", async () => {
    const { user, recoveryCode } = await signUpUser("zack");
    // The response carrying the rotated code is lost: the user knows only their new password.
    const lost = await recoverRoute(post("/api/auth/recover", { email: email("zack"), recoveryCode, newPassword: NEW_PASSWORD }));
    expect(lost.status).toBe(200);
    jar.session = sessionOf(await login("zack", NEW_PASSWORD));
    const issued = await recoveryCodeRoute(post("/api/auth/recovery-code", { currentPassword: NEW_PASSWORD }));
    const { recoveryCode: replacement } = (await issued.json()) as { recoveryCode: string };
    jar.session = undefined;
    const recovered = await recoverRoute(post("/api/auth/recover", { email: email("zack"), recoveryCode: replacement, newPassword: PASSWORD }));
    expect(recovered.status).toBe(200);
    expect((await prisma.user.findUniqueOrThrow({ where: { id: user.id } })).id).toBe(user.id);
  });

  it("needs a session, and refuses after the session ended", async () => {
    jar.session = undefined;
    expect((await recoveryCodeRoute(post("/api/auth/recovery-code", { currentPassword: PASSWORD }))).status).toBe(401);
    await signUpUser("amber");
    jar.session = sessionOf(await login("amber", PASSWORD));
    await logoutEverywhereRoute();
    expect((await recoveryCodeRoute(post("/api/auth/recovery-code", { currentPassword: PASSWORD }))).status).toBe(401);
  });
});

describe("debug window", () => {
  it("is set only by the user, defaults to 30 minutes, and expires by itself", async () => {
    await signUpUser("rupert");
    const token = sessionOf(await login("rupert", PASSWORD));
    jar.session = token;

    const started = Date.now();
    const on = await debugRoute(post("/api/auth/debug", { enabled: true }));
    expect(on.status).toBe(200);
    const { debugUntil } = (await on.json()) as { debugUntil: string };
    const minutes = (new Date(debugUntil).getTime() - started) / 60_000;
    expect(minutes).toBeGreaterThan(29.9);
    expect(minutes).toBeLessThanOrEqual(30.1);

    const now = await contextFor(token);
    expect(now.ok && now.context.debug).toBe(true);
    const later = await contextFor(token, new Date(started + 31 * 60_000));
    expect(later.ok && later.context.debug).toBe(false);

    const off = await debugRoute(post("/api/auth/debug", { enabled: false }));
    expect(await off.json()).toEqual({ debugUntil: null });
    const closed = await contextFor(token);
    expect(closed.ok && closed.context.debug).toBe(false);

    expect((await debugRoute(post("/api/auth/debug", { enabled: true, minutes: 500 }))).status).toBe(400);
  });

  it("a window a database writer sets, extends, or moves to another user is not honoured (review finding 8)", async () => {
    const { user } = await signUpUser("victor");
    const { user: other } = await signUpUser("wendy");
    const token = sessionOf(await login("victor", PASSWORD));
    jar.session = token;
    const debugOf = async (now?: Date) => {
      const resolved = await contextFor(token, now);
      if (!resolved.ok) throw new Error("setup");
      return resolved.context.debug;
    };

    // The operator opens a window with one UPDATE: no tag, so closed.
    await prisma.user.update({ where: { id: user.id }, data: { debugUntil: new Date(Date.now() + 10 * 60_000) } });
    expect(await debugOf()).toBe(false);
    expect((await requireUser()).debugUntil).toBeNull();

    // The user opens one; the operator then pushes its end out, or copies its tag to another
    // user: the tag no longer matches.
    await debugRoute(post("/api/auth/debug", { enabled: true, minutes: 20 }));
    expect(await debugOf()).toBe(true);
    const row = await prisma.user.findUniqueOrThrow({ where: { id: user.id } });
    expect(row.debugTag).toMatch(/^[A-Za-z0-9_-]{22}$/);
    await prisma.user.update({ where: { id: user.id }, data: { debugUntil: new Date(row.debugUntil!.getTime() + 60_000) } });
    expect(await debugOf()).toBe(false);
    await prisma.user.update({ where: { id: user.id }, data: { debugUntil: row.debugUntil } });
    expect(await debugOf()).toBe(true);
    await prisma.user.update({ where: { id: other.id }, data: { debugUntil: row.debugUntil, debugTag: row.debugTag } });
    const otherToken = sessionOf(await login("wendy", PASSWORD));
    const otherSession = await contextFor(otherToken);
    expect(otherSession.ok && otherSession.context.debug).toBe(false);

    // Even with a valid tag, a window ending more than 120 minutes ahead is refused.
    const keys = (await contextFor(token)) as Extract<Awaited<ReturnType<typeof contextFor>>, { ok: true }>;
    const far = new Date(Date.now() + 121 * 60_000);
    await prisma.user.update({ where: { id: user.id }, data: { debugUntil: far, debugTag: debugWindowTag(keys.context.keys.indexKey, user.id, far) } });
    expect(await debugOf()).toBe(false);
    expect(await debugOf(new Date(Date.now() + 2 * 60_000))).toBe(true);
  });

  it("in production, log.debug writes only for a context whose window is open", async () => {
    await signUpUser("sybil");
    const token = sessionOf(await login("sybil", PASSWORD));
    jar.session = token;
    const closed = await contextFor(token);
    await debugRoute(post("/api/auth/debug", { enabled: true }));
    const opened = await contextFor(token);
    if (!closed.ok || !opened.ok) throw new Error("setup");
    const lines: string[] = [];
    const restore = setLogSink((line) => lines.push(line));
    try {
      vi.stubEnv("NODE_ENV", "production");
      vi.stubEnv("DEBUG", "1");
      log.debug(closed.context, "test.detail", { value: "synthetic" });
      expect(lines).toHaveLength(0);
      log.debug(opened.context, "test.detail", { value: "synthetic" });
      expect(lines.filter((l) => l.includes("test.detail"))).toHaveLength(1);
    } finally {
      restore();
      vi.unstubAllEnvs();
    }
  });
});

describe("logging", () => {
  it("auth routes never log a password, recovery code, cookie, or key", async () => {
    vi.stubEnv("SIGNUP_MODE", "open");
    const lines: string[] = [];
    const restore = setLogSink((line) => lines.push(line));
    const secrets: string[] = [PASSWORD, NEW_PASSWORD];
    try {
      const signup = await signupRoute(post("/api/auth/signup", { email: email("trent"), password: PASSWORD }));
      const { recoveryCode } = (await signup.json()) as { recoveryCode: string };
      secrets.push(recoveryCode, sessionOf(signup)!, deviceOf(signup)!);
      await login("trent", "synthetic wrong passphrase");
      secrets.push("synthetic wrong passphrase");
      const ok = await login("trent", PASSWORD);
      secrets.push(sessionOf(ok)!);
      jar.session = sessionOf(ok);
      const changed = await passwordRoute(post("/api/auth/password", { currentPassword: PASSWORD, newPassword: NEW_PASSWORD }));
      secrets.push(sessionOf(changed)!);
      const recovered = await recoverRoute(post("/api/auth/recover", { email: email("trent"), recoveryCode, newPassword: PASSWORD }));
      const { recoveryCode: next } = (await recovered.json()) as { recoveryCode: string };
      secrets.push(next);
      await contextFor("garbage-cookie-value");

      const session = await contextFor(sessionOf(recovered));
      if (!session.ok) throw new Error("setup");
      for (const key of Object.values(session.context.keys)) secrets.push(key.toString("hex"), key.toString("base64"), key.toString("base64url"));
    } finally {
      restore();
    }
    expect(lines.length).toBeGreaterThan(5);
    const output = lines.join("\n");
    for (const secret of secrets) expect(output).not.toContain(secret);
    for (const line of lines) expect(JSON.parse(line).logRejected).toBeUndefined();
  });
});
