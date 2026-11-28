/**
 * Broker evidence for integration tests, written and read through the vault repository
 * exactly as the application stores it (sealed, with authenticated copies).
 */
import { TransactionSource, type PrismaClient } from "@prisma/client";
import type { VaultContext } from "@/lib/vault/context";
import { insertSnapshotSet, listSnapshotSets, type VaultSnapshotSet } from "@/lib/vault/repos/broker-evidence";

export type SnapshotSetSeed = {
  accountId: string;
  rawPayloadId?: string | null;
  source?: TransactionSource;
  asOf: Date;
  positionsComplete: boolean;
  cashComplete: boolean;
  positions?: Array<{ instrumentId: string; quantity: string; marketValue?: string | null; currency?: string | null }>;
  cashBalances?: Array<{ currency: string; balance: string }>;
  /** Fixed id and creation time, for tie-break tests. */
  id?: string;
  createdAt?: Date;
};

/** Stores one snapshot set without the raw-payload checks of `storeBrokerSnapshots` (a seed, not an upload). */
export async function seedSnapshotSet(prisma: PrismaClient, vault: VaultContext, seed: SnapshotSetSeed): Promise<VaultSnapshotSet> {
  return insertSnapshotSet(
    prisma,
    vault,
    {
      accountId: seed.accountId,
      rawPayloadId: seed.rawPayloadId ?? null,
      source: seed.source ?? TransactionSource.MANUAL,
      asOf: seed.asOf,
      positionsComplete: seed.positionsComplete,
      cashComplete: seed.cashComplete,
      positions: seed.positions ?? [],
      cashBalances: seed.cashBalances ?? []
    },
    { id: seed.id, createdAt: seed.createdAt }
  );
}

/**
 * Snapshot sets, positions, and cash balances stored for the given users (what the former
 * position and cash tables counted). Fails when a set exists that none of the users can open,
 * so a count can never silently miss rows.
 */
export async function evidenceCounts(prisma: PrismaClient, ...vaults: VaultContext[]): Promise<{ sets: number; positions: number; cashBalances: number }> {
  const sets = (await Promise.all(vaults.map((vault) => listSnapshotSets(prisma, vault)))).flat();
  const total = await prisma.brokerSnapshotSet.count();
  if (total !== sets.length) throw new Error(`evidenceCounts: ${total - sets.length} snapshot sets belong to users not given`);
  return {
    sets: sets.length,
    positions: sets.reduce((sum, set) => sum + set.positions.length, 0),
    cashBalances: sets.reduce((sum, set) => sum + set.cashBalances.length, 0)
  };
}
