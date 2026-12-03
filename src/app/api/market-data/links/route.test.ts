import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  requireApiUser: vi.fn(),
  listMarketLinks: vi.fn(),
  setManualMarketLink: vi.fn(),
  createDefaultMarketDataProviders: vi.fn(),
  prisma: { marker: "mock-prisma" }
}));

vi.mock("@/lib/security/auth", () => ({ requireApiUser: mocks.requireApiUser, requireApiVault: async () => ({ userId: "vault-user" }) }));
vi.mock("@/lib/prisma", () => ({ prisma: mocks.prisma }));
vi.mock("@/lib/ledger/instrument-facts", () => ({ loadUserInstrumentFacts: async () => new Map() }));
vi.mock("@/lib/market-data/providers", () => ({ createDefaultMarketDataProviders: mocks.createDefaultMarketDataProviders }));
vi.mock("@/lib/market-data/links", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/market-data/links")>()),
  listMarketLinks: mocks.listMarketLinks,
  setManualMarketLink: mocks.setManualMarketLink
}));

import { GET, PUT as putRoute } from "@/app/api/market-data/links/route";
import { MarketLinkError } from "@/lib/market-data/links";

const admin = { id: "admin-1", role: "ADMIN" };
const user = { id: "user-1", role: "USER" };

/** The instrument travels in the body (review finding 12); JSON bodies get it added here. */
function put(body: string, contentType = "application/json") {
  let sent = body;
  try {
    const parsed = JSON.parse(body) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) sent = JSON.stringify({ instrumentId: "inst-1", ...parsed });
  } catch {
    // Malformed on purpose.
  }
  return new Request("http://localhost/api/market-data/links", { method: "PUT", headers: { "Content-Type": contentType }, body: sent });
}
const PUT = (request: Request, _params?: unknown) => putRoute(request);
const params = undefined;

beforeEach(() => {
  vi.clearAllMocks();
  mocks.createDefaultMarketDataProviders.mockReturnValue({ marker: "providers" });
});

describe("GET /api/market-data/links", () => {
  it("requires a signed-in user", async () => {
    mocks.requireApiUser.mockRejectedValue(Object.assign(new Error("Unauthorized"), { status: 401 }));
    expect((await GET()).status).toBe(401);
  });

  it("refuses non-admins", async () => {
    mocks.requireApiUser.mockResolvedValue(user);
    const response = await GET();
    expect(response.status).toBe(403);
    expect(mocks.listMarketLinks).not.toHaveBeenCalled();
  });

  it("lists links for an admin without caching", async () => {
    mocks.requireApiUser.mockResolvedValue(admin);
    mocks.listMarketLinks.mockResolvedValue([{ instrumentId: "inst-1" }]);
    const response = await GET();
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    await expect(response.json()).resolves.toEqual({ links: [{ instrumentId: "inst-1" }] });
  });
});

describe("PUT /api/market-data/links", () => {
  it("takes the instrument from the body, never the path, and refuses a body without one", async () => {
    mocks.requireApiUser.mockResolvedValue(admin);
    const bare = new Request("http://localhost/api/market-data/links", { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ noMarketData: true }) });
    expect((await putRoute(bare)).status).toBe(400);
    expect(mocks.setManualMarketLink).not.toHaveBeenCalled();
  });

  it("refuses non-admins before reading the body", async () => {
    mocks.requireApiUser.mockResolvedValue(user);
    const response = await PUT(put("not json", "text/plain"), params);
    expect(response.status).toBe(403);
    expect(mocks.setManualMarketLink).not.toHaveBeenCalled();
  });

  it("rejects a non-JSON content type, malformed JSON, and unknown shapes", async () => {
    mocks.requireApiUser.mockResolvedValue(admin);
    expect((await PUT(put("{}", "text/plain"), params)).status).toBe(415);
    expect((await PUT(put("{"), params)).status).toBe(400);
    expect((await PUT(put(JSON.stringify({ symbol: "NVDA", noMarketData: true })), params)).status).toBe(400);
    expect((await PUT(put(JSON.stringify({ symbol: "bad symbol!" })), params)).status).toBe(400);
    expect((await PUT(put(JSON.stringify({ noMarketData: false })), params)).status).toBe(400);
    expect(mocks.setManualMarketLink).not.toHaveBeenCalled();
  });

  it("marks NO_MARKET_DATA without building network providers", async () => {
    mocks.requireApiUser.mockResolvedValue(admin);
    mocks.setManualMarketLink.mockResolvedValue({ status: "NO_MARKET_DATA", priceCheck: null, symbol: null, candidate: null, forced: false });
    const response = await PUT(put(JSON.stringify({ noMarketData: true, note: "delisted" })), params);
    expect(response.status).toBe(200);
    expect(mocks.createDefaultMarketDataProviders).not.toHaveBeenCalled();
    expect(mocks.setManualMarketLink).toHaveBeenCalledWith({
      prisma: mocks.prisma,
      providers: undefined,
      actor: admin,
      instrumentId: "inst-1",
      input: { noMarketData: true },
      note: "delisted"
    });
  });

  it("links a symbol through the shared logic with interactive providers", async () => {
    mocks.requireApiUser.mockResolvedValue(admin);
    mocks.setManualMarketLink.mockResolvedValue({ status: "MANUAL", priceCheck: { anchors: 2 }, symbol: "ROG.SW", candidate: null, forced: false });
    const response = await PUT(put(JSON.stringify({ symbol: " ROG.SW ", force: true })), params);
    expect(response.status).toBe(200);
    expect(mocks.createDefaultMarketDataProviders).toHaveBeenCalledTimes(1);
    expect(mocks.createDefaultMarketDataProviders.mock.calls[0][1].policy.rateLimitDelaysMs).toEqual([]);
    expect(mocks.setManualMarketLink).toHaveBeenCalledWith(
      expect.objectContaining({ providers: { marker: "providers" }, input: { symbol: "ROG.SW", force: true }, note: undefined })
    );
    await expect(response.json()).resolves.toMatchObject({ status: "MANUAL", symbol: "ROG.SW" });
  });

  it("returns a refused cross-check with its details", async () => {
    mocks.requireApiUser.mockResolvedValue(admin);
    const priceCheck = { anchors: 2, withinBand: 0, passed: false };
    mocks.setManualMarketLink.mockRejectedValue(new MarketLinkError("Refusing to link X", 422, priceCheck as never, { symbol: "X", method: "manual", outcome: "price_check_failed", detail: null }));
    const response = await PUT(put(JSON.stringify({ symbol: "X" })), params);
    expect(response.status).toBe(422);
    await expect(response.json()).resolves.toMatchObject({ error: "Refusing to link X", priceCheck, candidate: { outcome: "price_check_failed" } });
  });

  it("passes a 404 for an unknown instrument through", async () => {
    mocks.requireApiUser.mockResolvedValue(admin);
    mocks.setManualMarketLink.mockRejectedValue(new MarketLinkError("Instrument not found", 404));
    const response = await PUT(put(JSON.stringify({ noMarketData: true })), params);
    expect(response.status).toBe(404);
    await expect(response.json()).resolves.toEqual({ error: "Instrument not found" });
  });

  it("answers 409 when the link or the listing's currency changed while the request was made", async () => {
    mocks.requireApiUser.mockResolvedValue(admin);
    const message = "The instrument's market link changed while this request was made; run it again";
    mocks.setManualMarketLink.mockRejectedValue(new MarketLinkError(message, 409));
    const response = await PUT(put(JSON.stringify({ symbol: "X" })), params);
    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toEqual({ error: message });
  });
});
