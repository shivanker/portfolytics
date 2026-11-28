import type { Prisma } from "@prisma/client";
import type { CanonicalAccount } from "@/lib/ledger/types";
import type { VaultContext } from "@/lib/vault/context";
import { getAccounts, upsertImportedAccount, type VaultAccount } from "@/lib/vault/repos/accounts";
import type { Db } from "@/lib/vault/rows";

/** The ledger account key: `<institution slug>:<durable key>`, unique per user. */
export function ledgerAccountKey(account: Pick<CanonicalAccount, "institutionSlug" | "durableKey">): string {
  return `${account.institutionSlug}:${account.durableKey}`;
}

/**
 * The user's ledger account for an imported account: created on first sight, otherwise its
 * descriptive fields are updated (never re-keyed; a source without a wrapper type keeps the
 * stored one). Nothing is added to the shared institution catalogue: a broker outside it
 * exists only as the slug sealed in the account's payload (src/lib/ledger/institutions.ts).
 */
export async function resolveAccount(tx: Prisma.TransactionClient, vault: VaultContext, account: CanonicalAccount): Promise<VaultAccount> {
  return upsertImportedAccount(tx, vault, {
    institutionSlug: account.institutionSlug,
    durableKey: ledgerAccountKey({ institutionSlug: account.institutionSlug, durableKey: account.durableKey }),
    name: account.name,
    accountType: account.accountType,
    currency: account.currency,
    externalId: account.externalId,
    brokerAccountRef: account.brokerAccountRef
  });
}

/**
 * Orders account names as the database's `ORDER BY name` did before names were encrypted:
 * by UTF-16 code unit, which is what the development and test databases' collation gives.
 */
export function compareNames(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** An account as API responses and exports show it (decrypted; ids and descriptive fields). */
export type AccountView = Omit<VaultAccount, "userId">;

export function accountView(account: VaultAccount): AccountView {
  const { userId: _userId, ...view } = account;
  void _userId;
  return view;
}

/** Attaches each row's decrypted account (`account`), looked up once per account id. */
export async function withAccounts<T extends { accountId: string }>(db: Db, vault: VaultContext, rows: T[]): Promise<Array<T & { account: AccountView | null }>> {
  const accounts = new Map((await getAccounts(db, vault, rows.map((row) => row.accountId))).map((account) => [account.id, accountView(account)]));
  return rows.map((row) => ({ ...row, account: accounts.get(row.accountId) ?? null }));
}
