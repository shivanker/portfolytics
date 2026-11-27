import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  refreshMarketData: vi.fn(),
  pruneMarketDataFetches: vi.fn(),
  createDefaultMarketDataProviders: vi.fn()
}));

vi.mock("@/lib/market-data/refresh", () => ({ refreshMarketData: mocks.refreshMarketData }));
vi.mock("@/lib/market-data/prune", () => ({ pruneMarketDataFetches: mocks.pruneMarketDataFetches }));
vi.mock("@/lib/market-data/providers", () => ({ createDefaultMarketDataProviders: mocks.createDefaultMarketDataProviders }));
vi.mock("@/lib/env", () => ({ env: { MARKET_DATA_ENABLED: false } }));

import { handleMarketDataJob } from "@/worker/jobs/market-data";

const prisma = { marker: "prisma" } as never;
const providers = { marker: "providers" } as never;
const now = new Date("2026-11-21T06:00:00Z");

function report(overrides: Record<string, unknown> = {}) {
  return {
    linksResolved: 0,
    linksUnresolved: 0,
    listingsFetched: 1,
    rowsWritten: 1,
    fullRefetches: [],
    rateLimited: false,
    changedMarketSymbolIds: ["m1"],
    affectedUserIds: ["u1", "u2"],
    resolution: null,
    fx: null,
    failures: [],
    listingsSkipped: 0,
    ...overrides
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.spyOn(console, "log").mockImplementation(() => undefined);
});

describe("handleMarketDataJob", () => {
  it("prunes", async () => {
    mocks.pruneMarketDataFetches.mockResolvedValue({ cleared: 4 });
    await handleMarketDataJob({ kind: "prune" }, { prisma, now: () => now });
    expect(mocks.pruneMarketDataFetches).toHaveBeenCalledWith(prisma, now);
    expect(mocks.refreshMarketData).not.toHaveBeenCalled();
  });

  it("refreshes and enqueues valuations for affected users", async () => {
    mocks.refreshMarketData.mockResolvedValue(report());
    const enqueueValuation = vi.fn().mockResolvedValue(undefined);
    await handleMarketDataJob({ kind: "refresh", reason: "scheduled-am", full: true, symbols: ["NVDA"] }, { prisma, providers, now: () => now, enqueueValuation });
    expect(mocks.refreshMarketData).toHaveBeenCalledWith({ prisma, providers, now, full: true, symbols: ["NVDA"], newOnly: false });
    expect(enqueueValuation).toHaveBeenCalledWith(["u1", "u2"], now);
  });

  it("limits the new-instruments refresh to listings that still need a backfill", async () => {
    mocks.refreshMarketData.mockResolvedValue(report({ affectedUserIds: [] }));
    const enqueueValuation = vi.fn();
    await handleMarketDataJob({ kind: "refresh", reason: "new-instruments" }, { prisma, providers, now: () => now, enqueueValuation });
    expect(mocks.refreshMarketData).toHaveBeenCalledWith(expect.objectContaining({ newOnly: true }));
    expect(enqueueValuation).not.toHaveBeenCalled();
  });

  it("skips a refresh when market data is disabled", async () => {
    await handleMarketDataJob({ kind: "refresh", reason: "scheduled-pm" }, { prisma, now: () => now });
    expect(mocks.createDefaultMarketDataProviders).not.toHaveBeenCalled();
    expect(mocks.refreshMarketData).not.toHaveBeenCalled();
  });
});
