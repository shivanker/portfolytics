/**
 * The statement summary sealed in an uploaded file's import batch (`ImportBatch.payload`): what
 * format read it and with which options (so it can be replayed), the accounts it touches, the
 * rows held out and why, the file's self-check on the staged rows, and the evidence the file
 * states, with what happened to that evidence at preview and at commit. Pure data: decimals are
 * exact strings and dates ISO strings.
 */
import { z } from "zod";
import { zInteger } from "@/lib/zod-compat";
import { zJson } from "@/lib/vault/repos/json";

const decimalText = z.string().regex(/^-?\d+(\.\d+)?$/);
const canonicalAccount = z
  .object({
    institutionSlug: z.string(),
    name: z.string(),
    accountType: z.string().optional(),
    currency: z.string().optional(),
    durableKey: z.string(),
    externalId: z.string().optional(),
    brokerAccountRef: z.string().optional()
  })
  .strict();
export type CanonicalAccountJson = z.infer<typeof canonicalAccount>;

const heldOutRow = z.object({ location: z.string(), reason: z.string(), text: z.string() }).strict();

const figure = z
  .object({
    kind: z.enum(["cash", "position"]),
    accountKey: z.string(),
    label: z.string(),
    opening: decimalText,
    computed: decimalText,
    reported: decimalText,
    ok: z.boolean()
  })
  .strict();

const selfCheck = z.object({ passed: z.boolean(), figures: z.array(figure), problems: z.array(z.string()) }).strict();
export type SelfCheckJson = z.infer<typeof selfCheck>;

const instrumentIdentity = zJson;

const evidenceOutcome = z
  .object({
    disposition: z.enum(["NEW", "DUPLICATE", "CONFLICT", "STORED"]),
    /** The stored set this evidence created (STORED) or matched exactly (DUPLICATE). */
    setId: z.string().optional(),
    reason: z.string().optional()
  })
  .strict();
export type EvidenceOutcome = z.infer<typeof evidenceOutcome>;

const stagedEvidence = z
  .object({
    accountKey: z.string(),
    account: canonicalAccount,
    asOf: z.string(),
    positions: z
      .array(z.object({ instrument: instrumentIdentity, quantity: decimalText, marketValue: decimalText.nullable(), currency: z.string().nullable() }).strict())
      .nullable(),
    cash: z.array(z.object({ currency: z.string(), balance: decimalText }).strict()).nullable(),
    note: z.string().optional(),
    preview: evidenceOutcome,
    result: evidenceOutcome.optional()
  })
  .strict();
export type StagedEvidence = z.infer<typeof stagedEvidence>;

export const statementSummarySchema = z
  .object({
    /**
     * The importer's identity rules the batch was staged under. 3: an Interactive Brokers trade,
     * currency conversion, or split is identified by the contract id it was in at the time and
     * its normalised figures (quantity, price, proceeds, commission), not by its printed ticker.
     * 2 (WP10): rows without a file id are numbered among rows with the same identity facts, by
     * day; Trading 212 rows keep a quoted price in its own currency; generic files never take an
     * amount's currency from its price. 1: earlier rules. See `ROW_IDENTITY_SINCE`.
     */
    version: z.union([z.literal(1), z.literal(2), z.literal(3)]),
    format: z.string(),
    /** The options the format ran with, exactly (replaying the raw payload with them gives the same rows). */
    options: z
      .object({
        account: canonicalAccount.nullable(),
        accountType: z.string().nullable(),
        /** The zone the file's wall-clock times were read in, for a format that has one (absent before WP10: its default). */
        timeZone: z.string().nullable().optional()
      })
      .strict(),
    period: z.object({ from: z.string(), to: z.string() }).strict().nullable(),
    accounts: z.array(z.object({ accountKey: z.string(), name: z.string(), institutionSlug: z.string(), existingAccountId: z.string().nullable() }).strict()),
    heldOut: z.array(heldOutRow),
    /**
     * How many of the staged rows are period totals (figures the file gives only for its whole
     * period), so the commit can check the overlap decision again. Absent on batches staged before
     * it was recorded; the commit then counts the rows the reader marked.
     */
    stagedPeriodTotals: zInteger().nonnegative().optional(),
    notes: z.array(z.string()),
    warnings: z.array(z.string()),
    selfCheck: selfCheck.nullable(),
    evidence: z.array(stagedEvidence)
  })
  .strict();
export type StatementSummary = z.infer<typeof statementSummarySchema>;

/** The summary version every new upload is staged with. */
export const STATEMENT_SUMMARY_VERSION = 3 as const;

/**
 * Formats whose rows' identities changed, each with the summary version its current identities
 * date from. A file of one of these formats is refused for an account holding a committed batch
 * of one staged under an earlier version, because its rows could be matched to the wrong ledger
 * rows or added twice.
 */
export const ROW_IDENTITY_SINCE: ReadonlyMap<string, number> = new Map([
  ["trading212-csv", 2],
  ["generic-csv", 2],
  ["ibkr-activity-statement", 3]
]);

/** A batch's statement summary, or null for a batch staged without one (scripts). Throws on a malformed summary. */
export function readStatementSummary(value: unknown): StatementSummary | null {
  if (value === null || value === undefined) return null;
  return statementSummarySchema.parse(value);
}
