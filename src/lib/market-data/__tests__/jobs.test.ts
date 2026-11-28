import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  env: { MARKET_DATA_ENABLED: false },
  refreshMarketData: vi.fn(),
  pruneMarketDataFetches: vi.fn(),
  createDefaultMarketDataProviders: vi.fn()
}));

vi.mock("@/lib/env", () => ({ env: mocks.env }));
vi.mock("@/lib/market-data/refresh", () => ({ refreshMarketData: mocks.refreshMarketData }));
vi.mock("@/lib/market-data/prune", () => ({ pruneMarketDataFetches: mocks.pruneMarketDataFetches }));
vi.mock("@/lib/market-data/providers", () => ({ createDefaultMarketDataProviders: mocks.createDefaultMarketDataProviders }));

import { INTERACTIVE_HTTP_POLICY } from "@/lib/market-data/http";
import { backfillNewInstruments, CRON_REFETCH_AFTER_MS, runScheduledMarketData, summarizeRefresh, summarizeRun } from "@/lib/market-data/jobs";

const now = new Date("2026-11-21T06:00:00Z");
const findFirst = vi.fn();
const prisma = { transaction: { findFirst } } as never;
const providers = { marker: "providers" } as never;

function report(overrides: Record<string, unknown> = {}) {
  return {
    linksResolved: 0,
    linksUnresolved: 0,
    listingsFetched: 1,
    rowsWritten: 1,
    fullRefetches: [],
    rateLimited: false,
    changedMarketSymbolIds: ["m1"],
    affectedUserIds: ["u1"],
    resolution: null,
    fx: null,
    failures: [],
    listingsSkipped: 0,
    budgetExhausted: false,
    listingsDeferred: 0,
    ...overrides
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.env.MARKET_DATA_ENABLED = false;
  mocks.pruneMarketDataFetches.mockResolvedValue({ cleared: 2 });
});

describe("scheduled market data", () => {
  it("prunes even when market data is disabled, and fetches nothing", async () => {
    const result = await runScheduledMarketData({ prisma, now: () => now });
    expect(result).toEqual({ pruned: 2, refresh: { status: "DISABLED" } });
    expect(mocks.pruneMarketDataFetches).toHaveBeenCalledWith(prisma, now);
    expect(mocks.createDefaultMarketDataProviders).not.toHaveBeenCalled();
    expect(mocks.refreshMarketData).not.toHaveBeenCalled();
  });

  it("binds the interactive HTTP policy and refreshes under a budget, skipping recently fetched listings", async () => {
    mocks.env.MARKET_DATA_ENABLED = true;
    mocks.createDefaultMarketDataProviders.mockReturnValue(providers);
    mocks.refreshMarketData.mockResolvedValue(report());
    const result = await runScheduledMarketData({ prisma, now: () => now, clock: () => 0 }, { budgetMs: 30_000 });
    expect(mocks.createDefaultMarketDataProviders).toHaveBeenCalledWith(mocks.env, { policy: INTERACTIVE_HTTP_POLICY });
    expect(mocks.refreshMarketData).toHaveBeenCalledWith(
      expect.objectContaining({ prisma, providers, now, skipFetchedWithinMs: CRON_REFETCH_AFTER_MS, budget: expect.objectContaining({ deadline: 30_000 }) })
    );
    expect(result.refresh.status).toBe("COMPLETE");
  });

  it("is PARTIAL when the budget runs out or the provider rate limits", async () => {
    mocks.refreshMarketData.mockResolvedValueOnce(report({ budgetExhausted: true })).mockResolvedValueOnce(report({ rateLimited: true }));
    expect((await runScheduledMarketData({ prisma, providers, now: () => now })).refresh.status).toBe("PARTIAL");
    expect((await runScheduledMarketData({ prisma, providers, now: () => now })).refresh.status).toBe("PARTIAL");
  });
});

describe("post-import backfill", () => {
  it("makes no request when the user's ledger has no unlinked instrument", async () => {
    findFirst.mockResolvedValue(null);
    expect(await backfillNewInstruments({ prisma, providers, now: () => now }, "user-1")).toEqual({ status: "NOTHING_TO_DO" });
    expect(findFirst).toHaveBeenCalledWith({ where: { userId: "user-1", instrumentId: { not: null }, instrument: { marketLink: null } }, select: { id: true } });
    expect(mocks.refreshMarketData).not.toHaveBeenCalled();
  });

  it("refreshes only listings that still need a backfill, under its small budget", async () => {
    findFirst.mockResolvedValue({ id: "tx-1" });
    mocks.refreshMarketData.mockResolvedValue(report());
    await backfillNewInstruments({ prisma, providers, now: () => now, clock: () => 0 }, "user-1");
    expect(mocks.refreshMarketData).toHaveBeenCalledWith(expect.objectContaining({ newOnly: true, budget: expect.objectContaining({ deadline: 10_000 }) }));
  });

  it("is skipped when market data is disabled", async () => {
    expect(await backfillNewInstruments({ prisma, now: () => now }, "user-1")).toEqual({ status: "DISABLED" });
    expect(findFirst).not.toHaveBeenCalled();
  });
});

describe("summaries", () => {
  it("count without naming symbols, users, or provider messages", () => {
    const summary = summarizeRun({
      status: "PARTIAL",
      report: report({ failures: [{ symbol: "SYNTH", outcome: "HTTP_ERROR", message: "detail" }], budgetExhausted: true, listingsDeferred: 3 }) as never
    });
    expect(summary).toMatchObject({ status: "PARTIAL", failures: 1, listingsDeferred: 3, budgetExhausted: true });
    expect(JSON.stringify(summary)).not.toMatch(/SYNTH|detail|u1|m1/);
    expect(summarizeRun({ status: "DISABLED" })).toMatchObject({ status: "DISABLED", listingsFetched: 0 });
  });

  it("the CLI line says what waits for the next run", () => {
    expect(summarizeRefresh(report({ budgetExhausted: true, listingsDeferred: 3 }) as never)).toContain("TIME BUDGET SPENT: 3 listings and 0 instruments wait for the next run");
  });
});
