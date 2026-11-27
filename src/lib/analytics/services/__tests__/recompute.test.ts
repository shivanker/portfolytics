import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  add: vi.fn(),
  close: vi.fn(),
  waitUntilReady: vi.fn(),
  names: [] as string[],
  options: [] as unknown[]
}));

vi.mock("bullmq", () => ({
  Queue: class {
    constructor(name: string, options: unknown) {
      mocks.names.push(name);
      mocks.options.push(options);
    }
    on() {}
    add = mocks.add;
    close = mocks.close;
    waitUntilReady = mocks.waitUntilReady;
  }
}));

import { queueValuationRecompute, ValuationQueueUnavailableError } from "@/lib/analytics/services/recompute";

beforeEach(() => {
  vi.resetAllMocks();
  mocks.names.length = 0;
  mocks.options.length = 0;
  mocks.close.mockResolvedValue(undefined);
  mocks.waitUntilReady.mockResolvedValue(undefined);
});

describe("queueValuationRecompute", () => {
  it("adds a forced manual valuation job with the per-minute trigger id on its own bounded connection", async () => {
    const now = new Date("2026-11-21T10:15:42.000Z");
    const jobId = await queueValuationRecompute("user-1", now);
    expect(jobId).toBe(`valuation-user-1-manual-${Math.floor(now.getTime() / 60_000)}`);
    expect(mocks.names).toEqual(["valuation"]);
    expect(mocks.options[0]).toMatchObject({ connection: { enableOfflineQueue: false, maxRetriesPerRequest: 1, connectTimeout: 2000 } });
    expect(mocks.add).toHaveBeenCalledWith("manual-valuation", { userId: "user-1", reason: "manual", force: true }, expect.objectContaining({ jobId }));
    expect(mocks.close).toHaveBeenCalled();
  });

  it("maps any Redis failure to a 503 without details and still closes", async () => {
    mocks.waitUntilReady.mockRejectedValue(new Error("connect ECONNREFUSED redis://user:secret@host"));
    const error = await queueValuationRecompute("user-1").catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ValuationQueueUnavailableError);
    expect((error as Error).message).not.toContain("secret");
    expect((error as { status: number }).status).toBe(503);
    expect(mocks.close).toHaveBeenCalled();
  });
});
