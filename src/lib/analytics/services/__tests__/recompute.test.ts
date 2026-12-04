import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ rebuildValuation: vi.fn() }));
vi.mock("@/lib/valuation/persist", () => ({ rebuildValuation: mocks.rebuildValuation }));

import { recomputeValuation } from "@/lib/analytics/services/recompute";
import type { TrustSummary } from "@/lib/analytics/types";
import { testVault } from "@/lib/vault/testing";

const vault = testVault("user-1");

const prisma = { marker: "prisma" } as never;
const current: TrustSummary["valuation"] = { state: "CURRENT", runId: "run-2", builtAt: "2026-11-21T10:15:45.000Z", valuationDate: "2026-11-21", latestPriceDate: "2026-11-20" };
const getValuationStatus = vi.fn();

beforeEach(() => {
  vi.resetAllMocks();
  getValuationStatus.mockResolvedValue(current);
});

describe("recomputeValuation", () => {
  it("forces a rebuild for the user inside the request and answers the new valuation state", async () => {
    const now = new Date("2026-11-21T10:15:42.000Z");
    mocks.rebuildValuation.mockResolvedValue({ status: "BUILT", runId: "run-2" });
    expect(await recomputeValuation({ prisma, getValuationStatus }, vault, { now })).toEqual({ result: { status: "BUILT", runId: "run-2" }, valuation: current });
    expect(mocks.rebuildValuation).toHaveBeenCalledWith(prisma, vault, { force: true, now });
    expect(getValuationStatus).toHaveBeenCalledWith(vault);
  });

  it("rebuilds only when the inputs changed when not forced (the automatic update)", async () => {
    const now = new Date("2026-11-21T10:15:42.000Z");
    mocks.rebuildValuation.mockResolvedValue({ status: "SKIPPED_UNCHANGED", runId: "run-2" });
    expect(await recomputeValuation({ prisma, getValuationStatus }, vault, { force: false, now })).toEqual({ result: { status: "SKIPPED_UNCHANGED", runId: "run-2" }, valuation: current });
    expect(mocks.rebuildValuation).toHaveBeenCalledWith(prisma, vault, { force: false, now });
  });

  it("forces the rebuild when no option says otherwise", async () => {
    mocks.rebuildValuation.mockResolvedValue({ status: "BUILT", runId: "run-2" });
    await recomputeValuation({ prisma, getValuationStatus }, vault);
    expect(mocks.rebuildValuation).toHaveBeenCalledWith(prisma, vault, expect.objectContaining({ force: true }));
  });

  it("answers BUSY when another build is running, without starting one", async () => {
    mocks.rebuildValuation.mockResolvedValue({ status: "BUSY" });
    getValuationStatus.mockResolvedValue({ ...current, state: "UPDATING" });
    expect(await recomputeValuation({ prisma, getValuationStatus }, vault)).toEqual({ result: { status: "BUSY" }, valuation: { ...current, state: "UPDATING" } });
  });

  it("propagates a failed build to the route", async () => {
    mocks.rebuildValuation.mockRejectedValue(new Error("engine failed"));
    await expect(recomputeValuation({ prisma, getValuationStatus }, vault)).rejects.toThrow("engine failed");
  });

  it("does not rebuild demo fixtures", async () => {
    expect((await recomputeValuation({ prisma, getValuationStatus, demo: true }, vault)).result).toEqual({ status: "SKIPPED_UNCHANGED" });
    expect(mocks.rebuildValuation).not.toHaveBeenCalled();
  });
});
