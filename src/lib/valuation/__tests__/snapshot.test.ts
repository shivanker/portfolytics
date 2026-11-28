import { describe, expect, it } from "vitest";
import { D, Decimal } from "@/lib/decimal";
import type { PortfolioDayRow, PositionDayRow, ValuationResult } from "@/lib/valuation/engine";
import {
  decimalOfScaled,
  decimalText,
  decodeAccountDays,
  decodeAllRows,
  decodeSummary,
  encodeValuationSnapshot,
  ExactSum,
  PositionDaysBlob,
  scaledOf,
  SnapshotFormatError
} from "@/lib/valuation/snapshot";

const Z = new Decimal(0);

function day(accountId: string, date: string, over: Partial<PortfolioDayRow> = {}): PortfolioDayRow {
  return {
    accountId,
    date,
    holdingsValue: D("100.123456789012"),
    cashValue: D("-0.000000000001"),
    totalValue: D("100.123456789011"),
    deposits: Z,
    withdrawals: Z,
    externalFlow: Z,
    dividends: Z,
    interest: Z,
    fees: Z,
    fxEffect: Z,
    realisedGain: Z,
    costBasis: D("99"),
    marketPricedValue: D("100.123456789012"),
    unpricedPositions: 0,
    otherCash: Z,
    ...over
  };
}

function position(accountId: string, instrumentId: string, date: string, over: Partial<PositionDayRow> = {}): PositionDayRow {
  return {
    accountId,
    instrumentId,
    date,
    quantity: D("10"),
    price: D("12.34567890123"),
    priceCurrency: "GBX",
    priceDate: date,
    priceSource: "MARKET",
    fxRate: D("0.01"),
    value: D("1.2345678901"),
    tradeCash: Z,
    income: Z,
    fees: Z,
    fxEffect: Z,
    realisedGain: Z,
    costBasis: D("1"),
    inKindFlow: Z,
    ...over
  };
}

function result(over: Partial<ValuationResult> = {}): Pick<ValuationResult, "fromDate" | "toDate" | "latestPriceDate" | "portfolioDays" | "positionDays" | "issues" | "stats"> {
  return {
    fromDate: "2024-01-01",
    toDate: "2024-01-03",
    latestPriceDate: "2024-01-02",
    portfolioDays: [day("acc-b", "2024-01-02"), day("acc-a", "2024-01-01"), day("acc-a", "2024-01-02", { deposits: D("5"), externalFlow: D("5"), unpricedPositions: 2 })],
    positionDays: [
      position("acc-a", "ins-2", "2024-01-02", { priceSource: "UNPRICED", price: null, priceCurrency: null, priceDate: null, fxRate: null, value: Z }),
      position("acc-a", "ins-1", "2024-01-02", { priceSource: "TRADE_CARRIED", priceDate: "2023-12-29", tradeCash: D("-12.5") }),
      position("acc-a", "ins-1", "2024-01-01")
    ],
    issues: [{ kind: "UNPRICED_POSITION", severity: "error", accountId: "acc-a", instrumentId: "ins-2", date: "2024-01-02", detail: { message: "No price.", amount: D("1.5") as unknown as string } }],
    stats: { transactions: 3 } as unknown as ValuationResult["stats"],
    ...over
  };
}

describe("valuation snapshot format", () => {
  it("round-trips every field, rounded as the numeric columns were", () => {
    const blobs = encodeValuationSnapshot(result());
    const rows = decodeAllRows(blobs);
    expect(rows.portfolioDays.map((d) => `${d.accountId} ${d.date}`)).toEqual(["acc-a 2024-01-01", "acc-a 2024-01-02", "acc-b 2024-01-02"]);
    const deposit = rows.portfolioDays[1];
    expect(deposit.deposits.toFixed()).toBe("5");
    expect(deposit.unpricedPositions).toBe(2);
    expect(deposit.holdingsValue.toFixed()).toBe("100.123456789012");
    expect(deposit.cashValue.toFixed()).toBe("-0.000000000001");
    expect(rows.positionDays.map((p) => `${p.instrumentId} ${p.date}`)).toEqual(["ins-1 2024-01-01", "ins-1 2024-01-02", "ins-2 2024-01-02"]);
    const carried = rows.positionDays[1];
    expect(carried).toMatchObject({ priceSource: "TRADE_CARRIED", priceCurrency: "GBX", priceDate: "2023-12-29" });
    // Prices and FX rates keep 10 places, money 12.
    expect(carried.price!.toFixed()).toBe("12.3456789012");
    expect(carried.fxRate!.toFixed()).toBe("0.01");
    expect(carried.tradeCash.toFixed()).toBe("-12.5");
    expect(rows.positionDays[2]).toMatchObject({ priceSource: "UNPRICED", price: null, priceCurrency: null, priceDate: null, fxRate: null });
    // Issue details go through a JSON round trip, as the Json column did.
    expect(rows.summary.issues).toEqual([{ kind: "UNPRICED_POSITION", severity: "error", accountId: "acc-a", instrumentId: "ins-2", date: "2024-01-02", detail: { message: "No price.", amount: "1.5" } }]);
    expect(rows.summary.stats).toEqual({ transactions: 3 });
    expect(decodeSummary(blobs.summary)).toMatchObject({ fromDate: "2024-01-01", toDate: "2024-01-03", latestPriceDate: "2024-01-02" });
  });

  it("encodes the same result to the same bytes, whatever the row order", () => {
    const a = encodeValuationSnapshot(result());
    const shuffled = result();
    shuffled.portfolioDays.reverse();
    shuffled.positionDays.reverse();
    const b = encodeValuationSnapshot(shuffled);
    for (const blob of ["summary", "accountDays", "positionDays"] as const) expect(b[blob].equals(a[blob])).toBe(true);
  });

  it("decodes position series lazily from an index", () => {
    const blob = new PositionDaysBlob(encodeValuationSnapshot(result()).positionDays);
    expect(blob.index.map((e) => [e.accountId, e.instrumentId, e.firstDate, e.lastDate, e.rows])).toEqual([
      ["acc-a", "ins-1", "2024-01-01", "2024-01-02", 2],
      ["acc-a", "ins-2", "2024-01-02", "2024-01-02", 1]
    ]);
    const series = blob.series(0);
    expect(series.indexOf("2024-01-02")).toBe(1);
    expect(series.indexOf("2024-01-03")).toBe(-1);
    expect(series.lowerBound("2023-12-31")).toBe(0);
    expect(series.lowerBound("2024-01-02")).toBe(1);
    expect(series.column("quantity").sameAs(0, 1)).toBe(true);
    expect(series.column("tradeCash").isZero(0)).toBe(true);
    expect(blob.series(0)).toBe(series);
    const accounts = decodeAccountDays(encodeValuationSnapshot(result()).accountDays);
    expect([...accounts.keys()]).toEqual(["acc-a", "acc-b"]);
  });

  it("refuses rows it cannot store faithfully", () => {
    expect(() => encodeValuationSnapshot(result({ portfolioDays: [day("a", "2024-01-01"), day("a", "2024-01-01")] }))).toThrow(SnapshotFormatError);
    expect(() => encodeValuationSnapshot(result({ positionDays: [position("a", "i", "2024-01-01", { priceCurrency: "G,BP" })] }))).toThrow(SnapshotFormatError);
    expect(() => encodeValuationSnapshot(result({ positionDays: [position("a", "i", "2024-01-01", { value: new Decimal(NaN) })] }))).toThrow(SnapshotFormatError);
    expect(() => new PositionDaysBlob(Buffer.from([0, 0]))).toThrow(SnapshotFormatError);
    const blobs = encodeValuationSnapshot(result());
    expect(() => decodeAccountDays(blobs.accountDays.subarray(0, 10))).toThrow(SnapshotFormatError);
  });

  it("writes canonical decimal text", () => {
    expect(decimalText(new Decimal("-0"), 12)).toBe("0");
    expect(decimalText(new Decimal("1.50"), 12)).toBe("1.5");
    expect(decimalText(new Decimal("1e-13"), 12)).toBe("0");
    expect(decimalText(new Decimal("0.0000000000005"), 12)).toBe("0.000000000001");
    expect(decimalText(new Decimal("-0.0000000000005"), 12)).toBe("-0.000000000001");
    expect(decimalText(new Decimal("12345678901234567890.123"), 12)).toBe("12345678901234567890.123");
  });
});

describe("exact sums of stored money", () => {
  const values = ["0", "1", "-1", "0.5", "-0.5", "-0", "123456.789012345678".slice(0, 19), "-98765.000000000001", "0.000000000001", "99999999999999.999999999999", "-12"];

  it("scaledOf and decimalOfScaled round-trip", () => {
    for (const text of values) expect(decimalOfScaled(scaledOf(text)).eq(D(text))).toBe(true);
    expect(() => scaledOf("1.0000000000001")).toThrow(SnapshotFormatError);
  });

  // Review finding 13: both modes accept exactly -?\d+(\.\d{1,12})?.
  const malformed = ["", "-", "+1", " 1", "1 ", "1.", ".5", "-.5", "0x10", "1e3", "--1", "1.2.3", "١"];

  it("scaledOf refuses anything but plain decimal text", () => {
    for (const text of malformed) expect(() => scaledOf(text), JSON.stringify(text)).toThrow(SnapshotFormatError);
  });

  it("ExactSum refuses malformed text in the fast mode and in the BigInt mode alike", () => {
    for (const text of malformed) {
      expect(() => new ExactSum().add(text), `fast ${JSON.stringify(text)}`).toThrow(SnapshotFormatError);
      const big = new ExactSum();
      big.add("123456789012345678.5");
      expect(() => big.add(text), `big ${JSON.stringify(text)}`).toThrow(SnapshotFormatError);
      const range = new ExactSum();
      expect(() => range.addRange(`[${text}]`, 1, 1 + text.length), `range ${JSON.stringify(text)}`).toThrow(SnapshotFormatError);
    }
  });

  it("ExactSum equals the Decimal sum, including past the fast range", () => {
    const sum = new ExactSum();
    let expected = new Decimal(0);
    for (let round = 0; round < 50; round++) {
      for (const text of values) {
        sum.add(decimalText(D(text), 12));
        expected = expected.plus(D(text));
      }
    }
    expect(sum.value().eq(expected)).toBe(true);
    const big = new ExactSum();
    big.add("123456789012345678.5");
    big.add("-0.5");
    big.add("1");
    expect(big.value().toFixed()).toBe("123456789012345679");
    const merged = new ExactSum();
    merged.add("2.25");
    merged.addSum(big);
    merged.addScaled(scaledOf("-0.25"));
    expect(merged.value().toFixed()).toBe("123456789012345681");
    expect(new ExactSum().value().isZero()).toBe(true);
  });
});
