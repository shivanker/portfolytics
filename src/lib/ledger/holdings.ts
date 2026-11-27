import type { PrismaClient } from "@prisma/client";
import type { Decimal } from "@/lib/decimal";
import { LedgerStepper, type LedgerTransactionInput } from "@/lib/ledger/stepper";

export type { LedgerTransactionInput } from "@/lib/ledger/stepper";

export type LedgerHolding = {
  accountId: string;
  accountName: string;
  institutionName: string;
  instrumentId: string;
  instrumentName: string;
  symbol?: string | null;
  /** The instrument's trading currency. */
  currency?: string | null;
  quantity: Decimal;
  /**
   * Currency `bookCost` and `averageCost` are denominated in: the currency the purchases
   * were paid in. Null when purchases of one holding were paid in different currencies, in
   * which case the cost figures are not a meaningful single-currency total.
   */
  costCurrency: string | null;
  bookCost: Decimal;
  averageCost: Decimal;
};

export type LedgerCash = {
  accountId: string;
  accountName: string;
  currency: string;
  balance: Decimal;
};

/**
 * Derives holdings and cash from transactions already ordered by trade date.
 *
 * `amount` is the net cash movement (fees and taxes are inside it), and each cash leg is
 * counted in the currency the broker settled it in; see `settledCash()`. The per-transaction
 * rules live in `LedgerStepper`, which the valuation engine drives day by day.
 */
export function computeLedgerHoldings(transactions: LedgerTransactionInput[]) {
  const stepper = new LedgerStepper();
  for (const tx of transactions) stepper.apply(tx);

  const holdings: LedgerHolding[] = [];
  for (const position of stepper.positions()) {
    if (position.quantity.isZero()) continue;
    holdings.push({
      accountId: position.accountId,
      accountName: position.accountName,
      institutionName: position.institutionName,
      instrumentId: position.instrumentId,
      instrumentName: position.instrumentName,
      symbol: position.symbol,
      currency: position.currency,
      quantity: position.quantity,
      costCurrency: position.costCurrency,
      bookCost: position.bookCost,
      averageCost: position.averageCost
    });
  }

  const cash: LedgerCash[] = [];
  for (const balance of stepper.cashBalances()) {
    if (balance.balance.isZero()) continue;
    cash.push({
      accountId: balance.accountId,
      accountName: balance.accountName,
      currency: balance.currency,
      balance: balance.balance
    });
  }

  return { holdings, cash };
}

export async function getLedgerHoldings(prisma: PrismaClient, userId: string) {
  const transactions = await prisma.transaction.findMany({
    where: { userId },
    include: {
      account: { include: { institution: true } },
      instrument: true
    },
    orderBy: [{ tradeDate: "asc" }, { createdAt: "asc" }]
  });

  return computeLedgerHoldings(transactions);
}
