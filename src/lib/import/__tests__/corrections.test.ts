import { describe, expect, it } from "vitest";
import { TransactionSource, TransactionType } from "@prisma/client";
import { mayAddInstrument, parseCorrectionFile } from "@/lib/import/corrections";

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

  it("refuses a figure the ledger would round on storing it, before anything is stored", () => {
    const withRow = (row: Record<string, unknown>) => JSON.stringify({ ...base, rows: [{ ...base.rows[0], ...row }] });
    // Twelve decimal places are stored exactly; a thirteenth would be rounded away.
    expect(parseCorrectionFile(withRow({ amount: "0.000000000001" })).transactions[0].amount).toBe("0.000000000001");
    expect(() => parseCorrectionFile(withRow({ amount: "0.0000000000001" }))).toThrow(
      "Correction figures the ledger cannot store exactly: correction:split:NVDA:2024-06-10: its amount has more than 12 decimal places, which the ledger cannot store exactly"
    );
    expect(() => parseCorrectionFile(withRow({ quantity: "1000000000000000000000000" }))).toThrow(/its quantity has more than 24 integer digits/);
  });

  it("rejects a file that repeats a correction id", () => {
    const doubled = JSON.stringify({ ...base, rows: [base.rows[0], base.rows[0]] });
    expect(() => parseCorrectionFile(doubled)).toThrow(/Duplicate correction externalId/);
  });

  it("checks the whole instrument identity before any row is classified (review finding 4)", () => {
    const withInstrument = (instrument: Record<string, unknown>) => JSON.stringify({ ...base, rows: [{ ...base.rows[0], instrument }] });
    const good = { symbol: "XMPL", exchange: "XNAS", isin: "US00000XYZ08", figi: "BBG000TST004", name: "Example Corp", currency: "USD" };

    expect(() => parseCorrectionFile(withInstrument({ ...good, aliases: [{ source: "ibkr", aliasType: "conid", aliasValue: "265598" }] }))).not.toThrow();
    const refusals: Array<[Record<string, unknown>, RegExp]> = [
      [{ figi: "BBG00TEST001" }, /is not a valid FIGI/],
      [{ isin: "US00000XYZ07" }, /is not a valid ISIN/],
      [{ exchange: "Nasdaq Global Select" }, /is not an exchange code/],
      [{ currency: "dollars" }, /is not a currency code/],
      [{ name: "x".repeat(121) }, /longer than 120 characters/],
      [{ aliases: [{ source: "my-broker", aliasType: "symbol", aliasValue: "XMPL" }] }, /does not name the canonical identifiers or a catalogue broker/],
      [{ aliases: [{ source: "trading212", aliasType: "note", aliasValue: "XMPL" }] }, /is not a kind of alias that source has/],
      [{ aliases: [{ source: "ibkr", aliasType: "conid", aliasValue: "free text" }] }, /not of its shape/]
    ];
    for (const [change, message] of refusals) {
      expect(() => parseCorrectionFile(withInstrument({ ...good, ...change })), JSON.stringify(change)).toThrow(message);
    }
    expect(() => parseCorrectionFile(withInstrument({ ...good, figi: "BBG00TEST001" }))).toThrow(/^Correction correction:split:NVDA:2024-06-10: /);
  });

  it("adds an instrument only when a valid ISIN or FIGI and a name identify it", () => {
    expect(mayAddInstrument({ symbol: "XMPL", isin: "US00000XYZ08", name: "Example Corp" })).toBe(true);
    expect(mayAddInstrument({ symbol: "XMPL", figi: "bbg000tst004", name: "Example Corp" })).toBe(true);
    expect(mayAddInstrument({ symbol: "XMPL", isin: "US00000XYZ07", name: "Example Corp" })).toBe(false);
    expect(mayAddInstrument({ symbol: "XMPL", figi: "BBG00TEST001", name: "Example Corp" })).toBe(false);
    expect(mayAddInstrument({ symbol: "XMPL", isin: "US00000XYZ08" })).toBe(false);
    expect(mayAddInstrument({ symbol: "XMPL", name: "Example Corp" })).toBe(false);
  });
});
