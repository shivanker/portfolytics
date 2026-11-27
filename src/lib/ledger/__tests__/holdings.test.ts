import { describe, expect, it } from "vitest";
import { TransactionType } from "@prisma/client";
import { computeLedgerHoldings, type LedgerTransactionInput } from "@/lib/ledger/holdings";

const t212Account = {
  name: "Trading212 (1)",
  currency: "GBP",
  institution: { name: "Trading212", slug: "trading212" }
};

const ibkrAccount = {
  name: "IBKR (1)",
  currency: "GBP",
  institution: { name: "Interactive Brokers", slug: "interactive-brokers" }
};

function instrument(id: string, currency: string) {
  return { id, name: id, symbol: id, currency };
}

function tx(
  overrides: Partial<LedgerTransactionInput> & Pick<LedgerTransactionInput, "type" | "currency" | "amount">
): LedgerTransactionInput {
  return {
    accountId: "acct-1",
    instrumentId: overrides.instrument?.id ?? null,
    quantity: null,
    fxRate: null,
    account: t212Account,
    instrument: null,
    ...overrides
  };
}

describe("ledger holdings", () => {
  it("does not deduct fees a second time from fee-inclusive amounts", () => {
    // Each amount already contains its 12.5 fee; the fee column must not move cash again.
    const sndk = instrument("SNDK", "USD");
    const { holdings, cash } = computeLedgerHoldings([
      tx({ type: TransactionType.DEPOSIT, currency: "GBP", amount: "10000" }),
      tx({
        type: TransactionType.BUY,
        currency: "USD",
        amount: "-2512.5",
        fees: "12.5",
        quantity: "2",
        fxRate: "1.25",
        instrument: sndk
      }),
      tx({
        type: TransactionType.SELL,
        currency: "USD",
        amount: "1243.75",
        fees: "12.5",
        taxes: "1",
        quantity: "-1",
        fxRate: "1.25",
        instrument: sndk
      })
    ]);

    expect(cash).toHaveLength(1);
    expect(cash[0].currency).toBe("GBP");
    // 10000 - 2512.5/1.25 + 1243.75/1.25
    expect(cash[0].balance.toString()).toBe("8985");
    expect(holdings).toHaveLength(1);
    expect(holdings[0].quantity.toString()).toBe("1");
    expect(holdings[0].currency).toBe("USD");
    expect(holdings[0].costCurrency).toBe("GBP");
    expect(holdings[0].bookCost.toString()).toBe("1005");
    expect(holdings[0].averageCost.toString()).toBe("1005");
  });

  it("settles Trading 212 pence, dollar, and euro activity into one pound balance", () => {
    const purp = instrument("PURP.L", "GBP");
    const { holdings, cash } = computeLedgerHoldings([
      tx({ type: TransactionType.DEPOSIT, currency: "GBP", amount: "5000" }),
      tx({ type: TransactionType.BUY, currency: "GBX", amount: "-4320", quantity: "50", instrument: purp }),
      tx({ type: TransactionType.DIVIDEND, currency: "USD", amount: "2.5", fxRate: "1.25" }),
      tx({ type: TransactionType.DIVIDEND, currency: "EUR", amount: "11.5", fxRate: "1.15" }),
      tx({ type: TransactionType.INTEREST, currency: "GBP", amount: "0.67" })
    ]);

    expect(cash.map((balance) => balance.currency)).toEqual(["GBP"]);
    // 5000 - 43.20 + 2 + 10 + 0.67
    expect(cash[0].balance.toString()).toBe("4969.47");
    expect(holdings[0].costCurrency).toBe("GBP");
    expect(holdings[0].bookCost.toString()).toBe("43.2");
    expect(holdings[0].averageCost.toString()).toBe("0.864");
  });

  it("keeps a multi-currency broker's foreign cash in its own currency", () => {
    const meta = instrument("META", "USD");
    const { holdings, cash } = computeLedgerHoldings([
      tx({ type: TransactionType.DEPOSIT, currency: "GBP", amount: "1000", account: ibkrAccount }),
      tx({
        type: TransactionType.BUY,
        currency: "USD",
        amount: "-500",
        quantity: "1",
        fxRate: "1.25",
        instrument: meta,
        account: ibkrAccount
      })
    ]);

    const byCurrency = Object.fromEntries(cash.map((balance) => [balance.currency, balance.balance.toString()]));
    expect(byCurrency).toEqual({ GBP: "1000", USD: "-500" });
    expect(holdings[0].costCurrency).toBe("USD");
    expect(holdings[0].bookCost.toString()).toBe("500");
  });

  it("adds split shares without touching cash or book cost", () => {
    const nvda = instrument("NVDA", "USD");
    const { holdings, cash } = computeLedgerHoldings([
      tx({ type: TransactionType.BUY, currency: "GBP", amount: "-1300", quantity: "13", instrument: nvda }),
      tx({ type: TransactionType.SPLIT, currency: "GBP", amount: "0", quantity: "117", instrument: nvda })
    ]);

    expect(holdings[0].quantity.toString()).toBe("130");
    expect(holdings[0].bookCost.toString()).toBe("1300");
    expect(holdings[0].averageCost.toString()).toBe("10");
    expect(cash[0].balance.toString()).toBe("-1300");
  });

  it("reports no single cost currency when purchases were paid in different currencies", () => {
    const meta = instrument("META", "USD");
    const { holdings } = computeLedgerHoldings([
      tx({ type: TransactionType.BUY, currency: "USD", amount: "-500", quantity: "1", instrument: meta, account: ibkrAccount }),
      tx({ type: TransactionType.BUY, currency: "GBP", amount: "-400", quantity: "1", instrument: meta, account: ibkrAccount })
    ]);

    expect(holdings[0].costCurrency).toBeNull();
  });
});
