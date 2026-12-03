import { describe, expect, it } from "vitest";
import { D } from "@/lib/decimal";
import { exactAmount, linkStatus } from "@/lib/ledger/transfer-section";
import { formatExactAmount } from "@/lib/ui/format";
import type { StoredTransfers } from "@/lib/valuation/snapshot-store";

const link = (id: string, problem: "AMOUNTS_DIFFER" | null = null) => ({ decision: { id } as never, problem });
const summary = { recorded: 2, applied: 1, notApplied: [{ linkId: "unvalued", problem: "NOT_VALUED" as const }], suggestions: [], toReview: 0 };
const stored = (applied: string[], withSummary = true): StoredTransfers => ({ buildId: "build-1", applied: new Set(applied), summary: withSummary ? (summary as never) : null });

describe("linkStatus", () => {
  it("is applied only when the stored build applied the link and its rows still match", () => {
    expect(linkStatus(link("a"), stored(["a"]))).toEqual({ status: "APPLIED", problem: null });
    // The rows no longer match: whatever the build says, the link is not applied.
    expect(linkStatus(link("a", "AMOUNTS_DIFFER"), stored(["a"])).status).toBe("NOT_APPLIED");
  });

  it("is pending when the stored build was made without the link", () => {
    expect(linkStatus(link("b"), stored(["a"]))).toEqual({ status: "PENDING", problem: null });
  });

  it("is not applied when the build could not value the link", () => {
    expect(linkStatus(link("unvalued"), stored([])).status).toBe("NOT_APPLIED");
  });

  it("is unavailable without a stored build, an unreadable one, or one made without a transfer review", () => {
    expect(linkStatus(link("a"), null).status).toBe("UNAVAILABLE");
    expect(linkStatus(link("a"), "unreadable").status).toBe("UNAVAILABLE");
    expect(linkStatus(link("a"), stored(["a"], false)).status).toBe("UNAVAILABLE");
  });
});

describe("exact amounts", () => {
  it("keeps every place the ledger holds, at least two, and drops the sign", () => {
    expect(exactAmount(D("400"))).toBe("400.00");
    expect(exactAmount(D("-400.5"))).toBe("400.50");
    expect(exactAmount(D("100.004"))).toBe("100.004");
    expect(exactAmount(D("0.000000000001"))).toBe("0.000000000001");
  });

  it("formats an amount in its own currency without rounding", () => {
    expect(formatExactAmount("1234567.891234567891", "USD")).toBe("US$1,234,567.891234567891");
    expect(formatExactAmount("100.00", "EUR")).toBe("€100.00");
    expect(formatExactAmount("100.004", "GBP")).not.toBe(formatExactAmount("100.00", "GBP"));
    expect(formatExactAmount(undefined, "GBP")).toBe("—");
  });
});
