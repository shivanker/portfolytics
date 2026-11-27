import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  requireApiUser: vi.fn(), getStatus: vi.fn(), getJob: vi.fn(), queueSync: vi.fn(),
  prisma: { brokerConnection: { findFirst: vi.fn() } }
}));
vi.mock("@/lib/security/auth", () => ({ requireApiUser: mocks.requireApiUser }));
vi.mock("@/lib/prisma", () => ({ prisma: mocks.prisma }));
vi.mock("@/lib/snaptrade/sync-status", () => ({ getSnapTradeSyncStatus: mocks.getStatus }));
vi.mock("@/lib/snaptrade/request-queue", () => ({ getManualSyncJobStatus: mocks.getJob, queueManualSnapTradeSync: mocks.queueSync }));

import { GET } from "@/app/api/snaptrade/status/route";
import { POST } from "@/app/api/snaptrade/sync/route";

beforeEach(() => {
  vi.resetAllMocks();
  mocks.requireApiUser.mockResolvedValue({ id: "user-1" });
  mocks.getStatus.mockImplementation(async () => ({ connection: { id: "connection-1", status: "ACTIVE" }, latestRun: null, job: null, queueUnavailable: false }));
  mocks.prisma.brokerConnection.findFirst.mockResolvedValue({ id: "connection-1", status: "ACTIVE" });
  mocks.queueSync.mockResolvedValue("sync-connection-1-manual-100");
});

describe("SnapTrade status and queue routes", () => {
  it("authenticates before reading stored status or accessing the queue", async () => {
    mocks.requireApiUser.mockRejectedValue(Object.assign(new Error("Unauthorized"), { status: 401 }));
    expect((await GET(new Request("http://localhost/api/snaptrade/status?jobId=foreign"))).status).toBe(401);
    expect((await POST()).status).toBe(401);
    expect(mocks.getStatus).not.toHaveBeenCalled();
    expect(mocks.getJob).not.toHaveBeenCalled();
    expect(mocks.queueSync).not.toHaveBeenCalled();
  });

  it("returns uncached status and checks the job against the user's selected connection", async () => {
    mocks.getJob.mockResolvedValue({ state: "queued", runId: null });
    const response = await GET(new Request("http://localhost/api/snaptrade/status?jobId=job-1"));
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(mocks.getJob).toHaveBeenCalledWith("user-1", "connection-1", "job-1");
    expect(await response.json()).toMatchObject({ job: { state: "queued" } });
  });

  it("keeps stored results available without leaking a Redis failure", async () => {
    mocks.getJob.mockRejectedValue(new Error("redis://private-user:secret@internal-host"));
    const response = await GET(new Request("http://localhost/api/snaptrade/status?jobId=job-1"));
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ queueUnavailable: true, job: null });
    mocks.queueSync.mockRejectedValue(new Error("secret"));
    const queued = await POST();
    expect(queued.status).toBe(500);
    expect(await queued.text()).not.toContain("secret");
  });

  it("rejects foreign jobs and does not turn an ownership refusal into a queue outage", async () => {
    mocks.getJob.mockRejectedValue(Object.assign(new Error("Sync job not found"), { status: 404 }));
    const response = await GET(new Request("http://localhost/api/snaptrade/status?jobId=foreign"));
    expect(response.status).toBe(404);
  });

  it("returns the queued job identifier and refuses disabled connections", async () => {
    const response = await POST();
    expect(response.status).toBe(202);
    expect(await response.json()).toMatchObject({ jobId: "sync-connection-1-manual-100" });
    mocks.prisma.brokerConnection.findFirst.mockResolvedValue({ id: "connection-1", status: "DISABLED" });
    expect((await POST()).status).toBe(409);
    expect(mocks.queueSync).toHaveBeenCalledTimes(1);
  });
});
