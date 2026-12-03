/**
 * The signed-in user's instrument facts for symbol resolution (`src/lib/market-data/facts.ts`),
 * read through the ledger loader. Market-data code never reads a user's rows; the request
 * that needs resolution (an import's follow-up, the prepare route, an unlocked script) loads
 * them here and passes them in. The instruments carry the ISIN and FIGI the shared catalogue knows,
 * its canonical aliases included (`withCanonicalIdentifiers`).
 */
import type { PrismaClient } from "@prisma/client";
import { buildInstrumentFacts, withCanonicalIdentifiers, type InstrumentFacts } from "@/lib/market-data/facts";
import { computeLedgerHoldings, loadLedgerInputs } from "@/lib/ledger/holdings";
import type { VaultContext } from "@/lib/vault/context";

export async function loadUserInstrumentFacts(prisma: PrismaClient, vault: VaultContext): Promise<Map<string, InstrumentFacts>> {
  const { transactions, inputs, catalogue } = await loadLedgerInputs(prisma, vault);
  const { holdings } = computeLedgerHoldings(inputs);
  const facts = buildInstrumentFacts(transactions, [...catalogue.values()], new Set(holdings.map((holding) => holding.instrumentId)));
  // The shared catalogue's canonical ISIN and FIGI aliases: an identifier learned after the
  // instrument was created is an alias, not its column, and resolution must search by it too.
  const aliases = facts.size
    ? await prisma.instrumentAlias.findMany({
        where: { instrumentId: { in: [...facts.keys()] }, source: "canonical", aliasType: { in: ["isin", "figi", "ISIN", "FIGI"] } },
        select: { instrumentId: true, aliasType: true, aliasValue: true }
      })
    : [];
  for (const entry of facts.values()) entry.instrument = withCanonicalIdentifiers(entry.instrument, aliases);
  return facts;
}
