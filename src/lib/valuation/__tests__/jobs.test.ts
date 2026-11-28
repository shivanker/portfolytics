import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ backfillNewInstruments: vi.fn(), rebuildValuation: vi.fn(), loadUserInstrumentFacts: vi.fn() }));

vi.mock("@/lib/market-data/jobs", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/market-data/jobs")>()),
  backfillNewInstruments: mocks.backfillNewInstruments
}));
vi.mock("@/lib/valuation/persist", () => ({ rebuildValuation: mocks.rebuildValuation }));
vi.mock("@/lib/ledger/instrument-facts", () => ({ loadUserInstrumentFacts: mocks.loadUserInstrumentFacts }));

import { rebuildAfterLedgerChange } from "@/lib/valuation/jobs";
import { testVault } from "@/lib/vault/testing";

const vault = testVault("user-1");

const prisma = { marker: "prisma" } as never;
const now = new Date("2026-11-21T09:30:00Z");
const facts = new Map([["ins-1", { marker: "facts" }]]);

beforeEach(() => {
  vi.resetAllMocks();
  mocks.loadUserInstrumentFacts.mockResolvedValue(facts);
});

describe("rebuild after a ledger change", () => {
  it("backfills before rebuilding, so the build can use the new closes", async () => {
    const order: string[] = [];
    mocks.backfillNewInstruments.mockImplementation(async () => (order.push("backfill"), { status: "NOTHING_TO_DO" }));
    mocks.rebuildValuation.mockImplementation(async () => (order.push("rebuild"), { status: "BUILT", runId: "run-1" }));
    const outcome = await rebuildAfterLedgerChange(prisma, vault, { backfill: true, now: () => now });
    expect(order).toEqual(["backfill", "rebuild"]);
    // The backfill gets the user's own instrument facts, read in this request.
    expect(mocks.loadUserInstrumentFacts).toHaveBeenCalledWith(prisma, vault);
    expect(mocks.backfillNewInstruments).toHaveBeenCalledWith(expect.objectContaining({ prisma }), facts, { budgetMs: undefined });
    expect(mocks.rebuildValuation).toHaveBeenCalledWith(prisma, vault, { now });
    expect(outcome).toEqual({ marketData: expect.objectContaining({ status: "NOTHING_TO_DO" }), valuation: { status: "BUILT", runId: "run-1" } });
  });

  it("skips the backfill when asked (a rollback adds no instrument)", async () => {
    mocks.rebuildValuation.mockResolvedValue({ status: "SKIPPED_UNCHANGED", runId: "run-1" });
    expect(await rebuildAfterLedgerChange(prisma, vault, { backfill: false })).toEqual({ marketData: null, valuation: { status: "SKIPPED_UNCHANGED", runId: "run-1" } });
    expect(mocks.backfillNewInstruments).not.toHaveBeenCalled();
  });

  it("never throws: a failed backfill still rebuilds, and a failed rebuild is reported", async () => {
    mocks.backfillNewInstruments.mockRejectedValue(new Error("provider down"));
    mocks.rebuildValuation.mockRejectedValue(new Error("engine failed"));
    const outcome = await rebuildAfterLedgerChange(prisma, vault, { backfill: true });
    expect(outcome).toEqual({ marketData: { status: "FAILED" }, valuation: { status: "FAILED" } });
    expect(mocks.rebuildValuation).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(outcome)).not.toMatch(/provider down|engine failed/);
  });

  it("passes BUSY through when another build is running", async () => {
    mocks.rebuildValuation.mockResolvedValue({ status: "BUSY" });
    expect((await rebuildAfterLedgerChange(prisma, vault, { backfill: false })).valuation).toEqual({ status: "BUSY" });
  });
});
