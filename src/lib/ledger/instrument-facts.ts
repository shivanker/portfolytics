/**
 * The signed-in user's instrument facts for symbol resolution (`src/lib/market-data/facts.ts`),
 * read through the ledger loader. Market-data code never reads a user's rows; the request
 * that needs resolution (an import's follow-up, the prepare route, an unlocked script) loads
 * them here and passes them in. The instruments carry the ISIN and FIGI the shared catalogue knows,
 * its canonical aliases included (`withCanonicalIdentifiers`).
 *
 * Each instrument's market link revision is read before its identifiers (`linkRevision`): an
 * import that learns an identifier afterwards increments the revision (`markMarketLinkDue`), so a
 * resolution built on these facts does not publish over it.
 */
import type { PrismaClient } from "@prisma/client";
import { buildInstrumentFacts, canonicalIdentifiers, type InstrumentFacts } from "@/lib/market-data/facts";
import { computeLedgerHoldings, loadLedgerInputs } from "@/lib/ledger/holdings";
import type { VaultContext } from "@/lib/vault/context";

export async function loadUserInstrumentFacts(prisma: PrismaClient, vault: VaultContext): Promise<Map<string, InstrumentFacts>> {
  const { transactions, inputs, catalogue } = await loadLedgerInputs(prisma, vault);
  const { holdings } = computeLedgerHoldings(inputs);
  const facts = buildInstrumentFacts(transactions, [...catalogue.values()], new Set(holdings.map((holding) => holding.instrumentId)));
  if (facts.size === 0) return facts;
  const ids = [...facts.keys()];
  // The revision first, then the identifiers: anything learned after this read is a later revision.
  const links = await prisma.instrumentMarketLink.findMany({ where: { instrumentId: { in: ids } }, select: { instrumentId: true, revision: true } });
  const revisions = new Map(links.map((link) => [link.instrumentId, link.revision]));
  // The shared catalogue's ISIN and FIGI, column and canonical aliases, read after the revision:
  // an identifier learned after the instrument was created is an alias, not its column, and
  // resolution must search by it too.
  const [columns, aliases] = await Promise.all([
    prisma.instrument.findMany({ where: { id: { in: ids } }, select: { id: true, isin: true, figi: true } }),
    prisma.instrumentAlias.findMany({
      where: { instrumentId: { in: ids }, source: "canonical", aliasType: { in: ["isin", "figi", "ISIN", "FIGI"] } },
      select: { instrumentId: true, aliasType: true, aliasValue: true }
    })
  ]);
  const columnsById = new Map(columns.map((row) => [row.id, row]));
  for (const entry of facts.values()) {
    const column = columnsById.get(entry.instrument.id);
    const known = canonicalIdentifiers({ ...entry.instrument, isin: column ? column.isin : entry.instrument.isin, figi: column ? column.figi : entry.instrument.figi }, aliases);
    entry.instrument = known.instrument;
    entry.identifiersFromAliases = known.fromAliases;
    entry.linkRevision = revisions.get(entry.instrument.id) ?? null;
  }
  return facts;
}
