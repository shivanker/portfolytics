import { gzipSync } from "node:zlib";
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
import { setLogSink } from "@/lib/log";

const params = { params: Promise.resolve({ id: "batch-1" }) };
const request = () => new Request("http://localhost/api/imports/batch-1", { method: "POST" });
const outcome = { marketData: { status: "NOTHING_TO_DO", instrumentsPending: 0 }, valuation: { status: "BUILT", runId: "run-1" } };

/** A synthetic batch as the ingestion functions return it (rows included for a commit). */
function batchOf(overrides: Record<string, unknown> = {}) {
  return {
    id: "batch-1",
    userId: "user-1",
    rawPayloadId: "raw-1",
    status: "COMMITTED",
    source: "CSV",
    filename: "synthetic.csv",
    statement: null,
    rowCount: 3,
    insertedCount: 3,
    skippedCount: 0,
    duplicateCount: 0,
    conflictCount: 0,
    errorCount: 0,
    heldOutCount: 0,
    committedAt: new Date("2025-01-02T03:04:05.000Z"),
    rolledBackAt: null,
    createdAt: new Date("2025-01-02T03:00:00.000Z"),
    updatedAt: new Date("2025-01-02T03:04:05.000Z"),
    ...overrides
  };
}

/** What the routes answer for `batchOf(overrides)`: the bounded outcome. */
function answerFor(overrides: Record<string, unknown> = {}, evidence = { stored: 0, duplicate: 0, conflict: 0 }) {
  const batch = batchOf(overrides);
  return {
    id: batch.id,
    status: batch.status,
    rowCount: batch.rowCount,
    insertedCount: batch.insertedCount,
    duplicateCount: batch.duplicateCount,
    conflictCount: batch.conflictCount,
    errorCount: batch.errorCount,
    skippedCount: batch.skippedCount,
    heldOutCount: batch.heldOutCount,
    committedAt: batch.committedAt === null ? null : (batch.committedAt as Date).toISOString(),
    rolledBackAt: batch.rolledBackAt === null ? null : (batch.rolledBackAt as Date).toISOString(),
    evidence
  };
}

beforeEach(() => {
  vi.resetAllMocks();
  mocks.requireApiVault.mockResolvedValue(mocks.vault);
  mocks.rebuildAfterLedgerChange.mockResolvedValue(outcome);
});

describe("POST /api/imports/[id]/commit", () => {
  it("commits, then counts pending instruments without a backfill and rebuilds (WP32 phase 1)", async () => {
    mocks.commitImportBatch.mockResolvedValue({ ...batchOf(), rows: [] });
    const response = await commit(request(), params);
    expect(response.status).toBe(200);
    expect(mocks.commitImportBatch).toHaveBeenCalledWith({ marker: "prisma" }, mocks.vault, "batch-1", { acceptSelfCheckFailure: false });
    // No market-data request in the commit: the pending count only.
    expect(mocks.rebuildAfterLedgerChange).toHaveBeenCalledWith({ marker: "prisma" }, mocks.vault, { backfill: false, countPending: true });
    expect(await response.json()).toEqual({ ...answerFor(), afterCommit: outcome });
  });

  it.each([
    ["instruments pending", { status: "ON_NEXT_VISIT", instrumentsPending: 12 }],
    ["none pending", { status: "NOTHING_TO_DO", instrumentsPending: 0 }],
    ["market data off", { status: "DISABLED", instrumentsPending: 0 }],
    ["a count that failed", { status: "FAILED" }]
  ])("answers the pending count and its status with %s", async (_name, marketData) => {
    mocks.commitImportBatch.mockResolvedValue({ ...batchOf(), rows: [] });
    mocks.rebuildAfterLedgerChange.mockResolvedValue({ marketData, valuation: { status: "BUILT", runId: "run-1" } });
    const response = await commit(request(), params);
    expect(response.status).toBe(200);
    expect((await response.json()).afterCommit).toEqual({ marketData, valuation: { status: "BUILT", runId: "run-1" } });
  });

  // The platform refuses a buffered response above 4.5 MB; a 20,000-row commit that had stood
  // must not look failed. Rows and the statement summary stay out of the answer.
  it("answers the batch's bounded outcome, never its rows or statement summary", async () => {
    const heldOut = Array.from({ length: 3 }, (_, i) => ({ location: `row ${i}`, reason: "synthetic", text: `synthetic-held-out-${i}` }));
    const evidence = (disposition: string) => ({ accountKey: "k", account: { institutionSlug: "manual", name: "n", durableKey: "d" }, asOf: "2025-01-01T00:00:00.000Z", positions: null, cash: null, preview: { disposition: "NEW" }, result: { disposition } });
    const statement = {
      format: "generic-csv",
      options: { account: null, accountType: null },
      period: null,
      accounts: [],
      heldOut,
      notes: [],
      warnings: [],
      selfCheck: null,
      evidence: [evidence("STORED"), evidence("STORED"), evidence("DUPLICATE"), evidence("CONFLICT")]
    };
    const rows = Array.from({ length: 5 }, (_, i) => ({ id: `row-${i}`, canonical: { description: `synthetic-row-${i}` } }));
    mocks.commitImportBatch.mockResolvedValue({ ...batchOf({ statement }), rows });
    const response = await commit(request(), params);
    const text = await response.text();
    expect(text).not.toContain("synthetic-row-");
    expect(text).not.toContain("synthetic-held-out-");
    expect(JSON.parse(text).evidence).toEqual({ stored: 2, duplicate: 1, conflict: 1 });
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
    const rolledBack = { status: "ROLLED_BACK", rolledBackAt: new Date("2025-01-03T00:00:00.000Z") };
    mocks.rollbackImportBatch.mockResolvedValue(batchOf(rolledBack));
    const response = await rollback(request(), params);
    expect(response.status).toBe(200);
    expect(mocks.rebuildAfterLedgerChange).toHaveBeenCalledWith({ marker: "prisma" }, mocks.vault, { backfill: false });
    expect(await response.json()).toEqual({ ...answerFor(rolledBack), afterRollback: outcome });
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

// Review 2, finding 11: the import routes logged nothing about their own failures.
describe("a 5xx from an import route leaves one redacted log line with the user id", () => {
  const USER = "0190a5b2-7c3d-7e4f-8a9b-0c1d2e3f4a5b";
  const secret = "synthetic-cell-value-4f2a";

  it.each([
    ["preview", "imports.preview_failed", () => mocks.previewStatementUpload, () => preview(new Request("http://localhost/api/imports/preview", { method: "POST", body: (() => { const form = new FormData(); form.set("file", new Blob([gzipSync(Buffer.from("Date,Action,Amount\n"))]), "upload.gz"); return form; })() }))],
    ["commit", "imports.commit_failed", () => mocks.commitImportBatch, () => commit(request(), params)],
    ["rollback", "imports.rollback_failed", () => mocks.rollbackImportBatch, () => rollback(request(), params)],
    ["discard", "imports.discard_failed", () => mocks.discardStagedImportBatch, () => discard(request(), params)]
  ] as const)("%s", async (_name, event, target, call) => {
    const lines: string[] = [];
    const restore = setLogSink((line) => lines.push(line));
    try {
      mocks.requireApiVault.mockResolvedValue({ userId: USER });
      target().mockRejectedValueOnce(new Error(`database said ${secret}`));
      const failed = await call();
      expect(failed.status).toBe(500);
      expect(await failed.text()).not.toContain(secret);
      expect(lines).toHaveLength(1);
      expect(lines[0]).toContain(event);
      expect(lines[0]).toContain(USER);
      expect(lines[0]).not.toContain(secret);

      // A 4xx is the user's to fix: its message is in the response, and nothing is logged.
      lines.length = 0;
      target().mockRejectedValueOnce(Object.assign(new Error("Import batch not found"), { status: 404 }));
      expect((await call()).status).toBe(404);
      expect(lines).toEqual([]);
    } finally {
      restore();
    }
  });
});
