import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  vault: { userId: "user-1" },
  requireApiVault: vi.fn(),
  commitImportBatch: vi.fn(),
  rollbackImportBatch: vi.fn(),
  rebuildAfterLedgerChange: vi.fn()
}));

vi.mock("@/lib/security/auth", () => ({ requireApiVault: mocks.requireApiVault }));
vi.mock("@/lib/prisma", () => ({ prisma: { marker: "prisma" } }));
vi.mock("@/lib/ledger/ingestion", () => ({ commitImportBatch: mocks.commitImportBatch, rollbackImportBatch: mocks.rollbackImportBatch }));
vi.mock("@/lib/valuation/jobs", () => ({ rebuildAfterLedgerChange: mocks.rebuildAfterLedgerChange }));

import { POST as commit } from "@/app/api/imports/[id]/commit/route";
import { POST as rollback } from "@/app/api/imports/[id]/rollback/route";

const params = { params: Promise.resolve({ id: "batch-1" }) };
const request = () => new Request("http://localhost/api/imports/batch-1", { method: "POST" });
const outcome = { marketData: { status: "NOTHING_TO_DO" }, valuation: { status: "BUILT", runId: "run-1" } };

beforeEach(() => {
  vi.resetAllMocks();
  mocks.requireApiVault.mockResolvedValue(mocks.vault);
  mocks.rebuildAfterLedgerChange.mockResolvedValue(outcome);
});

describe("POST /api/imports/[id]/commit", () => {
  it("commits, then backfills and rebuilds in the same request", async () => {
    mocks.commitImportBatch.mockResolvedValue({ id: "batch-1", status: "COMMITTED", insertedCount: 3 });
    const response = await commit(request(), params);
    expect(response.status).toBe(200);
    expect(mocks.commitImportBatch).toHaveBeenCalledWith({ marker: "prisma" }, mocks.vault, "batch-1");
    expect(mocks.rebuildAfterLedgerChange).toHaveBeenCalledWith({ marker: "prisma" }, mocks.vault, { backfill: true });
    expect(await response.json()).toEqual({ id: "batch-1", status: "COMMITTED", insertedCount: 3, afterCommit: outcome });
  });

  it("does not rebuild when the commit is refused", async () => {
    mocks.commitImportBatch.mockRejectedValue(Object.assign(new Error("Only staged batches can be committed"), { status: 409 }));
    const response = await commit(request(), params);
    expect(response.status).toBe(409);
    expect(mocks.rebuildAfterLedgerChange).not.toHaveBeenCalled();
  });

  it("answers 401 without a session and touches nothing", async () => {
    mocks.requireApiVault.mockRejectedValue(Object.assign(new Error("Unauthorized"), { status: 401 }));
    expect((await commit(request(), params)).status).toBe(401);
    expect(mocks.commitImportBatch).not.toHaveBeenCalled();
    expect(mocks.rebuildAfterLedgerChange).not.toHaveBeenCalled();
  });
});

describe("POST /api/imports/[id]/rollback", () => {
  it("rolls back, then rebuilds without a market-data backfill", async () => {
    mocks.rollbackImportBatch.mockResolvedValue({ id: "batch-1", status: "ROLLED_BACK" });
    const response = await rollback(request(), params);
    expect(response.status).toBe(200);
    expect(mocks.rebuildAfterLedgerChange).toHaveBeenCalledWith({ marker: "prisma" }, mocks.vault, { backfill: false });
    expect(await response.json()).toEqual({ id: "batch-1", status: "ROLLED_BACK", afterRollback: outcome });
  });
});
