import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  requireApiUser: vi.fn(),
  updateMany: vi.fn(),
  transaction: { update: vi.fn(), updateMany: vi.fn(), deleteMany: vi.fn(), create: vi.fn() }
}));

vi.mock("@/lib/security/auth", () => ({ requireApiUser: mocks.requireApiUser }));
vi.mock("@/lib/prisma", () => ({ prisma: { account: { updateMany: mocks.updateMany }, transaction: mocks.transaction } }));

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
  mocks.requireApiUser.mockResolvedValue({ id: "user-1" });
  mocks.updateMany.mockResolvedValue({ count: 1 });
});

describe("PATCH /api/accounts/[accountId]", () => {
  it("authenticates before reading the body", async () => {
    mocks.requireApiUser.mockRejectedValue(Object.assign(new Error("Unauthorized"), { status: 401 }));
    const response = await PATCH(request("not json", "text/plain"), ctx());
    expect(response.status).toBe(401);
    await expect(response.json()).resolves.toEqual({ error: "Unauthorized" });
    expect(mocks.updateMany).not.toHaveBeenCalled();
  });

  it("updates only the wrapper of the signed-in user's own account", async () => {
    const response = await PATCH(request(JSON.stringify({ accountType: "ISA" }), "application/json; charset=utf-8"), ctx());
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    await expect(response.json()).resolves.toEqual({ account: { id: "account-1", accountType: "ISA" } });
    expect(mocks.updateMany).toHaveBeenCalledTimes(1);
    expect(mocks.updateMany).toHaveBeenCalledWith({ where: { id: "account-1", userId: "user-1" }, data: { accountType: "ISA" } });
  });

  it("returns 404 for an account that is not the user's (or does not exist)", async () => {
    mocks.updateMany.mockResolvedValue({ count: 0 });
    const response = await PATCH(request(JSON.stringify({ accountType: "GIA" })), ctx("someone-elses"));
    expect(response.status).toBe(404);
    await expect(response.json()).resolves.toEqual({ error: "Account not found" });
    expect(mocks.updateMany).toHaveBeenCalledWith({ where: { id: "someone-elses", userId: "user-1" }, data: { accountType: "GIA" } });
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
    expect(mocks.updateMany).not.toHaveBeenCalled();
  });

  it("rejects invalid JSON, non-JSON media types and oversized bodies", async () => {
    const bad = await PATCH(request("{accountType:"), ctx());
    expect(bad.status).toBe(400);
    await expect(bad.json()).resolves.toEqual({ error: "Request body must be valid JSON" });
    const media = await PATCH(request(JSON.stringify({ accountType: "ISA" }), "text/plain"), ctx());
    expect(media.status).toBe(415);
    const big = await PATCH(request(JSON.stringify({ accountType: "ISA", pad: "x".repeat(5000) })), ctx());
    expect(big.status).toBe(413);
    expect(mocks.updateMany).not.toHaveBeenCalled();
  });

  it("accepts every wrapper and never touches ledger rows", async () => {
    for (const accountType of ["ISA", "GIA", "PENSION", "EQUITY_COMP", "OTHER"]) {
      const response = await PATCH(request(JSON.stringify({ accountType })), ctx());
      expect(response.status).toBe(200);
    }
    for (const fn of Object.values(mocks.transaction)) expect(fn).not.toHaveBeenCalled();
  });

  it("hides unexpected failures behind a generic message", async () => {
    mocks.updateMany.mockRejectedValue(new Error("connection reset by peer at 10.0.0.5"));
    const response = await PATCH(request(JSON.stringify({ accountType: "ISA" })), ctx());
    expect(response.status).toBe(500);
    await expect(response.json()).resolves.toEqual({ error: "Could not update the account. Please try again." });
  });
});
