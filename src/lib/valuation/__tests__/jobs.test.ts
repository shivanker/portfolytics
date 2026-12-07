import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  env: { MARKET_DATA_ENABLED: true, ANALYTICS_DEMO_DATA: false },
  backfillNewInstruments: vi.fn(),
  mayHavePendingInstruments: vi.fn(),
  pendingInstruments: vi.fn(),
  rebuildValuation: vi.fn(),
  loadUserInstrumentFacts: vi.fn(),
  loadLedgerInstrumentIds: vi.fn()
}));

vi.mock("@/lib/env", () => ({ env: mocks.env }));
vi.mock("@/lib/market-data/jobs", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/market-data/jobs")>()),
  backfillNewInstruments: mocks.backfillNewInstruments,
  mayHavePendingInstruments: mocks.mayHavePendingInstruments,
  pendingInstruments: mocks.pendingInstruments
}));
vi.mock("@/lib/valuation/persist", () => ({ rebuildValuation: mocks.rebuildValuation }));
vi.mock("@/lib/ledger/instrument-facts", () => ({ loadUserInstrumentFacts: mocks.loadUserInstrumentFacts }));
vi.mock("@/lib/ledger/loader", () => ({ loadLedgerInstrumentIds: mocks.loadLedgerInstrumentIds }));

import { rebuildAfterLedgerChange } from "@/lib/valuation/jobs";
import { testVault } from "@/lib/vault/testing";
import { setLogSink } from "@/lib/log";

const vault = testVault("user-1");

const prisma = { marker: "prisma" } as never;
const now = new Date("2026-11-21T09:30:00Z");
const facts = new Map([["ins-1", { marker: "facts" }]]);

beforeEach(() => {
  vi.resetAllMocks();
  mocks.env.MARKET_DATA_ENABLED = true;
  mocks.env.ANALYTICS_DEMO_DATA = false;
  mocks.loadUserInstrumentFacts.mockResolvedValue(facts);
  mocks.loadLedgerInstrumentIds.mockResolvedValue(["ins-1"]);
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

describe("the import commit's pending count (WP32 phase 1)", () => {
  const built = { status: "BUILT", runId: "run-2" };

  it("counts the pending instruments with no backfill, then rebuilds", async () => {
    const order: string[] = [];
    mocks.mayHavePendingInstruments.mockImplementation(async () => (order.push("look"), true));
    mocks.pendingInstruments.mockImplementation(async () => (order.push("count"), 12));
    mocks.rebuildValuation.mockImplementation(async () => (order.push("rebuild"), built));
    const lines: string[] = [];
    const restore = setLogSink((line) => lines.push(line));
    const outcome = await rebuildAfterLedgerChange(prisma, vault, { backfill: false, countPending: true, now: () => now }).finally(restore);
    expect(outcome).toEqual({ marketData: { status: "ON_NEXT_VISIT", instrumentsPending: 12 }, valuation: built });
    expect(order).toEqual(["look", "count", "rebuild"]);
    // The resolver's own rule over the user's facts, read in this request; no provider request.
    expect(mocks.mayHavePendingInstruments).toHaveBeenCalledWith(prisma, ["ins-1"], now);
    expect(mocks.pendingInstruments).toHaveBeenCalledWith(prisma, facts, now);
    expect(mocks.backfillNewInstruments).not.toHaveBeenCalled();
    const event = lines.map((line) => JSON.parse(line) as Record<string, unknown>).find((record) => record.event === "ledger.follow_up");
    expect(event).toMatchObject({ marketData: "ON_NEXT_VISIT", instrumentsPendingCount: 12 });
  });

  it("answers NOTHING_TO_DO without decrypting the ledger when every instrument has a usable link", async () => {
    mocks.mayHavePendingInstruments.mockResolvedValue(false);
    mocks.rebuildValuation.mockResolvedValue(built);
    const outcome = await rebuildAfterLedgerChange(prisma, vault, { backfill: false, countPending: true });
    expect(outcome.marketData).toEqual({ status: "NOTHING_TO_DO", instrumentsPending: 0 });
    expect(mocks.loadUserInstrumentFacts).not.toHaveBeenCalled();
    expect(mocks.pendingInstruments).not.toHaveBeenCalled();
  });

  it("answers NOTHING_TO_DO when the resolver's rule finds none pending", async () => {
    mocks.mayHavePendingInstruments.mockResolvedValue(true);
    mocks.pendingInstruments.mockResolvedValue(0);
    mocks.rebuildValuation.mockResolvedValue(built);
    expect((await rebuildAfterLedgerChange(prisma, vault, { backfill: false, countPending: true })).marketData).toEqual({ status: "NOTHING_TO_DO", instrumentsPending: 0 });
  });

  it.each([
    ["market data is off", { MARKET_DATA_ENABLED: false, ANALYTICS_DEMO_DATA: false }],
    ["the installation serves demo figures", { MARKET_DATA_ENABLED: true, ANALYTICS_DEMO_DATA: true }]
  ])("answers DISABLED with no read when %s", async (_name, settings) => {
    Object.assign(mocks.env, settings);
    mocks.rebuildValuation.mockResolvedValue(built);
    const outcome = await rebuildAfterLedgerChange(prisma, vault, { backfill: false, countPending: true });
    expect(outcome).toEqual({ marketData: { status: "DISABLED", instrumentsPending: 0 }, valuation: built });
    expect(mocks.loadLedgerInstrumentIds).not.toHaveBeenCalled();
    expect(mocks.mayHavePendingInstruments).not.toHaveBeenCalled();
  });

  it("answers FAILED when the count throws, still rebuilds, and keeps the error out of the answer", async () => {
    mocks.loadLedgerInstrumentIds.mockRejectedValue(new Error("synthetic-canary read failed"));
    mocks.rebuildValuation.mockResolvedValue(built);
    const outcome = await rebuildAfterLedgerChange(prisma, vault, { backfill: false, countPending: true });
    expect(outcome).toEqual({ marketData: { status: "FAILED" }, valuation: built });
    expect(mocks.rebuildValuation).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(outcome)).not.toContain("synthetic-canary");
  });

  it("with a backfill asked as well, backfills and counts nothing separately (the command line)", async () => {
    mocks.backfillNewInstruments.mockResolvedValue({ status: "NOTHING_TO_DO" });
    mocks.rebuildValuation.mockResolvedValue(built);
    const outcome = await rebuildAfterLedgerChange(prisma, vault, { backfill: true, countPending: true });
    expect(outcome.marketData).toEqual(expect.objectContaining({ status: "NOTHING_TO_DO", linksResolved: 0 }));
    expect(mocks.mayHavePendingInstruments).not.toHaveBeenCalled();
  });
});
