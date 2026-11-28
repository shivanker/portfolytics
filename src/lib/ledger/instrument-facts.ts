/**
 * The signed-in user's instrument facts for symbol resolution (`src/lib/market-data/facts.ts`),
 * read through the ledger loader. Market-data code never reads a user's rows; the request
 * that needs resolution (an import's follow-up, the prepare route, an unlocked script) loads
 * them here and passes them in.
 */
import type { PrismaClient } from "@prisma/client";
import { buildInstrumentFacts, type InstrumentFacts } from "@/lib/market-data/facts";
import { computeLedgerHoldings } from "@/lib/ledger/holdings";
import { loadAccounts, loadTransactions } from "@/lib/ledger/loader";

export async function loadUserInstrumentFacts(prisma: PrismaClient, userId: string): Promise<Map<string, InstrumentFacts>> {
  const [transactions, accounts] = await Promise.all([loadTransactions(prisma, userId), loadAccounts(prisma, userId)]);
  const ids = [...new Set(transactions.map((tx) => tx.instrumentId).filter((id): id is string => id !== null))];
  // The instrument catalogue is shared reference data.
  const catalogue = ids.length
    ? await prisma.instrument.findMany({
        where: { id: { in: ids } },
        select: { id: true, name: true, symbol: true, exchange: true, currency: true, figi: true, isin: true }
      })
    : [];
  const byId = new Map(catalogue.map((instrument) => [instrument.id, instrument]));
  const accountById = new Map(accounts.map((account) => [account.id, account]));
  const { holdings } = computeLedgerHoldings(
    transactions.map((tx) => {
      const account = accountById.get(tx.accountId)!;
      const instrument = tx.instrumentId ? byId.get(tx.instrumentId) ?? null : null;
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
    })
  );
  return buildInstrumentFacts(transactions, catalogue, new Set(holdings.map((holding) => holding.instrumentId)));
}
