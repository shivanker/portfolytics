/**
 * The one order of ledger rows (`day-order.ts`): the instant, the type's rank within a day, then
 * the import identity in byte order. The critic's newest-first case (a date-only file that lists
 * a day's sale above its purchase) and the pinned split-and-adjustment pair of the mixed-day
 * fixture (`tests/golden/inputs/mixed-day/corrections.json`), whose two identities are literals so
 * other packages can order the same pair. All data is synthetic.
 */
import fs from "node:fs";
import path from "node:path";
import { TransactionType } from "@prisma/client";
import { describe, expect, it } from "vitest";
import { parseCorrectionFile } from "@/lib/import/corrections";
import { getFormat } from "@/lib/import/formats";
import { computeDedupKey } from "@/lib/ledger/dedup";
import { compareLedgerOrder, rankOf } from "@/lib/ledger/day-order";
import { computeLedgerHoldings } from "@/lib/ledger/holdings";
import type { LedgerTransactionInput } from "@/lib/ledger/stepper";
import { LedgerStepper } from "@/lib/ledger/stepper";
import type { CanonicalTransaction } from "@/lib/ledger/types";

const ACCOUNT = { institutionSlug: "manual", durableKey: "num:CRIT-1", name: "Critic", currency: "GBP" };

/** A canonical row as the stepper takes it, with its identity. */
function ledgerRow(tx: CanonicalTransaction): LedgerTransactionInput & { tradeDate: Date; dedupKey: string } {
  return {
    tradeDate: tx.tradeDate,
    dedupKey: computeDedupKey(tx),
    accountId: "account-1",
    instrumentId: tx.instrument ? "instrument-1" : null,
    type: tx.type,
    currency: tx.currency,
    quantity: tx.quantity ?? null,
    price: tx.price ?? null,
    amount: tx.amount ?? 0,
    fxRate: null,
    account: { name: "Critic", currency: "GBP", institution: { name: "Manual", slug: "manual" } },
    instrument: tx.instrument ? { id: "instrument-1", name: "Critic Example plc", symbol: "CRIT", currency: "GBP" } : null
  };
}

describe("rankOf", () => {
  it("puts cash in, purchases, sales, income and charges, and cash out in that order", () => {
    const ranks = Object.fromEntries(Object.values(TransactionType).map((type) => [type, rankOf(type)]));
    expect(ranks).toEqual({
      DEPOSIT: 0,
      TRANSFER_IN: 0,
      BUY: 1,
      VEST: 1,
      SELL: 2,
      DIVIDEND: 3,
      INTEREST: 3,
      FEE: 3,
      TAX: 3,
      ADJUSTMENT: 3,
      FX: 3,
      SPLIT: 3,
      UNKNOWN: 3,
      WITHDRAWAL: 4,
      TRANSFER_OUT: 4
    });
  });
});

describe("compareLedgerOrder", () => {
  const at = (iso: string) => new Date(iso);
  it("orders by the instant first, then the rank, then the identity in byte order", () => {
    const rows = [
      { tradeDate: at("2026-02-10T00:00:00Z"), type: TransactionType.WITHDRAWAL, dedupKey: "e:0" },
      { tradeDate: at("2026-02-10T00:00:00Z"), type: TransactionType.SELL, dedupKey: "e:1" },
      { tradeDate: at("2026-02-09T23:59:59Z"), type: TransactionType.WITHDRAWAL, dedupKey: "e:2" },
      { tradeDate: at("2026-02-10T00:00:00Z"), type: TransactionType.FEE, dedupKey: "h:b" },
      { tradeDate: at("2026-02-10T00:00:00Z"), type: TransactionType.DIVIDEND, dedupKey: "h:a" },
      { tradeDate: at("2026-02-10T00:00:00Z"), type: TransactionType.BUY, dedupKey: "e:3" },
      { tradeDate: at("2026-02-10T00:00:00Z"), type: TransactionType.DEPOSIT, dedupKey: "e:4" }
    ];
    expect([...rows].sort(compareLedgerOrder).map((row) => row.dedupKey)).toEqual(["e:2", "e:4", "e:3", "e:1", "h:a", "h:b", "e:0"]);
    // The identity compares as bytes: upper case sorts before lower case.
    expect(compareLedgerOrder({ ...rows[3], dedupKey: "h:B" }, rows[3])).toBeLessThan(0);
    expect(compareLedgerOrder(rows[3], rows[3])).toBe(0);
  });

  it("replays a newest-first date-only file's purchase before the sale listed above it: the remaining cost is 65, not 80", () => {
    const file = [
      "Date,Action,Symbol,ISIN,Name,Quantity,Price,Amount,Currency",
      "2026-02-10,Sell,CRIT,XS0MIXEDAY04,Critic Example plc,10,9,90.00,GBP",
      "2026-02-10,Buy,CRIT,XS0MIXEDAY04,Critic Example plc,10,8,80.00,GBP",
      "2026-02-03,Buy,CRIT,XS0MIXEDAY04,Critic Example plc,10,5,50.00,GBP"
    ].join("\n");
    const parsed = getFormat("generic-csv")!.parse(file, { account: ACCOUNT });
    expect(parsed.heldOut).toEqual([]);
    const rows = parsed.transactions.map(ledgerRow);
    // Every row of the day is date-only, so the sale and the purchase share one instant.
    expect(new Set(rows.slice(1).map((row) => row.tradeDate.toISOString()))).toEqual(new Set(["2026-02-10T00:00:00.000Z"]));

    // In file order (the order the rows are inserted in) the sale empties the holding first.
    const inFileOrder = computeLedgerHoldings(rows);
    expect(inFileOrder.holdings.map((h) => [h.quantity.toFixed(), h.bookCost.toFixed()])).toEqual([["10", "80"]]);

    const ordered = computeLedgerHoldings([...rows].sort(compareLedgerOrder));
    expect(ordered.holdings.map((h) => [h.quantity.toFixed(), h.bookCost.toFixed()])).toEqual([["10", "65"]]);
  });

  it("orders the mixed-day fixture's split and adjustment, one instant and one rank, by their pinned identities", () => {
    const content = fs.readFileSync(path.join(process.cwd(), "tests/golden/inputs/mixed-day/corrections.json"), "utf8");
    const { transactions } = parseCorrectionFile(content);
    const split = transactions.find((tx) => tx.type === TransactionType.SPLIT)!;
    const adjustment = transactions.find((tx) => tx.type === TransactionType.ADJUSTMENT)!;
    const SPLIT_KEY = "e:c0b2014a90990c01d195945648a481a77cf57c52b27996ae6fbe17a154352278";
    const ADJUSTMENT_KEY = "e:775b64970c58a7e439a40d6160cd335f9e0f428716d71bff9d8cfb993942666e";
    expect(computeDedupKey(split)).toBe(SPLIT_KEY);
    expect(computeDedupKey(adjustment)).toBe(ADJUSTMENT_KEY);
    expect(split.tradeDate.getTime()).toBe(adjustment.tradeDate.getTime());
    expect(rankOf(split.type)).toBe(rankOf(adjustment.type));

    // Before them the account holds 15 at a cost of 97.5 (the fixture's earlier rows).
    const holding = { ...ledgerRow({ ...split, type: TransactionType.BUY, quantity: "15", amount: "-97.5", externalId: "MIX-HOLDING" }), tradeDate: new Date("2026-03-03T09:30:00Z") };
    const replay = (order: CanonicalTransaction[]) => {
      const stepper = new LedgerStepper();
      stepper.apply(holding);
      return order.map((tx) => {
        const effect = stepper.apply(ledgerRow(tx));
        return [effect.position!.quantityAfter.toFixed(), effect.position!.bookCostAfter.toFixed()];
      });
    };
    // The two orders give different effects, so only the identities can decide between them.
    expect(replay([split, adjustment])).toEqual([["30", "97.5"], ["10", "97.5"]]);
    expect(replay([adjustment, split])).toEqual([["-5", "0"], ["10", "0"]]);

    const sorted = [split, adjustment].map(ledgerRow).sort(compareLedgerOrder);
    expect(sorted.map((row) => row.dedupKey)).toEqual([ADJUSTMENT_KEY, SPLIT_KEY]);
    expect([adjustment, split].map(ledgerRow).sort(compareLedgerOrder).map((row) => row.dedupKey)).toEqual([ADJUSTMENT_KEY, SPLIT_KEY]);
  });
});
