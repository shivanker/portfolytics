import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  vault: { userId: "user-1" },
  requireApiVault: vi.fn(),
  commitImportBatch: vi.fn(),
  rollbackImportBatch: vi.fn(),
  rebuildAfterLedgerChange: vi.fn(),
  previewStatementUpload: vi.fn(),
  discardStagedImportBatch: vi.fn()
}));

vi.mock("@/lib/security/auth", () => ({ requireApiVault: mocks.requireApiVault }));
vi.mock("@/lib/prisma", () => ({ prisma: { marker: "prisma" } }));
vi.mock("@/lib/ledger/ingestion", () => ({ commitImportBatch: mocks.commitImportBatch, rollbackImportBatch: mocks.rollbackImportBatch, discardStagedImportBatch: mocks.discardStagedImportBatch }));
vi.mock("@/lib/valuation/jobs", () => ({ rebuildAfterLedgerChange: mocks.rebuildAfterLedgerChange }));
vi.mock("@/lib/import/statements", () => ({ previewStatementUpload: mocks.previewStatementUpload }));

import { POST as commit } from "@/app/api/imports/[id]/commit/route";
import { POST as rollback } from "@/app/api/imports/[id]/rollback/route";
import { POST as preview } from "@/app/api/imports/preview/route";
import { POST as discard } from "@/app/api/imports/[id]/discard/route";
import { MAX_UPLOAD_BODY_BYTES } from "@/lib/import/limits";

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
    expect(mocks.commitImportBatch).toHaveBeenCalledWith({ marker: "prisma" }, mocks.vault, "batch-1", { acceptSelfCheckFailure: false });
    expect(mocks.rebuildAfterLedgerChange).toHaveBeenCalledWith({ marker: "prisma" }, mocks.vault, { backfill: true });
    expect(await response.json()).toEqual({ id: "batch-1", status: "COMMITTED", insertedCount: 3, afterCommit: outcome });
  });

  it("passes the user's confirmation of a failed self-check, and only an explicit true", async () => {
    mocks.commitImportBatch.mockResolvedValue({ id: "batch-1", status: "COMMITTED" });
    const withBody = (body: string) => new Request("http://localhost/api/imports/batch-1", { method: "POST", body, headers: { "content-type": "application/json" } });
    expect((await commit(withBody(JSON.stringify({ acceptSelfCheckFailure: true })), params)).status).toBe(200);
    expect(mocks.commitImportBatch).toHaveBeenLastCalledWith({ marker: "prisma" }, mocks.vault, "batch-1", { acceptSelfCheckFailure: true });
    expect((await commit(withBody(JSON.stringify({ acceptSelfCheckFailure: "yes" })), params)).status).toBe(200);
    expect(mocks.commitImportBatch).toHaveBeenLastCalledWith({ marker: "prisma" }, mocks.vault, "batch-1", { acceptSelfCheckFailure: false });
    expect((await commit(withBody("{not json"), params)).status).toBe(400);
    expect(mocks.commitImportBatch).toHaveBeenCalledTimes(2);
  });

  it("answers a failed self-check with 409 and its code, and does not rebuild", async () => {
    mocks.commitImportBatch.mockRejectedValue(Object.assign(new Error("The statement's rows do not reproduce its own totals."), { status: 409, code: "SELF_CHECK_FAILED" }));
    const response = await commit(request(), params);
    expect(response.status).toBe(409);
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect(await response.json()).toEqual({ error: "The statement's rows do not reproduce its own totals.", code: "SELF_CHECK_FAILED" });
    expect(mocks.rebuildAfterLedgerChange).not.toHaveBeenCalled();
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

// Review finding 5: the preview route enforces its own body limit, before parsing the form or
// storing anything, whatever the body claims about its length.
describe("POST /api/imports/preview size limit", () => {
  const upload = (body: BodyInit, headers: Record<string, string> = {}) =>
    new Request("http://localhost/api/imports/preview", { method: "POST", body, headers, duplex: "half" } as RequestInit);

  it("refuses a declared length over the limit without reading the body", async () => {
    let pulled = 0;
    const stream = new ReadableStream<Uint8Array>({ pull(controller) { pulled += 1; controller.enqueue(new Uint8Array(1024)); } });
    const response = await preview(upload(stream, { "content-length": String(MAX_UPLOAD_BODY_BYTES + 1), "content-type": "multipart/form-data; boundary=x" }));
    expect(response.status).toBe(413);
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect(pulled).toBeLessThanOrEqual(1);
    expect(mocks.previewStatementUpload).not.toHaveBeenCalled();
  });

  it("cuts off a body with no length (or a false one) as soon as it passes the limit", async () => {
    let sent = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        sent += 256 * 1024;
        controller.enqueue(new Uint8Array(256 * 1024));
      }
    });
    const response = await preview(upload(stream, { "content-length": "100", "content-type": "multipart/form-data; boundary=x" }));
    expect(response.status).toBe(413);
    expect(sent).toBeLessThan(MAX_UPLOAD_BODY_BYTES + 2 * 256 * 1024);
    expect(mocks.previewStatementUpload).not.toHaveBeenCalled();
  });

  it("authenticates first", async () => {
    mocks.requireApiVault.mockRejectedValue(Object.assign(new Error("Unauthorized"), { status: 401 }));
    expect((await preview(upload("x"))).status).toBe(401);
    expect(mocks.previewStatementUpload).not.toHaveBeenCalled();
  });
});

describe("POST /api/imports/[id]/discard", () => {
  it("discards the session user's staged batch and rebuilds nothing", async () => {
    mocks.discardStagedImportBatch.mockResolvedValue({ id: "batch-1", status: "DISCARDED", rawPayloadDeleted: true });
    const response = await discard(request(), params);
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect(mocks.discardStagedImportBatch).toHaveBeenCalledWith({ marker: "prisma" }, mocks.vault, "batch-1");
    expect(mocks.rebuildAfterLedgerChange).not.toHaveBeenCalled();
  });

  it("passes the 409 for a committed batch and the 404 for another user's", async () => {
    mocks.discardStagedImportBatch.mockRejectedValueOnce(Object.assign(new Error("A committed import is removed by rolling it back."), { status: 409 }));
    const refused = await discard(request(), params);
    expect(refused.status).toBe(409);
    expect(await refused.json()).toEqual({ error: "A committed import is removed by rolling it back." });
    mocks.discardStagedImportBatch.mockRejectedValueOnce(Object.assign(new Error("Import batch not found"), { status: 404 }));
    expect((await discard(request(), params)).status).toBe(404);
  });

  it("answers 401 without a session and touches nothing", async () => {
    mocks.requireApiVault.mockRejectedValue(Object.assign(new Error("Unauthorized"), { status: 401 }));
    expect((await discard(request(), params)).status).toBe(401);
    expect(mocks.discardStagedImportBatch).not.toHaveBeenCalled();
  });
});
