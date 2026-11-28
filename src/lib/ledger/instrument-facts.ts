/**
 * The signed-in user's instrument facts for symbol resolution (`src/lib/market-data/facts.ts`),
 * read through the ledger loader. Market-data code never reads a user's rows; the request
 * that needs resolution (an import's follow-up, the prepare route, an unlocked script) loads
 * them here and passes them in.
 */
import type { PrismaClient } from "@prisma/client";
import { buildInstrumentFacts, type InstrumentFacts } from "@/lib/market-data/facts";
import { computeLedgerHoldings, loadLedgerInputs } from "@/lib/ledger/holdings";
import type { VaultContext } from "@/lib/vault/context";

export async function loadUserInstrumentFacts(prisma: PrismaClient, vault: VaultContext): Promise<Map<string, InstrumentFacts>> {
  const { transactions, inputs, catalogue } = await loadLedgerInputs(prisma, vault);
  const { holdings } = computeLedgerHoldings(inputs);
  return buildInstrumentFacts(transactions, [...catalogue.values()], new Set(holdings.map((holding) => holding.instrumentId)));
}
