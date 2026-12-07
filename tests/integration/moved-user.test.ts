/**
 * The write freeze of a moved user (docs/simplification/IMPLEMENTATION.md R2), against Postgres.
 *
 * A simulated mover does what the move to the new version does to v1's rows: in one transaction it
 * takes the user's row lock (`SELECT ... FOR UPDATE`), then sets `User.docMigratedAt` and commits.
 * A v1 writer that started while the mover held the lock must wait, then be refused
 * (`UserMoved`) and write nothing:
 *
 * 1. an import commit (SERIALIZABLE): its first attempt fails its locking read with a
 *    serialization error and retries into the refusal;
 * 2. a raw-first upload through `previewStatementUpload` (READ COMMITTED);
 * 3. the command-line import (`importStatementFiles`), whose commit the mover overtakes;
 * 3a. the valuation lease writer (`rebuildValuation` through `claimBuildLease`) for a moved user;
 * 4. every API route under `src/app/api` (discovered as `log-canary.test.ts` does), driven for a
 *    moved user: sign-in, the sign-outs, password change, recovery, recovery-code reissue, and
 *    export succeed (the export carries `movedAt` and its note); every other write is 409
 *    `USER_MOVED` with no row of the database changed; reads change nothing.
 *
 * All data is synthetic.
 */
import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { gzipSync } from "node:zlib";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/vault/crypto", async (importOriginal) => (await import("@/lib/security/__tests__/fast-kdf")).fastKdfCryptoMock(importOriginal as never));
const jar = vi.hoisted(() => new Map<string, string>());
vi.mock("next/headers", () => ({
  cookies: async () => ({
    get: (name: string) => (jar.has(name) ? { name, value: jar.get(name)! } : undefined),
    getAll: () => [...jar].map(([name, value]) => ({ name, value })),
    has: (name: string) => jar.has(name)
  }),
  headers: async () => new Headers()
}));

import { Prisma, PrismaClient, RawPayloadKind, UserRole } from "@prisma/client";
import { setClassificationOverride } from "@/lib/analytics/services/mutations";
import { previewStatementUpload } from "@/lib/import/statements";
import { importStatementFiles } from "@/lib/import/statement-cli";
import { commitImportBatch } from "@/lib/ledger/ingestion";
import { instrumentToken } from "@/lib/ledger/instrument-token";
import { runReconciliation } from "@/lib/ledger/reconciliation";
import { prisma as appPrisma } from "@/lib/prisma";
import { createUserWithKeys } from "@/lib/security/accounts";
import { sessionCookieName } from "@/lib/security/config";
import { UserMoved } from "@/lib/security/move-lock";
import { resolveSessionToken } from "@/lib/security/session";
import { rebuildValuation } from "@/lib/valuation/persist";
import type { VaultContext } from "@/lib/vault/context";
import { saveListingChoice } from "@/lib/vault/repos/listing-choices";
import { createRawPayload } from "@/lib/vault/repos/raw-payloads";
import { createVaultUser } from "./helpers/vault-user";

const testDatabaseUrl = process.env.TEST_DATABASE_URL;
if (!testDatabaseUrl || new URL(testDatabaseUrl).pathname.replace(/^\//, "") !== "portfolytics_test") {
  throw new Error("TEST_DATABASE_URL must point to the portfolytics_test database");
}
const prisma = new PrismaClient({ datasourceUrl: testDatabaseUrl });
/** The mover's own connection. */
const mover = new PrismaClient({ datasourceUrl: testDatabaseUrl });

const DOMAIN = "@moved-user.example.test";
const MOVED_AT = new Date("2026-11-30T12:00:00.000Z");
const ISIN = "XS0MOVEDUS02";
const SYMBOL = "ZZMOVED";
const csv = (...rows: string[]) => ["Date,Action,Symbol,ISIN,Name,Quantity,Price,Amount,Currency,Reference", ...rows].join("\n") + "\n";
const FIRST = csv("2026-03-02,Deposit,,,,,,1000.00,GBP,MV-1", `2026-03-03,Buy,${SYMBOL},${ISIN},Moved Example plc,10,50,500.00,GBP,MV-2`);
const SECOND = csv("2026-03-09,Deposit,,,,,,250.00,GBP,MV-3");
const NEW_ACCOUNT = { mode: "new" as const, institutionSlug: "manual", name: "Moved", currency: "GBP", accountNumber: "MOVED-0001" };

async function cleanUp() {
  await prisma.user.deleteMany({ where: { email: { endsWith: DOMAIN } } });
  await prisma.instrument.deleteMany({ where: { symbol: SYMBOL } });
}

beforeAll(async () => {
  await cleanUp();
  await prisma.institution.upsert({ where: { slug: "manual" }, update: {}, create: { slug: "manual", name: "Manual" } });
});
afterAll(async () => {
  await cleanUp();
  await Promise.all([prisma.$disconnect(), mover.$disconnect()]);
});

/** Rows of every table but the migration log, as one digest per table. */
async function databaseDigest(): Promise<Record<string, string>> {
  const tables = await prisma.$queryRaw<Array<{ name: string }>>`SELECT tablename AS name FROM pg_tables WHERE schemaname = 'public' AND tablename <> '_prisma_migrations' ORDER BY tablename`;
  const out: Record<string, string> = {};
  for (const { name } of tables) {
    const [row] = await prisma.$queryRawUnsafe<Array<{ digest: string | null }>>(`SELECT md5(string_agg(t::text, '|' ORDER BY t::text)) AS digest FROM "${name}" t`);
    out[name] = row.digest ?? "";
  }
  return out;
}

/** How many backends wait for a row lock now. */
async function waitingForRowLock(): Promise<number> {
  const [row] = await prisma.$queryRaw<Array<{ n: number }>>`SELECT count(*)::int AS n FROM pg_locks WHERE NOT granted AND locktype IN ('tuple', 'transactionid')`;
  return row.n;
}

/**
 * The mover: takes the user's row lock, starts `writer` (`onHeld`), waits until a backend waits
 * for that lock (at most three seconds, so a writer that does not wait cannot hang the test),
 * then sets the marker and commits. Returns the writer's outcome.
 */
async function moveWhile<T>(userId: string, onHeld: () => Promise<T>): Promise<{ writer: PromiseSettledResult<T>; waited: boolean }> {
  let release!: () => void;
  const released = new Promise<void>((resolve) => (release = resolve));
  let held!: () => void;
  const isHeld = new Promise<void>((resolve) => (held = resolve));
  const move = mover.$transaction(
    async (tx) => {
      await tx.$queryRaw`SELECT 1 FROM "User" WHERE id = ${userId} FOR UPDATE`;
      held();
      await released;
      await tx.$executeRaw`UPDATE "User" SET "docMigratedAt" = ${MOVED_AT} WHERE id = ${userId}`;
    },
    { timeout: 20_000 }
  );
  await isHeld;
  const writer = Promise.allSettled([onHeld()]).then(([outcome]) => outcome);
  let waited = false;
  for (let i = 0; i < 60 && !waited; i += 1) {
    waited = (await waitingForRowLock()) > 0;
    if (!waited) await new Promise((resolve) => setTimeout(resolve, 50));
  }
  release();
  await move;
  return { writer: await writer, waited };
}

/** A client that counts the serializable transactions it opens (the import commit's attempts). */
function countingClient(client: PrismaClient) {
  let serializable = 0;
  const proxy = new Proxy(client, {
    get(target, property) {
      if (property === "$transaction") {
        return (operation: unknown, options?: { isolationLevel?: Prisma.TransactionIsolationLevel }) => {
          if (options?.isolationLevel === Prisma.TransactionIsolationLevel.Serializable) serializable += 1;
          return (target.$transaction as (operation: unknown, options?: unknown) => Promise<unknown>)(operation, options);
        };
      }
      const value = Reflect.get(target, property, target) as unknown;
      return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(target) : value;
    }
  });
  return { client: proxy, attempts: () => serializable };
}

async function ownRows(userId: string) {
  const [transactions, staged, committed, raw] = await Promise.all([
    prisma.transaction.count({ where: { userId } }),
    prisma.importBatch.count({ where: { userId, status: "STAGED" } }),
    prisma.importBatch.count({ where: { userId, status: "COMMITTED" } }),
    prisma.rawPayload.count({ where: { userId } })
  ]);
  return { transactions, staged, committed, raw };
}

describe.sequential("a v1 writer racing the move", () => {
  it("(1) an import commit blocked on the user row retries after the move and is refused, writing nothing", async () => {
    const { user, vault } = await createVaultUser(prisma, { email: `commit${DOMAIN}` });
    const preview = await previewStatementUpload(prisma, vault, { content: FIRST, fileName: "first.csv", formatId: "generic-csv", account: NEW_ACCOUNT });
    const before = await ownRows(user.id);
    expect(before).toMatchObject({ transactions: 0, staged: 1, committed: 0 });

    const counting = countingClient(prisma);
    const { writer, waited } = await moveWhile(user.id, () => commitImportBatch(counting.client, vault, preview.id));
    expect(waited).toBe(true);
    expect(writer.status).toBe("rejected");
    expect((writer as PromiseRejectedResult).reason).toBeInstanceOf(UserMoved);
    expect((writer as PromiseRejectedResult).reason).toMatchObject({ status: 409, code: "USER_MOVED" });
    // The first attempt lost to the mover's update and was retried; the retry saw the marker.
    expect(counting.attempts()).toBeGreaterThanOrEqual(2);
    expect(await ownRows(user.id)).toEqual(before);
  });

  it("(2) a raw-first upload blocked on the user row is refused after the move and stores nothing", async () => {
    const { user, vault } = await createVaultUser(prisma, { email: `upload${DOMAIN}` });
    const before = await databaseDigest();
    const { writer, waited } = await moveWhile(user.id, () =>
      previewStatementUpload(prisma, vault, { content: FIRST, fileName: "first.csv", formatId: "generic-csv", account: NEW_ACCOUNT })
    );
    expect(waited).toBe(true);
    expect(writer.status).toBe("rejected");
    expect((writer as PromiseRejectedResult).reason).toBeInstanceOf(UserMoved);
    const after = await databaseDigest();
    // Only the marker itself changed.
    expect(Object.keys(before).filter((table) => before[table] !== after[table])).toEqual(["User"]);
    expect(await ownRows(user.id)).toEqual({ transactions: 0, staged: 0, committed: 0, raw: 0 });
  });

  it("(3) the command-line import is refused when the move overtakes its commit, and commits nothing", async () => {
    const { user, vault } = await createVaultUser(prisma, { email: `script${DOMAIN}` });
    // The mover starts just before the script's serializable commit opens, and moves once the
    // commit waits for the user row.
    let moved: Promise<{ writer: PromiseSettledResult<void>; waited: boolean }> | null = null;
    let started!: () => void;
    const commitStarted = new Promise<void>((resolve) => (started = resolve));
    const racing = new Proxy(prisma, {
      get(target, property) {
        if (property === "$transaction") {
          return async (operation: unknown, options?: { isolationLevel?: Prisma.TransactionIsolationLevel }) => {
            if (!moved && options?.isolationLevel === Prisma.TransactionIsolationLevel.Serializable) {
              moved = moveWhile(user.id, async () => {
                started();
              });
              await commitStarted;
            }
            return (target.$transaction as (operation: unknown, options?: unknown) => Promise<unknown>)(operation, options);
          };
        }
        const value = Reflect.get(target, property, target) as unknown;
        return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(target) : value;
      }
    });
    const lines: string[] = [];
    const run = importStatementFiles(racing, vault, [{ name: "first.csv", content: FIRST }], { commit: true, acceptSelfCheckFailure: false, showFigures: false, backfill: false, account: NEW_ACCOUNT, formatId: "generic-csv" }, (line) => lines.push(line));
    await expect(run).rejects.toBeInstanceOf(UserMoved);
    expect(moved).not.toBeNull();
    expect((await moved!).waited).toBe(true);
    // The preview staged its batch before the move; nothing was committed after it.
    expect(await ownRows(user.id)).toMatchObject({ transactions: 0, committed: 0, staged: 1 });
    expect(lines.some((line) => line.includes("committed batch"))).toBe(false);
  });

  it("(3a) the valuation lease writer refuses a moved user and leaves the stored build alone", async () => {
    const { user, vault } = await createVaultUser(prisma, { email: `lease${DOMAIN}` });
    const preview = await previewStatementUpload(prisma, vault, { content: FIRST, fileName: "first.csv", formatId: "generic-csv", account: NEW_ACCOUNT });
    await commitImportBatch(prisma, vault, preview.id);
    expect((await rebuildValuation(prisma, vault, { force: true })).status).toBe("BUILT");
    const stored = await prisma.valuationSnapshot.findUniqueOrThrow({ where: { userId: user.id } });

    await prisma.user.update({ where: { id: user.id }, data: { docMigratedAt: MOVED_AT } });
    await expect(rebuildValuation(prisma, vault, { force: true })).rejects.toBeInstanceOf(UserMoved);
    expect(await prisma.valuationSnapshot.findUniqueOrThrow({ where: { userId: user.id } })).toEqual(stored);

    // A moved user who never had a build gets no row at all.
    const other = await createVaultUser(prisma, { email: `lease-none${DOMAIN}` });
    await prisma.user.update({ where: { id: other.user.id }, data: { docMigratedAt: MOVED_AT } });
    await expect(rebuildValuation(prisma, other.vault, { force: true })).rejects.toBeInstanceOf(UserMoved);
    expect(await prisma.valuationSnapshot.count({ where: { userId: other.user.id } })).toBe(0);
  });
});

// ---------------------------------------------------------------------------------------
// (4) Every route, for a moved user
// ---------------------------------------------------------------------------------------

const APP = path.join(process.cwd(), "src/app");
const ORIGIN = "http://localhost";
const ROUTE_METHODS = ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"] as const;
type Method = (typeof ROUTE_METHODS)[number];
type RouteCall = { params?: Record<string, string>; json?: unknown; form?: FormData };

/** Every route file under src/app/api with each method it exports, as `log-canary.test.ts` discovers them. */
async function discoverRoutes(): Promise<string[]> {
  const out: string[] = [];
  const visit = async (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) await visit(full);
      else if (entry.name === "route.ts") {
        const mod = (await import(full)) as Record<string, unknown>;
        for (const method of ROUTE_METHODS) if (typeof mod[method] === "function") out.push(`${path.relative(APP, full)} ${method}`);
      }
    }
  };
  await visit(path.join(APP, "api"));
  return out.sort();
}

const driven = new Set<string>();

function updateJar(response: Response) {
  for (const header of response.headers.getSetCookie()) {
    const [pair] = header.split(";");
    const index = pair.indexOf("=");
    const name = pair.slice(0, index).trim();
    const value = decodeURIComponent(pair.slice(index + 1).trim());
    if (value === "" || /max-age=0/i.test(header)) jar.delete(name);
    else jar.set(name, value);
  }
}

async function route(file: string, method: Method, call: RouteCall = {}): Promise<Response> {
  driven.add(`${file} ${method}`);
  const mod = (await import(path.join(APP, file))) as Record<string, (request: Request, context: unknown) => Promise<Response>>;
  const cookie = [...jar].map(([name, value]) => `${name}=${encodeURIComponent(value)}`).join("; ");
  const headers: Record<string, string> = { origin: ORIGIN, "sec-fetch-site": "same-origin", ...(cookie ? { cookie } : {}) };
  let body: BodyInit | undefined;
  if (call.json !== undefined) {
    body = JSON.stringify(call.json);
    headers["content-type"] = "application/json";
  } else if (call.form) body = call.form;
  const urlPath = `/${path.dirname(file)}`.replace(/\[(\w+)\]/g, (_m, name: string) => encodeURIComponent(call.params?.[name] ?? name));
  const response = await mod[method](new Request(`${ORIGIN}${urlPath}`, { method, headers, body }), { params: Promise.resolve(call.params ?? {}) });
  updateJar(response);
  return response;
}

function uploadForm(content: string, fileName: string, fields: Record<string, string>): FormData {
  const form = new FormData();
  form.set("file", new Blob([gzipSync(Buffer.from(content, "utf8"))]), "upload.gz");
  form.set("fileName", fileName);
  for (const [name, value] of Object.entries(fields)) form.set(name, value);
  return form;
}

const digestOf = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

describe("every route for a moved user", () => {
  it("answers sign-in, sign-outs, key changes, and export, refuses every other write with 409 USER_MOVED, and changes no row", async () => {
    vi.stubEnv("SIGNUP_MODE", "open");
    const EMAIL = `routes${DOMAIN}`;
    const PASSWORD = "synthetic moved passphrase alpha";
    const created = await createUserWithKeys(appPrisma, { email: EMAIL, password: PASSWORD });
    if (created.kind !== "ok") throw new Error("setup");
    const userId = created.user.id;
    // An admin, so the admin-only link route is refused for the move and not for the role.
    await prisma.user.update({ where: { id: userId }, data: { role: UserRole.ADMIN } });
    expect((await route("api/auth/login/route.ts", "POST", { json: { email: EMAIL, password: PASSWORD } })).status).toBe(200);
    const resolved = await resolveSessionToken(appPrisma, jar.get(sessionCookieName()));
    if (!resolved.ok) throw new Error("setup");
    const vault: VaultContext = resolved.context;

    // Everything the routes below would change, written before the move.
    const committed = await previewStatementUpload(appPrisma, vault, { content: FIRST, fileName: "first.csv", formatId: "generic-csv", account: NEW_ACCOUNT });
    await commitImportBatch(appPrisma, vault, committed.id);
    const accountId = (await prisma.account.findFirstOrThrow({ where: { userId }, select: { id: true } })).id;
    const staged = await previewStatementUpload(appPrisma, vault, { content: SECOND, fileName: "second.csv", formatId: "generic-csv", account: { mode: "existing", accountId } });
    const upload = await createRawPayload(appPrisma, vault, { kind: RawPayloadKind.CSV_TEXT, provider: "generic-csv", sourceRef: "unused.csv", content: SECOND });
    const instrument = await prisma.instrument.findFirstOrThrow({ where: { isin: ISIN } });
    const token = instrumentToken(vault, instrument.id);
    await setClassificationOverride(appPrisma, vault, instrument.id, { sector: "ENERGY" });
    const choice = await saveListingChoice(appPrisma, vault, { instrumentId: instrument.id, choice: { kind: "NO_MARKET_DATA" }, origin: null, checkAtChoice: null, chosenAt: new Date(), expectedRevision: null });
    expect((await rebuildValuation(appPrisma, vault, { force: true })).status).toBe("BUILT");
    await runReconciliation(appPrisma, vault);

    // The move.
    await prisma.user.update({ where: { id: userId }, data: { docMigratedAt: MOVED_AT } });

    const refused: Array<[string, Method, RouteCall]> = [
      ["api/accounts/[accountId]/route.ts", "PATCH", { params: { accountId }, json: { accountType: "ISA" } }],
      ["api/accounts/[accountId]/snapshots/manual/route.ts", "POST", { params: { accountId }, json: { asOf: "2026-03-04T18:00:00Z", positions: [], cashBalances: [{ currency: "GBP", balance: "500" }] } }],
      ["api/analytics/classifications/[instrumentToken]/route.ts", "PUT", { params: { instrumentToken: token }, json: { sector: "UTILITIES" } }],
      ["api/analytics/classifications/[instrumentToken]/route.ts", "DELETE", { params: { instrumentToken: token } }],
      ["api/analytics/recompute/route.ts", "POST", { json: { force: true } }],
      ["api/analytics/settings/route.ts", "PUT", { json: { timeZone: "America/New_York" } }],
      ["api/auth/debug/route.ts", "POST", { json: { enabled: true, minutes: 30 } }],
      ["api/imports/[id]/commit/route.ts", "POST", { params: { id: staged.id } }],
      ["api/imports/[id]/discard/route.ts", "POST", { params: { id: staged.id } }],
      ["api/imports/[id]/rollback/route.ts", "POST", { params: { id: committed.id } }],
      ["api/imports/preview/route.ts", "POST", { form: uploadForm(csv("2026-03-16,Deposit,,,,,,75.00,GBP,MV-4"), "third.csv", { format: "generic-csv", accountMode: "existing", accountId }) }],
      ["api/listings/check/route.ts", "POST", { json: { instrumentToken: token, symbol: "MOVED.L" } }],
      ["api/listings/choice/route.ts", "PUT", { json: { instrumentToken: token, kind: "NO_MARKET_DATA", expectedRevision: choice.revision } }],
      ["api/listings/choice/route.ts", "DELETE", { json: { instrumentToken: token, expectedRevision: choice.revision } }],
      ["api/listings/lookup/route.ts", "POST", { json: { instrumentToken: token, query: "MOVED.L" } }],
      ["api/listings/suggest/route.ts", "POST", { json: { instrumentToken: token } }],
      ["api/market-data/links/route.ts", "PUT", { json: { instrumentId: instrument.id, status: "NO_MARKET_DATA" } }],
      ["api/market-data/prepare/route.ts", "POST", {}],
      ["api/market-data/refresh/route.ts", "POST", { json: { trigger: "manual" } }],
      ["api/reconciliation/route.ts", "POST", {}],
      ["api/transfers/route.ts", "POST", { json: { approve: [], dismiss: [], unlink: [] } }],
      ["api/uploads/[id]/delete/route.ts", "POST", { params: { id: upload.id } }]
    ];
    for (const [file, method, call] of refused) {
      const before = await databaseDigest();
      const response = await route(file, method, call);
      const body = (await response.json()) as { error?: string; code?: string };
      expect([`${file} ${method}`, response.status, body.code]).toEqual([`${file} ${method}`, 409, "USER_MOVED"]);
      expect(body.error).toBe("Portfolytics has moved on. Reload to open the new version.");
      expect(response.headers.get("cache-control")).toBe("private, no-store");
      const after = await databaseDigest();
      expect([`${file} ${method}`, Object.keys(before).filter((table) => before[table] !== after[table])]).toEqual([`${file} ${method}`, []]);
    }

    // Reads change nothing and are answered. The cron is the platform's, not the user's: without
    // its secret configured (as here) it answers 503 before anything else.
    const reads: Array<[string, Method, number]> = [
      ["api/analytics/settings/route.ts", "GET", 200],
      ["api/analytics/status/route.ts", "GET", 200],
      ["api/auth/me/route.ts", "GET", 200],
      ["api/cron/market-data/route.ts", "GET", 503],
      ["api/health/route.ts", "GET", 200],
      ["api/holdings/route.ts", "GET", 200],
      ["api/listings/summary/route.ts", "GET", 200],
      ["api/market-data/links/route.ts", "GET", 200],
      ["api/reconciliation/route.ts", "GET", 200],
      ["api/transactions/route.ts", "GET", 200]
    ];
    for (const [file, method, status] of reads) {
      const before = await databaseDigest();
      const response = await route(file, method);
      expect([`${file} ${method}`, response.status]).toEqual([`${file} ${method}`, status]);
      const after = await databaseDigest();
      expect([`${file} ${method}`, Object.keys(before).filter((table) => before[table] !== after[table])]).toEqual([`${file} ${method}`, []]);
    }

    // The export: everything as of the move, labelled.
    const privateBefore = await databaseDigest();
    const exported = await route("api/export/route.ts", "GET");
    expect(exported.status).toBe(200);
    const document = (await exported.json()) as { movedAt?: string; note?: string; transactions: unknown[]; user: { id: string } };
    expect(document.user.id).toBe(userId);
    expect(document.movedAt).toBe(MOVED_AT.toISOString());
    expect(document.note).toBe("records as of your move on 2026-11-30; later changes are in the new version");
    expect(document.transactions).toHaveLength(2);

    // The account's own key operations, then the sign-outs and recovery.
    const NEW_PASSWORD = "synthetic moved passphrase bravo";
    const RECOVERED = "synthetic moved passphrase charlie";
    const reissued = await route("api/auth/recovery-code/route.ts", "POST", { json: { currentPassword: PASSWORD } });
    expect(reissued.status).toBe(200);
    const recoveryCode = String(((await reissued.json()) as { recoveryCode: string }).recoveryCode);
    expect((await route("api/auth/password/route.ts", "POST", { json: { currentPassword: PASSWORD, newPassword: NEW_PASSWORD } })).status).toBe(200);
    expect((await route("api/auth/logout-everywhere/route.ts", "POST")).status).toBe(200);
    jar.delete(sessionCookieName());
    expect((await route("api/auth/recover/route.ts", "POST", { json: { email: EMAIL, recoveryCode, newPassword: RECOVERED } })).status).toBe(200);
    expect((await route("api/auth/logout/route.ts", "POST")).status).toBe(303);
    expect((await route("api/auth/login/route.ts", "POST", { json: { email: EMAIL, password: RECOVERED } })).status).toBe(200);
    // Sign-up makes a new user, who has not moved.
    expect((await route("api/auth/signup/route.ts", "POST", { json: { email: `new${DOMAIN}`, password: PASSWORD } })).status).toBe(201);
    expect((await prisma.user.findUniqueOrThrow({ where: { email: `new${DOMAIN}` } })).docMigratedAt).toBeNull();

    // None of that touched the moved user's records: only the user row and sessions changed.
    const privateAfter = await databaseDigest();
    expect(Object.keys(privateBefore).filter((table) => privateBefore[table] !== privateAfter[table]).sort()).toEqual(["Session", "User"]);
    expect(digestOf(await prisma.user.findUniqueOrThrow({ where: { id: userId }, select: { docMigratedAt: true } }))).toBe(digestOf({ docMigratedAt: MOVED_AT }));

    // Every route was driven.
    expect([...driven].sort()).toEqual(await discoverRoutes());
    vi.unstubAllEnvs();
  });
});
