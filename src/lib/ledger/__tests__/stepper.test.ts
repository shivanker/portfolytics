import { describe, expect, it } from "vitest";
import { TransactionType } from "@prisma/client";
import { minorUnit } from "@/lib/ledger/settlement";
import { LedgerStepper, positionKey, type LedgerTransactionInput } from "@/lib/ledger/stepper";

const t212 = { name: "Trading212 (1)", currency: "GBP", institution: { name: "Trading212", slug: "trading212" } };
const ibkr = { name: "IBKR (1)", currency: "GBP", institution: { name: "Interactive Brokers", slug: "interactive-brokers" } };
const xyz = { id: "XYZ", name: "XYZ Corp", symbol: "XYZ", currency: "USD" };
const KEY = positionKey("acct-1", "XYZ");

function tx(overrides: Partial<LedgerTransactionInput> & Pick<LedgerTransactionInput, "type" | "amount">): LedgerTransactionInput {
  return {
    accountId: "acct-1",
    instrumentId: overrides.instrument === undefined ? "XYZ" : overrides.instrument?.id ?? null,
    currency: "GBP",
    quantity: null,
    fxRate: null,
    account: t212,
    instrument: xyz,
    ...overrides
  };
}

function strings(effect: ReturnType<LedgerStepper["apply"]>) {
  const position = effect.position;
  return {
    settled: { currency: effect.settled.currency, amount: effect.settled.amount.toString() },
    cashApplied: effect.cashApplied,
    position: position && {
      key: position.key,
      kind: position.kind,
      quantityBefore: position.quantityBefore.toString(),
      quantityAfter: position.quantityAfter.toString(),
      reduction: position.reduction.toString(),
      bookCostBefore: position.bookCostBefore.toString(),
      bookCostAfter: position.bookCostAfter.toString()
    }
  };
}

describe("LedgerStepper effects", () => {
  it("BUY acquires at the settled amount, converting Trading 212 dollars to pounds", () => {
    const stepper = new LedgerStepper();
    const effect = stepper.apply(
      tx({ type: TransactionType.BUY, currency: "USD", amount: "-1000", fees: "1.5", quantity: "10", price: "99.85", fxRate: "1.25" })
    );
    expect(strings(effect)).toEqual({
      settled: { currency: "GBP", amount: "-800" },
      cashApplied: true,
      position: {
        key: KEY,
        kind: "ACQUIRE",
        quantityBefore: "0",
        quantityAfter: "10",
        reduction: "0",
        bookCostBefore: "0",
        bookCostAfter: "800"
      }
    });
    expect(stepper.position(KEY)?.averageCost.toString()).toBe("80");
    expect(stepper.position(KEY)?.costCurrency).toBe("GBP");
    expect([...stepper.cashBalances()].map((c) => [c.currency, c.balance.toString()])).toEqual([["GBP", "-800"]]);
  });

  it("SELL with a negative stored quantity disposes at average cost", () => {
    const stepper = new LedgerStepper();
    stepper.apply(tx({ type: TransactionType.BUY, amount: "-100", quantity: "10" }));
    stepper.apply(tx({ type: TransactionType.BUY, amount: "-200", quantity: "10" }));
    const effect = stepper.apply(tx({ type: TransactionType.SELL, amount: "250", quantity: "-10" }));
    expect(strings(effect).position).toEqual({
      key: KEY,
      kind: "DISPOSE",
      quantityBefore: "20",
      quantityAfter: "10",
      reduction: "10",
      bookCostBefore: "300",
      bookCostAfter: "150"
    });
    expect(effect.settled.amount.toString()).toBe("250");
    expect(stepper.position(KEY)?.averageCost.toString()).toBe("15");
  });

  it("an oversell clamps the reduction and book cost but keeps the negative quantity", () => {
    const stepper = new LedgerStepper();
    stepper.apply(tx({ type: TransactionType.BUY, amount: "-50", quantity: "5" }));
    const effect = stepper.apply(tx({ type: TransactionType.SELL, amount: "80", quantity: "-8" }));
    expect(strings(effect).position).toMatchObject({
      kind: "DISPOSE",
      quantityBefore: "5",
      quantityAfter: "-3",
      reduction: "5",
      bookCostBefore: "50",
      bookCostAfter: "0"
    });
    expect(stepper.position(KEY)?.averageCost.toString()).toBe("0");
  });

  it("SPLIT adds shares without touching cash or book cost", () => {
    const stepper = new LedgerStepper();
    stepper.apply(tx({ type: TransactionType.BUY, amount: "-1300", quantity: "13" }));
    const effect = stepper.apply(tx({ type: TransactionType.SPLIT, amount: "0", quantity: "117" }));
    expect(strings(effect)).toEqual({
      settled: { currency: "GBP", amount: "0" },
      cashApplied: false,
      position: {
        key: KEY,
        kind: "SPLIT",
        quantityBefore: "13",
        quantityAfter: "130",
        reduction: "0",
        bookCostBefore: "1300",
        bookCostAfter: "1300"
      }
    });
    expect(stepper.position(KEY)?.averageCost.toString()).toBe("10");
  });

  it("ADJUSTMENT moves quantity and its cash, but not book cost", () => {
    const stepper = new LedgerStepper();
    stepper.apply(tx({ type: TransactionType.BUY, amount: "-100", quantity: "4" }));
    const effect = stepper.apply(tx({ type: TransactionType.ADJUSTMENT, amount: "2.5", quantity: "-1" }));
    expect(strings(effect)).toEqual({
      settled: { currency: "GBP", amount: "2.5" },
      cashApplied: true,
      position: {
        key: KEY,
        kind: "ADJUST",
        quantityBefore: "4",
        quantityAfter: "3",
        reduction: "0",
        bookCostBefore: "100",
        bookCostAfter: "100"
      }
    });
  });

  it("VEST and TRANSFER_IN acquire; a zero-cash receipt adds quantity at no cost", () => {
    const stepper = new LedgerStepper();
    const vest = stepper.apply(tx({ type: TransactionType.VEST, currency: "USD", amount: "0", quantity: "3", account: ibkr }));
    expect(strings(vest)).toEqual({
      settled: { currency: "USD", amount: "0" },
      cashApplied: true,
      position: {
        key: KEY,
        kind: "ACQUIRE",
        quantityBefore: "0",
        quantityAfter: "3",
        reduction: "0",
        bookCostBefore: "0",
        bookCostAfter: "0"
      }
    });
    expect(stepper.position(KEY)?.costCurrency).toBeNull();

    const transfer = stepper.apply(tx({ type: TransactionType.TRANSFER_IN, currency: "USD", amount: "-600", quantity: "2", account: ibkr }));
    expect(strings(transfer).position).toMatchObject({ kind: "ACQUIRE", quantityBefore: "3", quantityAfter: "5", bookCostAfter: "600" });
    expect(stepper.position(KEY)?.costCurrency).toBe("USD");
    expect([...stepper.cashBalances()].map((c) => [c.currency, c.balance.toString()])).toEqual([["USD", "-600"]]);
  });

  it("TRANSFER_OUT disposes like a sale", () => {
    const stepper = new LedgerStepper();
    stepper.apply(tx({ type: TransactionType.BUY, amount: "-90", quantity: "9" }));
    const effect = stepper.apply(tx({ type: TransactionType.TRANSFER_OUT, amount: "0", quantity: "-3" }));
    expect(strings(effect).position).toMatchObject({ kind: "DISPOSE", reduction: "3", quantityAfter: "6", bookCostAfter: "60" });
  });

  it("cash-only and income rows have no position effect", () => {
    const stepper = new LedgerStepper();
    const deposit = stepper.apply(tx({ type: TransactionType.DEPOSIT, amount: "1000", instrument: null }));
    const dividend = stepper.apply(tx({ type: TransactionType.DIVIDEND, currency: "USD", amount: "2.5", fxRate: "1.25" }));
    const unknown = stepper.apply(tx({ type: TransactionType.UNKNOWN, amount: "7", instrument: null }));
    expect(deposit.position).toBeNull();
    expect(dividend.position).toBeNull();
    expect(dividend.settled.amount.toString()).toBe("2");
    expect(unknown.cashApplied).toBe(false);
    expect(stepper.position(KEY)).toBeUndefined();
    expect([...stepper.cashBalances()].map((c) => c.balance.toString())).toEqual(["1002"]);
  });

  it("closing a short position leaves no cost behind for a later long one", () => {
    const stepper = new LedgerStepper();
    // Sell 100 to open at 2, buy 100 back at 1, then buy 100 more at 1.
    const open = stepper.apply(tx({ type: TransactionType.SELL, amount: "200", quantity: "-100" }));
    expect(strings(open).position).toMatchObject({ kind: "DISPOSE", quantityAfter: "-100", reduction: "0", bookCostAfter: "0" });
    const cover = stepper.apply(tx({ type: TransactionType.BUY, amount: "-100", quantity: "100" }));
    expect(strings(cover).position).toMatchObject({ kind: "ACQUIRE", quantityBefore: "-100", quantityAfter: "0", bookCostAfter: "0" });
    expect(cover.position?.covered.toString()).toBe("100");
    const long = stepper.apply(tx({ type: TransactionType.BUY, amount: "-100", quantity: "100" }));
    expect(strings(long).position).toMatchObject({ quantityBefore: "0", quantityAfter: "100", bookCostBefore: "0", bookCostAfter: "100" });
    expect(long.position?.covered.toString()).toBe("0");
    expect(stepper.position(KEY)?.averageCost.toString()).toBe("1");
    expect(stepper.position(KEY)?.costCurrency).toBe("GBP");
  });

  it("a purchase that covers a short and opens a long takes cost only for the long part", () => {
    const stepper = new LedgerStepper();
    stepper.apply(tx({ type: TransactionType.SELL, amount: "200", quantity: "-100" }));
    const effect = stepper.apply(tx({ type: TransactionType.BUY, amount: "-300", quantity: "150" }));
    expect(strings(effect).position).toMatchObject({ quantityBefore: "-100", quantityAfter: "50", bookCostAfter: "100" });
    expect(effect.position?.covered.toString()).toBe("100");
    expect(stepper.position(KEY)?.averageCost.toString()).toBe("2");
  });

  it("selling more while short removes nothing from a holding", () => {
    const stepper = new LedgerStepper();
    stepper.apply(tx({ type: TransactionType.BUY, amount: "-50", quantity: "5" }));
    stepper.apply(tx({ type: TransactionType.SELL, amount: "80", quantity: "-8" }));
    const effect = stepper.apply(tx({ type: TransactionType.SELL, amount: "20", quantity: "-2" }));
    expect(strings(effect).position).toMatchObject({ quantityBefore: "-3", quantityAfter: "-5", reduction: "0", bookCostAfter: "0" });
  });

  it("a holding sold down to zero has no book cost left, whatever the division leaves", () => {
    const stepper = new LedgerStepper();
    stepper.apply(tx({ type: TransactionType.BUY, amount: "-10", quantity: "3" }));
    stepper.apply(tx({ type: TransactionType.SELL, amount: "4", quantity: "-1" }));
    stepper.apply(tx({ type: TransactionType.SELL, amount: "8", quantity: "-1.5" }));
    const last = stepper.apply(tx({ type: TransactionType.SELL, amount: "4", quantity: "-0.5" }));
    expect(strings(last).position).toMatchObject({ quantityAfter: "0", bookCostAfter: "0" });
    const again = stepper.apply(tx({ type: TransactionType.BUY, amount: "-7", quantity: "1" }));
    expect(strings(again).position).toMatchObject({ bookCostBefore: "0", bookCostAfter: "7" });
  });

  it("keeps closed positions visible to the engine", () => {
    const stepper = new LedgerStepper();
    stepper.apply(tx({ type: TransactionType.BUY, amount: "-10", quantity: "1" }));
    stepper.apply(tx({ type: TransactionType.SELL, amount: "12", quantity: "-1" }));
    const positions = [...stepper.positions()];
    expect(positions).toHaveLength(1);
    expect(positions[0].quantity.isZero()).toBe(true);
  });
});

describe("minorUnit", () => {
  it("maps pence to pounds and leaves major units alone", () => {
    expect(minorUnit("GBX")).toEqual({ major: "GBP", divisor: 100 });
    expect(minorUnit("gbx")).toEqual({ major: "GBP", divisor: 100 });
    expect(minorUnit("GBp")).toEqual({ major: "GBP", divisor: 100 });
    expect(minorUnit("GBP")).toBeNull();
    expect(minorUnit("USD")).toBeNull();
  });
});
