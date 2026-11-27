import { describe, expect, it } from "vitest";
import {
  marketDataNewInstrumentsJobId,
  marketDataWindowJobId,
  scheduledJobId,
  schedulingIntervalMs,
  valuationTriggerJobId,
} from "@/worker/scheduling";

describe("scheduled job IDs", () => {
  it("uses BullMQ-safe IDs and deduplicates within one interval", () => {
    const scheduledAt = Date.parse("2026-08-13T18:00:00.000Z");
    const first = scheduledJobId("reconciliation", "user-1", scheduledAt);
    const sameBucket = scheduledJobId(
      "reconciliation",
      "user-1",
      scheduledAt + schedulingIntervalMs - 1,
    );

    expect(first).toBe(sameBucket);
    expect(first).not.toContain(":");
  });

  it("allows a new job in the next interval", () => {
    const scheduledAt = Date.parse("2026-08-13T18:00:00.000Z");

    expect(
      scheduledJobId("sync", "connection-1", scheduledAt + schedulingIntervalMs),
    ).not.toBe(scheduledJobId("sync", "connection-1", scheduledAt));
  });
});

describe("valuation job IDs", () => {
  it("buckets scheduled valuation ticks per 15 minutes", () => {
    const at = Date.parse("2026-11-20T10:00:00.000Z");
    const first = scheduledJobId("valuation", "user-1", at);
    expect(first).toBe(`valuation-user-1-${Math.floor(at / schedulingIntervalMs)}`);
    expect(scheduledJobId("valuation", "user-1", at + schedulingIntervalMs - 1)).toBe(first);
    expect(scheduledJobId("valuation", "user-1", at + schedulingIntervalMs)).not.toBe(first);
    expect(scheduledJobId("valuation", "user-2", at)).not.toBe(first);
    expect(first).not.toContain(":");
  });

  it("deduplicates triggered builds per minute and per trigger", () => {
    const now = new Date("2026-11-20T10:00:05.000Z");
    const manual = valuationTriggerJobId("user-1", "manual", now);
    expect(manual).toBe(`valuation-user-1-manual-${Math.floor(now.getTime() / 60_000)}`);
    expect(valuationTriggerJobId("user-1", "manual", new Date("2026-11-20T10:00:59.999Z"))).toBe(manual);
    expect(valuationTriggerJobId("user-1", "manual", new Date("2026-11-20T10:01:00.000Z"))).not.toBe(manual);
    expect(valuationTriggerJobId("user-1", "post-sync", now)).toMatch(/^valuation-user-1-post-sync-\d+$/);
    expect(valuationTriggerJobId("user-1", "post-market-data", now)).not.toBe(manual);
  });
});

describe("market-data window job IDs", () => {
  it("is null before each window opens and stable for the rest of the UTC day", () => {
    expect(marketDataWindowJobId("am", new Date("2026-11-20T05:59:59.999Z"))).toBeNull();
    expect(marketDataWindowJobId("am", new Date("2026-11-20T06:00:00.000Z"))).toBe("marketdata-am-20261120");
    expect(marketDataWindowJobId("am", new Date("2026-11-20T23:59:59.000Z"))).toBe("marketdata-am-20261120");

    expect(marketDataWindowJobId("pm", new Date("2026-11-20T22:14:59.000Z"))).toBeNull();
    expect(marketDataWindowJobId("pm", new Date("2026-11-20T22:15:00.000Z"))).toBe("marketdata-pm-20261120");

    expect(marketDataWindowJobId("prune", new Date("2026-11-20T03:59:00.000Z"))).toBeNull();
    expect(marketDataWindowJobId("prune", new Date("2026-11-20T04:00:00.000Z"))).toBe("marketdata-prune-20261120");
  });

  it("differs between am and pm and between days", () => {
    const late = new Date("2026-11-20T23:00:00.000Z");
    expect(marketDataWindowJobId("am", late)).not.toBe(marketDataWindowJobId("pm", late));
    expect(marketDataWindowJobId("am", new Date("2026-11-21T06:30:00.000Z"))).toBe("marketdata-am-20261121");
    // A new UTC day starts closed again for the pm window.
    expect(marketDataWindowJobId("pm", new Date("2026-11-21T00:10:00.000Z"))).toBeNull();
  });

  it("buckets new-instrument refreshes per hour", () => {
    const id = marketDataNewInstrumentsJobId(new Date("2026-11-20T10:05:00.000Z"));
    expect(marketDataNewInstrumentsJobId(new Date("2026-11-20T10:59:59.000Z"))).toBe(id);
    expect(marketDataNewInstrumentsJobId(new Date("2026-11-20T11:00:00.000Z"))).not.toBe(id);
    expect(id).toMatch(/^marketdata-new-\d+$/);
  });
});
