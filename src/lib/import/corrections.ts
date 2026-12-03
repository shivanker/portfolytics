import { TransactionSource, TransactionType } from "@prisma/client";
import { z } from "zod";
import { zIsoDateTime } from "@/lib/zod-compat";
import { unstorableFields } from "@/lib/import/storable";
import { aliasProblem, checkInstrumentIdentity, isIsin, isValidFigi } from "@/lib/ledger/identifiers";
import type { CanonicalAccount, CanonicalTransaction, InstrumentIdentity } from "@/lib/ledger/types";

/**
 * A correction file is the auditable form of a manual ledger repair: events the live feed
 * did not deliver, or a reversal of something it delivered wrongly. The exact file is stored
 * as a `MANUAL_JSON` raw occurrence and its rows go through the normal import engine, so a
 * repair has the same provenance, dedupe, and rollback as any other batch.
 *
 * `parseCorrectionFile` is pure; `./corrections-load.ts` checks a file against the ledger and
 * commits it.
 */
export const CORRECTION_PROVIDER = "manual-correction";

const decimalText = z
  .string()
  .regex(/^-?\d+(\.\d+)?$/, "must be a plain decimal string");

const instrumentSchema = z
  .object({
    symbol: z.string().min(1),
    exchange: z.string().min(1).optional(),
    figi: z.string().min(1).optional(),
    isin: z.string().min(1).optional(),
    name: z.string().min(1).optional(),
    currency: z.string().min(1).optional(),
    aliases: z
      .array(
        z
          .object({
            source: z.string().min(1),
            aliasType: z.string().min(1),
            aliasValue: z.string().min(1)
          })
          .strict()
      )
      .optional()
  })
  .strict();

const rowSchema = z
  .object({
    /** Stable id for this correction; re-running the same file is then a no-op. */
    externalId: z.string().min(1),
    type: z.nativeEnum(TransactionType),
    tradeDate: zIsoDateTime({ offset: true }),
    currency: z.string().regex(/^[A-Z]{3}$/),
    amount: decimalText,
    quantity: decimalText.optional(),
    price: decimalText.optional(),
    fees: decimalText.optional(),
    taxes: decimalText.optional(),
    fxRate: decimalText.optional(),
    description: z.string().min(1),
    /** Where this row's facts come from: a broker export row, a public corporate action. */
    evidence: z.string().min(1),
    instrument: instrumentSchema.optional()
  })
  .strict();

export const correctionFileSchema = z
  .object({
    title: z.string().min(1),
    reason: z.string().min(1),
    account: z
      .object({
        institutionSlug: z.string().min(1),
        durableKey: z.string().min(1),
        name: z.string().min(1),
        currency: z.string().regex(/^[A-Z]{3}$/)
      })
      .strict(),
    rows: z.array(rowSchema).min(1)
  })
  .strict();

export type CorrectionFile = z.infer<typeof correctionFileSchema>;

/** Why a correction's instrument identity cannot reach the catalogue, or null. */
function instrumentProblem(instrument: NonNullable<CorrectionFile["rows"][number]["instrument"]>): string | null {
  const checked = checkInstrumentIdentity(instrument);
  if (!checked.ok) return checked.reason;
  for (const alias of instrument.aliases ?? []) {
    const problem = aliasProblem(alias);
    if (problem) return problem;
  }
  return null;
}

/**
 * Whether `--new-instruments` may add this instrument to the catalogue: it is named by a valid ISIN
 * or FIGI (check digits that agree, not merely present) and has a name.
 */
export function mayAddInstrument(instrument: InstrumentIdentity): boolean {
  const upper = (value: string | undefined) => value?.trim().toUpperCase() ?? "";
  return (isIsin(upper(instrument.isin)) || isValidFigi(upper(instrument.figi))) && Boolean(instrument.name?.trim());
}

export function parseCorrectionFile(content: string): {
  file: CorrectionFile;
  transactions: CanonicalTransaction[];
} {
  const file = correctionFileSchema.parse(JSON.parse(content));

  const seen = new Set<string>();
  for (const row of file.rows) {
    if (seen.has(row.externalId)) {
      throw new Error(`Duplicate correction externalId: ${row.externalId}`);
    }
    seen.add(row.externalId);
    if (row.instrument) {
      // The whole identity is checked before any row is classified, so a check run and a commit
      // refuse the same file: every field the catalogue would store, and every alias, which must
      // name a catalogue broker (a correction is written by hand; an alias the catalogue would
      // drop is a mistake, not something to ignore).
      const problem = instrumentProblem(row.instrument);
      if (problem) throw new Error(`Correction ${row.externalId}: ${problem}`);
    }
  }

  const account: CanonicalAccount = {
    institutionSlug: file.account.institutionSlug,
    durableKey: file.account.durableKey,
    name: file.account.name,
    currency: file.account.currency
  };

  const transactions = file.rows.map(
    (row) =>
      ({
        source: TransactionSource.MANUAL,
        account,
        type: row.type,
        tradeDate: new Date(row.tradeDate),
        currency: row.currency,
        quantity: row.quantity,
        price: row.price,
        amount: row.amount,
        fees: row.fees ?? "0",
        taxes: row.taxes ?? "0",
        fxRate: row.fxRate,
        externalId: row.externalId,
        description: row.description,
        instrument: row.instrument,
        metadata: { correction: { title: file.title, evidence: row.evidence } }
      }) satisfies CanonicalTransaction
  );

  // Every figure as the ledger stores it (`numeric(36,12)`): a thirteenth decimal place would be
  // rounded on the way in, so the file is refused before anything is stored.
  const unstorable = unstorableFields(transactions);
  if (unstorable.length) throw new Error(`Correction figures the ledger cannot store exactly: ${unstorable.join("; ")}`);

  return { file, transactions };
}
