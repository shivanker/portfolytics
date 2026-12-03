import { describe, expect, it } from "vitest";
import { D } from "@/lib/decimal";
import type { CashRow } from "@/lib/ledger/transfer-links";
import { exactAmount, linkStatus } from "@/lib/ledger/transfer-section";
import { formatExactAmount } from "@/lib/ui/format";
import { decodeSummary, encodeValuationSnapshot } from "@/lib/valuation/snapshot";
import type { StoredTransfers } from "@/lib/valuation/snapshot-store";
import { transferLegsDigest } from "@/lib/valuation/transfer-legs";

/** Synthetic rows only. */
const cashRow = (accountId: string, date: string, amount: string): CashRow => ({
  id: `${accountId}-${date}`,
  accountId,
  type: amount.startsWith("-") ? "WITHDRAWAL" : "DEPOSIT",
  date,
  tradeDate: new Date(`${date}T12:00:00.000Z`),
  currency: "GBP",
  amount: D(amount),
  settled: { currency: "GBP", amount: D(amount) },
  dedupKey: `k-${accountId}-${date}`
});
const link = (id: string, problem: "AMOUNTS_DIFFER" | null = null, amount = "400") => ({
  decision: { id } as never,
  problem,
  out: cashRow("acc-a", "2024-01-03", `-${amount}`),
  in: cashRow("acc-b", "2024-01-05", amount)
});
const summary = { recorded: 2, applied: 1, notApplied: [{ linkId: "unvalued", problem: "NOT_VALUED" as const }], suggestions: [], toReview: 0 };
const asApplied = (amount = "400") => {
  const { out, in: arrived } = link("x", null, amount);
  return { outAccountId: "acc-a", inAccountId: "acc-b", outDate: "2024-01-03", inDate: "2024-01-05", currency: "GBP", amount: D(amount), legs: transferLegsDigest(out, arrived) };
};
const stored = (applied: string[], withSummary = true): StoredTransfers => ({
  buildId: "build-1",
  applied: new Map(applied.map((id) => [id, asApplied()])),
  summary: withSummary ? (summary as never) : null
});

describe("linkStatus", () => {
  it("is applied only when the stored build applied the link and its rows still match", () => {
    expect(linkStatus(link("a"), stored(["a"]))).toEqual({ status: "APPLIED", problem: null });
    // The rows no longer match: whatever the build says, the link is not applied.
    expect(linkStatus(link("a", "AMOUNTS_DIFFER"), stored(["a"])).status).toBe("NOT_APPLIED");
  });

  it("is pending when the stored build was made without the link", () => {
    expect(linkStatus(link("b"), stored(["a"]))).toEqual({ status: "PENDING", problem: null });
  });

  it("is pending, not applied, when the stored build applied the link to other legs than those shown", () => {
    // Both rows were rolled back and re-imported at 450 under the same names; the build that
    // applied the link at 400 is still the stored one.
    expect(linkStatus(link("a", null, "450"), stored(["a"]))).toEqual({ status: "PENDING", problem: null });
    // A build that applied the deposit as dated on another day, or one too old to record the
    // money, is not the pair shown either.
    const shown = link("a");
    const otherDay = transferLegsDigest(shown.out, { ...shown.in, date: "2024-01-06" });
    expect(linkStatus(shown, { ...stored([]), applied: new Map([["a", { ...asApplied(), legs: otherDay }]]) }).status).toBe("PENDING");
    expect(linkStatus(link("a"), { ...stored([]), applied: new Map([["a", { ...asApplied(), currency: undefined, amount: undefined, legs: undefined }]]) }).status).toBe("PENDING");
  });

  it("is pending when the stored build predates the digest of both legs, even if the outgoing leg's figures match", () => {
    // A build of engine version 9 or earlier kept only the outgoing leg's money: after the
    // incoming row is corrected to settle exactly what left, its figures may still be those of
    // the former incoming row, so it never shows the link as applied.
    expect(linkStatus(link("a"), { ...stored([]), applied: new Map([["a", { ...asApplied(), legs: undefined }]]) })).toEqual({ status: "PENDING", problem: null });
    // The digest covers the incoming leg: a build that applied the link to a deposit that
    // settled differently is not the pair shown, though the outgoing leg is the same.
    const before = link("a");
    const otherIn = { ...before.in, settled: { currency: "GBP", amount: D("400.01") } };
    const builtOnOtherIn = { ...asApplied(), legs: transferLegsDigest(before.out, otherIn) };
    expect(linkStatus(before, { ...stored([]), applied: new Map([["a", builtOnOtherIn]]) }).status).toBe("PENDING");
  });

  it("is applied through the stored snapshot when the settled amount has more places than the snapshot keeps", () => {
    // One unit at a broker's rate of 3 settles a third of a pound in each account: more than
    // twelve places, which the snapshot's money rounds away.
    const third = D(1).div(3);
    const out = { ...cashRow("acc-a", "2024-01-03", "-1"), currency: "USD", settled: { currency: "GBP", amount: third.negated() } };
    const arrived = { ...cashRow("acc-b", "2024-01-05", "1"), currency: "USD", settled: { currency: "GBP", amount: third } };
    const transfer = {
      linkId: "a",
      outAccountId: "acc-a",
      outDate: "2024-01-03",
      outValue: third,
      inAccountId: "acc-b",
      inDate: "2024-01-05",
      inValue: third,
      currency: "GBP",
      amount: third,
      legs: transferLegsDigest(out, arrived)
    };
    const result = { fromDate: "2024-01-01", toDate: "2024-01-10", latestPriceDate: null, portfolioDays: [], positionDays: [], issues: [], stats: {} as never, transfers: [transfer] };
    const decoded = decodeSummary(encodeValuationSnapshot(result, summary as never).summary).transfers[0];
    expect(decoded.amount!.eq(third)).toBe(false);
    const fromSnapshot: StoredTransfers = { buildId: "build-1", applied: new Map([["a", decoded]]), summary: summary as never };
    expect(linkStatus({ decision: { id: "a" } as never, problem: null, out, in: arrived }, fromSnapshot)).toEqual({ status: "APPLIED", problem: null });
  });

  it("is applied when a leg dated after the valuation day was applied on that day", () => {
    // The engine applies a row dated after the valuation day on the valuation day; the digest
    // holds the row's own day, which is what the ledger shows.
    const future = link("a");
    const arrived = { ...future.in, date: "2024-01-12", tradeDate: new Date("2024-01-12T12:00:00.000Z") };
    const applied = { ...asApplied(), inDate: "2024-01-10", legs: transferLegsDigest(future.out, arrived) };
    expect(linkStatus({ ...future, in: arrived }, { ...stored([]), applied: new Map([["a", applied]]) })).toEqual({ status: "APPLIED", problem: null });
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
