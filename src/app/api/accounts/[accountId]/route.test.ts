import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  vault: { userId: "user-1" },
  requireApiVault: vi.fn(),
  setAccountType: vi.fn(),
  transaction: { update: vi.fn(), updateMany: vi.fn(), deleteMany: vi.fn(), create: vi.fn() }
}));

vi.mock("@/lib/security/auth", () => ({ requireApiVault: mocks.requireApiVault }));
vi.mock("@/lib/prisma", () => ({ prisma: { transaction: mocks.transaction } }));
// The wrapper label lives in the account's encrypted payload; the repository re-seals it.
vi.mock("@/lib/vault/repos/accounts", () => ({ setAccountType: mocks.setAccountType }));

import { PATCH } from "@/app/api/accounts/[accountId]/route";

function request(body: BodyInit | null, contentType = "application/json") {
  return new Request("http://localhost/api/accounts/account-1", {
    method: "PATCH",
    headers: contentType ? { "Content-Type": contentType } : {},
    body
  });
}

const ctx = (accountId = "account-1") => ({ params: Promise.resolve({ accountId }) });

beforeEach(() => {
  vi.clearAllMocks();
  mocks.requireApiVault.mockResolvedValue(mocks.vault);
  mocks.setAccountType.mockResolvedValue(true);
});

describe("PATCH /api/accounts/[accountId]", () => {
  it("authenticates before reading the body", async () => {
    mocks.requireApiVault.mockRejectedValue(Object.assign(new Error("Unauthorized"), { status: 401 }));
    const response = await PATCH(request("not json", "text/plain"), ctx());
    expect(response.status).toBe(401);
    await expect(response.json()).resolves.toEqual({ error: "Unauthorized" });
    expect(mocks.setAccountType).not.toHaveBeenCalled();
  });

  it("updates only the wrapper of the signed-in user's own account", async () => {
    const response = await PATCH(request(JSON.stringify({ accountType: "ISA" }), "application/json; charset=utf-8"), ctx());
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    await expect(response.json()).resolves.toEqual({ account: { id: "account-1", accountType: "ISA" } });
    expect(mocks.setAccountType).toHaveBeenCalledTimes(1);
    expect(mocks.setAccountType).toHaveBeenCalledWith(expect.anything(), mocks.vault, "account-1", "ISA");
  });

  it("returns 404 for an account that is not the user's (or does not exist)", async () => {
    mocks.setAccountType.mockResolvedValue(false);
    const response = await PATCH(request(JSON.stringify({ accountType: "GIA" })), ctx("someone-elses"));
    expect(response.status).toBe(404);
    await expect(response.json()).resolves.toEqual({ error: "Account not found" });
    expect(mocks.setAccountType).toHaveBeenCalledWith(expect.anything(), mocks.vault, "someone-elses", "GIA");
  });

  it.each([
    ["an unknown wrapper", JSON.stringify({ accountType: "SIPP" })],
    ["a lower-case wrapper", JSON.stringify({ accountType: "isa" })],
    ["a missing field", JSON.stringify({})],
    ["extra fields", JSON.stringify({ accountType: "ISA", name: "Renamed", currency: "USD" })],
    ["a non-object", JSON.stringify(["ISA"])],
    ["null", "null"]
  ])("rejects %s with 400 and writes nothing", async (_label, body) => {
    const response = await PATCH(request(body), ctx());
    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({ error: 'Body must be { "accountType": one of ISA, GIA, PENSION, EQUITY_COMP, OTHER }' });
    expect(mocks.setAccountType).not.toHaveBeenCalled();
  });

  it("rejects invalid JSON, non-JSON media types and oversized bodies", async () => {
    const bad = await PATCH(request("{accountType:"), ctx());
    expect(bad.status).toBe(400);
    await expect(bad.json()).resolves.toEqual({ error: "Request body must be valid JSON" });
    const media = await PATCH(request(JSON.stringify({ accountType: "ISA" }), "text/plain"), ctx());
    expect(media.status).toBe(415);
    const big = await PATCH(request(JSON.stringify({ accountType: "ISA", pad: "x".repeat(5000) })), ctx());
    expect(big.status).toBe(413);
    expect(mocks.setAccountType).not.toHaveBeenCalled();
  });

  it("accepts every wrapper and never touches ledger rows", async () => {
    for (const accountType of ["ISA", "GIA", "PENSION", "EQUITY_COMP", "OTHER"]) {
      const response = await PATCH(request(JSON.stringify({ accountType })), ctx());
      expect(response.status).toBe(200);
    }
    for (const fn of Object.values(mocks.transaction)) expect(fn).not.toHaveBeenCalled();
  });

  it("hides unexpected failures behind a generic message", async () => {
    mocks.setAccountType.mockRejectedValue(new Error("connection reset by peer at 10.0.0.5"));
    const response = await PATCH(request(JSON.stringify({ accountType: "ISA" })), ctx());
    expect(response.status).toBe(500);
    await expect(response.json()).resolves.toEqual({ error: "Could not update the account. Please try again." });
  });
});
