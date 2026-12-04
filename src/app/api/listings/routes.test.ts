/**
 * The listing routes' plumbing (WP28): the session, the body checks (content type, size, JSON,
 * schema), and how failures answer. The services behind them are tested on their own and in the
 * Postgres suite (`tests/integration/listings.test.ts`).
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  requireApiVault: vi.fn(),
  checkListing: vi.fn(),
  chooseListing: vi.fn(),
  clearListingChoice: vi.fn(),
  lookupListings: vi.fn(),
  loadListingSummary: vi.fn(),
  logError: vi.fn(),
  prisma: { marker: "mock-prisma" }
}));

vi.mock("@/lib/security/auth", () => ({ requireApiVault: mocks.requireApiVault }));
vi.mock("@/lib/prisma", () => ({ prisma: mocks.prisma }));
vi.mock("@/lib/listings/choose", () => ({
  checkListing: mocks.checkListing,
  chooseListing: mocks.chooseListing,
  clearListingChoice: mocks.clearListingChoice,
  requestProviders: () => ({ marker: "providers" })
}));
vi.mock("@/lib/listings/lookup", () => ({ lookupListings: mocks.lookupListings }));
vi.mock("@/lib/listings/review", () => ({ loadListingSummary: mocks.loadListingSummary }));
vi.mock("@/lib/log", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/log")>()),
  log: { error: mocks.logError, warn: vi.fn(), info: vi.fn(), debug: vi.fn() }
}));

import { POST as checkRoute } from "@/app/api/listings/check/route";
import { DELETE as clearRoute, PUT as chooseRoute } from "@/app/api/listings/choice/route";
import { POST as lookupRoute } from "@/app/api/listings/lookup/route";
import { GET as summaryRoute } from "@/app/api/listings/summary/route";
import { ListingRouteError } from "@/lib/listings/errors";

const TOKEN = "AAAAAAAAAAAAAAAAAAAAAA";
const request = (method: string, body: string, contentType = "application/json") =>
  new Request("http://localhost/api/listings/x", { method, headers: { "Content-Type": contentType }, body });

beforeEach(() => {
  vi.clearAllMocks();
  mocks.requireApiVault.mockResolvedValue({ userId: "user-1" });
});

describe("listing routes", () => {
  const bodies = [
    ["check", checkRoute, "POST", { instrumentToken: TOKEN, symbol: "ABC.L" }, mocks.checkListing],
    ["choose", chooseRoute, "PUT", { instrumentToken: TOKEN, kind: "LISTING", symbol: "ABC.L", origin: "LOOKUP", expectedRevision: null }, mocks.chooseListing],
    ["choose none", chooseRoute, "PUT", { instrumentToken: TOKEN, kind: "NO_MARKET_DATA", expectedRevision: 3 }, mocks.chooseListing],
    ["clear", clearRoute, "DELETE", { instrumentToken: TOKEN, expectedRevision: 2 }, mocks.clearListingChoice],
    ["lookup", lookupRoute, "POST", { instrumentToken: TOKEN, query: "IE00B3XXRP09" }, mocks.lookupListings]
  ] as const;

  it.each(bodies)("%s: a well-formed body reaches the service and answers privately", async (_name, route, method, body, service) => {
    service.mockResolvedValue({ ok: true });
    const response = await route(request(method, JSON.stringify(body)));
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect(service).toHaveBeenCalledTimes(1);
    expect(service.mock.calls[0][2]).toEqual(body);
  });

  it.each(bodies)("%s: refuses a signed-out request before reading the body", async (_name, route, method, _body, service) => {
    mocks.requireApiVault.mockRejectedValue(Object.assign(new Error("Unauthorized"), { status: 401 }));
    const response = await route(request(method, "not json", "text/plain"));
    expect(response.status).toBe(401);
    expect(service).not.toHaveBeenCalled();
  });

  it.each(bodies)("%s: refuses a wrong content type, an oversized body, bad JSON, and a body off its schema", async (_name, route, method, body, service) => {
    expect((await route(request(method, JSON.stringify(body), "text/plain"))).status).toBe(415);
    const big = request(method, JSON.stringify({ ...body, padding: "x".repeat(5_000) }));
    expect((await route(big)).status).toBe(413);
    const malformed = await route(request(method, "{not json"));
    expect(malformed.status).toBe(400);
    await expect(malformed.json()).resolves.toEqual({ error: "Request body must be valid JSON", code: "INVALID_REQUEST" });
    for (const wrong of [{ ...body, extra: 1 }, { ...body, instrumentToken: 5 }, {}, []]) {
      const response = await route(request(method, JSON.stringify(wrong)));
      expect(response.status, JSON.stringify(wrong)).toBe(400);
      await expect(response.json()).resolves.toMatchObject({ code: "INVALID_REQUEST" });
    }
    expect(service).not.toHaveBeenCalled();
    expect(mocks.logError).not.toHaveBeenCalled();
  });

  it("choose: refuses an origin, revision, or kind it does not know", async () => {
    for (const wrong of [
      { instrumentToken: TOKEN, kind: "LISTING", symbol: "ABC.L", origin: "ADMIN", expectedRevision: null },
      { instrumentToken: TOKEN, kind: "LISTING", symbol: "ABC.L", origin: "LOOKUP", expectedRevision: 0 },
      { instrumentToken: TOKEN, kind: "LISTING", symbol: "ABC.L", origin: "LOOKUP", expectedRevision: 2_147_483_648 },
      { instrumentToken: TOKEN, kind: "LISTING", symbol: "ABC.L", origin: "LOOKUP" },
      { instrumentToken: TOKEN, kind: "NO_MARKET_DATA", symbol: "ABC.L", expectedRevision: null },
      { instrumentToken: TOKEN, kind: "SHARED", expectedRevision: null }
    ]) {
      expect((await chooseRoute(request("PUT", JSON.stringify(wrong)))).status, JSON.stringify(wrong)).toBe(400);
    }
    expect(mocks.chooseListing).not.toHaveBeenCalled();
  });

  it("answers a listing error with its code and evidence, and logs nothing for a 4xx", async () => {
    const evidence = { outcome: "FAILED", anchors: 3, withinBand: 0, medianRatio: "2", sentence: "None of your 3 trade prices fall within this listing's prices on their days." } as const;
    mocks.chooseListing.mockRejectedValue(new ListingRouteError("Your trade prices do not match this listing.", 422, "MISMATCH_NOT_ACKNOWLEDGED", evidence));
    const response = await chooseRoute(request("PUT", JSON.stringify(bodies[1][3])));
    expect(response.status).toBe(422);
    await expect(response.json()).resolves.toEqual({ error: "Your trade prices do not match this listing.", code: "MISMATCH_NOT_ACKNOWLEDGED", evidence });
    expect(mocks.logError).not.toHaveBeenCalled();
  });

  it("answers an unexpected failure with a fixed message and logs it once, redacted, with the user id", async () => {
    mocks.lookupListings.mockRejectedValue(new Error("secret-canary-in-message"));
    const response = await lookupRoute(request("POST", JSON.stringify(bodies[4][3])));
    expect(response.status).toBe(500);
    const text = await response.text();
    expect(text).not.toContain("secret-canary");
    expect(mocks.logError).toHaveBeenCalledTimes(1);
    expect(mocks.logError.mock.calls[0][0]).toBe("listings.lookup_failed");
    expect(mocks.logError.mock.calls[0][1].userId).toBe("user-1");
    expect(JSON.stringify(mocks.logError.mock.calls[0][1])).not.toContain("secret-canary");
  });

  it("logs a provider failure (5xx listing error) and answers its code", async () => {
    mocks.checkListing.mockRejectedValue(new ListingRouteError("The price provider could not be reached. Try again later.", 502, "PROVIDER_ERROR"));
    const response = await checkRoute(request("POST", JSON.stringify(bodies[0][3])));
    expect(response.status).toBe(502);
    await expect(response.json()).resolves.toMatchObject({ code: "PROVIDER_ERROR" });
    expect(mocks.logError).toHaveBeenCalledTimes(1);
  });
});

describe("GET /api/listings/summary", () => {
  it("summarises the ledger, or one batch named in the query", async () => {
    mocks.loadListingSummary.mockResolvedValue({ scope: "LEDGER", total: 0, matched: 0, attention: 0, pending: 0, suggestible: [] });
    expect((await summaryRoute(new Request("http://localhost/api/listings/summary"))).status).toBe(200);
    expect(mocks.loadListingSummary.mock.calls[0][2]).toBeUndefined();
    await summaryRoute(new Request("http://localhost/api/listings/summary?batch=cbatch123"));
    expect(mocks.loadListingSummary.mock.calls[1][2]).toEqual({ batchId: "cbatch123" });
  });

  it("answers 404 for a batch id of the wrong shape without reading", async () => {
    const response = await summaryRoute(new Request("http://localhost/api/listings/summary?batch=../../x"));
    expect(response.status).toBe(404);
    expect(mocks.loadListingSummary).not.toHaveBeenCalled();
  });
});
