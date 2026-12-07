import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  requireApiUser: vi.fn(),
  requireApiVault: vi.fn(),
  getValuationStatus: vi.fn(),
  recomputeValuation: vi.fn(),
  classifications: { listClassifications: vi.fn(), saveClassification: vi.fn(), deleteClassification: vi.fn() },
  prisma: {
    transaction: { findFirst: vi.fn() },
    valuationSnapshot: { findUnique: vi.fn() },
    instrument: { findUniqueOrThrow: vi.fn() },
    benchmark: { findMany: vi.fn() },
    userAnalyticsSettings: { findUnique: vi.fn(), upsert: vi.fn() },
    // The user-row lock every private writer takes first (src/lib/security/move-lock.ts): not moved.
    $queryRaw: vi.fn(async () => [{ docMigratedAt: null }]),
    $transaction: vi.fn()
  }
}));

vi.mock("@/lib/security/auth", () => ({ requireApiUser: mocks.requireApiUser, requireApiVault: mocks.requireApiVault }));
vi.mock("@/lib/prisma", () => ({ prisma: mocks.prisma }));
vi.mock("@/lib/analytics/services", () => ({ getValuationStatus: mocks.getValuationStatus }));
vi.mock("@/lib/analytics/services/recompute", () => ({ recomputeValuation: mocks.recomputeValuation }));
vi.mock("@/lib/env", () => ({ env: { ANALYTICS_DEMO_DATA: false } }));
// Overrides are sealed rows: the routes reach them only through their repository.
vi.mock("@/lib/vault/repos/classifications", () => mocks.classifications);
// The route resolves the user's instrument token to the instrument (review finding 12).
const tokens = vi.hoisted(() => new Map<string, string>());
vi.mock("@/lib/ledger/instrument-token", () => ({ resolveInstrumentToken: async (_db: unknown, _vault: unknown, token: string) => tokens.get(token) ?? null }));

import { DELETE, PUT } from "@/app/api/analytics/classifications/[instrumentToken]/route";
import { POST } from "@/app/api/analytics/recompute/route";
import { GET as getSettings, PUT as putSettings } from "@/app/api/analytics/settings/route";
import { GET as getStatus } from "@/app/api/analytics/status/route";
import { instrumentIndex } from "@/lib/vault/indexes";
import { testVault } from "@/lib/vault/testing";

/** The signed-in user's vault context, with real keys (instrument lookups use its blind index). */
const vault = testVault("user-1");

const unauthorized = () => Object.assign(new Error("Unauthorized"), { status: 401 });
/** The route's parameter: the user's token for the instrument. */
const params = (instrumentId: string) => {
  const instrumentToken = instrumentIndex(vault, instrumentId);
  return { params: Promise.resolve({ instrumentToken }) };
};

/** A recompute request as the pages send it: no body (the manual button) or a JSON body. */
function recomputeRequest(body?: string, contentType = "application/json") {
  return new Request("http://localhost/api/analytics/recompute", { method: "POST", ...(body === undefined ? {} : { headers: { "Content-Type": contentType }, body }) });
}

function jsonRequest(body: unknown, contentType = "application/json") {
  return new Request("http://localhost/api/analytics/x", { method: "PUT", headers: { "Content-Type": contentType }, body: typeof body === "string" ? body : JSON.stringify(body) });
}

beforeEach(() => {
  vi.resetAllMocks();
  mocks.requireApiUser.mockResolvedValue({ id: "user-1" });
  mocks.requireApiVault.mockResolvedValue(vault);
  mocks.prisma.$transaction.mockImplementation(async (fn: (tx: typeof mocks.prisma) => unknown) => fn(mocks.prisma));
  mocks.prisma.benchmark.findMany.mockResolvedValue([
    { id: "bm_ftse_all_world", code: "FTSE_ALL_WORLD", name: "FTSE All-World (VWRP)", marketSymbolId: "mkt", isDefault: true, sortOrder: 0, marketSymbol: { symbol: "VWRP.L", historyFrom: null } }
  ]);
});

describe("analytics routes: authentication", () => {
  it("every route answers 401 without a session and touches nothing", async () => {
    mocks.requireApiUser.mockRejectedValue(unauthorized());
    mocks.requireApiVault.mockRejectedValue(unauthorized());
    const responses = await Promise.all([
      getStatus(),
      POST(recomputeRequest()),
      PUT(jsonRequest({ sector: "ENERGY" }), params("ins-1")),
      DELETE(new Request("http://localhost", { method: "DELETE" }), params("ins-1")),
      getSettings(),
      putSettings(jsonRequest({ timeZone: "Europe/London" }))
    ]);
    expect(responses.map((r) => r.status)).toEqual([401, 401, 401, 401, 401, 401]);
    expect(mocks.getValuationStatus).not.toHaveBeenCalled();
    expect(mocks.recomputeValuation).not.toHaveBeenCalled();
    expect(mocks.prisma.transaction.findFirst).not.toHaveBeenCalled();
    expect(mocks.prisma.userAnalyticsSettings.upsert).not.toHaveBeenCalled();
  });
});

describe("GET /api/analytics/status", () => {
  it("returns the session user's valuation state uncached", async () => {
    mocks.getValuationStatus.mockResolvedValue({ state: "CURRENT", runId: "run-1", builtAt: null, valuationDate: "2026-11-20", latestPriceDate: null });
    const response = await getStatus();
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect(mocks.getValuationStatus).toHaveBeenCalledWith(vault);
    expect(await response.json()).toMatchObject({ state: "CURRENT", runId: "run-1" });
  });
});

describe("POST /api/analytics/recompute", () => {
  it("rebuilds inline for the session user and answers the result with the valuation state, uncached", async () => {
    const answer = { result: { status: "BUILT", runId: "run-2" }, valuation: { state: "CURRENT", runId: "run-2", builtAt: "2026-11-21T10:15:45.000Z", valuationDate: "2026-11-21", latestPriceDate: null } };
    mocks.recomputeValuation.mockResolvedValue(answer);
    const response = await POST(recomputeRequest());
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    // The manual button sends no body: the rebuild is forced, as before.
    expect(mocks.recomputeValuation).toHaveBeenCalledWith(expect.objectContaining({ prisma: mocks.prisma, getValuationStatus: mocks.getValuationStatus, demo: false }), vault, { force: true });
    expect(await response.json()).toEqual(answer);
  });

  it("rebuilds only when the inputs changed when the body says force: false (the automatic update)", async () => {
    const answer = { result: { status: "SKIPPED_UNCHANGED", runId: "run-2" }, valuation: { state: "CURRENT", runId: "run-2", builtAt: "2026-11-21T10:15:45.000Z", valuationDate: "2026-11-21", latestPriceDate: null } };
    mocks.recomputeValuation.mockResolvedValue(answer);
    const response = await POST(recomputeRequest(JSON.stringify({ force: false })));
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect(mocks.recomputeValuation).toHaveBeenCalledWith(expect.anything(), vault, { force: false });
    expect(await response.json()).toEqual(answer);
  });

  it("forces the rebuild for an empty body, an empty object, or force: true", async () => {
    mocks.recomputeValuation.mockResolvedValue({ result: { status: "BUILT", runId: "run-2" }, valuation: null });
    for (const body of ["", "{}", JSON.stringify({ force: true })]) {
      mocks.recomputeValuation.mockClear();
      expect((await POST(recomputeRequest(body))).status).toBe(200);
      expect(mocks.recomputeValuation).toHaveBeenCalledWith(expect.anything(), vault, { force: true });
    }
  });

  it("refuses a malformed body before building anything", async () => {
    const refused = [
      [recomputeRequest("{not json"), 400],
      [recomputeRequest(JSON.stringify({ force: "no" })), 400],
      [recomputeRequest(JSON.stringify({ force: false, userId: "user-2" })), 400],
      [recomputeRequest(JSON.stringify([false])), 400],
      [recomputeRequest("null"), 400],
      [recomputeRequest(JSON.stringify({ force: false }), "text/plain"), 415],
      [recomputeRequest(JSON.stringify({ force: false, pad: "x".repeat(400) })), 413]
    ] as const;
    for (const [request, status] of refused) {
      const response = await POST(request);
      expect(response.status).toBe(status);
      expect(response.headers.get("cache-control")).toBe("private, no-store");
    }
    expect(mocks.recomputeValuation).not.toHaveBeenCalled();
  });

  it("does not leak build failures", async () => {
    mocks.recomputeValuation.mockRejectedValue(new Error("Decimal 123.45 in row xyz"));
    const response = await POST(recomputeRequest());
    expect(response.status).toBe(500);
    expect(await response.text()).not.toContain("123.45");
  });
});

describe("/api/analytics/classifications/[instrumentToken]", () => {
  beforeEach(() => {
    tokens.clear();
    tokens.set(instrumentIndex(vault, "ins-1"), "ins-1");
  });

  it("answers 404 for a token that names nothing of the user's, and for an instrument the user never held", async () => {
    mocks.prisma.transaction.findFirst.mockResolvedValue(null);
    mocks.prisma.valuationSnapshot.findUnique.mockResolvedValue(null);
    const put = await PUT(jsonRequest({ sector: "ENERGY" }), params("foreign-instrument"));
    expect(put.status).toBe(404);
    expect(await put.json()).toEqual({ error: "Instrument not found" });
    const del = await DELETE(new Request("http://localhost", { method: "DELETE" }), params("foreign-instrument"));
    expect(del.status).toBe(404);
    // A token that resolves, for an instrument the user does not hold: the same 404.
    tokens.set(instrumentIndex(vault, "foreign-instrument"), "foreign-instrument");
    const held = await PUT(jsonRequest({ sector: "ENERGY" }), params("foreign-instrument"));
    expect(held.status).toBe(404);
    expect(await held.json()).toEqual({ error: "Instrument not found" });
    expect(mocks.prisma.transaction.findFirst).toHaveBeenCalledWith({ where: { userId: "user-1", instrumentIndex: instrumentIndex(vault, "foreign-instrument") }, select: { id: true } });
    expect(mocks.classifications.saveClassification).not.toHaveBeenCalled();
    expect(mocks.classifications.deleteClassification).not.toHaveBeenCalled();
  });

  it("validates the body against the taxonomy before writing", async () => {
    expect((await PUT(jsonRequest({ sector: "SPACE_TOURISM" }), params("ins-1"))).status).toBe(400);
    expect((await PUT(jsonRequest("{not json"), params("ins-1"))).status).toBe(400);
    expect((await PUT(jsonRequest({ sector: "ENERGY" }, "text/plain"), params("ins-1"))).status).toBe(415);
    expect((await PUT(jsonRequest({ sector: "ENERGY", userId: "user-2" }), params("ins-1"))).status).toBe(400);
    expect(mocks.classifications.saveClassification).not.toHaveBeenCalled();
  });

  it("upserts the session user's override for a visible instrument and refuses a stale version", async () => {
    mocks.prisma.transaction.findFirst.mockResolvedValue({ id: "tx-1" });
    mocks.classifications.listClassifications.mockResolvedValue([]);
    mocks.prisma.instrument.findUniqueOrThrow.mockResolvedValue({ id: "ins-1", name: "Example plc", symbol: "EXM.L", isin: null, figi: null, exchange: null, currency: "GBP", marketLink: null });
    const response = await PUT(jsonRequest({ sector: "energy", region: null }), params("ins-1"));
    expect(response.status).toBe(200);
    expect(mocks.classifications.saveClassification).toHaveBeenCalledWith(mocks.prisma, vault, "ins-1", { assetClass: null, vehicle: null, sector: "ENERGY", region: null, country: null });
    mocks.classifications.listClassifications.mockResolvedValue([{ id: "cls-1", instrumentId: "ins-1", updatedAt: new Date("2026-11-02T19:21:40.000Z"), assetClass: null, vehicle: null, sector: "ENERGY", region: null, country: null }]);
    const stale = await PUT(jsonRequest({ sector: "UTILITIES", expectedUpdatedAt: "2026-11-01T00:00:00.000Z" }), params("ins-1"));
    expect(stale.status).toBe(409);
  });
});

describe("/api/analytics/settings", () => {
  it("rejects an unknown time zone, benchmark, or threshold", async () => {
    expect((await putSettings(jsonRequest({ timeZone: "Mars/Olympus" }))).status).toBe(400);
    expect((await putSettings(jsonRequest({ concentrationThreshold: 1.5 }))).status).toBe(400);
    expect((await putSettings(jsonRequest({ defaultBenchmark: "NIKKEI" }))).status).toBe(400);
    expect((await putSettings(jsonRequest({}))).status).toBe(400);
    expect(mocks.prisma.userAnalyticsSettings.upsert).not.toHaveBeenCalled();
  });

  it("upserts the session user's settings", async () => {
    mocks.prisma.userAnalyticsSettings.findUnique.mockResolvedValue({ userId: "user-1", timeZone: "America/New_York", defaultBenchmarkId: "bm_ftse_all_world", concentrationThreshold: { toString: () => "0.150000" } });
    const response = await putSettings(jsonRequest({ timeZone: "America/New_York", concentrationThreshold: 0.15, defaultBenchmark: "FTSE_ALL_WORLD" }));
    expect(response.status).toBe(200);
    expect(mocks.prisma.userAnalyticsSettings.upsert).toHaveBeenCalledWith({
      where: { userId: "user-1" },
      create: { userId: "user-1", defaultBenchmarkId: "bm_ftse_all_world", concentrationThreshold: "0.150000", timeZone: "America/New_York" },
      update: { defaultBenchmarkId: "bm_ftse_all_world", concentrationThreshold: "0.150000", timeZone: "America/New_York" }
    });
    expect(await response.json()).toEqual({ defaultBenchmarkCode: "FTSE_ALL_WORLD", concentrationThreshold: 0.15, timeZone: "America/New_York" });
  });
});
