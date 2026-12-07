import { lockUserForWrite } from "@/lib/security/move-lock";
import {
  ImportBatchStatus,
  Prisma,
  RawPayloadKind,
  ReplayStatus,
  TransactionSource,
  type PrismaClient,
} from "@prisma/client";
import { D } from "@/lib/decimal";
import type { VaultContext } from "@/lib/vault/context";
import { accountExists } from "@/lib/vault/repos/accounts";
import { insertSnapshotSet } from "@/lib/vault/repos/broker-evidence";
import { getImportBatch } from "@/lib/vault/repos/import-batches";
import { claimRawPayload, getRawPayloadForClaim } from "@/lib/vault/repos/raw-payloads";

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
  vault: VaultContext;
  rawPayloadId: string;
  provider: string;
  source: TransactionSource;
  accountId: string;
  asOf: Date;
  /** The UTC offset, in minutes, the as-of time was stated in (stored sealed beside the set). */
  statedOffsetMinutes?: number | null;
  positionsComplete: boolean;
  cashComplete: boolean;
  positions: PositionSnapshotInput[];
  cashBalances: CashSnapshotInput[];
}) {
  const {
    prisma,
    vault,
    rawPayloadId,
    provider,
    source,
    accountId,
    asOf,
    statedOffsetMinutes,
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
      await lockUserForWrite(tx, vault.userId);
      const rawPayload = await getRawPayloadForClaim(tx, vault, rawPayloadId);
      if (!rawPayload) {
        throw Object.assign(new Error("Raw payload not found"), { status: 404 });
      }
      if (rawPayload.importBatchId) {
        throw Object.assign(
          new Error("Import payloads cannot be used as broker snapshots"),
          {
            status: 409,
          },
        );
      }
      if (
        rawPayload.replayStatus !== ReplayStatus.PENDING ||
        rawPayload.snapshotSetCount > 0
      ) {
        throw Object.assign(new Error("Raw payload has already been processed"), {
          status: 409,
        });
      }
      if (rawPayload.provider !== provider) {
        throw Object.assign(
          new Error("Raw payload provider does not match the snapshots"),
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

      if (!(await accountExists(tx, vault, accountId))) {
        throw Object.assign(new Error("Account not found"), { status: 404 });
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

      if (!(await claimRawPayload(tx, vault, rawPayloadId))) {
        throw Object.assign(new Error("Raw payload has already been processed"), {
          status: 409,
        });
      }

      // One sealed row holds the whole report, so it is stored completely or not at all.
      const snapshotSet = await insertSnapshotSet(tx, vault, {
        accountId,
        rawPayloadId,
        source,
        asOf,
        statedOffsetMinutes,
        positionsComplete,
        cashComplete,
        positions: positions.map((position) => ({
          instrumentId: position.instrumentId,
          quantity: decimalString(position.quantity, "Position quantity"),
          marketValue:
            position.marketValue === undefined || position.marketValue === null
              ? null
              : decimalString(position.marketValue, "Position market value"),
          currency: position.currency
            ? currencyCode(position.currency, "Position currency")
            : null,
        })),
        cashBalances: cashBalances.map((cash) => ({
          currency: currencyCode(cash.currency, "Cash currency"),
          balance: decimalString(cash.balance, "Cash balance"),
        })),
      });

      return {
        snapshotSet,
        positions: snapshotSet.positions,
        cashBalances: snapshotSet.cashBalances,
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

/**
 * Stores one snapshot set parsed from an uploaded statement, inside the transaction that
 * commits the statement's import batch (docs/ARCHITECTURE.md "Evidence From A Statement").
 *
 * The one deliberate exception to "each raw payload backs one thing": an uploaded statement is
 * one raw payload that backs exactly one import batch and may also back the snapshot sets
 * parsed from that same file, written in the same commit. So this refuses unless
 *
 * - the raw payload is the user's, of the kind the source requires, and is the one this batch
 *   owns (the batch is the payload's import batch);
 * - the batch is still STAGED, i.e. this runs inside its commit (once committed, a statement
 *   payload can never gain evidence again);
 * - the account and every instrument exist;
 * - at least one domain is complete, and an incomplete domain has no rows.
 *
 * `storeBrokerSnapshots` (manual evidence) still refuses any payload that backs an import batch,
 * and any payload that already backs evidence. A statement covering several accounts or as-of
 * times calls this once per account and time; the unique (raw payload, account, source, as-of)
 * index refuses a second set for the same account and time from the same file.
 */
export async function storeStatementEvidence(
  tx: Prisma.TransactionClient,
  vault: VaultContext,
  params: {
    importBatchId: string;
    rawPayloadId: string;
    source: TransactionSource;
    accountId: string;
    asOf: Date;
    /** The statement's zone's UTC offset at `asOf`, in minutes, when its zone is known. */
    statedOffsetMinutes?: number | null;
    positionsComplete: boolean;
    cashComplete: boolean;
    positions: PositionSnapshotInput[];
    cashBalances: CashSnapshotInput[];
  },
) {
  const { importBatchId, rawPayloadId, source, accountId, asOf, statedOffsetMinutes, positionsComplete, cashComplete, positions, cashBalances } = params;
  if (!positionsComplete && !cashComplete) {
    throw Object.assign(new Error("At least one snapshot domain must be complete"), { status: 400 });
  }
  assertValidDate(asOf, "Snapshot set date");
  if (!positionsComplete && positions.length) {
    throw Object.assign(new Error("Position rows require a complete position set"), { status: 400 });
  }
  if (!cashComplete && cashBalances.length) {
    throw Object.assign(new Error("Cash rows require a complete cash set"), { status: 400 });
  }

  const rawPayload = await getRawPayloadForClaim(tx, vault, rawPayloadId);
  if (!rawPayload) throw Object.assign(new Error("Raw payload not found"), { status: 404 });
  if (rawPayload.importBatchId !== importBatchId) {
    throw Object.assign(new Error("Statement evidence must come from the payload of the batch being committed"), { status: 409 });
  }
  if (rawPayload.kind !== expectedRawKind[source]) {
    throw Object.assign(new Error("Raw payload kind does not match the snapshot source"), { status: 400 });
  }
  const batch = await getImportBatch(tx, vault, importBatchId);
  if (!batch || batch.rawPayloadId !== rawPayloadId) throw Object.assign(new Error("Import batch not found"), { status: 404 });
  if (batch.status !== ImportBatchStatus.STAGED) {
    throw Object.assign(new Error("Statement evidence is stored only while its batch is committed"), { status: 409 });
  }
  if (!(await accountExists(tx, vault, accountId))) throw Object.assign(new Error("Account not found"), { status: 404 });
  const instrumentIds = unique(positions.map((position) => position.instrumentId));
  const instrumentCount = instrumentIds.length ? await tx.instrument.count({ where: { id: { in: instrumentIds } } }) : 0;
  if (instrumentCount !== instrumentIds.length) throw Object.assign(new Error("Instrument not found"), { status: 404 });

  return insertSnapshotSet(tx, vault, {
    accountId,
    rawPayloadId,
    source,
    asOf,
    statedOffsetMinutes,
    positionsComplete,
    cashComplete,
    positions: positions.map((position) => ({
      instrumentId: position.instrumentId,
      quantity: decimalString(position.quantity, "Position quantity"),
      marketValue: position.marketValue === undefined || position.marketValue === null ? null : decimalString(position.marketValue, "Position market value"),
      currency: position.currency ? currencyCode(position.currency, "Position currency") : null,
    })),
    cashBalances: cashBalances.map((cash) => ({ currency: currencyCode(cash.currency, "Cash currency"), balance: decimalString(cash.balance, "Cash balance") })),
  });
}
