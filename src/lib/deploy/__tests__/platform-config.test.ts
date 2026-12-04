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
import { BUDGET_RESERVE_MS, CRON_BUDGET_MS, LISTING_REQUEST_BUDGET_MS, LISTING_SUGGEST_BUDGET_MS, POST_IMPORT_BUDGET_MS, PREPARE_BUDGET_MS } from "@/lib/market-data/jobs";
import { TRANSACTION_OPTIONS } from "@/lib/market-data/store";
import { INTERACTIVE_HTTP_POLICY } from "@/lib/market-data/http";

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

function maxDurationOf(route: string): number | null {
  const source = fs.readFileSync(path.join(APP, route), "utf8");
  const match = source.match(/^export const maxDuration = (\d+);$/m);
  return match ? Number(match[1]) : null;
}

const EXPECTED: Record<string, number> = {
  "api/cron/market-data/route.ts": CRON_BUDGET_MS + PROVIDER_UNIT_MS,
  "api/imports/[id]/commit/route.ts": LEDGER_WORST_MS + POST_IMPORT_BUDGET_MS + PROVIDER_UNIT_MS + REBUILD_ALLOWANCE_MS,
  "api/imports/[id]/rollback/route.ts": LEDGER_WORST_MS + REBUILD_ALLOWANCE_MS,
  "api/imports/[id]/discard/route.ts": LEDGER_WORST_MS,
  "api/imports/preview/route.ts": ONE_LEDGER_TRANSACTION_MS + PARSE_ALLOWANCE_MS,
  "api/analytics/recompute/route.ts": REBUILD_ALLOWANCE_MS,
  "api/transfers/route.ts": TRANSFER_TRANSACTION_LIMITS.maxWaitMs + TRANSFER_TRANSACTION_LIMITS.timeoutMs + REBUILD_ALLOWANCE_MS,
  "api/market-data/prepare/route.ts": PREPARE_BUDGET_MS + BUDGET_RESERVE_MS + PROVIDER_UNIT_MS + REBUILD_ALLOWANCE_MS,
  "api/listings/summary/route.ts": SUMMARY_READ_ALLOWANCE_MS,
  "api/listings/check/route.ts": LISTING_REQUEST_BUDGET_MS + BUDGET_RESERVE_MS + PROVIDER_UNIT_MS + CHOICE_TX,
  // PUT and DELETE share the file's duration: the PUT's worst case covers the DELETE's (CHOICE_TX).
  "api/listings/choice/route.ts": Math.max(LISTING_REQUEST_BUDGET_MS + BUDGET_RESERVE_MS + PROVIDER_UNIT_MS + CHOICE_TX, CHOICE_TX),
  "api/listings/lookup/route.ts": LISTING_REQUEST_BUDGET_MS + BUDGET_RESERVE_MS + PROVIDER_UNIT_MS,
  // The suggest budget, one provider request still running, and resolution's publication transaction.
  "api/listings/suggest/route.ts": LISTING_SUGGEST_BUDGET_MS + BUDGET_RESERVE_MS + PROVIDER_UNIT_MS + TRANSACTION_OPTIONS.maxWait + TRANSACTION_OPTIONS.timeout,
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

  it("one cron run a day can refresh a portfolio's listings at the providers' pace", () => {
    // Listings are fetched one at a time at least MARKET_DATA_MIN_INTERVAL_MS (default 1.5 s) apart.
    const listingsPerRun = Math.floor((CRON_BUDGET_MS - BUDGET_RESERVE_MS) / 1_500);
    expect(listingsPerRun).toBeGreaterThanOrEqual(120);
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
