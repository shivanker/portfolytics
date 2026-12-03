import { Buffer } from "node:buffer";
import {
  RawPayloadKind,
  ReplayStatus,
  TransactionSource,
  type PrismaClient,
} from "@prisma/client";
import { z } from "zod";
import { zIsoDateTime } from "@/lib/zod-compat";
import { storeBrokerSnapshots } from "@/lib/ledger/snapshots";
import { storeRawPayload } from "@/lib/raw-payloads";
import type { VaultContext } from "@/lib/vault/context";
import { getAccount } from "@/lib/vault/repos/accounts";
import { evidenceInstrumentIds } from "@/lib/vault/repos/broker-evidence";
import { failRawPayload } from "@/lib/vault/repos/raw-payloads";
import { instrumentsWithTransactions } from "@/lib/vault/repos/transactions";

export const MAX_MANUAL_SNAPSHOT_BYTES = 1_000_000;
export const MAX_MANUAL_SNAPSHOT_FUTURE_MS = 5 * 60 * 1_000;

function exactDecimal(label: string) {
  return z
    .string({ error: (issue) => (issue.input === undefined ? `${label} is required` : undefined) })
    .transform((value) => value.trim())
    .superRefine((value, context) => {
      if (!/^[+-]?\d+(?:\.\d+)?$/.test(value)) {
        context.addIssue({
          code: z.ZodIssueCode.custom,
          message: `${label} must be an exact decimal string`,
        });
        return;
      }

      const unsigned = value.replace(/^[+-]/, "");
      const [integer, fraction = ""] = unsigned.split(".");
      const integerDigits = integer.replace(/^0+/, "").length;
      if (Math.max(integerDigits, 1) > 24 || fraction.length > 12) {
        context.addIssue({
          code: z.ZodIssueCode.custom,
          message: `${label} exceeds numeric(36,12) precision`,
        });
      }
    });
}

const currency = z
  .string()
  .transform((value) => value.trim().toUpperCase())
  .refine((value) => /^[A-Z]{3}$/.test(value), {
    message: "Currency must be a three-letter code",
  });

const manualSnapshotSchema = z
  .object({
    asOf: zIsoDateTime({ offset: true })
      .transform((value) => new Date(value)),
    positions: z
      .array(
        z
          .object({
            instrumentId: z.string().trim().min(1).max(191),
            quantity: exactDecimal("Position quantity"),
            marketValue: exactDecimal("Position market value").nullable().optional(),
            currency: currency.nullable().optional(),
          })
          .strict()
          .superRefine((position, context) => {
            if (position.marketValue !== undefined && position.marketValue !== null) {
              if (!position.currency) {
                context.addIssue({
                  code: z.ZodIssueCode.custom,
                  path: ["currency"],
                  message: "Position currency is required with market value",
                });
              }
            }
          }),
      )
      .max(1_000)
      .optional(),
    cashBalances: z
      .array(
        z
          .object({
            currency,
            balance: exactDecimal("Cash balance"),
          })
          .strict(),
      )
      .max(100)
      .optional(),
  })
  .strict()
  .superRefine((snapshot, context) => {
    if (snapshot.positions === undefined && snapshot.cashBalances === undefined) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message: "At least one snapshot domain is required",
      });
    }

    const instrumentIds = new Set<string>();
    for (const [index, position] of (snapshot.positions ?? []).entries()) {
      if (instrumentIds.has(position.instrumentId)) {
        context.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["positions", index, "instrumentId"],
          message: "Each instrument can appear only once",
        });
      }
      instrumentIds.add(position.instrumentId);
    }

    const currencies = new Set<string>();
    for (const [index, cash] of (snapshot.cashBalances ?? []).entries()) {
      if (currencies.has(cash.currency)) {
        context.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["cashBalances", index, "currency"],
          message: "Each cash currency can appear only once",
        });
      }
      currencies.add(cash.currency);
    }
  });

function statusError(message: string, status: number) {
  return Object.assign(new Error(message), { status });
}

function parseDocument(content: string) {
  let json: unknown;
  try {
    json = JSON.parse(content);
  } catch {
    throw statusError("Request body must be valid JSON", 400);
  }

  const parsed = manualSnapshotSchema.safeParse(json);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const path = issue.path.length ? `${issue.path.join(".")}: ` : "";
    throw statusError(`${path}${issue.message}`, 400);
  }
  return parsed.data;
}

function boundedErrorMessage(error: unknown): string {
  return (error instanceof Error ? error.message : "Manual snapshot ingestion failed").slice(
    0,
    500,
  );
}

export async function ingestManualSnapshot(params: {
  prisma: PrismaClient;
  vault: VaultContext;
  accountId: string;
  content: string;
}) {
  const { prisma, vault, accountId, content } = params;
  if (Buffer.byteLength(content, "utf8") > MAX_MANUAL_SNAPSHOT_BYTES) {
    throw statusError("Manual snapshot body is too large", 413);
  }

  const account = await getAccount(prisma, vault, accountId);
  if (!account) throw statusError("Account not found", 404);

  const raw = await storeRawPayload({
    prisma,
    vault,
    kind: RawPayloadKind.MANUAL_JSON,
    provider: "manual",
    sourceRef: `manual-snapshot:${account.id}.json`,
    content,
    metadata: {
      accountId: account.id,
      contentType: "application/json",
      size: Buffer.byteLength(content, "utf8"),
    },
  });

  try {
    const document = parseDocument(content);
    if (document.asOf.getTime() > Date.now() + MAX_MANUAL_SNAPSHOT_FUTURE_MS) {
      throw statusError(
        "Snapshot date cannot be more than five minutes in the future",
        400,
      );
    }
    const instrumentIds = [
      ...new Set((document.positions ?? []).map((position) => position.instrumentId)),
    ];
    if (instrumentIds.length) {
      // Visible: in the catalogue, and in one of the user's transactions (found through the
      // instrument blind index) or broker positions.
      const [traded, evidenced] = await Promise.all([
        instrumentsWithTransactions(prisma, vault, instrumentIds),
        evidenceInstrumentIds(prisma, vault, instrumentIds),
      ]);
      const visibleInstrumentCount = await prisma.instrument.count({
        where: {
          id: { in: instrumentIds.filter((id) => traded.has(id) || evidenced.has(id)) },
        },
      });
      if (visibleInstrumentCount !== instrumentIds.length) {
        throw statusError("Instrument not found", 404);
      }
    }

    const stored = await storeBrokerSnapshots({
      prisma,
      vault,
      rawPayloadId: raw.id,
      provider: "manual",
      source: TransactionSource.MANUAL,
      accountId: account.id,
      asOf: document.asOf,
      positionsComplete: document.positions !== undefined,
      cashComplete: document.cashBalances !== undefined,
      positions: (document.positions ?? []).map((position) => ({
        instrumentId: position.instrumentId,
        quantity: position.quantity,
        marketValue: position.marketValue,
        currency: position.currency,
      })),
      cashBalances: (document.cashBalances ?? []).map((cash) => ({
        currency: cash.currency,
        balance: cash.balance,
      })),
    });

    return {
      rawPayloadId: raw.id,
      accountId: account.id,
      asOf: document.asOf,
      snapshotSetId: stored.snapshotSet.id,
      positionsComplete: stored.snapshotSet.positionsComplete,
      cashComplete: stored.snapshotSet.cashComplete,
      positionCount: stored.positions.length,
      cashBalanceCount: stored.cashBalances.length,
    };
  } catch (error) {
    await failRawPayload(prisma, vault, raw.id, boundedErrorMessage(error));
    throw error;
  }
}
