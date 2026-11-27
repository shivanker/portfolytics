import {
  AccountType,
  ConnectionMethod,
  ConnectionStatus,
  Prisma,
  RawPayloadKind,
  ReplayStatus,
  SyncRunStatus,
  TransactionSource,
  type Account,
  type PrismaClient
} from "@prisma/client";
import { D } from "@/lib/decimal";
import { commitImportBatch, createImportPreview, withSerializableRetry } from "@/lib/ledger/ingestion";
import { resolveInstrument } from "@/lib/ledger/instruments";
import { storeBrokerSnapshots, type PositionSnapshotInput } from "@/lib/ledger/snapshots";
import type { CanonicalAccount, IngestionCounts } from "@/lib/ledger/types";
import { storeRawPayload } from "@/lib/raw-payloads";
import { holdNewSnapTradeAccounts, splitHeldAccounts, storedDurableKeys } from "@/lib/snaptrade/account-hold";
import { shouldSkipSnapTradeSync } from "@/lib/snaptrade/sync-policy";
import {
  isSnapTradeAuthError,
  listSnapTradeAccountActivitiesRaw,
  listSnapTradeAccountBalancesRaw,
  listSnapTradeAccountPositionsRaw,
  listSnapTradeAccountsRaw,
  type SnapTradeCredentials,
  type SnapTradeRawResponse,
  type SnapTradeUserAuth
} from "@/lib/snaptrade/client";
import {
  SNAPTRADE_PROVIDER,
  SnapTradeEvidenceError,
  deriveSnapTradeAccountIdentity,
  mapSnapTradeActivity,
  mapSnapTradeBalances,
  mapSnapTradePositions,
  parseSnapTradeJson,
  snapTradeAccountsResponseSchema,
  snapTradeActivitiesPageSchema,
  snapTradeBalancesResponseSchema,
  snapTradePositionsResponseSchema,
  toReportingDate,
  type SnapTradeAccountIdentity
} from "@/lib/snaptrade/mapping";

export const ACTIVITY_PAGE_LIMIT = 1000;
export const MAX_ACTIVITY_PAGES_PER_ACCOUNT = 50;
export const ACTIVITY_WATERMARK_OVERLAP_DAYS = 7;
export { MIN_SYNC_INTERVAL_MS } from "@/lib/snaptrade/sync-policy";

export type SnapTradeFetcher = {
  listAccounts(): Promise<SnapTradeRawResponse>;
  listActivities(
    accountId: string,
    params: { startDate?: string; offset: number; limit: number }
  ): Promise<SnapTradeRawResponse>;
  listPositions(accountId: string): Promise<SnapTradeRawResponse>;
  listBalances(accountId: string): Promise<SnapTradeRawResponse>;
};

export function buildSnapTradeFetcher(
  credentials: SnapTradeCredentials,
  auth: SnapTradeUserAuth
): SnapTradeFetcher {
  return {
    listAccounts: () => listSnapTradeAccountsRaw({ credentials, auth }),
    listActivities: (accountId, params) =>
      listSnapTradeAccountActivitiesRaw({ credentials, auth, accountId, ...params }),
    listPositions: (accountId) => listSnapTradeAccountPositionsRaw({ credentials, auth, accountId }),
    listBalances: (accountId) => listSnapTradeAccountBalancesRaw({ credentials, auth, accountId })
  };
}

type ProviderRequestRecord = {
  endpoint: string;
  snapTradeAccountId?: string;
  offset?: number;
  requestId: string | null;
};

type SyncCursorAccountState = {
  activitiesSyncedThrough?: string;
  snapTradeAccountId?: string;
};

type SyncCursor = {
  version: 1;
  accounts: Record<string, SyncCursorAccountState>;
};

export type SnapTradeSyncOutcome = {
  status: SyncRunStatus;
  skipped: boolean;
  counts: IngestionCounts;
  cursorBefore: Prisma.JsonValue | null;
  cursorAfter: Prisma.JsonValue | null;
  providerRequestIds: ProviderRequestRecord[];
  errors: string[];
  authFailure: boolean;
  /** Accounts left out because the ledger does not hold them and the hold switch is on. */
  heldAccounts?: number;
};

function boundedErrorMessage(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message.length > 500 ? `${message.slice(0, 497)}...` : message;
}

function normalizeCursor(value: Prisma.JsonValue | null): SyncCursor {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    const accounts = (value as { accounts?: unknown }).accounts;
    if (accounts && typeof accounts === "object" && !Array.isArray(accounts)) {
      return { version: 1, accounts: { ...(accounts as Record<string, SyncCursorAccountState>) } };
    }
  }
  return { version: 1, accounts: {} };
}

function parseInstant(value: string | null | undefined): Date | null {
  if (!value) return null;
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

async function markPayloadFailed(
  prisma: PrismaClient,
  userId: string,
  rawPayloadId: string,
  error: unknown
) {
  await prisma.rawPayload.updateMany({
    where: { id: rawPayloadId, userId, replayStatus: ReplayStatus.PENDING },
    data: { replayStatus: ReplayStatus.FAILED, errorMessage: boundedErrorMessage(error) }
  });
}

type MappedAccountContext = {
  account: Account;
  identity: SnapTradeAccountIdentity;
  canonicalAccount: CanonicalAccount;
  snapTradeAccountId: string;
};

async function mapSnapTradeAccountsToLedger(params: {
  prisma: PrismaClient;
  userId: string;
  connectionId: string;
  identities: Array<{ identity: SnapTradeAccountIdentity; snapTradeAccountId: string }>;
  errors: string[];
}): Promise<MappedAccountContext[]> {
  const { prisma, userId, connectionId, identities, errors } = params;
  const contexts: MappedAccountContext[] = [];
  const claimedAccountIds = new Map<string, string>();

  for (const { identity, snapTradeAccountId } of identities) {
    const storedCandidates = storedDurableKeys(identity);
    const matches = await prisma.account.findMany({
      where: { userId, durableKey: { in: storedCandidates } }
    });

    if (matches.length > 1) {
      errors.push(
        `SnapTrade account ${snapTradeAccountId} matches multiple ledger accounts (${matches
          .map((match) => match.durableKey)
          .join(", ")}); refusing to merge automatically`
      );
      continue;
    }

    let account: Account;
    if (matches.length === 1) {
      const match = matches[0];
      const alreadyClaimedBy = claimedAccountIds.get(match.id);
      if (alreadyClaimedBy) {
        errors.push(
          `SnapTrade accounts ${alreadyClaimedBy} and ${snapTradeAccountId} both map to ledger account ${match.durableKey}; refusing to merge automatically`
        );
        continue;
      }
      account = await prisma.account.update({
        where: { id: match.id },
        data: {
          name: identity.canonical.name,
          currency: identity.canonical.currency ?? match.currency,
          externalId: identity.canonical.externalId,
          brokerAccountRef: identity.canonical.brokerAccountRef ?? match.brokerAccountRef,
          accountType: identity.canonical.accountType ?? match.accountType,
          connectionId,
          isActive: true
        }
      });
    } else {
      const institution = await prisma.institution.upsert({
        where: { slug: identity.institutionSlug },
        update: {},
        create: {
          slug: identity.institutionSlug,
          name: identity.institutionName
        }
      });
      account = await prisma.account.create({
        data: {
          userId,
          institutionId: institution.id,
          connectionId,
          name: identity.canonical.name,
          accountType: identity.canonical.accountType ?? AccountType.OTHER,
          currency: identity.canonical.currency,
          durableKey: storedCandidates[0],
          externalId: identity.canonical.externalId,
          brokerAccountRef: identity.canonical.brokerAccountRef
        }
      });
    }

    claimedAccountIds.set(account.id, snapTradeAccountId);
    const rawDurableKey = account.durableKey.startsWith(`${identity.institutionSlug}:`)
      ? account.durableKey.slice(identity.institutionSlug.length + 1)
      : account.durableKey;

    contexts.push({
      account,
      identity,
      snapTradeAccountId,
      canonicalAccount: {
        ...identity.canonical,
        durableKey: rawDurableKey,
        accountType: identity.canonical.accountType ?? account.accountType
      }
    });
  }

  return contexts;
}

async function syncAccountActivities(params: {
  prisma: PrismaClient;
  userId: string;
  connectionId: string;
  syncRunId: string;
  fetcher: SnapTradeFetcher;
  context: MappedAccountContext;
  cursor: SyncCursor;
  counts: IngestionCounts;
  requestLog: ProviderRequestRecord[];
  now: () => Date;
}) {
  const { prisma, userId, connectionId, syncRunId, fetcher, context, cursor, counts, requestLog, now } =
    params;
  const accountKey = context.account.durableKey;
  const accountCursor = cursor.accounts[accountKey] ?? {};

  let startDate: string | undefined;
  const watermark = parseInstant(accountCursor.activitiesSyncedThrough);
  if (watermark) {
    const overlapStart = new Date(
      watermark.getTime() - ACTIVITY_WATERMARK_OVERLAP_DAYS * 24 * 60 * 60 * 1000
    );
    startDate = toReportingDate(overlapStart);
  }

  let offset = 0;
  let pages = 0;
  let finished = false;
  while (pages < MAX_ACTIVITY_PAGES_PER_ACCOUNT) {
    const response = await fetcher.listActivities(context.snapTradeAccountId, {
      startDate,
      offset,
      limit: ACTIVITY_PAGE_LIMIT
    });
    requestLog.push({
      endpoint: "activities",
      snapTradeAccountId: context.snapTradeAccountId,
      offset,
      requestId: response.requestId
    });

    const payload = await storeRawPayload({
      prisma,
      userId,
      connectionId,
      syncRunId,
      kind: RawPayloadKind.API_JSON,
      provider: SNAPTRADE_PROVIDER,
      sourceRef: `snaptrade:activities:${context.snapTradeAccountId}:${offset}`,
      content: response.body,
      metadata: {
        endpoint: "activities",
        snapTradeAccountId: context.snapTradeAccountId,
        accountId: context.account.id,
        offset,
        startDate: startDate ?? null,
        requestId: response.requestId
      }
    });

    let page;
    try {
      page = snapTradeActivitiesPageSchema.parse(parseSnapTradeJson(response.body));
    } catch (error) {
      await markPayloadFailed(prisma, userId, payload.id, error);
      throw error;
    }

    const transactions = page.data.map((activity) =>
      mapSnapTradeActivity(activity, context.canonicalAccount)
    );
    let committed;
    try {
      const preview = await createImportPreview({
        prisma,
        userId,
        connectionId,
        rawPayloadId: payload.id,
        provider: SNAPTRADE_PROVIDER,
        source: TransactionSource.SNAPTRADE,
        transactions
      });
      committed = await commitImportBatch(prisma, userId, preview.id);
    } catch (error) {
      // A pre-claim failure leaves the payload PENDING; a commit failure leaves it
      // claimed with a STAGED, reviewable batch. The PENDING guard keeps both honest.
      await markPayloadFailed(prisma, userId, payload.id, error);
      throw error;
    }
    counts.inserted += committed.insertedCount;
    counts.skipped += committed.skippedCount;
    counts.duplicate += committed.duplicateCount;
    counts.conflict += committed.conflictCount;
    counts.error += committed.errorCount;

    pages += 1;
    offset += page.data.length;
    const total = page.pagination?.total;
    // Trust the provider's reported total when present: a page shorter than the
    // requested limit does not prove the history is exhausted.
    if (total !== undefined) {
      if (offset >= total) {
        finished = true;
        break;
      }
      if (page.data.length === 0) {
        throw new SnapTradeEvidenceError(
          `Activities for account ${context.snapTradeAccountId} returned an empty page at offset ${offset} before the reported total ${total}; watermark not advanced`
        );
      }
    } else if (page.data.length < ACTIVITY_PAGE_LIMIT) {
      finished = true;
      break;
    }
  }

  if (!finished) {
    throw new SnapTradeEvidenceError(
      `Activities for account ${context.snapTradeAccountId} exceeded ${MAX_ACTIVITY_PAGES_PER_ACCOUNT} pages; watermark not advanced`
    );
  }

  // Advance the watermark only to a point SnapTrade itself reports as synced,
  // so data the provider has not ingested yet is re-requested next run.
  const syncedThrough = parseInstant(context.identity.transactionsSyncedThrough);
  if (syncedThrough) {
    const target = syncedThrough.getTime() < now().getTime() ? syncedThrough : now();
    cursor.accounts[accountKey] = {
      ...accountCursor,
      activitiesSyncedThrough: toReportingDate(target),
      snapTradeAccountId: context.snapTradeAccountId
    };
  } else {
    cursor.accounts[accountKey] = {
      ...accountCursor,
      snapTradeAccountId: context.snapTradeAccountId
    };
  }
}

async function syncAccountPositions(params: {
  prisma: PrismaClient;
  userId: string;
  connectionId: string;
  syncRunId: string;
  fetcher: SnapTradeFetcher;
  context: MappedAccountContext;
  requestLog: ProviderRequestRecord[];
}) {
  const { prisma, userId, connectionId, syncRunId, fetcher, context, requestLog } = params;

  const response = await fetcher.listPositions(context.snapTradeAccountId);
  requestLog.push({
    endpoint: "positions",
    snapTradeAccountId: context.snapTradeAccountId,
    requestId: response.requestId
  });

  const payload = await storeRawPayload({
    prisma,
    userId,
    connectionId,
    syncRunId,
    kind: RawPayloadKind.API_JSON,
    provider: SNAPTRADE_PROVIDER,
    sourceRef: `snaptrade:positions:${context.snapTradeAccountId}`,
    content: response.body,
    metadata: {
      endpoint: "positions",
      snapTradeAccountId: context.snapTradeAccountId,
      accountId: context.account.id,
      requestId: response.requestId
    }
  });

  try {
    const parsed = snapTradePositionsResponseSchema.parse(parseSnapTradeJson(response.body));
    const mapped = mapSnapTradePositions(parsed);

    const resolvedRows = await withSerializableRetry(prisma, async (tx) => {
      const rows: Array<{ instrumentId: string; quantity: string; marketValue?: string; currency?: string }> = [];
      for (const row of mapped.rows) {
        const instrument = await resolveInstrument(tx, row.identity);
        if (!instrument) {
          throw new SnapTradeEvidenceError("Position row resolved to no instrument");
        }
        rows.push({
          instrumentId: instrument.id,
          quantity: row.quantity,
          marketValue: row.marketValue,
          currency: row.currency
        });
      }
      return rows;
    });

    const aggregated = new Map<
      string,
      { quantity: ReturnType<typeof D>; marketValue: ReturnType<typeof D> | null; currency: string | null }
    >();
    for (const row of resolvedRows) {
      const existing = aggregated.get(row.instrumentId);
      if (!existing) {
        aggregated.set(row.instrumentId, {
          quantity: D(row.quantity),
          marketValue: row.marketValue !== undefined ? D(row.marketValue) : null,
          currency: row.currency ?? null
        });
        continue;
      }
      existing.quantity = existing.quantity.plus(D(row.quantity));
      if (
        existing.marketValue !== null &&
        row.marketValue !== undefined &&
        existing.currency !== null &&
        existing.currency === (row.currency ?? null)
      ) {
        existing.marketValue = existing.marketValue.plus(D(row.marketValue));
      } else {
        existing.marketValue = null;
        existing.currency = null;
      }
    }

    const positions: PositionSnapshotInput[] = [...aggregated.entries()].map(
      ([instrumentId, value]) => ({
        instrumentId,
        quantity: value.quantity.toString(),
        marketValue: value.marketValue === null ? null : value.marketValue.toString(),
        currency: value.currency
      })
    );

    await storeBrokerSnapshots({
      prisma,
      userId,
      rawPayloadId: payload.id,
      provider: SNAPTRADE_PROVIDER,
      source: TransactionSource.SNAPTRADE,
      accountId: context.account.id,
      asOf: mapped.asOf,
      positionsComplete: true,
      cashComplete: false,
      positions,
      cashBalances: []
    });
  } catch (error) {
    await markPayloadFailed(prisma, userId, payload.id, error);
    throw error;
  }
}

async function syncAccountBalances(params: {
  prisma: PrismaClient;
  userId: string;
  connectionId: string;
  syncRunId: string;
  fetcher: SnapTradeFetcher;
  context: MappedAccountContext;
  requestLog: ProviderRequestRecord[];
  now: () => Date;
}) {
  const { prisma, userId, connectionId, syncRunId, fetcher, context, requestLog, now } = params;

  const response = await fetcher.listBalances(context.snapTradeAccountId);
  requestLog.push({
    endpoint: "balances",
    snapTradeAccountId: context.snapTradeAccountId,
    requestId: response.requestId
  });

  const payload = await storeRawPayload({
    prisma,
    userId,
    connectionId,
    syncRunId,
    kind: RawPayloadKind.API_JSON,
    provider: SNAPTRADE_PROVIDER,
    sourceRef: `snaptrade:balances:${context.snapTradeAccountId}`,
    content: response.body,
    metadata: {
      endpoint: "balances",
      snapTradeAccountId: context.snapTradeAccountId,
      accountId: context.account.id,
      requestId: response.requestId
    }
  });

  try {
    const parsed = snapTradeBalancesResponseSchema.parse(parseSnapTradeJson(response.body));
    const cashBalances = mapSnapTradeBalances(parsed);
    const asOf = parseInstant(context.identity.holdingsAsOf) ?? now();

    await storeBrokerSnapshots({
      prisma,
      userId,
      rawPayloadId: payload.id,
      provider: SNAPTRADE_PROVIDER,
      source: TransactionSource.SNAPTRADE,
      accountId: context.account.id,
      asOf,
      positionsComplete: false,
      cashComplete: true,
      positions: [],
      cashBalances
    });
  } catch (error) {
    await markPayloadFailed(prisma, userId, payload.id, error);
    throw error;
  }
}

export async function runSnapTradeLiveSync(params: {
  prisma: PrismaClient;
  userId: string;
  connectionId: string;
  syncRunId: string;
  fetcher: SnapTradeFetcher;
  force?: boolean;
  /** Defaults to the SNAPTRADE_HOLD_NEW_ACCOUNTS operator switch. */
  holdNewAccounts?: boolean;
  now?: () => Date;
}): Promise<SnapTradeSyncOutcome> {
  const { prisma, userId, connectionId, syncRunId, fetcher } = params;
  const now = params.now ?? (() => new Date());

  const connection = await prisma.brokerConnection.findFirst({
    where: { id: connectionId, userId }
  });
  if (!connection) {
    throw Object.assign(new Error("Broker connection not found"), { status: 404 });
  }
  if (connection.method !== ConnectionMethod.SNAPTRADE) {
    throw Object.assign(new Error("Connection is not a SnapTrade connection"), { status: 400 });
  }

  const cursorBefore = (connection.syncCursor as Prisma.JsonValue | null) ?? null;
  const counts: IngestionCounts = { inserted: 0, skipped: 0, duplicate: 0, conflict: 0, error: 0 };
  const errors: string[] = [];
  const requestLog: ProviderRequestRecord[] = [];

  if (
    !params.force &&
    await shouldSkipSnapTradeSync(prisma, connection, now())
  ) {
    return {
      status: SyncRunStatus.SUCCEEDED,
      skipped: true,
      counts,
      cursorBefore,
      cursorAfter: cursorBefore,
      providerRequestIds: requestLog,
      errors,
      authFailure: false
    };
  }

  const cursor = normalizeCursor(cursorBefore);

  let accountsResponse;
  try {
    accountsResponse = await fetcher.listAccounts();
  } catch (error) {
    return {
      status: SyncRunStatus.FAILED,
      skipped: false,
      counts,
      cursorBefore,
      cursorAfter: cursorBefore,
      providerRequestIds: requestLog,
      errors: [boundedErrorMessage(error)],
      authFailure: isSnapTradeAuthError(error)
    };
  }
  requestLog.push({ endpoint: "accounts", requestId: accountsResponse.requestId });

  const accountsPayload = await storeRawPayload({
    prisma,
    userId,
    connectionId,
    syncRunId,
    kind: RawPayloadKind.API_JSON,
    provider: SNAPTRADE_PROVIDER,
    sourceRef: "snaptrade:accounts",
    content: accountsResponse.body,
    metadata: { endpoint: "accounts", requestId: accountsResponse.requestId }
  });

  let snapTradeAccounts;
  try {
    snapTradeAccounts = snapTradeAccountsResponseSchema.parse(
      parseSnapTradeJson(accountsResponse.body)
    );
    await prisma.rawPayload.updateMany({
      where: { id: accountsPayload.id, userId, replayStatus: ReplayStatus.PENDING },
      data: { replayStatus: ReplayStatus.PARSED, errorMessage: null }
    });
  } catch (error) {
    await markPayloadFailed(prisma, userId, accountsPayload.id, error);
    return {
      status: SyncRunStatus.FAILED,
      skipped: false,
      counts,
      cursorBefore,
      cursorAfter: cursorBefore,
      providerRequestIds: requestLog,
      errors: [boundedErrorMessage(error)],
      authFailure: false
    };
  }

  let identities = snapTradeAccounts
    .map((account) => ({
      identity: deriveSnapTradeAccountIdentity(account),
      snapTradeAccountId: account.id
    }))
    .filter(({ identity, snapTradeAccountId }) => {
      if (identity.category && identity.category !== "INVESTMENT") {
        console.log(
          `Skipping SnapTrade account ${snapTradeAccountId}: category ${identity.category} is not an investment account`
        );
        return false;
      }
      return true;
    });

  let heldAccounts = 0;
  if (params.holdNewAccounts ?? holdNewSnapTradeAccounts()) {
    const { admitted, held } = await splitHeldAccounts(prisma, userId, identities);
    for (const { identity, snapTradeAccountId } of held) {
      console.log(
        `Holding SnapTrade account ${snapTradeAccountId} (${identity.institutionSlug}): it is not in the ledger and SNAPTRADE_HOLD_NEW_ACCOUNTS is on`
      );
    }
    heldAccounts = held.length;
    identities = admitted;
  }

  const contexts = await mapSnapTradeAccountsToLedger({
    prisma,
    userId,
    connectionId,
    identities,
    errors
  });

  let authFailure = false;
  for (const context of contexts) {
    try {
      await syncAccountActivities({
        prisma,
        userId,
        connectionId,
        syncRunId,
        fetcher,
        context,
        cursor,
        counts,
        requestLog,
        now
      });
    } catch (error) {
      errors.push(
        `activities:${context.snapTradeAccountId}: ${boundedErrorMessage(error)}`
      );
      if (isSnapTradeAuthError(error)) {
        authFailure = true;
        break;
      }
    }

    if (!context.identity.holdingsEvidenceUsable) {
      console.log(
        `Skipping holdings evidence for SnapTrade account ${context.snapTradeAccountId}: holdings are unavailable or the initial sync has not completed`
      );
      continue;
    }

    try {
      await syncAccountPositions({
        prisma,
        userId,
        connectionId,
        syncRunId,
        fetcher,
        context,
        requestLog
      });
    } catch (error) {
      errors.push(`positions:${context.snapTradeAccountId}: ${boundedErrorMessage(error)}`);
      if (isSnapTradeAuthError(error)) {
        authFailure = true;
        break;
      }
    }

    try {
      await syncAccountBalances({
        prisma,
        userId,
        connectionId,
        syncRunId,
        fetcher,
        context,
        requestLog,
        now
      });
    } catch (error) {
      errors.push(`balances:${context.snapTradeAccountId}: ${boundedErrorMessage(error)}`);
      if (isSnapTradeAuthError(error)) {
        authFailure = true;
        break;
      }
    }
  }

  const cursorAfter = cursor as unknown as Prisma.JsonValue;
  return {
    status: errors.length ? SyncRunStatus.PARTIAL : SyncRunStatus.SUCCEEDED,
    skipped: false,
    counts,
    cursorBefore,
    cursorAfter,
    providerRequestIds: requestLog,
    errors,
    authFailure,
    heldAccounts
  };
}

export async function applySnapTradeSyncOutcome(params: {
  prisma: PrismaClient;
  userId: string;
  connectionId: string;
  syncRunId: string;
  startedAt: Date;
  outcome: SnapTradeSyncOutcome;
}) {
  const { prisma, userId, connectionId, syncRunId, startedAt, outcome } = params;
  const finishedAt = new Date();

  await prisma.syncRun.updateMany({
    where: { id: syncRunId, userId },
    data: {
      status: outcome.status,
      finishedAt,
      durationMs: finishedAt.getTime() - startedAt.getTime(),
      cursorBefore: outcome.cursorBefore === null ? Prisma.DbNull : (outcome.cursorBefore as Prisma.InputJsonValue),
      cursorAfter: outcome.cursorAfter === null ? Prisma.DbNull : (outcome.cursorAfter as Prisma.InputJsonValue),
      providerRequestIds: outcome.providerRequestIds as unknown as Prisma.InputJsonValue,
      insertedCount: outcome.counts.inserted,
      skippedCount: outcome.counts.skipped,
      duplicateCount: outcome.counts.duplicate,
      conflictCount: outcome.counts.conflict,
      errorCount: outcome.counts.error + outcome.errors.length,
      errorMessage: outcome.errors.length
        ? outcome.errors.join(" | ").slice(0, 1000)
        : null
    }
  });

  const connection = await prisma.brokerConnection.findFirst({
    where: { id: connectionId, userId }
  });
  if (!connection || connection.status === ConnectionStatus.DISABLED) return;
  if (outcome.skipped) return;

  if (outcome.status === SyncRunStatus.FAILED) {
    const consecutiveFailures = connection.consecutiveFailures + 1;
    let status = connection.status;
    if (outcome.authFailure) {
      status = ConnectionStatus.BROKEN;
    } else if (
      consecutiveFailures >= 3 &&
      (status === ConnectionStatus.ACTIVE || status === ConnectionStatus.STALE)
    ) {
      status = ConnectionStatus.STALE;
    }
    await prisma.brokerConnection.update({
      where: { id: connection.id },
      data: { consecutiveFailures, status }
    });
    return;
  }

  // A PARTIAL run made progress, so lastSyncedAt and the cursor advance, but
  // it still counts toward staleness so a persistently failing account cannot
  // hide behind a healthy-looking connection.
  const partial = outcome.status === SyncRunStatus.PARTIAL;
  const consecutiveFailures = partial ? connection.consecutiveFailures + 1 : 0;
  const status = outcome.authFailure
    ? ConnectionStatus.BROKEN
    : partial && consecutiveFailures >= 3
      ? ConnectionStatus.STALE
      : ConnectionStatus.ACTIVE;
  await prisma.brokerConnection.update({
    where: { id: connection.id },
    data: {
      status,
      consecutiveFailures,
      lastSyncedAt: finishedAt,
      syncCursor:
        outcome.cursorAfter === null
          ? Prisma.DbNull
          : (outcome.cursorAfter as Prisma.InputJsonValue)
    }
  });
}
