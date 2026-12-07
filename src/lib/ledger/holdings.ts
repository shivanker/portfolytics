import type { Prisma, PrismaClient } from "@prisma/client";
import type { Decimal } from "@/lib/decimal";
import { loadAccounts, loadTransactions, type LoadedTransaction } from "@/lib/ledger/loader";
import { LedgerStepper, type LedgerTransactionInput } from "@/lib/ledger/stepper";
import type { VaultContext } from "@/lib/vault/context";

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
 * Derives holdings and cash from transactions already in ledger order (`compareLedgerOrder`).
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

/**
 * The user's whole ledger as stepper inputs, in ledger order (`compareLedgerOrder`),
 * with account and instrument names joined from the user's accounts and the shared catalogue.
 */
export async function loadLedgerInputs(prisma: PrismaClient | Prisma.TransactionClient, vault: VaultContext): Promise<{ transactions: LoadedTransaction[]; inputs: LedgerTransactionInput[]; catalogue: Map<string, CatalogueInstrument> }> {
  const [transactions, accounts] = await Promise.all([loadTransactions(prisma, vault), loadAccounts(prisma, vault)]);
  const ids = [...new Set(transactions.map((tx) => tx.instrumentId).filter((id): id is string => id !== null))];
  // The instrument catalogue is shared reference data.
  const catalogue = new Map(
    (ids.length
      ? await prisma.instrument.findMany({
          where: { id: { in: ids } },
          select: { id: true, name: true, symbol: true, exchange: true, currency: true, figi: true, isin: true }
        })
      : []
    ).map((instrument) => [instrument.id, instrument])
  );
  const accountById = new Map(accounts.map((account) => [account.id, account]));
  const inputs = transactions.map((tx): LedgerTransactionInput => {
    const account = accountById.get(tx.accountId);
    if (!account) throw new Error("A transaction references an account the user does not own");
    const instrument = tx.instrumentId ? catalogue.get(tx.instrumentId) ?? null : null;
    return {
      accountId: tx.accountId,
      instrumentId: tx.instrumentId,
      type: tx.type,
      currency: tx.currency,
      quantity: tx.quantity,
      price: tx.price,
      amount: tx.amount,
      fees: tx.fees,
      taxes: tx.taxes,
      fxRate: tx.fxRate,
      account: { name: account.name, currency: account.currency, institution: { name: account.institution.name, slug: account.institution.slug } },
      instrument: instrument ? { id: instrument.id, name: instrument.name, symbol: instrument.symbol, currency: instrument.currency } : null
    };
  });
  return { transactions, inputs, catalogue };
}

export type CatalogueInstrument = {
  id: string;
  name: string;
  symbol: string | null;
  exchange: string | null;
  currency: string | null;
  figi: string | null;
  isin: string | null;
};

/** Holdings and cash derived from the user's whole ledger. */
export async function getLedgerHoldings(prisma: PrismaClient, vault: VaultContext) {
  const { inputs } = await loadLedgerInputs(prisma, vault);
  return computeLedgerHoldings(inputs);
}
