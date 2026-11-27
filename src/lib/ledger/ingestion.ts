import type { PrismaClient, Transaction } from "@prisma/client";
import {
  ConnectionMethod,
  ImportRowDisposition,
  ImportBatchStatus,
  Prisma,
  RawPayloadKind,
  ReplayStatus,
  TransactionSource
} from "@prisma/client";
import { D } from "@/lib/decimal";
import { computeDedupKey } from "@/lib/ledger/dedup";
import { resolveAccount } from "@/lib/ledger/accounts";
import {
  findInstrumentByIdentity,
  isRetryableInstrumentResolutionError,
  resolveInstrument,
} from "@/lib/ledger/instruments";
import type { CanonicalTransaction, ClassifiedTransaction, IngestionCounts } from "@/lib/ledger/types";

type DbClient = PrismaClient | Prisma.TransactionClient;

function dateKey(value: Date | undefined | null) {
  return value ? value.toISOString() : "";
}

function nullableDecimalKey(value: unknown) {
  if (value === null || value === undefined || value === "") return "";
  return D(value as never).toString();
}

function compareEconomicFields(
  existing: Transaction,
  tx: CanonicalTransaction,
): string[] {
  const conflicts: string[] = [];
  const checks: Array<[string, string, string]> = [
    ["type", existing.type, tx.type],
    ["tradeDate", dateKey(existing.tradeDate), dateKey(tx.tradeDate)],
    ["settleDate", dateKey(existing.settleDate), dateKey(tx.settleDate)],
    ["currency", existing.currency, tx.currency],
    ["quantity", nullableDecimalKey(existing.quantity), nullableDecimalKey(tx.quantity)],
    ["price", nullableDecimalKey(existing.price), nullableDecimalKey(tx.price)],
    ["amount", nullableDecimalKey(existing.amount), nullableDecimalKey(tx.amount)],
    ["fees", nullableDecimalKey(existing.fees), nullableDecimalKey(tx.fees ?? 0)],
    ["taxes", nullableDecimalKey(existing.taxes), nullableDecimalKey(tx.taxes ?? 0)],
    ["fxRate", nullableDecimalKey(existing.fxRate), nullableDecimalKey(tx.fxRate)]
  ];

  for (const [field, left, right] of checks) {
    if (left !== right) conflicts.push(field);
  }
  return conflicts;
}

async function compareInstrumentIdentity(
  prisma: DbClient,
  existing: Transaction,
  tx: CanonicalTransaction,
) {
  if (!tx.instrument) {
    return existing.instrumentId === null ? [] : ["instrumentId"];
  }

  const lookup = await findInstrumentByIdentity(prisma, tx.instrument);
  if (
    lookup.status !== "RESOLVED" ||
    lookup.instrumentId !== existing.instrumentId
  ) {
    return ["instrumentId"];
  }
  return [];
}

export async function classifyCanonicalTransaction(
  prisma: DbClient,
  userId: string,
  tx: CanonicalTransaction
): Promise<ClassifiedTransaction> {
  const errors: string[] = [];
  if (!tx.account?.durableKey) errors.push("Missing account durable key");
  if (!tx.account?.institutionSlug) errors.push("Missing institution");
  if (!tx.tradeDate || Number.isNaN(tx.tradeDate.getTime())) errors.push("Invalid trade date");
  if (!tx.currency) errors.push("Missing currency");
  if (tx.amount === undefined || tx.amount === null) errors.push("Missing amount");

  let dedupKey: string | undefined;
  try {
    dedupKey = computeDedupKey(tx);
  } catch (error) {
    errors.push(error instanceof Error ? error.message : "Could not compute dedupe key");
  }

  if (errors.length || !dedupKey) {
    return { disposition: "INVALID", transaction: tx, dedupKey, errors };
  }

  const account = await prisma.account.findUnique({
    where: {
      userId_durableKey: {
        userId,
        durableKey: `${tx.account.institutionSlug}:${tx.account.durableKey}`
      }
    }
  });

  if (!account) {
    return { disposition: "NEW", transaction: tx, dedupKey };
  }

  const existing = await prisma.transaction.findUnique({
    where: {
      userId_accountId_dedupKey: {
        userId,
        accountId: account.id,
        dedupKey
      }
    }
  });

  if (!existing) return { disposition: "NEW", transaction: tx, dedupKey };

  const conflicts = [
    ...compareEconomicFields(existing, tx),
    ...(await compareInstrumentIdentity(prisma, existing, tx)),
  ];
  if (conflicts.length) {
    return {
      disposition: "CONFLICT",
      transaction: tx,
      dedupKey,
      transactionId: existing.id,
      conflicts
    };
  }

  return {
    disposition: "DUPLICATE",
    transaction: tx,
    dedupKey,
    transactionId: existing.id
  };
}

export async function createImportPreview(params: {
  prisma: PrismaClient;
  userId: string;
  connectionId?: string | null;
  filename?: string;
  rawPayloadId: string;
  provider: string;
  source: TransactionSource;
  transactions: CanonicalTransaction[];
}) {
  const { prisma, userId, connectionId, filename, rawPayloadId, provider, source, transactions } =
    params;

  const connection = connectionId
    ? await prisma.brokerConnection.findFirst({
        where: { id: connectionId, userId },
        select: { id: true, method: true }
      })
    : null;
  if (connectionId && !connection) {
    throw Object.assign(new Error("Broker connection not found"), { status: 404 });
  }
  if (
    source === TransactionSource.SNAPTRADE &&
    connection?.method !== ConnectionMethod.SNAPTRADE
  ) {
    throw Object.assign(new Error("SnapTrade imports require a SnapTrade connection"), {
      status: 400
    });
  }

  const rawPayload = await prisma.rawPayload.findFirst({
    where: { id: rawPayloadId, userId },
    include: { importBatch: { select: { id: true } } }
  });
  if (!rawPayload) {
    throw Object.assign(new Error("Raw payload not found"), { status: 404 });
  }
  if (rawPayload.importBatch) {
    throw Object.assign(new Error("Raw payload is already attached to an import batch"), {
      status: 409
    });
  }
  if (rawPayload.replayStatus !== ReplayStatus.PENDING) {
    throw Object.assign(new Error("Raw payload has already been processed"), { status: 409 });
  }
  // SnapTrade activity payloads keep their sync-run provenance while riding
  // the same replayable import engine; other sources must stay sync-free.
  if (source === TransactionSource.SNAPTRADE) {
    if (!rawPayload.syncRunId) {
      throw Object.assign(new Error("SnapTrade imports require a sync-run payload"), {
        status: 400
      });
    }
  } else if (rawPayload.syncRunId) {
    throw Object.assign(new Error("Sync payloads cannot be attached to import batches"), {
      status: 400
    });
  }
  if (rawPayload.provider !== provider) {
    throw Object.assign(new Error("Raw payload provider does not match the import"), {
      status: 400
    });
  }
  const expectedKind = {
    [TransactionSource.CSV]: RawPayloadKind.CSV_TEXT,
    [TransactionSource.MANUAL]: RawPayloadKind.MANUAL_JSON,
    [TransactionSource.SNAPTRADE]: RawPayloadKind.API_JSON
  }[source];
  if (rawPayload.kind !== expectedKind) {
    throw Object.assign(new Error("Raw payload kind does not match the import source"), {
      status: 400
    });
  }
  if ((rawPayload.connectionId ?? null) !== (connectionId ?? null)) {
    throw Object.assign(new Error("Raw payload connection does not match the import"), {
      status: 400
    });
  }
  if (filename && rawPayload.sourceRef && filename !== rawPayload.sourceRef) {
    throw Object.assign(new Error("Import filename does not match the raw payload"), {
      status: 400
    });
  }
  if (transactions.some((transaction) => transaction.source !== source)) {
    throw Object.assign(new Error("Transaction source does not match the import batch"), {
      status: 400
    });
  }
  const classified = await Promise.all(
    transactions.map((tx) => classifyCanonicalTransaction(prisma, userId, tx))
  );

  const counts = countClassified(classified);

  const batch = await prisma
    .$transaction(async (tx) => {
      const claim = await tx.rawPayload.updateMany({
        where: { id: rawPayloadId, userId, replayStatus: ReplayStatus.PENDING },
        data: { replayStatus: ReplayStatus.PARSED, errorMessage: null }
      });
      if (claim.count !== 1) {
        throw Object.assign(new Error("Raw payload has already been processed"), { status: 409 });
      }

      return tx.importBatch.create({
        data: {
          userId,
          connectionId: connectionId ?? undefined,
          rawPayloadId,
          filename: filename ?? rawPayload.sourceRef,
          source,
          rowCount: classified.length,
          insertedCount: counts.inserted,
          duplicateCount: counts.duplicate,
          conflictCount: counts.conflict,
          errorCount: counts.error,
          rows: {
            create: classified.map((row, index) => ({
              rowNumber: index + 1,
              disposition: row.disposition as ImportRowDisposition,
              canonical: toInputJson(canonicalToJson(row.transaction)),
              errors:
                row.disposition === "INVALID"
                  ? toInputJson(row.errors)
                  : row.disposition === "CONFLICT"
                    ? toInputJson(row.conflicts)
                    : undefined,
              dedupKey: "dedupKey" in row ? row.dedupKey : undefined,
              transactionId:
                row.disposition === "DUPLICATE" || row.disposition === "CONFLICT"
                  ? row.transactionId
                  : undefined
            }))
          }
        }
      });
    })
    .catch((error: unknown) => {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") {
        throw Object.assign(new Error("Raw payload is already attached to an import batch"), {
          status: 409
        });
      }
      throw error;
    });

  return prisma.importBatch.findUniqueOrThrow({
    where: { id: batch.id },
    include: { rows: { orderBy: { rowNumber: "asc" } } }
  });
}

function requireAmount(tx: CanonicalTransaction) {
  // Classification stages amount-less rows INVALID, so a NEW row always has one.
  if (tx.amount === null || tx.amount === undefined) {
    throw Object.assign(new Error("Cannot commit a transaction without an amount"), {
      status: 409
    });
  }
  return tx.amount;
}

function decimalLikeToJson(value: unknown) {
  if (value === undefined || value === null || value === "") return undefined;
  return D(value as never).toString();
}

function canonicalToJson(tx: CanonicalTransaction) {
  return {
    ...tx,
    tradeDate: tx.tradeDate.toISOString(),
    settleDate: tx.settleDate?.toISOString(),
    quantity: decimalLikeToJson(tx.quantity),
    price: decimalLikeToJson(tx.price),
    amount: decimalLikeToJson(tx.amount),
    fees: decimalLikeToJson(tx.fees ?? 0),
    taxes: decimalLikeToJson(tx.taxes ?? 0),
    fxRate: decimalLikeToJson(tx.fxRate)
  };
}

function toInputJson(value: unknown): Prisma.InputJsonValue {
  return JSON.parse(JSON.stringify(value)) as Prisma.InputJsonValue;
}

function countClassified(classified: ClassifiedTransaction[]): IngestionCounts {
  return classified.reduce(
    (counts, row) => {
      if (row.disposition === "NEW") counts.inserted += 1;
      if (row.disposition === "DUPLICATE") counts.duplicate += 1;
      if (row.disposition === "CONFLICT") counts.conflict += 1;
      if (row.disposition === "INVALID") counts.error += 1;
      return counts;
    },
    { inserted: 0, skipped: 0, duplicate: 0, conflict: 0, error: 0 }
  );
}

function reviveCanonical(input: unknown): CanonicalTransaction {
  const tx = input as CanonicalTransaction;
  return {
    ...tx,
    tradeDate: new Date(tx.tradeDate),
    settleDate: tx.settleDate ? new Date(tx.settleDate) : undefined
  };
}

const serializableAttempts = 4;

export async function withSerializableRetry<T>(
  prisma: PrismaClient,
  operation: (tx: Prisma.TransactionClient) => Promise<T>,
): Promise<T> {
  for (let attempt = 1; attempt <= serializableAttempts; attempt += 1) {
    try {
      return await prisma.$transaction(operation, {
        isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
        maxWait: 5_000,
        timeout: 30_000,
      });
    } catch (error) {
      const retryable =
        (error instanceof Prisma.PrismaClientKnownRequestError &&
          error.code === "P2034") ||
        isRetryableInstrumentResolutionError(error);
      if (!retryable) throw error;
      if (attempt === serializableAttempts) {
        throw Object.assign(
          new Error("Ledger changed while the import was committing; retry the commit"),
          { status: 409 },
        );
      }
    }
  }

  throw new Error("Serializable transaction retry loop exited unexpectedly");
}

export async function commitImportBatch(prisma: PrismaClient, userId: string, importBatchId: string) {
  return withSerializableRetry(prisma, async (tx) => {
    const batch = await tx.importBatch.findFirst({
      where: { id: importBatchId, userId },
      include: { rows: { orderBy: { rowNumber: "asc" } }, rawPayload: true }
    });
    if (!batch) throw Object.assign(new Error("Import batch not found"), { status: 404 });
    if (batch.status !== ImportBatchStatus.STAGED) {
      throw Object.assign(new Error("Only staged batches can be committed"), { status: 409 });
    }

    const counts: IngestionCounts = { inserted: 0, skipped: 0, duplicate: 0, conflict: 0, error: 0 };

    for (const row of batch.rows.sort((a, b) => a.rowNumber - b.rowNumber)) {
      if (row.disposition === ImportRowDisposition.INVALID) {
        counts.error += 1;
        continue;
      }

      const canonical = reviveCanonical(row.canonical);
      const classified = await classifyCanonicalTransaction(tx, userId, canonical);
      if (classified.disposition === "INVALID") {
        counts.error += 1;
        await tx.importRow.update({
          where: { id: row.id },
          data: {
            disposition: ImportRowDisposition.INVALID,
            dedupKey: classified.dedupKey,
            transactionId: null,
            errors: toInputJson(classified.errors)
          }
        });
        continue;
      }

      const dedupKey = classified.dedupKey;
      if (classified.disposition === "DUPLICATE") {
        counts.duplicate += 1;
        await tx.importRow.update({
          where: { id: row.id },
          data: {
            disposition: ImportRowDisposition.DUPLICATE,
            dedupKey,
            transactionId: classified.transactionId,
            errors: Prisma.DbNull
          }
        });
        continue;
      }
      if (classified.disposition === "CONFLICT") {
        counts.conflict += 1;
        await tx.importRow.update({
          where: { id: row.id },
          data: {
            disposition: ImportRowDisposition.CONFLICT,
            dedupKey,
            transactionId: classified.transactionId,
            errors: toInputJson(classified.conflicts)
          }
        });
        continue;
      }

      const account = await resolveAccount(tx, userId, canonical.account, batch.connectionId);
      const instrument = await resolveInstrument(tx, canonical.instrument);

      const inserted = await tx.transaction.createManyAndReturn({
        data: [{
          userId,
          accountId: account.id,
          instrumentId: instrument?.id,
          importBatchId: batch.id,
          rawPayloadId: batch.rawPayload.id,
          source: canonical.source,
          type: canonical.type,
          tradeDate: canonical.tradeDate,
          settleDate: canonical.settleDate,
          currency: canonical.currency,
          quantity:
            canonical.quantity === undefined || canonical.quantity === null
              ? undefined
              : D(canonical.quantity).toString(),
          price:
            canonical.price === undefined || canonical.price === null
              ? undefined
              : D(canonical.price).toString(),
          amount: D(requireAmount(canonical)).toString(),
          fees: D(canonical.fees ?? 0).toString(),
          taxes: D(canonical.taxes ?? 0).toString(),
          fxRate:
            canonical.fxRate === undefined || canonical.fxRate === null
              ? undefined
              : D(canonical.fxRate).toString(),
          externalId: canonical.externalId,
          dedupKey,
          description: canonical.description,
          metadata: canonical.metadata ? toInputJson(canonical.metadata) : undefined
        }],
        skipDuplicates: true
      });

      if (inserted[0]) {
        counts.inserted += 1;
        await tx.importRow.update({
          where: { id: row.id },
          data: {
            disposition: ImportRowDisposition.NEW,
            dedupKey,
            transactionId: inserted[0].id,
            errors: Prisma.DbNull
          }
        });
        continue;
      }

      const winner = await tx.transaction.findUniqueOrThrow({
        where: {
          userId_accountId_dedupKey: {
            userId,
            accountId: account.id,
            dedupKey
          }
        }
      });
      const conflicts = compareEconomicFields(winner, canonical);
      if ((winner.instrumentId ?? null) !== (instrument?.id ?? null)) {
        conflicts.push("instrumentId");
      }
      const disposition = conflicts.length
        ? ImportRowDisposition.CONFLICT
        : ImportRowDisposition.DUPLICATE;
      if (conflicts.length) counts.conflict += 1;
      else counts.duplicate += 1;
      await tx.importRow.update({
        where: { id: row.id },
        data: {
          disposition,
          dedupKey,
          transactionId: winner.id,
          errors: conflicts.length ? toInputJson(conflicts) : Prisma.DbNull
        }
      });
    }

    return tx.importBatch.update({
      where: { id: importBatchId },
      data: {
        status: ImportBatchStatus.COMMITTED,
        insertedCount: counts.inserted,
        skippedCount: counts.skipped,
        duplicateCount: counts.duplicate,
        conflictCount: counts.conflict,
        errorCount: counts.error,
        committedAt: new Date()
      },
      include: { rows: { orderBy: { rowNumber: "asc" } } }
    });
  });
}

export async function rollbackImportBatch(prisma: PrismaClient, userId: string, importBatchId: string) {
  return withSerializableRetry(prisma, async (tx) => {
    const batch = await tx.importBatch.findFirst({
      where: { id: importBatchId, userId },
      include: { transactions: true }
    });
    if (!batch) throw Object.assign(new Error("Import batch not found"), { status: 404 });
    if (batch.status === ImportBatchStatus.ROLLED_BACK) return batch;

    const transactionIds = batch.transactions.map((transaction) => transaction.id);
    const committedDuplicateReferences = transactionIds.length
      ? await tx.importRow.count({
          where: {
            transactionId: { in: transactionIds },
            disposition: ImportRowDisposition.DUPLICATE,
            importBatch: {
              id: { not: importBatchId },
              userId,
              status: ImportBatchStatus.COMMITTED
            }
          }
        })
      : 0;
    if (committedDuplicateReferences) {
      throw Object.assign(
        new Error(
          "This batch cannot be rolled back while another committed batch confirms its transactions"
        ),
        { status: 409 }
      );
    }

    await tx.transaction.deleteMany({ where: { importBatchId, userId } });
    return tx.importBatch.update({
      where: { id: importBatchId },
      data: { status: ImportBatchStatus.ROLLED_BACK, rolledBackAt: new Date() }
    });
  });
}
