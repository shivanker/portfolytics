/**
 * The contract every statement format implements (docs/ARCHITECTURE.md "Statement Formats").
 *
 * A format turns one uploaded file into canonical ledger rows, the rows it could not support
 * (held out, each with a reason a user can read), its own self-check when the file states
 * totals, and, when the file states them, ending positions and cash as broker evidence. A format
 * is pure: it reads only the text it is given and its options, and never touches the database,
 * the network, or a logger.
 */
import type { AccountType } from "@prisma/client";
import type { Decimal } from "@/lib/decimal";
import type { CanonicalAccount, CanonicalTransaction, InstrumentIdentity } from "@/lib/ledger/types";

export type StatementFormatId = "trading212-csv" | "generic-csv" | "ibkr-activity-statement";

/** How sure detection is: `certain` for a file's own signature, `possible` for "any CSV with a date and an amount". */
export type DetectionConfidence = "certain" | "possible";

export type Detection = { confidence: DetectionConfidence; reason: string };

/** A row of the file that is not imported, and why. Counted in the preview and recorded with the batch. */
export type HeldOutRow = {
  /** Where the row is: "line 12", or a statement section and its row number. */
  location: string;
  /** Why it is not imported, in words a user can act on. */
  reason: string;
  /** The row's cells as the file has them, for the user to recognise it. */
  text: string;
};

/** One figure the file states and what its rows give for it. */
export type SelfCheckFigure = {
  kind: "cash" | "position";
  /** Ledger account key of the account the figure belongs to. */
  accountKey: string;
  /** The currency (cash) or the statement's symbol (position). */
  label: string;
  opening: Decimal;
  computed: Decimal;
  reported: Decimal;
  ok: boolean;
};

export type SelfCheck = {
  passed: boolean;
  figures: SelfCheckFigure[];
  /** Anything else that stops the file from being trusted as a complete record. */
  problems: string[];
};

/** Ending positions and cash a file states for one account at one time: reconciliation evidence. */
export type StatementEvidence = {
  account: CanonicalAccount;
  asOf: Date;
  /** null when the file does not state every position (the domain is then not complete). */
  positions: Array<{ instrument: InstrumentIdentity; quantity: string; marketValue: string | null; currency: string | null }> | null;
  /** null when the file does not state its cash. */
  cash: Array<{ currency: string; balance: string }> | null;
  /** Why a domain is missing, when one is. */
  note?: string;
};

/**
 * The account an upload belongs to when the file does not name it. The upload form resolves an
 * existing account to its ledger identity before the format runs, so a format sees only a
 * canonical account.
 */
export type AccountChoice = CanonicalAccount;

export type FormatOptions = {
  /** Required by formats whose files do not identify their account. */
  account?: AccountChoice;
  /** For formats that identify their account: the wrapper label a new account gets (an existing one keeps its own). */
  accountType?: AccountType;
  /** For formats with a `defaultTimeZone`: the IANA zone the file's wall-clock times are written in. */
  timeZone?: string;
};

export type ParsedStatement = {
  format: StatementFormatId;
  /** Every account the file touches, in first-seen order. */
  accounts: CanonicalAccount[];
  transactions: CanonicalTransaction[];
  heldOut: HeldOutRow[];
  /** Rows read and deliberately not turned into ledger rows because another row carries them (for example, execution detail of an order). */
  notes: string[];
  /** The period the file covers, when it says. */
  period: { from: string; to: string } | null;
  evidence: StatementEvidence[];
  /**
   * Rows that are totals over the file's whole period rather than dated events. A total cannot
   * be split, so an upload holds one out when another statement already imported for the same
   * account covers an overlapping (but different) period.
   */
  periodTotals: CanonicalTransaction[];
  /** The file's opening position per account (non-zero cash or quantities), when it states one. */
  opening: Array<{ accountKey: string; hasCash: boolean; hasPositions: boolean }>;
  /**
   * For a format whose files state their opening balances in full: per account, the opening cash
   * in every currency the file names and every non-zero opening position (an instrument whose
   * text cannot be read is left out, and `positionsComplete` is then false). The upload compares
   * it with the ending evidence of the account's previous statement.
   */
  openingBalances?: Array<{
    accountKey: string;
    cash: Array<{ currency: string; balance: string }>;
    /** Whether `cash` is every currency's opening balance (false when the file does not state one of them). */
    cashComplete: boolean;
    positions: Array<{ label: string; instrument: InstrumentIdentity; quantity: string }>;
    positionsComplete: boolean;
  }>;
  /**
   * The self-check over a set of this file's rows (the file's own totals against those rows), or
   * null when the file states no totals. The upload runs it on the rows it will stage, after any
   * hold-out, so it never reports a check the staged rows would not pass.
   */
  check: ((transactions: CanonicalTransaction[]) => SelfCheck) | null;
};

export type StatementFormat = {
  id: StatementFormatId;
  label: string;
  /** Raw payload provider recorded for files of this format. */
  provider: string;
  /** Whether a file names its own account (and so needs no choice from the user). */
  identifiesAccount: boolean;
  /** The institution a file of this format always belongs to, or null when the user names it. */
  institutionSlug: string | null;
  /**
   * For a format whose times are wall-clock times in a zone the file does not state: the zone
   * assumed unless the user chooses another (`FormatOptions.timeZone`). Null for formats whose
   * times are UTC or dates only. The preview states the zone used, and the batch records it.
   */
  defaultTimeZone: string | null;
  detect(content: string, fileName: string): Detection | null;
  parse(content: string, options: FormatOptions): ParsedStatement;
};

/** Thrown by a format for a file it cannot read at all (as opposed to rows it holds out). */
export class StatementFormatError extends Error {
  readonly status = 400;
  constructor(message: string) {
    super(message);
    this.name = "StatementFormatError";
  }
}
