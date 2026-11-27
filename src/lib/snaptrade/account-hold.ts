import type { PrismaClient } from "@prisma/client";
import type { SnapTradeAccountIdentity } from "@/lib/snaptrade/mapping";

/**
 * Operator switch for linking a new broker under supervision. While
 * SNAPTRADE_HOLD_NEW_ACCOUNTS is on, an account SnapTrade reports that the ledger does not
 * hold yet is left out of the sync: no ledger account is created, no data is requested for
 * it, and it does not count toward provider readiness. Accounts already in the ledger keep
 * syncing. Turn it off to admit the new accounts on the next sync.
 *
 * It must be off for a user's first sync, which is what creates their accounts.
 */
export function holdNewSnapTradeAccounts(
  env: Record<string, string | undefined> = process.env
): boolean {
  return ["1", "true"].includes((env.SNAPTRADE_HOLD_NEW_ACCOUNTS ?? "").trim().toLowerCase());
}

/** The durable keys a SnapTrade account may be stored under, in priority order. */
export function storedDurableKeys(identity: SnapTradeAccountIdentity): string[] {
  return identity.candidates.map((candidate) => `${identity.institutionSlug}:${candidate}`);
}

/** Splits SnapTrade accounts into those the user's ledger already holds and the rest. */
export async function splitHeldAccounts<T extends { identity: SnapTradeAccountIdentity }>(
  prisma: PrismaClient,
  userId: string,
  entries: T[]
): Promise<{ admitted: T[]; held: T[] }> {
  const known = new Set(
    (
      await prisma.account.findMany({
        where: { userId, durableKey: { in: entries.flatMap((entry) => storedDurableKeys(entry.identity)) } },
        select: { durableKey: true }
      })
    ).map((account) => account.durableKey)
  );
  const admitted: T[] = [];
  const held: T[] = [];
  for (const entry of entries) {
    (storedDurableKeys(entry.identity).some((key) => known.has(key)) ? admitted : held).push(entry);
  }
  return { admitted, held };
}
