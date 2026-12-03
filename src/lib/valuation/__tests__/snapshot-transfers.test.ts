import { deflateRawSync, inflateRawSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { D } from "@/lib/decimal";
import type { ValuationResult } from "@/lib/valuation/engine";
import { decodeSummary, encodeValuationSnapshot, SnapshotFormatError, transferSummaryOf } from "@/lib/valuation/snapshot";

function result() {
  return {
    fromDate: "2024-01-01",
    toDate: "2024-01-03",
    latestPriceDate: null,
    portfolioDays: [],
    positionDays: [],
    issues: [],
    stats: { transactions: 3 } as unknown as ValuationResult["stats"]
  };
}

describe("transfers in the snapshot", () => {
  const transfer = { linkId: "link-1", outAccountId: "acc-a", outDate: "2024-01-01", outValue: D("560.5"), inAccountId: "acc-b", inDate: "2024-01-03", inValue: D("500"), currency: "USD", amount: D("700"), legs: "f".repeat(64) };
  const summary = {
    recorded: 2,
    applied: 1,
    notApplied: [{ linkId: "link-2", problem: "AMOUNTS_DIFFER" }],
    toReview: 1,
    suggestions: [
      { outTransactionId: "t1", inTransactionId: "t2", outAccountId: "acc-a", inAccountId: "acc-b", outDate: "2024-01-02", inDate: "2024-01-03", currency: "USD", amount: "70", preferred: true }
    ]
  };

  it("round-trips the applied legs and the transfer summary", () => {
    const decoded = decodeSummary(encodeValuationSnapshot({ ...result(), transfers: [transfer] }, summary).summary);
    expect(decoded.transfers.map((t) => ({ ...t, outValue: t.outValue.toFixed(), inValue: t.inValue.toFixed(), amount: t.amount?.toFixed() }))).toEqual([
      { ...transfer, outValue: "560.5", inValue: "500", amount: "700" }
    ]);
    expect(decoded.transferSummary).toEqual(summary);
    // Foreign money's daily value in transit round-trips exactly; a transfer without it reads without it.
    const foreign = { ...transfer, transit: [D("560.5"), D("538.461538461538")] };
    const [read] = decodeSummary(encodeValuationSnapshot({ ...result(), transfers: [foreign] }, summary).summary).transfers;
    expect(read.transit!.map((v) => v.toFixed())).toEqual(["560.5", "538.461538461538"]);
    expect(decoded.transfers[0].transit).toBeUndefined();
    const empty = decodeSummary(encodeValuationSnapshot(result()).summary);
    expect(empty.transfers).toEqual([]);
    expect(empty.transferSummary).toBeNull();
  });

  it("reads a format 1 summary as one with no transfers, and refuses a format 2 summary without them", () => {
    const rewrite = (edit: (value: Record<string, unknown>) => void) => {
      const value = JSON.parse(inflateRawSync(encodeValuationSnapshot(result()).summary).toString("utf8")) as Record<string, unknown>;
      edit(value);
      return deflateRawSync(Buffer.from(JSON.stringify(value), "utf8"));
    };
    const old = decodeSummary(
      rewrite((value) => {
        value.format = 1;
        delete value.transfers;
        delete value.transferSummary;
      })
    );
    expect(old.transfers).toEqual([]);
    expect(old.transferSummary).toBeNull();
    expect(old.toDate).toBe("2024-01-03");
    expect(() => decodeSummary(rewrite((value) => void delete value.transfers))).toThrow(SnapshotFormatError);
  });

  it("reads a format 2 summary's transfers without their digest, and refuses a format 3 transfer without it", () => {
    const rewrite = (edit: (value: { format: number; transfers: Array<Record<string, unknown>> }) => void) => {
      const value = JSON.parse(inflateRawSync(encodeValuationSnapshot({ ...result(), transfers: [transfer] }, summary).summary).toString("utf8")) as { format: number; transfers: Array<Record<string, unknown>> };
      edit(value);
      return deflateRawSync(Buffer.from(JSON.stringify(value), "utf8"));
    };
    const older = decodeSummary(
      rewrite((value) => {
        value.format = 2;
        delete value.transfers[0].legs;
      })
    );
    expect(older.transfers[0].linkId).toBe("link-1");
    expect(older.transfers[0].legs).toBeUndefined();
    expect(() => decodeSummary(rewrite((value) => void delete value.transfers[0].legs))).toThrow(SnapshotFormatError);
  });

  it("summarises a review: the links not applied and why, and the suggestions to review", () => {
    const row = (id: string, accountId: string, date: string, amount: string) => ({
      id,
      accountId,
      type: (amount.startsWith("-") ? "WITHDRAWAL" : "DEPOSIT") as "WITHDRAWAL" | "DEPOSIT",
      date,
      tradeDate: new Date(`${date}T12:00:00.000Z`),
      currency: "USD",
      amount: D(amount),
      settled: { currency: "USD", amount: D(amount) },
      dedupKey: `k-${id}`
    });
    const decision = (id: string) => ({ id, kind: "LINK" as const, createdAt: new Date(0), out: { accountId: "", dedupKey: "", tradeDate: new Date(0), currency: "USD", amount: D(0) }, in: { accountId: "", dedupKey: "", tradeDate: new Date(0), currency: "USD", amount: D(0) } });
    const review = {
      links: [
        { decision: decision("link-1"), out: row("t1", "acc-a", "2024-01-01", "-70"), in: row("t2", "acc-b", "2024-01-02", "70"), problem: null },
        { decision: decision("link-2"), out: null, in: row("t4", "acc-b", "2024-01-02", "30"), problem: "OUT_ROW_MISSING" as const },
        { decision: decision("link-3"), out: row("t5", "acc-a", "2024-01-01", "-15"), in: row("t6", "acc-b", "2024-01-02", "15"), problem: null }
      ],
      suggestions: [
        { out: row("t7", "acc-a", "2024-01-02", "-40"), in: row("t8", "acc-b", "2024-01-03", "40"), daysApart: 1, preferred: true, alternatives: 1 },
        { out: row("t7", "acc-a", "2024-01-02", "-40"), in: row("t9", "acc-c", "2024-01-03", "40"), daysApart: 1, preferred: false, alternatives: 1 }
      ],
      // The review lists only the first suggestions; its counts are whole.
      suggestionTotal: 1200,
      toReview: 640,
      dismissed: 0
    };
    // link-3 matched in the ledger but the engine could not apply it.
    const out = transferSummaryOf(review, { transfers: [{ ...transfer, linkId: "link-1" }] });
    expect(out).toMatchObject({
      recorded: 3,
      applied: 1,
      notApplied: [
        { linkId: "link-2", problem: "OUT_ROW_MISSING" },
        { linkId: "link-3", problem: "NOT_VALUED" }
      ],
      toReview: 640
    });
    expect(out!.suggestions.map((s) => [s.inTransactionId, s.amount, s.preferred])).toEqual([
      ["t8", "40", true],
      ["t9", "40", false]
    ]);
    expect(transferSummaryOf(undefined, { transfers: [] })).toBeNull();
  });
});
