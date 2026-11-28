import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  env: { CRON_SECRET: "synthetic-cron-secret-0123456789" as string | undefined },
  runScheduledMarketData: vi.fn()
}));

vi.mock("@/lib/env", () => ({ env: mocks.env }));
vi.mock("@/lib/prisma", () => ({ prisma: { marker: "prisma" } }));
vi.mock("@/lib/market-data/jobs", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/market-data/jobs")>()),
  runScheduledMarketData: mocks.runScheduledMarketData
}));

import { GET } from "@/app/api/cron/market-data/route";

const call = (authorization?: string) =>
  GET(new Request("http://localhost/api/cron/market-data", authorization ? { headers: { authorization } } : {}));

beforeEach(() => {
  vi.resetAllMocks();
  mocks.env.CRON_SECRET = "synthetic-cron-secret-0123456789";
});

describe("GET /api/cron/market-data", () => {
  it("refuses every call while no secret is configured", async () => {
    mocks.env.CRON_SECRET = undefined;
    const response = await call("Bearer anything");
    expect(response.status).toBe(503);
    expect(mocks.runScheduledMarketData).not.toHaveBeenCalled();
  });

  it("answers 401 without the bearer secret and does no work", async () => {
    expect((await call()).status).toBe(401);
    expect((await call("Bearer wrong-secret-but-long-enough")).status).toBe(401);
    expect(mocks.runScheduledMarketData).not.toHaveBeenCalled();
  });

  it("runs the scheduled refresh and answers counts only, uncached", async () => {
    mocks.runScheduledMarketData.mockResolvedValue({
      pruned: 3,
      refresh: {
        status: "PARTIAL",
        report: {
          linksResolved: 1,
          linksUnresolved: 2,
          listingsFetched: 5,
          rowsWritten: 40,
          fullRefetches: ["SYNTH.L"],
          rateLimited: false,
          changedMarketSymbolIds: ["mkt-1"],
          affectedUserIds: ["user-should-not-appear"],
          resolution: { deferred: 4 },
          fx: { rowsWritten: 6 },
          failures: [{ symbol: "SYNTH.L", outcome: "HTTP_ERROR", message: "provider detail" }],
          listingsSkipped: 7,
          budgetExhausted: true,
          listingsDeferred: 8
        }
      }
    });
    const response = await call("Bearer synthetic-cron-secret-0123456789");
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect(mocks.runScheduledMarketData).toHaveBeenCalledWith({ prisma: { marker: "prisma" } });
    const body = await response.json();
    expect(body).toMatchObject({
      pruned: 3,
      refresh: { status: "PARTIAL", linksResolved: 1, linksUnresolved: 2, instrumentsDeferred: 4, listingsFetched: 5, listingsSkipped: 7, listingsDeferred: 8, rowsWritten: 40, fxRowsWritten: 6, failures: 1, rateLimited: false, budgetExhausted: true }
    });
    const text = JSON.stringify(body);
    for (const leak of ["SYNTH.L", "user-should-not-appear", "provider detail", "mkt-1"]) expect(text).not.toContain(leak);
  });

  it("does not leak failure details", async () => {
    mocks.runScheduledMarketData.mockRejectedValue(new Error("connect ECONNREFUSED postgres://user:secret@host"));
    const response = await call("Bearer synthetic-cron-secret-0123456789");
    expect(response.status).toBe(500);
    expect(await response.text()).not.toContain("secret@");
  });
});
