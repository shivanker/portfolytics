/**
 * The deployment configuration against the platform's documented Hobby-plan limits and the code's
 * own budgets (docs/DEPLOYMENT.md "Function durations" and "The daily cron"): every duration
 * fits the plan and covers the worst case its route can reach; the cron is daily and names a real
 * route; the build checks before it builds and migrates only after.
 */
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { LEDGER_TRANSACTION_LIMITS } from "@/lib/ledger/ingestion";
import { TRANSFER_TRANSACTION_LIMITS } from "@/lib/ledger/transfer-links";
import { LISTING_CHOICE_TRANSACTION_LIMITS } from "@/lib/listings/choose";
import { BUDGET_RESERVE_MS, CRON_BUDGET_MS, LISTING_REQUEST_BUDGET_MS, LISTING_SUGGEST_BUDGET_MS, LISTING_SUGGEST_RESERVE_MS, OPEN_REFRESH_BUDGET_MS, PREPARE_BUDGET_MS } from "@/lib/market-data/jobs";
import { env } from "@/lib/env";
import { REQUEST_TRANSACTION_OPTIONS, TRANSACTION_OPTIONS } from "@/lib/market-data/store";
import { INTERACTIVE_HTTP_POLICY } from "@/lib/market-data/http";
import { SUGGESTION_TIMEOUT_MS } from "@/lib/market-data/providers/anthropic";
import { MAX_CANDIDATES } from "@/lib/market-data/resolution";
import { SUGGESTION_MIN_REMAINING_MS } from "@/lib/market-data/suggestions";

const ROOT = process.cwd();
const APP = path.join(ROOT, "src/app");

/** Vercel Functions on Hobby with Fluid compute: 300 s default and maximum (vercel.com/docs/functions/limitations). */
const HOBBY_MAX_DURATION_S = 300;
/** Vercel function regions next to each Neon AWS region (vercel.com/docs/regions, neon.com/docs/introduction/regions). */
const REGION_PAIRS: Record<string, string> = {
  iad1: "aws-us-east-1",
  cle1: "aws-us-east-2",
  pdx1: "aws-us-west-2",
  fra1: "aws-eu-central-1",
  lhr1: "aws-eu-west-2",
  sin1: "aws-ap-southeast-1",
  syd1: "aws-ap-southeast-2",
  gru1: "aws-sa-east-1"
};

/** One provider request that has started: a timeout, a retry wait with jitter, and a second timeout. */
const PROVIDER_UNIT_MS = INTERACTIVE_HTTP_POLICY.timeoutMs * (1 + INTERACTIVE_HTTP_POLICY.retryDelaysMs.length) + INTERACTIVE_HTTP_POLICY.retryDelaysMs.reduce((a, b) => a + b, 0) + INTERACTIVE_HTTP_POLICY.jitterMs;
/** Every attempt of a serializable ledger transaction, each waiting for a connection and then running to its timeout. */
const LEDGER_WORST_MS = LEDGER_TRANSACTION_LIMITS.attempts * (LEDGER_TRANSACTION_LIMITS.maxWaitMs + LEDGER_TRANSACTION_LIMITS.timeoutMs);
const ONE_LEDGER_TRANSACTION_MS = LEDGER_TRANSACTION_LIMITS.maxWaitMs + LEDGER_TRANSACTION_LIMITS.timeoutMs;
/** A valuation rebuild: about 7.5 s measured for 18,000 transactions over ten years; allowed eight times that. */
const REBUILD_ALLOWANCE_MS = 60_000;
/** Inflating, parsing, sealing, and staging a file at the row cap: about 10 s measured; allowed six times that. */
const PARSE_ALLOWANCE_MS = 60_000;
/** A listing check's or choice's transaction (storing a listing's whole history of closes), waiting for a connection and then running to its timeout. */
const CHOICE_TX = LISTING_CHOICE_TRANSACTION_LIMITS.maxWaitMs + LISTING_CHOICE_TRANSACTION_LIMITS.timeoutMs;
/** Reading the user's ledger and the shared listings it names for the listing summary, with no provider request. */
const SUMMARY_READ_ALLOWANCE_MS = 20_000;
/**
 * The commit's pending-instrument count (WP32 phase 1), with no provider request: the ledger's
 * instrument ids, the shared links they name, and, when one may be pending, the user's instrument
 * facts (the whole ledger decrypted) and the links again. The same allowance as the page-open
 * refresh's count.
 */
const FACTS_READ_ALLOWANCE_MS = 20_000;
/** One market-data transaction inside a user's request, waiting for a connection and then running to its timeout. */
const MARKET_TX = REQUEST_TRANSACTION_OPTIONS.maxWait + REQUEST_TRANSACTION_OPTIONS.timeout;
/**
 * A candidate's check once its fetch has started: the chart request and the run's one FX request
 * it may make, each a whole provider unit, then the transaction that stores the FX rates. Nothing
 * between them looks at the budget.
 */
const CHECK_TAIL_MS = 2 * PROVIDER_UNIT_MS + MARKET_TX;
/**
 * What can follow the start of resolution's last candidate fetch: its check, the publication (or
 * keep) transaction, and the fallback transaction after a publication that found the listing's
 * currency changed (it follows a publication that threw, which may first have waited for locks).
 */
const RESOLUTION_TAIL_MS = CHECK_TAIL_MS + 2 * MARKET_TX;

/**
 * The suggest route's worst case (WP29). The budget starts when the route has read the user's
 * facts; every provider request after it starts only while more than the reserve is left
 * (`resolveInstrumentLinks` checks before each candidate fetch, the suggestion source before the
 * model call, `checkListing` before its fetch). So the last request starts by budget less reserve
 * (45 - 20 = 25 s), and what can still follow it is one of:
 *
 * - resolution's last candidate fetch with everything after it (`RESOLUTION_TAIL_MS`: 2 x 32.5 s
 *   of provider requests and three transactions of 5 + 30 s): 25 + 170 = 195 s; or, on the path
 *   for a usable link, the same check in `checkListing` and its own transaction
 *   (25 + 100 + 65 = 190 s);
 * - the model call: it starts only with 25 s left (by 20 s) and ends by its 20 s timeout, by 40 s;
 *   no fetch starts after it, since less than the reserve is left, so the publication and its
 *   fallback follow (40 + 70 = 110 s).
 */
const SUGGEST_LAST_START_MS = LISTING_SUGGEST_BUDGET_MS - LISTING_SUGGEST_RESERVE_MS;
const SUGGEST_WORST_MS = Math.max(
  SUGGEST_LAST_START_MS + RESOLUTION_TAIL_MS,
  SUGGEST_LAST_START_MS + CHECK_TAIL_MS + CHOICE_TX,
  LISTING_SUGGEST_BUDGET_MS - SUGGESTION_MIN_REMAINING_MS + SUGGESTION_TIMEOUT_MS + 2 * MARKET_TX
);
/** A budgeted run's last provider request starts while more than the reserve is left. */
const PREPARE_LAST_START_MS = PREPARE_BUDGET_MS - BUDGET_RESERVE_MS;
const LISTING_LAST_START_MS = LISTING_REQUEST_BUDGET_MS - BUDGET_RESERVE_MS;
/**
 * The page-open refresh (WP30). Before its budget starts the route reads the user's instrument ids
 * and listing choices and the shared links they name (an allowance like the summary's). Its last
 * provider request starts by budget less reserve: the budget is checked after each chunk's claim,
 * which never waits for a row lock (`SKIP LOCKED`), and immediately before each per-listing
 * request, a revised overlap's full refetch included, and before the FX request (in `refreshFx`,
after its planning reads and immediately before the request, so planning cannot carry it past the
last start). What can follow
 * that start is one provider request and one transaction under a request's limits: a
 * recent-sessions answer's store, a per-listing fetch's write (or its audit row, written in a
 * transaction under the same limits), or the FX fill's. Claims are released without waiting for a
 * row lock. Then the pending-instrument count, which may decrypt the whole ledger, and the valuation
 * state (a second allowance of the same size).
 *
 * WP31 adds no term: the trigger's body (at most 256 bytes) is read inside the first allowance; the
 * currency pairs' planning reads come before the first budget check, their claims never wait
 * (`SKIP LOCKED`), and they ride in the same recent-sessions requests, checked after the claims;
 * an answer's quotes and live rates are stored in that answer's one transaction; unused pair claims
 * are given back without waiting for a row lock; and the fingerprint's digests of the quote and
 * live-rate tables are part of the valuation state's read. 20 + 16 + 32.5 + 35 + 20 = 123.5 s.
 */
const OPEN_REFRESH_READ_ALLOWANCE_MS = 20_000;
const OPEN_REFRESH_LAST_START_MS = OPEN_REFRESH_BUDGET_MS - BUDGET_RESERVE_MS;
const OPEN_REFRESH_WORST_MS = OPEN_REFRESH_READ_ALLOWANCE_MS + OPEN_REFRESH_LAST_START_MS + PROVIDER_UNIT_MS + MARKET_TX + OPEN_REFRESH_READ_ALLOWANCE_MS;
/**
 * What one price request costs a budgeted run besides the pacing: the provider's answer (about
 * 0.1 to 0.5 s measured from the development host) and storing it. A deliberately loose 1.25 s.
 */
const PRICE_REQUEST_ALLOWANCE_MS = 1_250;
const PRICE_REQUEST_MS = env.MARKET_DATA_MIN_INTERVAL_MS + PRICE_REQUEST_ALLOWANCE_MS;

function maxDurationOf(route: string): number | null {
  const source = fs.readFileSync(path.join(APP, route), "utf8");
  const match = source.match(/^export const maxDuration = (\d+);$/m);
  return match ? Number(match[1]) : null;
}

const EXPECTED: Record<string, number> = {
  "api/cron/market-data/route.ts": CRON_BUDGET_MS + PROVIDER_UNIT_MS,
  // Every attempt of the ledger commit, the pending count (no provider request: the commit no
  // longer backfills, WP32 phase 1), and the rebuild: 140 + 20 + 60 = 220 s.
  "api/imports/[id]/commit/route.ts": LEDGER_WORST_MS + FACTS_READ_ALLOWANCE_MS + REBUILD_ALLOWANCE_MS,
  "api/imports/[id]/rollback/route.ts": LEDGER_WORST_MS + REBUILD_ALLOWANCE_MS,
  "api/imports/[id]/discard/route.ts": LEDGER_WORST_MS,
  "api/imports/preview/route.ts": ONE_LEDGER_TRANSACTION_MS + PARSE_ALLOWANCE_MS,
  "api/analytics/recompute/route.ts": REBUILD_ALLOWANCE_MS,
  "api/transfers/route.ts": TRANSFER_TRANSACTION_LIMITS.maxWaitMs + TRANSFER_TRANSACTION_LIMITS.timeoutMs + REBUILD_ALLOWANCE_MS,
  // Resolution's tail is the longest thing a step's last request can start (a listing's backfill or
  // the FX fill is one request and one transaction).
  "api/market-data/prepare/route.ts": PREPARE_LAST_START_MS + RESOLUTION_TAIL_MS + REBUILD_ALLOWANCE_MS,
  // See OPEN_REFRESH_WORST_MS: nothing here rebuilds; the page asks for that separately.
  "api/market-data/refresh/route.ts": OPEN_REFRESH_WORST_MS,
  "api/listings/summary/route.ts": SUMMARY_READ_ALLOWANCE_MS,
  "api/listings/check/route.ts": LISTING_LAST_START_MS + CHECK_TAIL_MS + CHOICE_TX,
  // PUT and DELETE share the file's duration: the PUT's worst case covers the DELETE's (CHOICE_TX).
  "api/listings/choice/route.ts": Math.max(LISTING_LAST_START_MS + CHECK_TAIL_MS + CHOICE_TX, CHOICE_TX),
  // Lookup stores no closes: its last evaluation's check is all that follows its last start.
  "api/listings/lookup/route.ts": LISTING_LAST_START_MS + CHECK_TAIL_MS,
  // See SUGGEST_WORST_MS: the last provider request starts by budget less reserve.
  "api/listings/suggest/route.ts": SUGGEST_WORST_MS,
  // Streams for as long as the client downloads: the plan's maximum.
  "api/export/route.ts": HOBBY_MAX_DURATION_S * 1000
};

describe("function durations", () => {
  it.each(Object.entries(EXPECTED))("%s fits the Hobby plan and covers its worst case", (route, worstMs) => {
    const seconds = maxDurationOf(route);
    expect(seconds).not.toBeNull();
    expect(seconds).toBeLessThanOrEqual(HOBBY_MAX_DURATION_S);
    expect((seconds as number) * 1000).toBeGreaterThanOrEqual(worstMs);
  });

  it("the import commit answers with no provider request before it (WP32 phase 1)", () => {
    // docs/DEPLOYMENT.md "Function durations" records this sum: four ledger attempts of 5 + 30 s,
    // the 20 s pending count, and the 60 s rebuild.
    expect(EXPECTED["api/imports/[id]/commit/route.ts"]).toBe(220_000);
    const source = fs.readFileSync(path.join(APP, "api/imports/[id]/commit/route.ts"), "utf8");
    expect(source).toContain("{ backfill: false, countPending: true }");
    expect(source).not.toMatch(/from "@\/lib\/market-data\//);
  });

  it("one cron run a day can refresh a portfolio's listings at the providers' pace", () => {
    // Listings are fetched one at a time, at least MARKET_DATA_MIN_INTERVAL_MS (default 250 ms)
    // apart, each also costing its own request and transaction (PRICE_REQUEST_ALLOWANCE_MS).
    expect(env.MARKET_DATA_MIN_INTERVAL_MS).toBe(250);
    const listingsPerRun = Math.floor((CRON_BUDGET_MS - BUDGET_RESERVE_MS) / PRICE_REQUEST_MS);
    expect(listingsPerRun).toBeGreaterThanOrEqual(135);
  });

  it("one prepare call has time for one instrument's whole identifier pass at the providers' pace", () => {
    // An instrument whose candidates were not all fetched is recorded as an incomplete comparison
    // and tried again the next day (a call's first) or left due (a later one), so a call should
    // normally finish the one it starts. Every candidate is a price request (PRICE_REQUEST_MS: the
    // pacing and its own time); allow 2 s for the OpenFIGI request before them and 1 s for the FX
    // request a check may make.
    const pass = MAX_CANDIDATES * PRICE_REQUEST_MS + 2_000 + 1_000;
    expect(pass).toBeLessThanOrEqual(PREPARE_BUDGET_MS - BUDGET_RESERVE_MS);
  });

  it("the suggest route starts its last provider request in time to fetch a model's suggestions", () => {
    // The model call starts only with SUGGESTION_MIN_REMAINING_MS left; a candidate fetch only with
    // more than the reserve. A model answer within that gap leaves time to fetch a suggestion.
    expect(SUGGESTION_MIN_REMAINING_MS - LISTING_SUGGEST_RESERVE_MS).toBeGreaterThanOrEqual(5_000);
    expect(SUGGESTION_MIN_REMAINING_MS).toBeGreaterThan(SUGGESTION_TIMEOUT_MS);
  });

  it("the page-open refresh can ask for a portfolio's listings in its budget", () => {
    // Twenty listings a request (`SPARK_MAX_SYMBOLS`): five requests cover a hundred listings with
    // most of the budget left for fallbacks and the FX fill.
    expect(5 * PRICE_REQUEST_MS).toBeLessThanOrEqual((OPEN_REFRESH_BUDGET_MS - BUDGET_RESERVE_MS) / 2);
    // The worst case docs/DEPLOYMENT.md states term by term (WP31 adds no term).
    expect([OPEN_REFRESH_READ_ALLOWANCE_MS, OPEN_REFRESH_LAST_START_MS, PROVIDER_UNIT_MS, MARKET_TX, OPEN_REFRESH_READ_ALLOWANCE_MS]).toEqual([20_000, 16_000, 32_500, 35_000, 20_000]);
    expect(OPEN_REFRESH_WORST_MS).toBe(123_500);
  });

  it("a request's market-data transactions are bounded more tightly than the command line's", () => {
    expect(REQUEST_TRANSACTION_OPTIONS.timeout).toBeLessThan(TRANSACTION_OPTIONS.timeout);
    expect(REQUEST_TRANSACTION_OPTIONS.maxWait).toBeLessThan(TRANSACTION_OPTIONS.maxWait);
  });

  it("no route asks for more than the Hobby plan allows", () => {
    const routes: string[] = [];
    const walk = (dir: string) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(full);
        else if (entry.name === "route.ts" || entry.name === "page.tsx") routes.push(path.relative(APP, full));
      }
    };
    walk(APP);
    for (const route of routes) {
      const seconds = maxDurationOf(route);
      if (seconds !== null) expect([route, seconds <= HOBBY_MAX_DURATION_S]).toEqual([route, true]);
    }
  });
});

describe("vercel.json", () => {
  const config = JSON.parse(fs.readFileSync(path.join(ROOT, "vercel.json"), "utf8")) as {
    buildCommand: string;
    regions: string[];
    crons: Array<{ path: string; schedule: string }>;
  };

  it("runs functions in one region that has a Neon region beside it", () => {
    expect(config.regions).toHaveLength(1);
    expect(Object.keys(REGION_PAIRS)).toContain(config.regions[0]);
  });

  it("schedules exactly one cron, the market-data route, at most once a day (the Hobby limit)", () => {
    expect(config.crons).toHaveLength(1);
    const [cron] = config.crons;
    expect(cron.path).toBe("/api/cron/market-data");
    const [minute, hour, ...rest] = cron.schedule.split(" ");
    expect(minute).toMatch(/^\d{1,2}$/);
    expect(hour).toMatch(/^\d{1,2}$/);
    expect(rest).toEqual(["*", "*", "*"]);
    const source = fs.readFileSync(path.join(APP, "api/cron/market-data/route.ts"), "utf8");
    expect(source).toMatch(/export async function GET\(/);
  });

  it("builds with the migration gate: check, then build, then apply", () => {
    expect(config.buildCommand).toBe("npm run vercel-build");
    const scripts = (JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8")) as { scripts: Record<string, string> }).scripts;
    expect(scripts["vercel-build"]).toBe("tsx scripts/deploy-migrations.ts check && npm run build && tsx scripts/deploy-migrations.ts apply");
    expect(scripts.build).toMatch(/^prisma generate && next build$/);
  });
});
