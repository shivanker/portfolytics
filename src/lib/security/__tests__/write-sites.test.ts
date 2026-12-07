/**
 * The write freeze's static inventory (docs/simplification/IMPLEMENTATION.md R2): every Prisma
 * write call and every raw query under `src/` and `scripts/` (tests excluded; TypeScript and
 * JavaScript alike) is listed here by file, call, and class, and the test fails on one that is
 * not, or on a count that changed. The scanner is `write-scan.ts`; it is lexical, and it reports
 * every call shape it cannot follow (a delegate or write method reached by computed access,
 * assigned, destructured, or typed as a delegate; `$transaction` given anything but an inline
 * callback or array; a raw query whose argument is not written at the call). Such a shape fails
 * the test unless `ALLOWED` lists it by file and line with its class and reason.
 *
 * Classes:
 *
 * - `guarded`: a write of a user's private rows. Inside its top-level declaration, an awaited
 *   `lockUserForWrite(` must come before it, or it must run inside the callback given to
 *   `withUserWriteLock(` (`src/lib/security/move-lock.ts`); the test checks that, and that no
 *   other class does. There is no rule for a writer guarded only by its caller: such a write
 *   fails the test, and is guarded in its own text instead.
 * - `read-only`: writes nothing (a select, a locking read, an advisory lock, a read-only mode).
 *   Raw SQL that inserts, updates, deletes, or truncates is never read-only.
 * - `shared`: shared reference data (the instrument catalogue and market data), no user's rows.
 * - `session`: sign-up, sessions, and key changes on the user row, which a moved user keeps.
 * - `throttle`: the sign-in back-off counters on the user row.
 *
 * Independently of the list, a write of a private model (by its delegate, or by raw SQL that
 * inserts into, updates, deletes from, or truncates its table) must be guarded.
 */
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { scanSource, type Problem, type Shape, type Site } from "./write-scan";

type WriteClass = "guarded" | "read-only" | "shared" | "session" | "throttle";
type Counts = Partial<Record<WriteClass, number>>;

const INVENTORY: Record<string, Record<string, Counts>> = {
  // select 1
  "src/app/api/health/route.ts": { $queryRaw: { "read-only": 1 } },
  // the user's analytics settings
  "src/lib/analytics/services/mutations.ts": { "userAnalyticsSettings.upsert": { guarded: 1 } },
  // the shared instrument catalogue; the raw statement makes a market link due again
  "src/lib/ledger/instruments.ts": {
    "instrumentAlias.createMany": { shared: 1 },
    "instrumentAlias.createManyAndReturn": { shared: 1 },
    "instrument.update": { shared: 1 },
    "instrument.updateMany": { shared: 1 },
    "instrument.create": { shared: 1 },
    $executeRaw: { shared: 1 }
  },
  // SET TRANSACTION READ ONLY, and the fingerprint's settings select
  "src/lib/ledger/loader.ts": { $executeRaw: { "read-only": 1 }, $queryRaw: { "read-only": 1 } },
  // a listing row, and its lock (the choice itself goes through listing-choices.ts)
  "src/lib/listings/choose.ts": { "marketSymbol.createMany": { shared: 1 }, $queryRaw: { "read-only": 1 } },
  "src/lib/market-data/fx.ts": { "fxRate.createMany": { shared: 1 }, "fxRate.update": { shared: 1 }, "marketDataFetch.update": { shared: 1 } },
  "src/lib/market-data/links.ts": { "instrumentMarketLink.upsert": { shared: 2 }, "marketSymbol.createMany": { shared: 1 }, $queryRaw: { "read-only": 1 } },
  "src/lib/market-data/listing-needs.ts": { $executeRaw: { shared: 1 } },
  "src/lib/market-data/live-fx.ts": { $queryRaw: { "read-only": 1 }, $executeRaw: { shared: 2 } },
  "src/lib/market-data/needs.ts": { "instrumentMarketLink.updateMany": { shared: 1 }, $executeRaw: { shared: 4 } },
  "src/lib/market-data/prune.ts": { $executeRaw: { shared: 1 } },
  "src/lib/market-data/quotes.ts": { $queryRaw: { "read-only": 1 }, $executeRaw: { shared: 1 } },
  "src/lib/market-data/refresh.ts": { "marketDataFetch.update": { shared: 2 } },
  "src/lib/market-data/resolution.ts": {
    "marketDataFetch.update": { shared: 2 },
    "marketSymbol.upsert": { shared: 1 },
    "instrumentMarketLink.updateMany": { shared: 1 },
    "instrumentMarketLink.createMany": { shared: 1 },
    "instrumentMarketLink.update": { shared: 1 },
    "instrument.update": { shared: 1 },
    $executeRaw: { shared: 1 },
    $queryRaw: { "read-only": 2 }
  },
  "src/lib/market-data/store.ts": {
    "marketDataFetch.create": { shared: 1 },
    "marketPrice.createMany": { shared: 1 },
    "marketPrice.update": { shared: 1 },
    "marketSplit.create": { shared: 1 },
    "marketSplit.update": { shared: 1 },
    "marketSymbol.update": { shared: 3 },
    "marketSymbol.updateMany": { shared: 1 },
    $queryRaw: { "read-only": 1 },
    $executeRaw: { shared: 1 }
  },
  "src/lib/market-data/suggestions.ts": { "marketDataFetch.create": { shared: 1 }, "listingSuggestion.upsert": { shared: 1 } },
  // the claims are UPDATE ... RETURNING on MarketSymbol (claimListings) and LiveFxRate (claimPairs)
  "src/lib/market-data/top-up.ts": {
    "marketPrice.createMany": { shared: 1 },
    "marketSymbol.update": { shared: 1 },
    "marketDataFetch.update": { shared: 1 },
    $queryRaw: { "read-only": 1, shared: 2 },
    $executeRaw: { shared: 2 }
  },
  // sign-up, the password and recovery key changes, sign-out everywhere; the debug window is the
  // user's own setting and is guarded (setDebugWindow)
  "src/lib/security/accounts.ts": { "user.create": { session: 1 }, "user.updateMany": { session: 4 }, "user.update": { session: 1, guarded: 1 } },
  // the lock itself: SELECT "docMigratedAt" ... FOR UPDATE
  "src/lib/security/move-lock.ts": { $queryRaw: { "read-only": 1 } },
  // session rows, and the epoch read FOR SHARE when one is created
  "src/lib/security/session-store.ts": { "session.deleteMany": { session: 6 }, "session.create": { session: 1 }, $queryRaw: { "read-only": 1 } },
  "src/lib/security/throttle.ts": { "user.updateMany": { throttle: 1 }, "user.update": { throttle: 1 } },
  "src/lib/valuation/fingerprint.ts": { $queryRaw: { "read-only": 1 } },
  // the two account row locks inside guarded writers, and the fingerprint aggregate
  "src/lib/vault/repos/accounts.ts": { "account.update": { guarded: 2 }, "account.create": { guarded: 1 }, "account.deleteMany": { guarded: 1 }, $queryRaw: { guarded: 2, "read-only": 1 } },
  "src/lib/vault/repos/broker-evidence.ts": { "brokerSnapshotSet.create": { guarded: 1 }, "brokerSnapshotSet.deleteMany": { guarded: 1 }, $queryRaw: { "read-only": 1 } },
  "src/lib/vault/repos/classifications.ts": {
    "userInstrumentClassification.update": { guarded: 1 },
    "userInstrumentClassification.create": { guarded: 1 },
    "userInstrumentClassification.deleteMany": { guarded: 1 }
  },
  "src/lib/vault/repos/import-batches.ts": {
    "importBatch.create": { guarded: 1 },
    "importRow.update": { guarded: 1 },
    "importBatch.updateMany": { guarded: 2 },
    "importRow.deleteMany": { guarded: 1 },
    "importBatch.deleteMany": { guarded: 1 },
    $executeRaw: { guarded: 1 }
  },
  "src/lib/vault/repos/listing-choices.ts": { "userListingChoice.createMany": { guarded: 1 }, "userListingChoice.updateMany": { guarded: 1 }, "userListingChoice.deleteMany": { guarded: 1 } },
  "src/lib/vault/repos/raw-payloads.ts": { "rawPayload.create": { guarded: 1 }, "rawPayload.deleteMany": { guarded: 1 }, "rawPayload.updateMany": { guarded: 2 } },
  "src/lib/vault/repos/reconciliation-runs.ts": { "reconciliationRun.create": { guarded: 1 }, "reconciliationRun.deleteMany": { guarded: 2 }, "reconciliationRun.update": { guarded: 1 } },
  "src/lib/vault/repos/transactions.ts": {
    "transaction.createManyAndReturn": { guarded: 2 },
    "transaction.createMany": { guarded: 1 },
    "transaction.deleteMany": { guarded: 1 },
    $queryRaw: { "read-only": 4 }
  },
  // the link-end rows (guarded), the decision advisory lock, and the accounts' FOR UPDATE read
  "src/lib/vault/repos/transfer-decisions.ts": {
    "transferDecision.create": { guarded: 1 },
    "transferDecision.createMany": { guarded: 1 },
    "transferDecision.deleteMany": { guarded: 2 },
    $executeRaw: { guarded: 1, "read-only": 1 },
    $queryRaw: { "read-only": 1 }
  },
  // the build lease (claimBuildLease's INSERT ... ON CONFLICT), the stored build, its release
  "src/lib/vault/repos/valuation-snapshots.ts": { "valuationSnapshot.updateMany": { guarded: 2 }, $queryRaw: { guarded: 1 } }
};

/**
 * Shapes the scanner cannot follow that today's code has, each a legitimate one, by file and
 * line. A new one, or one that moved, fails the test until it is listed again.
 */
const ALLOWED: Record<string, { shape: Shape; class: WriteClass; reason: string }> = {
  "src/lib/ledger/ingestion.ts:715": {
    shape: "transaction-argument",
    class: "guarded",
    reason: "withSerializableRetry's attempt: `locked`, declared just above, awaits lockUserForWrite before it runs the operation"
  }
};

const ROOT = process.cwd();
const schema = fs.readFileSync(path.join(ROOT, "prisma/schema.prisma"), "utf8");
const MODELS = [...schema.matchAll(/^model (\w+)/gm)].map((match) => match[1]);
/** Private models: the vault's (eslint.config.mjs `VAULT_ONLY_MODELS`) and the analytics settings. */
const PRIVATE_MODELS = ["Account", "BrokerSnapshotSet", "ImportBatch", "ImportRow", "RawPayload", "ReconciliationRun", "Transaction", "TransferDecision", "TransferLinkEnd", "UserInstrumentClassification", "UserListingChoice", "ValuationSnapshot", "UserAnalyticsSettings"];
const OPTIONS = { models: MODELS, privateModels: PRIVATE_MODELS };

function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(path.join(ROOT, dir), { withFileTypes: true })) {
    const rel = path.posix.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name !== "__tests__" && entry.name !== "node_modules") out.push(...sourceFiles(rel));
    } else if (/\.(ts|tsx|mts|cts|js|jsx|mjs|cjs)$/.test(entry.name) && !/\.test\.[cm]?[jt]sx?$/.test(entry.name)) {
      out.push(rel);
    }
  }
  return out;
}

const FILES = [...sourceFiles("src"), ...sourceFiles("scripts")];
const SCANS = FILES.map((file) => scanSource(file, fs.readFileSync(path.join(ROOT, file), "utf8"), OPTIONS));
const SITES = SCANS.flatMap((scan) => scan.sites);
const PROBLEMS = SCANS.flatMap((scan) => scan.problems);

/** The shapes the scanner reported that `allowed` does not list, and the listed ones it did not find. */
function shapeProblems(problems: readonly Problem[], allowed: typeof ALLOWED): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const problem of problems) {
    const at = `${problem.file}:${problem.line}`;
    seen.add(at);
    if (allowed[at]?.shape !== problem.shape) out.push(`cannot follow (${problem.shape}): ${at} ${problem.text}`);
  }
  for (const at of Object.keys(allowed)) if (!seen.has(at)) out.push(`allowed but not found: ${at}`);
  return out;
}

/** Each (file, call)'s sites against its listed classes. */
function inventoryProblems(sites: readonly Site[], inventory: typeof INVENTORY, allowed: typeof ALLOWED): string[] {
  const found = new Map<string, Site[]>();
  for (const site of sites) found.set(`${site.file}|${site.call}`, [...(found.get(`${site.file}|${site.call}`) ?? []), site]);
  const problems: string[] = [];
  for (const [key, group] of found) {
    const [file, call] = key.split("|");
    const listed = inventory[file]?.[call];
    const lines = group.map((site) => site.line).join(",");
    if (!listed) {
      problems.push(`unclassified: ${file}:${lines} ${call}`);
      continue;
    }
    const total = Object.values(listed).reduce((sum, count) => sum + (count ?? 0), 0);
    if (total !== group.length) problems.push(`count changed: ${file} ${call} is listed ${total} times and found ${group.length} (lines ${lines})`);
    const locked = group.filter((site) => site.guarded).length;
    if (locked !== (listed.guarded ?? 0)) problems.push(`guard mismatch: ${file} ${call} lists ${listed.guarded ?? 0} guarded and ${locked} take the user's row lock`);
    // A statement that writes is never read-only; an opaque one is what its allowance says.
    const writes = group.filter((site) => site.writesSql || (site.opaque && allowed[`${file}:${site.line}`]?.class !== "read-only")).length;
    if (writes > total - (listed["read-only"] ?? 0)) problems.push(`write classed read-only: ${file} ${call} has ${writes} statements that write and lists ${listed["read-only"]} read-only of ${total}`);
  }
  for (const [file, calls] of Object.entries(inventory)) {
    for (const call of Object.keys(calls)) if (!found.has(`${file}|${call}`)) problems.push(`listed but not found: ${file} ${call}`);
  }
  return problems;
}

describe("the write sites under src/ and scripts/", () => {
  it("finds the calls it is meant to find", () => {
    expect(MODELS).toContain("User");
    expect(SITES.length).toBeGreaterThan(100);
    expect(SITES.some((site) => site.file === "src/lib/vault/repos/valuation-snapshots.ts" && site.call === "$queryRaw" && site.privateWrite)).toBe(true);
  });

  it("follows every write call and raw query, or lists the shape it cannot follow", () => {
    expect(shapeProblems(PROBLEMS, ALLOWED)).toEqual([]);
  });

  it("classes every write call and raw query, with its count", () => {
    expect(inventoryProblems(SITES, INVENTORY, ALLOWED)).toEqual([]);
  });

  it("guards every write of a private model", () => {
    const unguarded = SITES.filter((site) => site.privateWrite && !site.guarded).map((site) => `${site.file}:${site.line} ${site.call}`);
    expect(unguarded).toEqual([]);
  });

  it("totals by class", () => {
    const totals: Record<WriteClass, number> = { guarded: 0, "read-only": 0, shared: 0, session: 0, throttle: 0 };
    for (const calls of Object.values(INVENTORY)) for (const counts of Object.values(calls)) for (const [kind, count] of Object.entries(counts)) totals[kind as WriteClass] += count ?? 0;
    expect(Object.values(totals).reduce((a, b) => a + b, 0)).toBe(SITES.length);
    expect(totals).toEqual({ guarded: 43, "read-only": 22, shared: 52, session: 13, throttle: 2 });
  });

  it("would have caught the market-data claims classed read-only", () => {
    const before = { ...INVENTORY, "src/lib/market-data/top-up.ts": { ...INVENTORY["src/lib/market-data/top-up.ts"], $queryRaw: { "read-only": 3 } } };
    expect(inventoryProblems(SITES, before, ALLOWED)).toEqual([expect.stringMatching(/^write classed read-only: src\/lib\/market-data\/top-up\.ts \$queryRaw has 2 statements/)]);
  });
});

describe("the scanner, on shapes it must report", () => {
  const scan = (body: string) =>
    scanSource("src/example.ts", `import { Prisma, type PrismaClient } from "@prisma/client";\nimport { lockUserForWrite, withUserWriteLock } from "@/lib/security/move-lock";\n\n${body}`, OPTIONS);
  const shapes = (body: string) => scan(body).problems.map((problem) => problem.shape);
  const site = (body: string, call: string) => {
    const found = scan(body).sites.filter((one) => one.call === call);
    expect(found).toHaveLength(1);
    return found[0];
  };

  it("an extracted, destructured, or delegate-typed delegate", () => {
    expect(shapes(`export async function f(tx: Prisma.TransactionClient) {\n  const accounts = tx.account;\n  await accounts.create({ data });\n}`)).toEqual(["extracted-delegate"]);
    expect(shapes(`export async function f(db: PrismaClient) {\n  const { account } = db;\n  await account.deleteMany({});\n}`)).toEqual(["extracted-delegate"]);
    expect(shapes(`export async function f() {\n  return prisma.$transaction(async (t) => {\n    const a = t.account;\n    return a.create({ data });\n  });\n}`)).toEqual(["extracted-delegate"]);
    expect(shapes(`async function write(accounts: Prisma.AccountDelegate) {\n  await accounts.create({ data });\n}`)).toEqual(["extracted-delegate"]);
  });

  it("a computed delegate or method", () => {
    expect(shapes(`export async function f(tx: Prisma.TransactionClient, method: "create") {\n  await tx.account[method]({ data });\n}`)).toEqual(["computed-method"]);
    expect(shapes(`export async function f(db: PrismaClient, model: "account") {\n  await db[model].create({ data });\n}`)).toEqual(["computed-method", "computed-delegate"]);
  });

  it("an extracted or destructured write method", () => {
    expect(shapes(`export async function f(tx: Prisma.TransactionClient) {\n  const create = tx.account.create;\n  await create({ data });\n}`)).toEqual(["extracted-method"]);
    expect(shapes(`export async function f(tx: Prisma.TransactionClient) {\n  const { deleteMany } = tx.account;\n  await deleteMany({});\n}`)).toEqual(["extracted-method", "extracted-delegate"]);
  });

  it("a raw query from a variable or a helper, and a transaction given operations built elsewhere", () => {
    expect(shapes(`export async function f(tx: Prisma.TransactionClient) {\n  const statement = Prisma.sql\`DELETE FROM "Account"\`;\n  await tx.$executeRaw(statement);\n}`)).toEqual(["raw-argument"]);
    expect(shapes(`export async function f(tx: Prisma.TransactionClient) {\n  await tx.$executeRawUnsafe(build("Account"));\n}`)).toEqual(["raw-argument"]);
    expect(shapes(`export async function f(tx: Prisma.TransactionClient) {\n  const run = tx.$executeRaw;\n}`)).toEqual(["raw-argument"]);
    expect(shapes(`export async function f(db: PrismaClient, ops: Prisma.PrismaPromise<unknown>[]) {\n  await db.$transaction(ops);\n}`)).toEqual(["transaction-argument"]);
  });

  it("a lock after the write, or not awaited, does not guard it", () => {
    expect(site(`export async function f(tx: Prisma.TransactionClient, userId: string) {\n  await tx.account.create({ data });\n  await lockUserForWrite(tx, userId);\n}`, "account.create").guarded).toBe(false);
    expect(site(`export async function f(tx: Prisma.TransactionClient, userId: string) {\n  void lockUserForWrite(tx, userId);\n  await tx.account.create({ data });\n}`, "account.create").guarded).toBe(false);
    expect(site(`export async function f(tx: Prisma.TransactionClient, userId: string) {\n  lockUserForWrite(tx, userId);\n  await tx.$executeRaw\`DELETE FROM "Account"\`;\n}`, "$executeRaw")).toMatchObject({ guarded: false, privateWrite: true, writesSql: true });
    // The lock in another declaration does not guard this one.
    expect(site(`export async function g(tx: Prisma.TransactionClient, userId: string) {\n  await lockUserForWrite(tx, userId);\n}\n\nexport async function f(tx: Prisma.TransactionClient) {\n  await tx.account.create({ data });\n}`, "account.create").guarded).toBe(false);
  });

  it("and the shapes it follows", () => {
    expect(site(`export async function f(tx: Prisma.TransactionClient, userId: string) {\n  await lockUserForWrite(tx, userId);\n  await tx.account.create({ data });\n}`, "account.create").guarded).toBe(true);
    expect(site(`export async function f(db: PrismaClient, userId: string) {\n  return withUserWriteLock(db, userId, (tx) => tx.account.create({ data }));\n}`, "account.create").guarded).toBe(true);
    expect(site(`export async function f(db: PrismaClient, userId: string) {\n  const run = async (tx: Prisma.TransactionClient) => {\n    await tx.account.update({ where, data });\n  };\n  return withUserWriteLock(db, userId, run);\n}`, "account.update").guarded).toBe(true);
    expect(site(`export async function f(db: PrismaClient) {\n  return db.$queryRaw<Array<{ id: string }>>(Prisma.sql\`SELECT id FROM "Account" WHERE id = \${id} FOR UPDATE\`);\n}`, "$queryRaw")).toMatchObject({ writesSql: false, privateWrite: false, opaque: false });
    expect(site(`export async function f(db: PrismaClient) {\n  return db.$queryRaw\`UPDATE "MarketSymbol" s SET "lastTopUpAt" = now() WHERE s.id IN (\${Prisma.join(ids)}) RETURNING id\`;\n}`, "$queryRaw")).toMatchObject({ writesSql: true, privateWrite: false });
    expect(shapes(`// tx.account[method] and db[model].create( in a comment\nexport async function f(tx: Prisma.TransactionClient) {\n  /* const create = tx.account.create; */\n  await tx.account.findMany({});\n}`)).toEqual([]);
    expect(scan(`// await tx.account.create({ data }) in a comment\nexport const x = "a // b";`).sites).toEqual([]);
  });
});
