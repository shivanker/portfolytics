import {
  ConnectionMethod,
  Prisma,
  RawPayloadKind,
  ReplayStatus,
  TransactionSource,
  type PrismaClient,
} from "@prisma/client";
import { D } from "@/lib/decimal";

type DecimalInput = Prisma.Decimal | string;

export type PositionSnapshotInput = {
  instrumentId: string;
  quantity: DecimalInput;
  marketValue?: DecimalInput | null;
  currency?: string | null;
};

export type CashSnapshotInput = {
  currency: string;
  balance: DecimalInput;
};

const expectedRawKind: Record<TransactionSource, RawPayloadKind> = {
  [TransactionSource.CSV]: RawPayloadKind.CSV_TEXT,
  [TransactionSource.MANUAL]: RawPayloadKind.MANUAL_JSON,
  [TransactionSource.SNAPTRADE]: RawPayloadKind.API_JSON,
};

function unique(values: string[]): string[] {
  return [...new Set(values)];
}

function assertValidDate(value: Date, label: string) {
  if (!(value instanceof Date) || Number.isNaN(value.getTime())) {
    throw Object.assign(new Error(`${label} is invalid`), { status: 400 });
  }
}

function decimalString(value: DecimalInput, label: string): string {
  if (
    typeof value === "number" ||
    (typeof value === "string" && value.trim() === "")
  ) {
    throw Object.assign(
      new Error(`${label} must be provided as an exact decimal string`),
      {
        status: 400,
      },
    );
  }

  try {
    const decimal = D(value);
    if (!decimal.isFinite()) throw new Error("not finite");
    return decimal.toString();
  } catch {
    throw Object.assign(new Error(`${label} is invalid`), { status: 400 });
  }
}

function currencyCode(value: string, label: string): string {
  const normalized = value.trim().toUpperCase();
  if (!normalized) {
    throw Object.assign(new Error(`${label} is required`), { status: 400 });
  }
  return normalized;
}

export async function storeBrokerSnapshots(params: {
  prisma: PrismaClient;
  userId: string;
  rawPayloadId: string;
  provider: string;
  source: TransactionSource;
  accountId: string;
  asOf: Date;
  positionsComplete: boolean;
  cashComplete: boolean;
  positions: PositionSnapshotInput[];
  cashBalances: CashSnapshotInput[];
}) {
  const {
    prisma,
    userId,
    rawPayloadId,
    provider,
    source,
    accountId,
    asOf,
    positionsComplete,
    cashComplete,
    positions,
    cashBalances,
  } = params;

  if (!positionsComplete && !cashComplete) {
    throw Object.assign(new Error("At least one snapshot domain must be complete"), {
      status: 400,
    });
  }
  assertValidDate(asOf, "Snapshot set date");
  if (!positionsComplete && positions.length) {
    throw Object.assign(new Error("Position rows require a complete position set"), {
      status: 400,
    });
  }
  if (!cashComplete && cashBalances.length) {
    throw Object.assign(new Error("Cash rows require a complete cash set"), {
      status: 400,
    });
  }

  return prisma
    .$transaction(async (tx) => {
      const rawPayload = await tx.rawPayload.findFirst({
        where: { id: rawPayloadId, userId },
        include: {
          connection: { select: { userId: true, method: true } },
          importBatch: { select: { id: true } },
          syncRun: { select: { userId: true, connectionId: true } },
          _count: { select: { brokerSnapshotSets: true } },
        },
      });
      if (!rawPayload) {
        throw Object.assign(new Error("Raw payload not found"), { status: 404 });
      }
      if (rawPayload.importBatch) {
        throw Object.assign(
          new Error("Import payloads cannot be used as broker snapshots"),
          {
            status: 409,
          },
        );
      }
      if (
        rawPayload.replayStatus !== ReplayStatus.PENDING ||
        rawPayload._count.brokerSnapshotSets > 0
      ) {
        throw Object.assign(new Error("Raw payload has already been processed"), {
          status: 409,
        });
      }
      if (rawPayload.connection && rawPayload.connection.userId !== userId) {
        throw Object.assign(
          new Error("Raw payload connection belongs to another user"),
          {
            status: 409,
          },
        );
      }
      if (
        rawPayload.syncRun &&
        (rawPayload.syncRun.userId !== userId ||
          (rawPayload.syncRun.connectionId ?? null) !==
            (rawPayload.connectionId ?? null))
      ) {
        throw Object.assign(
          new Error("Raw payload sync context is inconsistent"),
          { status: 409 },
        );
      }
      if (rawPayload.provider !== provider) {
        throw Object.assign(
          new Error("Raw payload provider does not match the snapshots"),
          {
            status: 400,
          },
        );
      }
      if (source === TransactionSource.SNAPTRADE && provider !== "snaptrade") {
        throw Object.assign(
          new Error("SnapTrade snapshots require the snaptrade provider"),
          {
            status: 400,
          },
        );
      }
      if (rawPayload.kind !== expectedRawKind[source]) {
        throw Object.assign(
          new Error("Raw payload kind does not match the snapshot source"),
          {
            status: 400,
          },
        );
      }
      if (source === TransactionSource.SNAPTRADE && !rawPayload.syncRun) {
        throw Object.assign(
          new Error("SnapTrade snapshots must belong to a sync run"),
          {
            status: 400,
          },
        );
      }
      if (
        source === TransactionSource.SNAPTRADE &&
        (!rawPayload.connection ||
          rawPayload.connection.method !== ConnectionMethod.SNAPTRADE)
      ) {
        throw Object.assign(
          new Error("SnapTrade snapshots require a SnapTrade connection"),
          {
            status: 400,
          },
        );
      }
      if (source !== TransactionSource.SNAPTRADE && rawPayload.syncRun) {
        throw Object.assign(
          new Error("Only SnapTrade snapshots can use a sync payload"),
          {
            status: 400,
          },
        );
      }

      const accounts = await tx.account.findMany({
        where: { id: accountId, userId },
        select: { id: true, connectionId: true },
      });
      if (accounts.length !== 1) {
        throw Object.assign(new Error("Account not found"), { status: 404 });
      }
      if (
        (accounts[0].connectionId ?? null) !==
        (rawPayload.connectionId ?? null)
      ) {
        throw Object.assign(
          new Error("Snapshot account connection does not match the raw payload"),
          {
            status: 400,
          },
        );
      }

      const instrumentIds = unique(
        positions.map((position) => position.instrumentId),
      );
      const instrumentCount = instrumentIds.length
        ? await tx.instrument.count({ where: { id: { in: instrumentIds } } })
        : 0;
      if (instrumentCount !== instrumentIds.length) {
        throw Object.assign(new Error("Instrument not found"), { status: 404 });
      }

      const claim = await tx.rawPayload.updateMany({
        where: { id: rawPayloadId, userId, replayStatus: ReplayStatus.PENDING },
        data: { replayStatus: ReplayStatus.PARSED, errorMessage: null },
      });
      if (claim.count !== 1) {
        throw Object.assign(new Error("Raw payload has already been processed"), {
          status: 409,
        });
      }

      const snapshotSet = await tx.brokerSnapshotSet.create({
        data: {
          userId,
          accountId,
          rawPayloadId,
          source,
          asOf,
          positionsComplete,
          cashComplete,
        },
      });

      const storedPositions = await Promise.all(
        positions.map((position) =>
          tx.positionSnapshot.create({
            data: {
              snapshotSetId: snapshotSet.id,
              instrumentId: position.instrumentId,
              quantity: decimalString(position.quantity, "Position quantity"),
              marketValue:
                position.marketValue === undefined ||
                position.marketValue === null
                  ? undefined
                  : decimalString(position.marketValue, "Position market value"),
              currency: position.currency
                ? currencyCode(position.currency, "Position currency")
                : undefined,
            },
          }),
        ),
      );

      const storedCashBalances = await Promise.all(
        cashBalances.map((cash) =>
          tx.cashBalanceSnapshot.create({
            data: {
              snapshotSetId: snapshotSet.id,
              currency: currencyCode(cash.currency, "Cash currency"),
              balance: decimalString(cash.balance, "Cash balance"),
            },
          }),
        ),
      );

      return {
        snapshotSet,
        positions: storedPositions,
        cashBalances: storedCashBalances,
      };
    })
    .catch((error: unknown) => {
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === "P2002"
      ) {
        throw Object.assign(
          new Error("Snapshot set conflicts with existing evidence"),
          { status: 409 },
        );
      }
      throw error;
    });
}
