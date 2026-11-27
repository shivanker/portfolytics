import type { PrismaClient } from "@prisma/client";
import { holdNewSnapTradeAccounts, splitHeldAccounts } from "@/lib/snaptrade/account-hold";
import {
  deriveSnapTradeAccountIdentity,
  parseSnapTradeJson,
  snapTradeAccountsResponseSchema
} from "@/lib/snaptrade/mapping";

export type ProviderSyncStatus = {
  checkedAt: string;
  accountCount: number;
  transactionsPending: number;
  holdingsPending: number;
  holdingsUnavailable: number;
};

// Read only retained, successfully parsed account responses. Missing flags do not
// establish readiness, and no financial values or provider identifiers leave here.
// While new accounts are held, only accounts the ledger holds count: a held account's
// pending initial data must not put the accounts that do sync on 15-minute retries.
export async function getProviderSyncStatus(
  prisma: PrismaClient,
  userId: string,
  connectionId: string,
  options: { holdNewAccounts?: boolean } = {}
): Promise<ProviderSyncStatus | null> {
  const payload = await prisma.rawPayload.findFirst({
    where: {
      userId, connectionId, provider: "snaptrade", kind: "API_JSON",
      replayStatus: "PARSED", metadata: { path: ["endpoint"], equals: "accounts" }
    },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    select: { content: true, createdAt: true }
  });
  if (!payload) return null;

  try {
    let accounts = snapTradeAccountsResponseSchema.parse(parseSnapTradeJson(payload.content))
      .filter((account) => !account.account_category || account.account_category === "INVESTMENT");
    if (options.holdNewAccounts ?? holdNewSnapTradeAccounts()) {
      const { admitted } = await splitHeldAccounts(
        prisma,
        userId,
        accounts.map((account) => ({ account, identity: deriveSnapTradeAccountIdentity(account) }))
      );
      accounts = admitted.map((entry) => entry.account);
    }
    return {
      checkedAt: payload.createdAt.toISOString(),
      accountCount: accounts.length,
      transactionsPending: accounts.filter((account) =>
        account.sync_status?.transactions?.initial_sync_completed === false).length,
      holdingsPending: accounts.filter((account) =>
        account.sync_status?.holdings?.initial_sync_completed === false &&
        account.sync_status.holdings.holdings_unavailable !== true).length,
      holdingsUnavailable: accounts.filter((account) =>
        account.sync_status?.holdings?.holdings_unavailable === true).length
    };
  } catch {
    return null;
  }
}

export function isProviderSyncPending(status: ProviderSyncStatus | null): boolean {
  return Boolean(status && (status.transactionsPending > 0 || status.holdingsPending > 0));
}
