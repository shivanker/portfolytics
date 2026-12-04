import { describe, expect, it } from "vitest";
import { openingDifferences } from "@/lib/import/statements";

/** Synthetic: one account that holds two trading lines of one ISIN, each under its own contract id. */
const ISIN = "IE0000WPLN05";
const line = (symbol: string, conid: string) => ({ symbol, name: "Synthetic Lines Fund", isin: ISIN, aliases: [{ source: "ibkr", aliasType: "conid", aliasValue: conid }] });
const ended = (positions: Array<[ReturnType<typeof line>, string]>) =>
  ({
    accountKey: "ibkr:U0000001",
    positions: positions.map(([instrument, quantity]) => ({ instrument, quantity, marketValue: null, currency: null })),
    cash: null
  }) as unknown as Parameters<typeof openingDifferences>[0];
const opens = (positions: Array<[ReturnType<typeof line> | { isin: string; symbol: string }, string]>) => ({
  accountKey: "ibkr:U0000001",
  cash: [],
  cashComplete: false,
  positions: positions.map(([instrument, quantity]) => ({ label: instrument.symbol, instrument, quantity })),
  positionsComplete: true
});

describe("a statement's opening against the previous statement's ending", () => {
  const dollar = line("LINA", "930001");
  const sterling = line("LINB", "930002");

  it("pairs two lines of one ISIN by their contract ids, in whatever order each statement lists them", () => {
    const previous = ended([[dollar, "5"], [sterling, "7"]]);
    expect(openingDifferences(previous, opens([[sterling, "7"], [dollar, "5"]]))).toEqual([]);
    expect(openingDifferences(previous, opens([[dollar, "5"], [sterling, "7"]]))).toEqual([]);
    expect(openingDifferences(previous, opens([[sterling, "8"], [dollar, "5"]]))).toEqual(["LINB ended at 7 and opens at 8"]);
  });

  it("falls back to the ISIN only for a position no broker name pairs", () => {
    const previous = ended([[dollar, "5"], [sterling, "7"]]);
    // The opening names one line by its contract id and the other by the ISIN alone, listed first.
    expect(openingDifferences(previous, opens([[{ isin: ISIN, symbol: "LINA" }, "5"], [sterling, "7"]]))).toEqual([]);
    expect(openingDifferences(previous, opens([[sterling, "7"]]))).toEqual(["LINA ended at 5 and opens at 0"]);
  });

  it("does not pair an ending under one contract id with an opening under another by their ISIN", () => {
    // The dollar line was closed and the sterling line opened with as many units: two differences, not none.
    expect(openingDifferences(ended([[dollar, "5"]]), opens([[sterling, "5"]]))).toEqual(["LINB ended at 0 and opens at 5", "LINA ended at 5 and opens at 0"]);
  });
});
