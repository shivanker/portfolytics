/**
 * The write freeze's static inventory (docs/simplification/IMPLEMENTATION.md R2): every Prisma
 * write call and every raw query under `src/` and `scripts/` (tests excluded) is listed here by
 * file, call, and class, and the test fails on one that is not, or on a count that changed.
 *
 * A call is `<anything>.<model delegate>.<write method>(` for a model of `prisma/schema.prisma`
 * (so a `Map.delete` or a hash's `update` is not one), or any `$queryRaw`, `$queryRawUnsafe`,
 * `$executeRaw`, or `$executeRawUnsafe`. Classes:
 *
 * - `guarded`: a write of a user's private rows. It must sit in a top-level function whose body
 *   takes the user's row lock (`withUserWriteLock` or `lockUserForWrite`,
 *   `src/lib/security/move-lock.ts`); the test checks that, and that no other class does.
 * - `read-only`: writes nothing (a select, a locking read, an advisory lock, a read-only mode).
 * - `shared`: shared reference data (the instrument catalogue and market data), no user's rows.
 * - `session`: sign-up, sessions, and key changes on the user row, which a moved user keeps.
 * - `throttle`: the sign-in back-off counters on the user row.
 *
 * Independently of the list, a write of a private model (by its delegate, or by raw SQL that
 * inserts into, updates, or deletes from its table) must be guarded.
 */
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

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
  "src/lib/market-data/top-up.ts": {
    "marketPrice.createMany": { shared: 1 },
    "marketSymbol.update": { shared: 1 },
    "marketDataFetch.update": { shared: 1 },
    $queryRaw: { "read-only": 3 },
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

const ROOT = process.cwd();
const schema = fs.readFileSync(path.join(ROOT, "prisma/schema.prisma"), "utf8");
const MODELS = [...schema.matchAll(/^model (\w+)/gm)].map((match) => match[1]);
const lowerFirst = (name: string) => name.charAt(0).toLowerCase() + name.slice(1);
const WRITE_METHODS = ["create", "createMany", "createManyAndReturn", "update", "updateMany", "updateManyAndReturn", "upsert", "delete", "deleteMany"];
const CALL = new RegExp(`\\.\\s*(${MODELS.map(lowerFirst).join("|")})\\s*\\.\\s*(${WRITE_METHODS.join("|")})\\s*\\(`, "g");
const RAW = /\$(queryRaw|executeRaw)(Unsafe)?\b/g;
/** Top-level declarations: the unit a lock call must be in. */
const DECLARATION = /^(export\s+)?(default\s+)?(async\s+)?function\b|^(export\s+)?const\s+\w+|^(export\s+)?class\b/gm;
const LOCK = /\b(withUserWriteLock|lockUserForWrite)\(/;
/** Private models: the vault's (eslint.config.mjs `VAULT_ONLY_MODELS`) and the analytics settings. */
const PRIVATE_MODELS = ["Account", "BrokerSnapshotSet", "ImportBatch", "ImportRow", "RawPayload", "ReconciliationRun", "Transaction", "TransferDecision", "TransferLinkEnd", "UserInstrumentClassification", "UserListingChoice", "ValuationSnapshot", "UserAnalyticsSettings"];
const PRIVATE_WRITE_SQL = new RegExp(`\\b(INSERT\\s+INTO|UPDATE|DELETE\\s+FROM)\\s+"(${PRIVATE_MODELS.join("|")})"`, "i");

type Site = { file: string; call: string; guarded: boolean; privateWrite: boolean; line: number };

function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(path.join(ROOT, dir), { withFileTypes: true })) {
    const rel = path.posix.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name !== "__tests__" && entry.name !== "node_modules") out.push(...sourceFiles(rel));
    } else if (/\.(ts|tsx|mts|cts)$/.test(entry.name) && !/\.test\.tsx?$/.test(entry.name)) {
      out.push(rel);
    }
  }
  return out;
}

function sitesOf(file: string): Site[] {
  const text = fs.readFileSync(path.join(ROOT, file), "utf8");
  const starts = [...text.matchAll(DECLARATION)].map((match) => match.index!);
  const lockedAt = (position: number) => {
    const start = Math.max(0, ...starts.filter((at) => at <= position));
    const end = Math.min(text.length, ...starts.filter((at) => at > position));
    const unit = text.slice(start, end);
    // The declaration's own line names the function, which may be the lock itself.
    return LOCK.test(unit.slice(unit.indexOf("\n") + 1));
  };
  const line = (position: number) => text.slice(0, position).split("\n").length;
  const sites: Site[] = [];
  for (const match of text.matchAll(CALL)) {
    const model = match[1].charAt(0).toUpperCase() + match[1].slice(1);
    sites.push({ file, call: `${match[1]}.${match[2]}`, guarded: lockedAt(match.index!), privateWrite: PRIVATE_MODELS.includes(model), line: line(match.index!) });
  }
  for (const match of text.matchAll(RAW)) {
    const open = text.indexOf("`", match.index!);
    const statement = open < 0 ? "" : text.slice(open + 1, text.indexOf("`", open + 1));
    sites.push({ file, call: `$${match[1]}${match[2] ?? ""}`, guarded: lockedAt(match.index!), privateWrite: PRIVATE_WRITE_SQL.test(statement), line: line(match.index!) });
  }
  return sites;
}

const SITES = [...sourceFiles("src"), ...sourceFiles("scripts")].flatMap(sitesOf);

describe("the write sites under src/ and scripts/", () => {
  it("finds the calls it is meant to find", () => {
    expect(MODELS).toContain("User");
    expect(SITES.length).toBeGreaterThan(100);
    expect(SITES.some((site) => site.file === "src/lib/vault/repos/valuation-snapshots.ts" && site.call === "$queryRaw" && site.privateWrite)).toBe(true);
  });

  it("classes every write call and raw query, with its count", () => {
    const found = new Map<string, Site[]>();
    for (const site of SITES) found.set(`${site.file}|${site.call}`, [...(found.get(`${site.file}|${site.call}`) ?? []), site]);
    const problems: string[] = [];
    for (const [key, sites] of found) {
      const [file, call] = key.split("|");
      const listed = INVENTORY[file]?.[call];
      if (!listed) {
        problems.push(`unclassified: ${file}:${sites.map((site) => site.line).join(",")} ${call}`);
        continue;
      }
      const total = Object.values(listed).reduce((sum, count) => sum + (count ?? 0), 0);
      if (total !== sites.length) problems.push(`count changed: ${file} ${call} is listed ${total} times and found ${sites.length} (lines ${sites.map((site) => site.line).join(",")})`);
      const locked = sites.filter((site) => site.guarded).length;
      if (locked !== (listed.guarded ?? 0)) problems.push(`guard mismatch: ${file} ${call} lists ${listed.guarded ?? 0} guarded and ${locked} take the user's row lock`);
    }
    for (const [file, calls] of Object.entries(INVENTORY)) {
      for (const call of Object.keys(calls)) if (!found.has(`${file}|${call}`)) problems.push(`listed but not found: ${file} ${call}`);
    }
    expect(problems).toEqual([]);
  });

  it("guards every write of a private model", () => {
    const unguarded = SITES.filter((site) => site.privateWrite && !site.guarded).map((site) => `${site.file}:${site.line} ${site.call}`);
    expect(unguarded).toEqual([]);
  });

  it("totals by class", () => {
    const totals: Record<WriteClass, number> = { guarded: 0, "read-only": 0, shared: 0, session: 0, throttle: 0 };
    for (const calls of Object.values(INVENTORY)) for (const counts of Object.values(calls)) for (const [kind, count] of Object.entries(counts)) totals[kind as WriteClass] += count ?? 0;
    expect(Object.values(totals).reduce((a, b) => a + b, 0)).toBe(SITES.length);
    expect(totals).toEqual({ guarded: 43, "read-only": 24, shared: 50, session: 13, throttle: 2 });
  });
});
