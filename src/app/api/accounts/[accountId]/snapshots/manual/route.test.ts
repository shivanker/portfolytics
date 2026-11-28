import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  vault: { userId: "user-1" },
  ingestManualSnapshot: vi.fn(),
  requireApiVault: vi.fn(),
  prisma: { marker: "mock-prisma" },
}));

vi.mock("@/lib/ledger/manual-snapshots", () => ({
  ingestManualSnapshot: mocks.ingestManualSnapshot,
  MAX_MANUAL_SNAPSHOT_BYTES: 1_000_000,
}));
vi.mock("@/lib/security/auth", () => ({
  requireApiVault: mocks.requireApiVault,
}));
vi.mock("@/lib/prisma", () => ({ prisma: mocks.prisma }));

import { POST } from "@/app/api/accounts/[accountId]/snapshots/manual/route";

function request(body: BodyInit, contentType = "application/json") {
  return new Request("http://localhost/api/accounts/account-1/snapshots/manual", {
    method: "POST",
    headers: { "Content-Type": contentType },
    body,
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.requireApiVault.mockResolvedValue(mocks.vault);
});

describe("manual snapshot route", () => {
  it("authenticates before inspecting or consuming the request", async () => {
    mocks.requireApiVault.mockRejectedValue(
      Object.assign(new Error("Unauthorized"), { status: 401 }),
    );

    const response = await POST(request("not json", "text/plain"), {
      params: Promise.resolve({ accountId: "account-1" }),
    });

    expect(response.status).toBe(401);
    await expect(response.json()).resolves.toEqual({ error: "Unauthorized" });
    expect(mocks.ingestManualSnapshot).not.toHaveBeenCalled();
  });

  it("passes the exact JSON text and route account to ingestion", async () => {
    const content = '{\n  "asOf": "2026-08-13T12:00:00.000Z",\n  "positions": []\n}\n';
    mocks.ingestManualSnapshot.mockResolvedValue({
      rawPayloadId: "raw-1",
      accountId: "account-1",
      asOf: new Date("2026-08-13T12:00:00.000Z"),
      snapshotSetId: "set-1",
      positionsComplete: true,
      cashComplete: false,
      positionSnapshotIds: ["position-1"],
      cashSnapshotIds: [],
    });

    const response = await POST(
      request(content, "application/json; charset=utf-8"),
      { params: Promise.resolve({ accountId: "account-1" }) },
    );

    expect(mocks.ingestManualSnapshot).toHaveBeenCalledWith({
      prisma: mocks.prisma,
      vault: mocks.vault,
      accountId: "account-1",
      content,
    });
    expect(response.status).toBe(201);
    expect(response.headers.get("cache-control")).toBe("no-store");
    await expect(response.json()).resolves.toMatchObject({
      rawPayloadId: "raw-1",
      snapshotSetId: "set-1",
      counts: { positions: 1, cashBalances: 0 },
    });
  });

  it("rejects non-JSON media types", async () => {
    const response = await POST(request("{}", "text/plain"), {
      params: Promise.resolve({ accountId: "account-1" }),
    });

    expect(response.status).toBe(415);
    await expect(response.json()).resolves.toEqual({
      error: "Content-Type must be application/json",
    });
    expect(mocks.ingestManualSnapshot).not.toHaveBeenCalled();
  });

  it("enforces the actual streamed byte limit", async () => {
    const response = await POST(request("x".repeat(1_000_001)), {
      params: Promise.resolve({ accountId: "account-1" }),
    });

    expect(response.status).toBe(413);
    await expect(response.json()).resolves.toEqual({
      error: "Request body is too large",
    });
    expect(mocks.ingestManualSnapshot).not.toHaveBeenCalled();
  });

  it("rejects invalid UTF-8 before ingestion", async () => {
    const response = await POST(request(new Uint8Array([0xff, 0xfe])), {
      params: Promise.resolve({ accountId: "account-1" }),
    });

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({
      error: "Request body must be valid UTF-8",
    });
    expect(mocks.ingestManualSnapshot).not.toHaveBeenCalled();
  });

  it("preserves controlled ingestion errors", async () => {
    mocks.ingestManualSnapshot.mockRejectedValue(
      Object.assign(new Error("Account not found"), { status: 404 }),
    );

    const response = await POST(request("{}"), {
      params: Promise.resolve({ accountId: "other-account" }),
    });

    expect(response.status).toBe(404);
    await expect(response.json()).resolves.toEqual({ error: "Account not found" });
  });
});
