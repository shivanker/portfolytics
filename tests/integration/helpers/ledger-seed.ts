/**
 * Seeds a synthetic user's ledger rows through the vault repositories, so integration tests
 * create rows exactly as the application stores them (encrypted, with their blind indexes).
 */
import { TransactionSource, type AccountType, type Prisma, type PrismaClient, type TransactionType } from "@prisma/client";
import type { VaultContext } from "@/lib/vault/context";
import { upsertImportedAccount, type VaultAccount } from "@/lib/vault/repos/accounts";
import { createImportBatch, markImportCommitted } from "@/lib/vault/repos/import-batches";
import { insertTransactions } from "@/lib/vault/repos/transactions";

export type AccountSeed = {
  /** The institution's slug; create the `Institution` row first when its name matters. */
  institutionSlug: string;
  name: string;
  accountType?: AccountType;
  currency?: string;
  /** The ledger account key (stored as given). */
  durableKey: string;
};

export async function seedAccount(prisma: PrismaClient | Prisma.TransactionClient, vault: VaultContext, seed: AccountSeed): Promise<VaultAccount> {
  const create = (tx: Prisma.TransactionClient) =>
    upsertImportedAccount(tx, vault, {
      institutionSlug: seed.institutionSlug,
      durableKey: seed.durableKey,
      name: seed.name,
      accountType: seed.accountType,
      currency: seed.currency
    });
  return "$transaction" in prisma ? prisma.$transaction(create) : create(prisma);
}

export type TransactionSeed = {
  accountId: string;
  instrumentId?: string | null;
  importBatchId?: string | null;
  rawPayloadId?: string | null;
  source?: TransactionSource;
  type: TransactionType;
  tradeDate: Date;
  settleDate?: Date | null;
  currency: string;
  quantity?: string | null;
  price?: string | null;
  /** The currency `price` is quoted in when it is not `currency` (a Trading 212 foreign share). */
  priceCurrency?: string | null;
  amount: string;
  fees?: string;
  taxes?: string;
  fxRate?: string | null;
  externalId?: string | null;
  description?: string | null;
  /** Any unique string per account; the stored import identity is its blind index. */
  dedupKey: string;
};

/** Inserts the user's transactions in the order given and returns their ids in that order. */
export async function seedTransactions(prisma: PrismaClient, vault: VaultContext, seeds: TransactionSeed[]): Promise<string[]> {
  return insertTransactions(
    prisma,
    vault,
    seeds.map((seed) => ({ ...seed, source: seed.source ?? TransactionSource.MANUAL, fees: seed.fees ?? "0", taxes: seed.taxes ?? "0" }))
  );
}

export async function seedTransaction(prisma: PrismaClient, vault: VaultContext, seed: TransactionSeed): Promise<{ id: string }> {
  const [id] = await seedTransactions(prisma, vault, [seed]);
  return { id };
}

/** An empty committed import batch over the given raw payload (for rows seeded into it). */
export async function seedCommittedBatch(prisma: PrismaClient, vault: VaultContext, rawPayloadId: string, source: TransactionSource = TransactionSource.CSV) {
  const zero = { insertedCount: 0, duplicateCount: 0, conflictCount: 0, errorCount: 0 };
  const batch = await createImportBatch(prisma, vault, { rawPayloadId, source, filename: null, counts: zero, rows: [] });
  await markImportCommitted(prisma, vault, batch.id, zero);
  return batch;
}
