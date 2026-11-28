/**
 * Seeds a synthetic user's ledger rows through the vault repositories, so integration tests
 * create rows exactly as the application stores them (encrypted, with their blind indexes).
 */
import { TransactionSource, type AccountType, type Prisma, type PrismaClient, type TransactionType } from "@prisma/client";
import type { VaultContext } from "@/lib/vault/context";
import { upsertImportedAccount, type VaultAccount } from "@/lib/vault/repos/accounts";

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
  const ids: string[] = [];
  for (const seed of seeds) {
    const row = await prisma.transaction.create({
      data: {
        userId: vault.userId,
        accountId: seed.accountId,
        instrumentId: seed.instrumentId ?? null,
        importBatchId: seed.importBatchId ?? null,
        rawPayloadId: seed.rawPayloadId ?? null,
        source: seed.source ?? TransactionSource.MANUAL,
        type: seed.type,
        tradeDate: seed.tradeDate,
        settleDate: seed.settleDate ?? null,
        currency: seed.currency,
        quantity: seed.quantity ?? null,
        price: seed.price ?? null,
        amount: seed.amount,
        fees: seed.fees ?? "0",
        taxes: seed.taxes ?? "0",
        fxRate: seed.fxRate ?? null,
        externalId: seed.externalId ?? null,
        description: seed.description ?? null,
        dedupKey: seed.dedupKey
      },
      select: { id: true }
    });
    ids.push(row.id);
  }
  return ids;
}

export async function seedTransaction(prisma: PrismaClient, vault: VaultContext, seed: TransactionSeed): Promise<{ id: string }> {
  const [id] = await seedTransactions(prisma, vault, [seed]);
  return { id };
}
