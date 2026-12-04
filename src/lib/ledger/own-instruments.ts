import type { Prisma, PrismaClient } from "@prisma/client";
import type { OwnInstruments } from "@/lib/ledger/instruments";
import type { VaultContext } from "@/lib/vault/context";
import { instrumentsWithTransactions } from "@/lib/vault/repos/transactions";

/**
 * The importing user's answer to "which of these instruments does my ledger already hold?", for
 * the catalogue's lookup (`OwnInstruments`): the instruments one of the user's transactions names,
 * found through the instrument blind index. Answers are remembered for the one call that made
 * this, so a commit asks once per instrument.
 *
 * A commit passes every batch it commits as `exceptBatchIds`: it asks what the ledger held before
 * it, so a row it has just written never settles a tie for a later row of the same commit,
 * whichever of its files that row is in.
 */
export function ownInstruments(db: PrismaClient | Prisma.TransactionClient, vault: VaultContext, options: { exceptBatchIds?: readonly string[] } = {}): OwnInstruments {
  const known = new Map<string, boolean>();
  return async (instrumentIds) => {
    const unknown = [...new Set(instrumentIds)].filter((id) => !known.has(id));
    if (unknown.length) {
      const held = await instrumentsWithTransactions(db, vault, unknown, options);
      for (const id of unknown) known.set(id, held.has(id));
    }
    return new Set(instrumentIds.filter((id) => known.get(id)));
  };
}
