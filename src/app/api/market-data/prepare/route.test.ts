import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  vault: { userId: "user-1" },
  requireApiVault: vi.fn(),
  loadUserInstrumentFacts: vi.fn(),
  prepareMarketData: vi.fn(),
  rebuildValuation: vi.fn(),
  prisma: { marker: "mock-prisma" }
}));

vi.mock("@/lib/security/auth", () => ({ requireApiVault: mocks.requireApiVault }));
vi.mock("@/lib/prisma", () => ({ prisma: mocks.prisma }));
vi.mock("@/lib/ledger/instrument-facts", () => ({ loadUserInstrumentFacts: mocks.loadUserInstrumentFacts }));
vi.mock("@/lib/market-data/jobs", () => ({ prepareMarketData: mocks.prepareMarketData }));
vi.mock("@/lib/valuation/persist", () => ({ rebuildValuation: mocks.rebuildValuation }));

import { POST } from "@/app/api/market-data/prepare/route";

const facts = new Map([["ins-1", { marker: "facts" }]]);

beforeEach(() => {
  vi.resetAllMocks();
  mocks.requireApiVault.mockResolvedValue(mocks.vault);
  mocks.loadUserInstrumentFacts.mockResolvedValue(facts);
});

describe("POST /api/market-data/prepare", () => {
  it("refuses a signed-out request before reading anything", async () => {
    mocks.requireApiVault.mockRejectedValue(Object.assign(new Error("Unauthorized"), { status: 401 }));
    expect((await POST()).status).toBe(401);
    expect(mocks.loadUserInstrumentFacts).not.toHaveBeenCalled();
  });

  it("works with the session user's own facts and does not rebuild while work is left", async () => {
    mocks.prepareMarketData.mockResolvedValue({ status: "WORKING", instrumentsPending: 2, listingsPending: 5, run: null });
    const response = await POST();
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toContain("no-store");
    expect(mocks.loadUserInstrumentFacts).toHaveBeenCalledWith(mocks.prisma, mocks.vault);
    expect(mocks.prepareMarketData).toHaveBeenCalledWith({ prisma: mocks.prisma }, facts);
    expect(mocks.rebuildValuation).not.toHaveBeenCalled();
    await expect(response.json()).resolves.toEqual({ status: "WORKING", instrumentsPending: 2, listingsPending: 5, run: null, valuation: null });
  });

  it("rebuilds the valuation once nothing is left", async () => {
    mocks.prepareMarketData.mockResolvedValue({ status: "DONE", instrumentsPending: 0, listingsPending: 0, run: null });
    mocks.rebuildValuation.mockResolvedValue({ status: "BUILT", runId: "build-1" });
    const body = await (await POST()).json();
    expect(mocks.rebuildValuation).toHaveBeenCalledWith(mocks.prisma, mocks.vault);
    expect(body).toMatchObject({ status: "DONE", valuation: { status: "BUILT", runId: "build-1" } });
  });

  it("does not leak failures", async () => {
    mocks.prepareMarketData.mockRejectedValue(new Error("Decimal 12.34 for SYNQ"));
    const response = await POST();
    expect(response.status).toBe(500);
    expect(await response.text()).not.toMatch(/12\.34|SYNQ/);
  });
});
