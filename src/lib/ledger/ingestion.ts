import type { PrismaClient } from "@prisma/client";
import {
  ImportRowDisposition,
  ImportBatchStatus,
  Prisma,
  RawPayloadKind,
  ReplayStatus,
  TransactionSource
} from "@prisma/client";
import { D } from "@/lib/decimal";
import { computeDedupKey } from "@/lib/ledger/dedup";
import { ledgerAccountKey, resolveAccount } from "@/lib/ledger/accounts";
import type { VaultContext } from "@/lib/vault/context";
import { findAccountByKey } from "@/lib/vault/repos/accounts";
import { claimRawPayload, getRawPayloadForClaim } from "@/lib/vault/repos/raw-payloads";
import {
  countConfirmingDuplicates,
  createImportBatch,
  getImportBatch,
  getImportBatchWithRows,
  markImportCommitted,
  markImportRolledBack,
  updateImportRow
} from "@/lib/vault/repos/import-batches";
import { asJson } from "@/lib/vault/repos/json";
import {
  deleteTransactionsOfBatch,
  findByImportIdentity,
  insertTransactionIfNew,
  transactionIdsOfBatch,
  type VaultTransaction
} from "@/lib/vault/repos/transactions";
import { addNeeds, emptyNeeds, recordMarketDataNeeds } from "@/lib/market-data/needs";
import {
  findInstrumentByIdentity,
  isRetryableInstrumentResolutionError,
  resolveInstrument,
} from "@/lib/ledger/instruments";
import type { CanonicalTransaction, ClassifiedTransaction, IngestionCounts } from "@/lib/ledger/types";
import { readStatementSummary } from "@/lib/import/statement-summary";
import { commitStagedEvidence, rollbackStatementEvidence } from "@/lib/ledger/statement-evidence";
import type { JsonValue } from "@/lib/vault/repos/json";

type DbClient = PrismaClient | Prisma.TransactionClient;

function dateKey(value: Date | undefined | null) {
  return value ? value.toISOString() : "";
}

function nullableDecimalKey(value: unknown) {
  if (value === null || value === undefined || value === "") return "";
  return D(value as never).toString();
}

function compareEconomicFields(
  existing: VaultTransaction,
  tx: CanonicalTransaction,
): string[] {
  return economicDifferences(existing, tx).map((difference) => difference.field);
}

/**
 * The economic fields on which a staged row differs from the ledger row with its identity,
 * with both values as text (decimals exact, dates ISO), for the reviewer of a conflict.
 */
export function economicDifferences(
  existing: VaultTransaction,
  tx: CanonicalTransaction,
): Array<{ field: string; ledger: string; file: string }> {
  const conflicts: Array<{ field: string; ledger: string; file: string }> = [];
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
    if (left !== right) conflicts.push({ field, ledger: left, file: right });
  }
  return conflicts;
}

async function compareInstrumentIdentity(
  prisma: DbClient,
  existing: VaultTransaction,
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
  vault: VaultContext,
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

  const account = await findAccountByKey(prisma, vault, ledgerAccountKey(tx.account));

  if (!account) {
    return { disposition: "NEW", transaction: tx, dedupKey };
  }

  const existing = await findByImportIdentity(prisma, vault, account.id, dedupKey);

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

/**
 * The raw payload kind each transaction source must be backed by. A future live connection
 * adds its own source here (backed by `API_JSON`); nothing below assumes a file upload.
 */
export const SOURCE_PAYLOAD_KIND: Record<TransactionSource, RawPayloadKind> = {
  [TransactionSource.CSV]: RawPayloadKind.CSV_TEXT,
  [TransactionSource.MANUAL]: RawPayloadKind.MANUAL_JSON
};

export async function createImportPreview(params: {
  prisma: PrismaClient;
  vault: VaultContext;
  filename?: string;
  rawPayloadId: string;
  provider: string;
  source: TransactionSource;
  transactions: CanonicalTransaction[];
  /** An uploaded statement's summary (src/lib/import/statement-summary.ts), sealed with the batch. */
  statement?: JsonValue;
  /** Rows of the file held out by its parser (recorded, with reasons, in `statement`). */
  heldOutCount?: number;
}) {
  const { prisma, vault, filename, rawPayloadId, provider, source, transactions, statement, heldOutCount } = params;
  const userId = vault.userId;

  const rawPayload = await getRawPayloadForClaim(prisma, vault, rawPayloadId);
  if (!rawPayload) {
    throw Object.assign(new Error("Raw payload not found"), { status: 404 });
  }
  if (rawPayload.importBatchId) {
    throw Object.assign(new Error("Raw payload is already attached to an import batch"), {
      status: 409
    });
  }
  if (rawPayload.replayStatus !== ReplayStatus.PENDING) {
    throw Object.assign(new Error("Raw payload has already been processed"), { status: 409 });
  }
  if (rawPayload.provider !== provider) {
    throw Object.assign(new Error("Raw payload provider does not match the import"), {
      status: 400
    });
  }
  const expectedKind = SOURCE_PAYLOAD_KIND[source];
  if (rawPayload.kind !== expectedKind) {
    throw Object.assign(new Error("Raw payload kind does not match the import source"), {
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
    transactions.map((tx) => classifyCanonicalTransaction(prisma, vault, tx))
  );

  const counts = countClassified(classified);

  const batch = await prisma
    .$transaction(async (tx) => {
      if (!(await claimRawPayload(tx, vault, rawPayloadId))) {
        throw Object.assign(new Error("Raw payload has already been processed"), { status: 409 });
      }

      return createImportBatch(tx, vault, {
        rawPayloadId,
        filename: filename ?? rawPayload.sourceRef,
        source,
        statement,
        counts: {
          rowCount: classified.length,
          insertedCount: counts.inserted,
          duplicateCount: counts.duplicate,
          conflictCount: counts.conflict,
          errorCount: counts.error,
          heldOutCount: heldOutCount ?? 0
        },
        rows: classified.map((row, index) => ({
          rowNumber: index + 1,
          disposition: row.disposition as ImportRowDisposition,
          canonical: asJson(canonicalToJson(row.transaction)),
          errors:
            row.disposition === "INVALID"
              ? asJson(row.errors)
              : row.disposition === "CONFLICT"
                ? asJson(row.conflicts)
                : null,
          dedupKey: "dedupKey" in row && row.dedupKey !== undefined ? row.dedupKey : null,
          transactionId:
            row.disposition === "DUPLICATE" || row.disposition === "CONFLICT"
              ? row.transactionId
              : null
        }))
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

  return batch;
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

export type CommitOptions = {
  /**
   * The user has seen which of the statement's own figures its rows do not reproduce and commits
   * anyway. Without it, a batch whose statement fails its self-check is refused.
   */
  acceptSelfCheckFailure?: boolean;
};

export async function commitImportBatch(prisma: PrismaClient, vault: VaultContext, importBatchId: string, options: CommitOptions = {}) {
  const userId = vault.userId;
  return withSerializableRetry(prisma, async (tx) => {
    const batch = await getImportBatchWithRows(tx, vault, importBatchId);
    if (!batch) throw Object.assign(new Error("Import batch not found"), { status: 404 });
    if (batch.status !== ImportBatchStatus.STAGED) {
      throw Object.assign(new Error("Only staged batches can be committed"), { status: 409 });
    }
    const summary = readStatementSummary(batch.statement);
    if (summary?.selfCheck && !summary.selfCheck.passed && !options.acceptSelfCheckFailure) {
      throw Object.assign(
        new Error("The statement's rows do not reproduce its own totals. Review the figures that disagree, then confirm to commit anyway."),
        { status: 409, code: "SELF_CHECK_FAILED" }
      );
    }

    const counts: IngestionCounts = { inserted: 0, skipped: 0, duplicate: 0, conflict: 0, error: 0 };
    // Shared market-data needs of the inserted rows (instrument and currency, by year), so the
    // market-data refresh can plan without reading anyone's ledger.
    const needs = emptyNeeds();
    const owner = await tx.user.findUnique({ where: { id: userId }, select: { baseCurrency: true } });

    for (const row of [...batch.rows].sort((a, b) => a.rowNumber - b.rowNumber)) {
      if (row.disposition === ImportRowDisposition.INVALID) {
        counts.error += 1;
        continue;
      }

      const canonical = reviveCanonical(row.canonical);
      const classified = await classifyCanonicalTransaction(tx, vault, canonical);
      if (classified.disposition === "INVALID") {
        counts.error += 1;
        await updateImportRow(tx, vault, row, {
          disposition: ImportRowDisposition.INVALID,
          dedupKey: classified.dedupKey ?? null,
          transactionId: null,
          errors: asJson(classified.errors)
        });
        continue;
      }

      const dedupKey = classified.dedupKey;
      if (classified.disposition === "DUPLICATE") {
        counts.duplicate += 1;
        await updateImportRow(tx, vault, row, {
          disposition: ImportRowDisposition.DUPLICATE,
          dedupKey,
          transactionId: classified.transactionId,
          errors: null
        });
        continue;
      }
      if (classified.disposition === "CONFLICT") {
        counts.conflict += 1;
        await updateImportRow(tx, vault, row, {
          disposition: ImportRowDisposition.CONFLICT,
          dedupKey,
          transactionId: classified.transactionId,
          errors: asJson(classified.conflicts)
        });
        continue;
      }

      const account = await resolveAccount(tx, vault, canonical.account);
      const instrument = await resolveInstrument(tx, canonical.instrument);

      const inserted = await insertTransactionIfNew(tx, vault, {
        accountId: account.id,
        instrumentId: instrument?.id ?? null,
        importBatchId: batch.id,
        rawPayloadId: batch.rawPayloadId,
        source: canonical.source,
        type: canonical.type,
        tradeDate: canonical.tradeDate,
        settleDate: canonical.settleDate ?? null,
        currency: canonical.currency,
        quantity: canonical.quantity === undefined || canonical.quantity === null ? null : D(canonical.quantity),
        price: canonical.price === undefined || canonical.price === null ? null : D(canonical.price),
        amount: D(requireAmount(canonical)),
        fees: D(canonical.fees ?? 0),
        taxes: D(canonical.taxes ?? 0),
        fxRate: canonical.fxRate === undefined || canonical.fxRate === null ? null : D(canonical.fxRate),
        externalId: canonical.externalId ?? null,
        description: canonical.description ?? null,
        metadata: canonical.metadata ?? null,
        dedupKey
      });

      if (inserted) {
        counts.inserted += 1;
        addNeeds(needs, { instrumentId: instrument?.id ?? null, tradeDate: canonical.tradeDate, currencies: [canonical.currency, account.currency, owner?.baseCurrency] });
        await updateImportRow(tx, vault, row, {
          disposition: ImportRowDisposition.NEW,
          dedupKey,
          transactionId: inserted.id,
          errors: null
        });
        continue;
      }

      const winner = await findByImportIdentity(tx, vault, account.id, dedupKey);
      if (!winner) throw new Error("A skipped duplicate has no stored transaction");
      const conflicts = compareEconomicFields(winner, canonical);
      if ((winner.instrumentId ?? null) !== (instrument?.id ?? null)) {
        conflicts.push("instrumentId");
      }
      const disposition = conflicts.length
        ? ImportRowDisposition.CONFLICT
        : ImportRowDisposition.DUPLICATE;
      if (conflicts.length) counts.conflict += 1;
      else counts.duplicate += 1;
      await updateImportRow(tx, vault, row, {
        disposition,
        dedupKey,
        transactionId: winner.id,
        errors: conflicts.length ? asJson(conflicts) : null
      });
    }

    await recordMarketDataNeeds(tx, needs);

    // The statement's evidence is stored with the batch, from the batch's own raw payload.
    const committedSummary = summary ? await commitStagedEvidence(tx, vault, batch, summary) : null;

    await markImportCommitted(
      tx,
      vault,
      importBatchId,
      {
        insertedCount: counts.inserted,
        skippedCount: counts.skipped,
        duplicateCount: counts.duplicate,
        conflictCount: counts.conflict,
        errorCount: counts.error
      },
      committedSummary ? { batch, value: committedSummary as unknown as JsonValue } : undefined
    );
    const committed = await getImportBatchWithRows(tx, vault, importBatchId);
    if (!committed) throw new Error("A committed batch could not be read back");
    return committed;
  });
}

export async function rollbackImportBatch(prisma: PrismaClient, vault: VaultContext, importBatchId: string) {
  return withSerializableRetry(prisma, async (tx) => {
    const batch = await getImportBatch(tx, vault, importBatchId);
    if (!batch) throw Object.assign(new Error("Import batch not found"), { status: 404 });
    if (batch.status === ImportBatchStatus.ROLLED_BACK) return batch;

    const transactionIds = await transactionIdsOfBatch(tx, vault, importBatchId);
    const committedDuplicateReferences = await countConfirmingDuplicates(tx, vault, transactionIds, importBatchId);
    if (committedDuplicateReferences) {
      throw Object.assign(
        new Error(
          "This batch cannot be rolled back while another committed batch confirms its transactions"
        ),
        { status: 409 }
      );
    }

    await rollbackStatementEvidence(tx, vault, batch);
    await deleteTransactionsOfBatch(tx, vault, importBatchId);
    await markImportRolledBack(tx, vault, importBatchId);
    const rolledBack = await getImportBatch(tx, vault, importBatchId);
    if (!rolledBack) throw new Error("A rolled-back batch could not be read back");
    return rolledBack;
  });
}
