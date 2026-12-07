import { Buffer } from "node:buffer";
import {
  RawPayloadKind,
  ReplayStatus,
  TransactionSource,
  type PrismaClient,
} from "@prisma/client";
import { z } from "zod";
import { zIsoDateTime } from "@/lib/zod-compat";
import { statedOffsetMinutes } from "@/lib/ledger/evidence-cutoff";
import { isFigi, isIsin, isTickerSymbol } from "@/lib/ledger/identifiers";
import { storeBrokerSnapshots } from "@/lib/ledger/snapshots";
import { storeRawPayload } from "@/lib/raw-payloads";
import type { VaultContext } from "@/lib/vault/context";
import { getAccount } from "@/lib/vault/repos/accounts";
import { evidenceInstrumentIds } from "@/lib/vault/repos/broker-evidence";
import { failRawPayload } from "@/lib/vault/repos/raw-payloads";
import { instrumentsWithTransactions } from "@/lib/vault/repos/transactions";

export const MAX_MANUAL_SNAPSHOT_BYTES = 1_000_000;
export const MAX_MANUAL_SNAPSHOT_FUTURE_MS = 5 * 60 * 1_000;
/** The longest note kept with the document or a position (stored only in the sealed raw payload). */
export const MAX_MANUAL_SNAPSHOT_NOTE = 2_000;

/**
 * How a position names its instrument: the catalogue id (the app's form), or the ISIN, FIGI,
 * or symbol (a file the user writes, scripts/record-broker-snapshot.ts). Exactly one is given.
 */
export type SnapshotInstrumentRef = { kind: "instrumentId" | "isin" | "figi" | "symbol"; value: string };

function instrumentRefs(position: { instrumentId?: string; isin?: string; figi?: string; symbol?: string }): SnapshotInstrumentRef[] {
  return (["instrumentId", "isin", "figi", "symbol"] as const).flatMap((kind) =>
    position[kind] === undefined ? [] : [{ kind, value: position[kind] as string }],
  );
}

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

/**
 * An upper-case ISO 4217 code, taken as written: never upper-cased, since `GBp` (pence) would
 * become `GBP` and every figure a hundred times too large. Pence are given as pounds.
 */
const currency = z
  .string()
  .transform((value) => value.trim())
  .refine((value) => /^[A-Z]{3}$/.test(value), {
    message: "Currency must be an upper-case three-letter ISO code such as GBP (give pence as pounds: 1.25 GBP, not 125 GBp)",
  });

const manualSnapshotSchema = z
  .object({
    // The offset is read from the text before it becomes a `Date`, which keeps only the instant:
    // a manual set covers the day it names in the zone of that offset (`evidence-cutoff.ts`).
    asOf: zIsoDateTime({ offset: true })
      .transform((value) => ({ at: new Date(value), offsetMinutes: statedOffsetMinutes(value) })),
    note: z.string().max(MAX_MANUAL_SNAPSHOT_NOTE).optional(),
    positions: z
      .array(
        z
          .object({
            instrumentId: z.string().trim().min(1).max(191).optional(),
            isin: z
              .string()
              .refine(isIsin, { message: "ISIN must be 12 characters ending in a check digit that agrees" })
              .optional(),
            figi: z
              .string()
              .refine(isFigi, { message: "FIGI must be twelve upper-case letters and digits" })
              .optional(),
            symbol: z
              .string()
              .refine(isTickerSymbol, { message: "Symbol must be a ticker" })
              .optional(),
            quantity: exactDecimal("Position quantity"),
            marketValue: exactDecimal("Position market value").nullable().optional(),
            currency: currency.nullable().optional(),
            note: z.string().max(MAX_MANUAL_SNAPSHOT_NOTE).optional(),
          })
          .strict()
          .superRefine((position, context) => {
            if (instrumentRefs(position).length !== 1) {
              context.addIssue({
                code: z.ZodIssueCode.custom,
                message: "Name each position by exactly one of instrumentId, isin, figi, or symbol",
              });
            }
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

    const instrumentKeys = new Set<string>();
    for (const [index, position] of (snapshot.positions ?? []).entries()) {
      const [ref] = instrumentRefs(position);
      if (!ref) continue;
      const key = `${ref.kind}:${ref.value}`;
      if (instrumentKeys.has(key)) {
        context.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["positions", index, ref.kind],
          message: "Each instrument can appear only once",
        });
      }
      instrumentKeys.add(key);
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

/**
 * Reads a manual snapshot document: the JSON the form posts or a file the user writes. Pure;
 * throws an error with `status` 413 for a document over `MAX_MANUAL_SNAPSHOT_BYTES`, otherwise
 * `status` 400 naming the first problem. Positions keep how they name
 * their instrument (`ref`); `resolveSnapshotInstruments` finds the catalogue ids.
 */
export function parseManualSnapshot(content: string, now = new Date()) {
  if (Buffer.byteLength(content, "utf8") > MAX_MANUAL_SNAPSHOT_BYTES) {
    throw statusError("Manual snapshot body is too large", 413);
  }
  const document = parseDocument(content);
  if (document.asOf.at.getTime() > now.getTime() + MAX_MANUAL_SNAPSHOT_FUTURE_MS) {
    throw statusError(
      "Snapshot date cannot be more than five minutes in the future",
      400,
    );
  }
  return {
    asOf: document.asOf.at,
    /** The UTC offset the as-of time was written in (minutes; `Z` is 0), or null when not a real offset. */
    asOfOffsetMinutes: document.asOf.offsetMinutes,
    note: document.note,
    positions: document.positions?.map((position) => ({
      ref: instrumentRefs(position)[0],
      quantity: position.quantity,
      marketValue: position.marketValue,
      currency: position.currency,
      note: position.note,
    })),
    cashBalances: document.cashBalances,
  };
}

export type ManualSnapshotDocument = ReturnType<typeof parseManualSnapshot>;

export type ResolvedSnapshotInstrument =
  | { ok: true; instrumentId: string }
  | { ok: false; reason: "not found" | "ambiguous" };

/**
 * The catalogue instrument each reference names, among the instruments the user can see: in
 * the catalogue, and in one of the user's transactions (found through the instrument blind
 * index) or broker positions. An instrument the user has neither traded nor evidenced is not
 * found; a symbol (or ISIN) that names more than one of the user's instruments is ambiguous.
 *
 * An identifier matches as the importers' identity lookup (`findInstrumentByIdentity`) matches
 * it: an ISIN or FIGI by the instrument's own field or a canonical alias of that type (the
 * catalogue learns identifiers as aliases without changing the field), and a symbol by the
 * instrument's field or a canonical symbol alias (`SYMBOL` or `SYMBOL:EXCHANGE`). All references
 * are looked up together, in two queries.
 */
export async function resolveSnapshotInstruments(
  prisma: PrismaClient,
  vault: VaultContext,
  refs: SnapshotInstrumentRef[],
): Promise<ResolvedSnapshotInstrument[]> {
  const byKind = (kind: SnapshotInstrumentRef["kind"]) => [
    ...new Set(refs.filter((ref) => ref.kind === kind).map((ref) => ref.value)),
  ];
  const [isins, figis, symbols] = [byKind("isin"), byKind("figi"), byKind("symbol")];
  const any = isins.length || figis.length || symbols.length;
  const [named, aliased] = any
    ? await Promise.all([
        prisma.instrument.findMany({
          where: {
            OR: [
              ...(isins.length ? [{ isin: { in: isins } }] : []),
              ...(figis.length ? [{ figi: { in: figis } }] : []),
              ...(symbols.length ? [{ symbol: { in: symbols } }] : []),
            ],
          },
          select: { id: true, isin: true, figi: true, symbol: true },
        }),
        prisma.instrumentAlias.findMany({
          where: {
            source: "canonical",
            OR: [
              ...(isins.length ? [{ aliasType: "isin", aliasValue: { in: isins } }] : []),
              ...(figis.length ? [{ aliasType: "figi", aliasValue: { in: figis } }] : []),
              ...(symbols.length
                ? [
                    { aliasType: "symbol", aliasValue: { in: symbols } },
                    ...symbols.map((symbol) => ({ aliasType: "symbol", aliasValue: { startsWith: `${symbol}:` } })),
                  ]
                : []),
            ],
          },
          select: { instrumentId: true, aliasType: true, aliasValue: true },
        }),
      ])
    : [[], []];
  const candidates = (ref: SnapshotInstrumentRef): string[] => {
    const kind = ref.kind;
    if (kind === "instrumentId") return [ref.value];
    const byAlias = aliased
      .filter((alias) => alias.aliasType === kind && (alias.aliasValue === ref.value || (kind === "symbol" && alias.aliasValue.startsWith(`${ref.value}:`))))
      .map((alias) => alias.instrumentId);
    const byField = named.filter((instrument) => instrument[kind] === ref.value).map((instrument) => instrument.id);
    return [...new Set([...byField, ...byAlias])];
  };

  const ids = [...new Set(refs.flatMap(candidates))];
  const visible = new Set<string>();
  if (ids.length) {
    const [traded, evidenced] = await Promise.all([
      instrumentsWithTransactions(prisma, vault, ids),
      evidenceInstrumentIds(prisma, vault, ids),
    ]);
    const catalogued = await prisma.instrument.findMany({
      where: { id: { in: ids.filter((id) => traded.has(id) || evidenced.has(id)) } },
      select: { id: true },
    });
    for (const instrument of catalogued) visible.add(instrument.id);
  }
  return refs.map((ref) => {
    const found = candidates(ref).filter((id) => visible.has(id));
    if (found.length === 1) return { ok: true, instrumentId: found[0] };
    return { ok: false, reason: found.length ? "ambiguous" : "not found" };
  });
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
    const document = parseManualSnapshot(content);
    const positions = document.positions ?? [];
    const resolved = await resolveSnapshotInstruments(
      prisma,
      vault,
      positions.map((position) => position.ref),
    );
    if (resolved.some((result) => !result.ok && result.reason === "not found")) {
      throw statusError("Instrument not found", 404);
    }
    const instrumentIds = new Set<string>();
    for (const [index, result] of resolved.entries()) {
      if (!result.ok) {
        throw statusError(
          `positions.${index}: names more than one of your instruments; name it by its ISIN, FIGI, or instrument id`,
          400,
        );
      }
      if (instrumentIds.has(result.instrumentId)) {
        throw statusError(`positions.${index}: Each instrument can appear only once`, 400);
      }
      instrumentIds.add(result.instrumentId);
    }

    const stored = await storeBrokerSnapshots({
      prisma,
      vault,
      rawPayloadId: raw.id,
      provider: "manual",
      source: TransactionSource.MANUAL,
      accountId: account.id,
      asOf: document.asOf,
      statedOffsetMinutes: document.asOfOffsetMinutes,
      positionsComplete: document.positions !== undefined,
      cashComplete: document.cashBalances !== undefined,
      positions: positions.map((position, index) => ({
        instrumentId: (resolved[index] as { instrumentId: string }).instrumentId,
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
