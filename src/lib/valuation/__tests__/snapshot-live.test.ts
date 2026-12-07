/**
 * WP31: the reader of everything a WP31 build stores (summary format 4 with its live quotes and
 * rates, `MARKET_LIVE` position-days), shipped in step 0 before the writer, and the writer itself:
 * format 4, with each live list only when it has entries.
 */
import { deflateRawSync, inflateRawSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { D, Decimal } from "@/lib/decimal";
import { computeValuation, type PositionDayRow, type ValuationResult } from "@/lib/valuation/engine";
import { buildInputs, LDN, tx } from "./builders";
import { decodeAllRows, decodeSummary, encodeValuationSnapshot, SNAPSHOT_FORMAT, SnapshotFormatError, type LiveFxUse, type LiveQuoteUse } from "@/lib/valuation/snapshot";

const Z = new Decimal(0);

function position(date: string, over: Partial<PositionDayRow> = {}): PositionDayRow {
  return {
    accountId: "acc-a",
    instrumentId: "ins-1",
    date,
    quantity: D("10"),
    price: D("101.5"),
    priceCurrency: "USD",
    priceDate: date,
    priceSource: "MARKET",
    fxRate: D("0.79"),
    value: D("801.85"),
    tradeCash: Z,
    income: Z,
    fees: Z,
    fxEffect: Z,
    realisedGain: Z,
    costBasis: D("700"),
    inKindFlow: Z,
    ...over
  };
}

function result(): Pick<ValuationResult, "fromDate" | "toDate" | "latestPriceDate" | "portfolioDays" | "positionDays" | "issues" | "stats"> {
  return {
    fromDate: "2026-12-04",
    toDate: "2026-12-07",
    latestPriceDate: "2026-12-07",
    portfolioDays: [],
    positionDays: [position("2026-12-04"), position("2026-12-07", { priceSource: "MARKET_LIVE", price: D("103.25"), value: D("815.675") })],
    issues: [],
    stats: { transactions: 2, positionDaysBySource: { MARKET: 1, MARKET_STALE: 0, BROKER_SNAPSHOT: 0, TRADE_INTERPOLATED: 0, TRADE_CARRIED: 0, UNPRICED: 0 } } as unknown as ValuationResult["stats"]
  };
}

const quotes: LiveQuoteUse[] = [
  { instrumentId: "ins-1", quotedAt: "2026-12-07T15:42:10.000Z", sessionEnd: "2026-12-07T21:00:00.000Z", delayed: false },
  { instrumentId: "ins-2", quotedAt: "2026-12-07T08:02:00.000Z", sessionEnd: null, delayed: true }
];
const rates: LiveFxUse[] = [
  { currency: "GBP", perEuro: "0.8412", quotedAt: "2026-12-07T15:41:58.000Z", sessionEnd: "2026-12-07T23:59:00.000Z" },
  { currency: "USD", perEuro: "1.0563", quotedAt: "2026-12-07T15:41:59.000Z", sessionEnd: "2026-12-07T23:59:00.000Z" }
];

type SummaryJson = Record<string, unknown> & { format: number; stats: Record<string, unknown> };

/** A stored summary, made by editing what the writer stores for `result()` (no live lists). */
function rewrite(edit: (value: SummaryJson) => void): Buffer {
  const value = JSON.parse(inflateRawSync(encodeValuationSnapshot(result()).summary).toString("utf8")) as SummaryJson;
  edit(value);
  return deflateRawSync(Buffer.from(JSON.stringify(value), "utf8"));
}

function format4(value: SummaryJson) {
  value.format = 4;
  value.liveQuotes = quotes;
  value.liveFx = rates;
  (value.stats.positionDaysBySource as Record<string, number>).MARKET_LIVE = 1;
}

describe("snapshot summary format 4 (WP31 reader)", () => {
  it("writes format 4, leaving out a live list with no entries", () => {
    expect(SNAPSHOT_FORMAT).toBe(4);
    const stored = JSON.parse(inflateRawSync(encodeValuationSnapshot(result()).summary).toString("utf8")) as Record<string, unknown>;
    expect(stored.format).toBe(4);
    expect(stored).not.toHaveProperty("liveQuotes");
    expect(stored).not.toHaveProperty("liveFx");
    const decoded = decodeSummary(encodeValuationSnapshot(result()).summary);
    expect(decoded.liveQuotes).toEqual([]);
    expect(decoded.liveFx).toEqual([]);
    const empty = JSON.parse(inflateRawSync(encodeValuationSnapshot({ ...result(), liveQuotes: [], liveFx: [] }).summary).toString("utf8")) as Record<string, unknown>;
    expect(empty).not.toHaveProperty("liveQuotes");
    expect(empty).not.toHaveProperty("liveFx");
  });

  it("writes a build's live quotes and rates, and reads them back", () => {
    const encoded = encodeValuationSnapshot({ ...result(), liveQuotes: quotes, liveFx: rates });
    const stored = JSON.parse(inflateRawSync(encoded.summary).toString("utf8")) as Record<string, unknown>;
    expect(stored.liveQuotes).toEqual(quotes);
    expect(stored.liveFx).toEqual(rates);
    const decoded = decodeSummary(encoded.summary);
    expect(decoded.liveQuotes).toEqual(quotes);
    expect(decoded.liveFx).toEqual(rates);
  });

  it("reads a format 4 summary's live quotes, live rates, and MARKET_LIVE count", () => {
    const decoded = decodeSummary(rewrite(format4));
    expect(decoded.liveQuotes).toEqual(quotes);
    expect(decoded.liveFx).toEqual(rates);
    expect(decoded.stats.positionDaysBySource.MARKET_LIVE).toBe(1);
    expect(decoded.toDate).toBe("2026-12-07");
  });

  it("reads a format 4 summary that leaves both lists out as having none", () => {
    const decoded = decodeSummary(rewrite((value) => void (value.format = 4)));
    expect(decoded.liveQuotes).toEqual([]);
    expect(decoded.liveFx).toEqual([]);
    expect(decoded.stats.positionDaysBySource.MARKET_LIVE).toBeUndefined();
  });

  it("refuses live lists in an earlier format and malformed entries", () => {
    expect(() => decodeSummary(rewrite((value) => void ((value.format = 3), (value.liveQuotes = quotes))))).toThrow(SnapshotFormatError);
    expect(() => decodeSummary(rewrite((value) => void ((value.format = 3), (value.liveFx = rates))))).toThrow(SnapshotFormatError);
    // A format 3 summary without them, as every earlier build stored, still reads.
    expect(decodeSummary(rewrite((value) => void (value.format = 3))).liveQuotes).toEqual([]);
    const bad: Array<(value: SummaryJson) => void> = [
      (value) => void (value.liveFx = [{ ...rates[0], currency: "GBp" }]),
      (value) => void (value.liveFx = [{ ...rates[0], perEuro: "1e3" }]),
      (value) => void (value.liveFx = [{ ...rates[0], sessionEnd: null }]),
      (value) => void (value.liveQuotes = [{ ...quotes[0], quotedAt: "7 Dec 2026" }]),
      (value) => void (value.liveQuotes = [{ ...quotes[0], price: "103.25" }]),
      (value) => void (value.liveQuotes = [{ ...quotes[0], delayed: "no" }])
    ];
    for (const edit of bad) {
      expect(() =>
        decodeSummary(
          rewrite((value) => {
            format4(value);
            edit(value);
          })
        )
      ).toThrow();
    }
    expect(() => decodeSummary(rewrite((value) => void (value.format = 5)))).toThrow();
  });

  it("reads a position series that holds MARKET_LIVE", () => {
    const { positionDays } = decodeAllRows(encodeValuationSnapshot(result()));
    expect(positionDays.map((row) => [row.date, row.priceSource, row.price?.toFixed()])).toEqual([
      ["2026-12-04", "MARKET", "101.5"],
      ["2026-12-07", "MARKET_LIVE", "103.25"]
    ]);
  });

  it("stores a build's stats with exactly the keys builds stored before MARKET_LIVE existed", () => {
    const valued = computeValuation(
      buildInputs({
        transactions: [
          tx({ date: "2024-04-01", type: "DEPOSIT", amount: "2000" }),
          tx({ date: "2024-04-01", type: "BUY", instrument: LDN, currency: "GBX", quantity: "10", price: "100", amount: "-1000" })
        ],
        valuationDate: "2024-04-05"
      })
    );
    const before = ["MARKET", "MARKET_STALE", "BROKER_SNAPSHOT", "TRADE_INTERPOLATED", "TRADE_CARRIED", "UNPRICED"];
    expect(Object.keys(valued.stats.positionDaysBySource)).toEqual(before);
    expect(Object.keys(valued.stats.latestDay!.valueBySource)).toEqual(before);
    const stored = JSON.parse(inflateRawSync(encodeValuationSnapshot(valued).summary).toString("utf8")) as { stats: ValuationResult["stats"] };
    expect(Object.keys(stored.stats.positionDaysBySource)).toEqual(before);
  });
});
