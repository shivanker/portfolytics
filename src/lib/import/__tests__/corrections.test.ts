import { describe, expect, it } from "vitest";
import { TransactionSource, TransactionType } from "@prisma/client";
import { parseCorrectionFile } from "@/lib/import/corrections";

const base = {
  title: "Splits the feed does not deliver",
  reason: "Broker share count is ten times the ledger's",
  account: { institutionSlug: "trading212", durableKey: "num:1", name: "Trading212 (1)", currency: "GBP" },
  rows: [
    {
      externalId: "correction:split:NVDA:2024-06-10",
      type: "SPLIT",
      tradeDate: "2024-06-10T08:00:00Z",
      currency: "USD",
      amount: "0",
      quantity: "117",
      description: "NVDA 10-for-1 split",
      evidence: "Public corporate action",
      instrument: { symbol: "NVDA", exchange: "XNAS", figi: "BBG000BBK0R0" }
    }
  ]
};

describe("correction files", () => {
  it("maps rows to manual-source canonical transactions with their evidence", () => {
    const { transactions } = parseCorrectionFile(JSON.stringify(base));

    expect(transactions).toHaveLength(1);
    expect(transactions[0].source).toBe(TransactionSource.MANUAL);
    expect(transactions[0].type).toBe(TransactionType.SPLIT);
    expect(transactions[0].tradeDate.toISOString()).toBe("2024-06-10T08:00:00.000Z");
    expect(transactions[0].quantity).toBe("117");
    expect(transactions[0].fees).toBe("0");
    expect(transactions[0].account.durableKey).toBe("num:1");
    expect(transactions[0].instrument?.figi).toBe("BBG000BBK0R0");
    expect(transactions[0].metadata).toEqual({
      correction: { title: base.title, evidence: "Public corporate action" }
    });
  });

  it("rejects numbers, exponent forms, and unknown fields instead of guessing", () => {
    const withRow = (row: Record<string, unknown>) =>
      JSON.stringify({ ...base, rows: [{ ...base.rows[0], ...row }] });

    expect(() => parseCorrectionFile(withRow({ amount: 0 }))).toThrow();
    expect(() => parseCorrectionFile(withRow({ quantity: "1e3" }))).toThrow();
    expect(() => parseCorrectionFile(withRow({ tradeDate: "2024-06-10" }))).toThrow();
    expect(() => parseCorrectionFile(withRow({ evidence: "" }))).toThrow();
    expect(() => parseCorrectionFile(withRow({ note: "typo field" }))).toThrow();
  });

  it("rejects a file that repeats a correction id", () => {
    const doubled = JSON.stringify({ ...base, rows: [base.rows[0], base.rows[0]] });
    expect(() => parseCorrectionFile(doubled)).toThrow(/Duplicate correction externalId/);
  });
});
