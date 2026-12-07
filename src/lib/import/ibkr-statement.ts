import { createHash } from "node:crypto";
import { parse } from "csv-parse/sync";
import { TransactionSource, TransactionType } from "@prisma/client";
import { Decimal } from "@/lib/decimal";
import { MAX_FILE_LINES } from "@/lib/import/limits";
import { checkInstrumentText, isInstrumentName, isIsin, isTickerSymbol, MAX_INSTRUMENT_NAME_LENGTH } from "@/lib/ledger/identifiers";
import type { CanonicalAccount, CanonicalTransaction, InstrumentIdentity } from "@/lib/ledger/types";

/**
 * Interactive Brokers activity statements in CSV form (Client Portal: Performance & Reports
 * -> Statements -> Activity -> CSV). IBKR's own statement is the complete record of an
 * account: unlike an aggregator feed it has currency conversions, exact trade times, and
 * history back to the account's opening.
 *
 * Every cash-moving row becomes one ledger row in the currency IBKR moved it in:
 *
 *   Trades / Stocks, Mutual Funds -> BUY or SELL; the commission is inside `amount`, and stamp
 *                               tax listed under Transaction Fees is split out of it into `taxes`
 *   Trades / Equity and Index Options -> BUY or SELL of contracts times the multiplier at the
 *                               per-share price, so quantity times price is the money that moved
 *   Trades / Forex           -> two FX rows (one per currency) and a FEE for the commission
 *   Deposits & Withdrawals   -> DEPOSIT or WITHDRAWAL
 *   Dividends                -> DIVIDEND (gross)
 *   Withholding Tax          -> TAX
 *   Interest                 -> INTEREST
 *   Fees                     -> FEE
 *   Corporate Actions        -> SPLIT for a split whose ratio the statement states; an identifier
 *                               change (CUSIP/ISIN Change) writes no row (see below)
 *   Cash Report "Sales Tax"  -> TAX, dated at the period end (the statement gives a total only)
 *
 * The statement then checks itself: opening cash plus the rows must equal the Cash Report's
 * ending cash in every currency, and opening quantities plus the trades must equal Open
 * Positions. `check()` runs that comparison over any subset of the rows, so an upload can run it
 * on exactly the rows it stages.
 *
 * Instruments are known by IBKR's contract id ("conid"), which survives a ticker rename: the
 * statement's Financial Instrument Information lists a renamed instrument's tickers in one cell
 * ("OLD, NEW"), rows name it by whichever ticker it had then, and every such row resolves to one
 * instrument under its current ticker, with the conid as the broker's own alias. A "CUSIP/ISIN
 * Change" corporate action moves a holding to a new conid; the two conids are one instrument to
 * the ledger, so no row is written for it and positions are compared on the newest conid.
 *
 * Nothing is skipped silently. A row this parser cannot support (a section it does not know, a
 * corporate action other than a split or an identifier change, an option expiry, exercise, or
 * assignment, an asset category it does not read, a cell it cannot read) is returned in
 * `heldOut` with its reason; a column it does not know in a section it reads is listed in
 * `unknownColumns`; rows that restate another row (executions, closed lots, the transaction fees
 * inside a commission, the identifier-change pair) are counted in `ignored`.
 */
export const IBKR_STATEMENT_PROVIDER = "ibkr-statement";

export type IbkrStatementOptions = {
  account: CanonicalAccount;
  /**
   * Identity overrides keyed by the statement's Symbol, so a statement row resolves to the
   * instrument a broker feed already created (its symbol, FIGI, and aliases).
   */
  instruments?: Record<string, Partial<InstrumentIdentity>>;
  /** The zone the statement's trade times are written in. IBKR uses US Eastern by default. */
  timeZone?: string;
};

export type IbkrStatementInstrument = {
  /** The ticker the statement uses now; `symbols` also has the ones it replaced, oldest first. */
  symbol: string;
  symbols: string[];
  category: string;
  description: string;
  conid: string;
  isin: string;
  listingExchange: string;
  type: string;
  /** Contract size (an option's shares per contract); null when the statement states none that can be read. */
  multiplier: string | null;
};

export type IbkrHeldOutRow = { section: string; row: number; reason: string; text: string };

/** One currency's cash; `stated` is false when the Cash Report does not state its Starting Cash or Ending Cash (both then read as zero and the self-check fails). */
export type IbkrCashLine = { currency: string; starting: Decimal; computed: Decimal; reported: Decimal; stated: boolean };
/**
 * One instrument's position: `key` is the newest conid of the instrument (or `?` and the
 * statement's name for an instrument Financial Instrument Information does not describe), and
 * `symbol` its current ticker, or an option's description. Quantities are in the ledger's units:
 * an option's contracts times its multiplier.
 */
export type IbkrPositionLine = { symbol: string; key: string; prior: Decimal; computed: Decimal; reported: Decimal };

export type IbkrSelfCheck = {
  cash: IbkrCashLine[];
  positions: IbkrPositionLine[];
  /** One sentence per figure that disagrees, then every other problem. Empty when the rows reproduce the statement. */
  problems: string[];
  /** The problems that are not a disagreeing figure (an instrument the statement does not describe). */
  otherProblems: string[];
};

export type IbkrOpenPosition = {
  symbol: string;
  key: string;
  currency: string;
  /** In the ledger's units (an option's contracts times its multiplier). */
  quantity: Decimal;
  value: Decimal | null;
  /** The instrument exactly as this statement's ledger rows name it. */
  instrument: InstrumentIdentity;
};

export type IbkrStatementResult = {
  statement: { accountId: string; baseCurrency: string; from: string; to: string };
  transactions: CanonicalTransaction[];
  instruments: IbkrStatementInstrument[];
  cash: IbkrCashLine[];
  positions: IbkrPositionLine[];
  /** Conids replaced during the period by an identifier change (one instrument to the ledger). */
  identifierChanges: Array<{ from: string; to: string }>;
  /** Rows read but not turned into ledger rows because another row carries them, by reason. */
  ignored: Record<string, number>;
  /** Rows not imported, each with its reason. */
  heldOut: IbkrHeldOutRow[];
  /** Columns of a section this parser reads that it does not know, as "Section: column". */
  unknownColumns: string[];
  /** Anything that stops the statement from being trusted as a complete record, including every figure that disagrees. */
  problems: string[];
  /** Rows that are totals over the whole period (Cash Report lines with no detail section). */
  periodTotals: CanonicalTransaction[];
  /** Ending positions (Open Positions summary rows of securities), and whether that list is the complete record. */
  openPositions: { rows: IbkrOpenPosition[]; complete: boolean; note?: string };
  /** Ending cash per currency from the Cash Report, or null unless it states every currency's ending cash in rows that were read. */
  endingCash: Array<{ currency: string; balance: Decimal }> | null;
  /** Why `endingCash` is null. */
  endingCashNote?: string;
  /** The cash the statement opens with: the currencies whose Starting Cash it states, and whether that is every currency (a Cash Report read whole). */
  openingCash: { lines: Array<{ currency: string; balance: Decimal }>; complete: boolean };
  /**
   * The positions the statement opens with (non-zero prior quantities), each with its instrument
   * as the rows name it, or null when that instrument's text cannot be read.
   */
  openingPositions: Array<{ symbol: string; key: string; quantity: Decimal; instrument: InstrumentIdentity | null }>;
  /**
   * Whether `openingPositions` is the statement's whole opening: the Mark-to-Market section is
   * there, every row of it was read, and it opens with no holding of a kind this parser does not read.
   */
  openingComplete: boolean;
  /** End of the statement period, in the statement's zone: the as-of time of its ending positions and cash. */
  asOf: Date;
  /** The self-check over the given rows (any subset of `transactions`). */
  check(transactions: CanonicalTransaction[]): IbkrSelfCheck;
};

const CONVERTED_SECTIONS = new Set([
  "Statement",
  "Account Information",
  "Cash Report",
  "Open Positions",
  "Mark-to-Market Performance Summary",
  "Trades",
  "Transaction Fees",
  "Corporate Actions",
  "Deposits & Withdrawals",
  "Fees",
  "Dividends",
  "Withholding Tax",
  "Interest",
  "Financial Instrument Information"
]);

/** Summaries and notes that restate the sections above; they carry no events of their own. */
const INFORMATIONAL_SECTIONS = new Set([
  "Net Asset Value",
  "Change in NAV",
  "Total P/L for Statement Period",
  "Realized & Unrealized Performance Summary",
  "Month & Year to Date Performance Summary",
  "Forex Balances",
  "Interest Accruals",
  "Change in Dividend Accruals",
  "Codes",
  "Notes/Legal Notes"
]);

/**
 * Informational sections whose rows are counted in the notes. "Collateral for Customer
 * Borrowing" lists the securities that secure a margin loan and their collateral value: the
 * same holdings Open Positions states, priced for the loan. It moves no cash (interest on the
 * loan is in Interest, the loan itself is negative cash in the Cash Report) and changes no
 * position, so neither the ledger nor the self-check depends on it.
 */
const NOTED_SECTIONS: Record<string, string> = {
  "Collateral for Customer Borrowing": "Collateral for Customer Borrowing rows (holdings pledged for a margin loan; they restate Open Positions)"
};

/** The asset categories read as securities, and the asset type each gives its instrument. */
const SECURITY_CATEGORIES = new Map<string, string | undefined>([
  ["Stocks", undefined],
  ["Mutual Funds", "fund"],
  ["Equity and Index Options", "option"]
]);
const OPTIONS = "Equity and Index Options";

/** Trade codes of an option's expiry, exercise, and assignment, which the ledger does not model. */
const LIFECYCLE_CODES: Record<string, string> = { Ep: "an option expiry", Ex: "an option exercise", A: "an option assignment" };

/**
 * The columns each read section may have: those this parser reads and those it knowingly leaves
 * (descriptive or derived figures). Any other column is reported, never ignored.
 */
const KNOWN_COLUMNS: Record<string, string[]> = {
  Statement: ["Field Name", "Field Value"],
  "Account Information": ["Field Name", "Field Value"],
  "Cash Report": ["Currency Summary", "Currency", "Total", "Securities", "Futures", "Month to Date", "Year to Date", "IBUKL", "IB-UKL", "Paxos"],
  "Open Positions": [
    "DataDiscriminator", "Asset Category", "Currency", "Symbol", "Quantity", "Mult", "Cost Price", "Cost Basis",
    "Close Price", "Value", "Unrealized P/L", "Unrealized P/L %", "Code"
  ],
  "Mark-to-Market Performance Summary": [
    "Asset Category", "Symbol", "Prior Quantity", "Current Quantity", "Prior Price", "Current Price",
    "Mark-to-Market P/L Position", "Mark-to-Market P/L Transaction", "Mark-to-Market P/L Commissions",
    "Mark-to-Market P/L Other", "Mark-to-Market P/L Total", "Code"
  ],
  Trades: [
    "DataDiscriminator", "Asset Category", "Currency", "Symbol", "Date/Time", "Trade Date", "Exchange", "Quantity", "T. Price",
    "C. Price", "Proceeds", "Comm/Fee", "Basis", "Realized P/L", "Realized P/L %", "MTM P/L", "Code"
  ],
  "Transaction Fees": ["Asset Category", "Currency", "Date/Time", "Symbol", "Description", "Quantity", "Trade Price", "Amount", "Code"],
  "Corporate Actions": ["Asset Category", "Currency", "Report Date", "Date/Time", "Description", "Quantity", "Proceeds", "Value", "Realized P/L", "Code"],
  "Deposits & Withdrawals": ["Currency", "Settle Date", "Description", "Amount"],
  Fees: ["Subtitle", "Currency", "Date", "Description", "Amount"],
  Dividends: ["Currency", "Date", "Description", "Amount", "Code"],
  "Withholding Tax": ["Currency", "Date", "Description", "Amount", "Code"],
  Interest: ["Currency", "Date", "Description", "Amount", "Code"],
  "Financial Instrument Information": [
    "Asset Category", "Symbol", "Description", "Conid", "Security ID", "Underlying", "Listing Exch", "Multiplier",
    "Type", "Code", "Issuer", "Expiry", "Delivery Month", "Strike"
  ]
};
/** Columns whose name carries a currency: "Comm in GBP", "MTM in GBP". */
const KNOWN_COLUMN_PATTERNS = [/^Comm in [A-Z]{3}$/, /^MTM in [A-Z]{3}$/];

/** Cash Report lines with no detail section in the statement; each becomes one row at period end. */
const SUMMARY_ONLY_LINES: Record<string, TransactionType> = { "Sales Tax": TransactionType.TAX };

/** Trades detail rows that restate an Order row. */
const DETAIL_DISCRIMINATORS = new Set(["Trade", "ClosedLot"]);
/** Open Positions detail rows that restate a Summary row (the lots it is made of). */
const POSITION_DETAIL_DISCRIMINATORS = new Set(["Lot"]);
/** The Cash Report's Currency cell on the rows that restate every currency in the base currency. */
const BASE_CURRENCY_SUMMARY = "Base Currency Summary";

const CORPORATE_ACTION_REASON =
  "This corporate action is not imported: only identifier changes (a new CUSIP or ISIN for the same holding) and splits whose ratio the statement states are. Record it as a correction; the self-check shows its effect on positions and cash.";

const MONTHS = ["january", "february", "march", "april", "may", "june", "july", "august", "september", "october", "november", "december"];
const ZERO = new Decimal(0);
const ONE = new Decimal(1);
const CASH_TOLERANCE = "0.000001";
/** The self-check's outcome when the statement states no cash or position figure to compare its rows with. */
export const NOTHING_TO_CHECK =
  "The statement states no cash balances and no positions, so its rows could not be checked against it (the self-check could not be made)";

type Row = Record<string, string>;
/** A section's data rows, each with its cells and the width of the header it was read under. */
type Section = { rows: Array<{ row: Row; cells: string[]; width: number }>; columns: Set<string> };

/** A cell this parser cannot read: the row is held out with this message. */
class RowError extends Error {}

function readSections(content: string): Map<string, Section> {
  // A second defence behind the upload's line count (review 2, finding 1).
  const records = parse(content, { bom: true, relax_column_count: true, relax_quotes: true, skip_empty_lines: true, to: MAX_FILE_LINES + 1 }) as string[][];
  if (records.length > MAX_FILE_LINES) throw new Error(`The statement has more than ${MAX_FILE_LINES.toLocaleString("en-GB")} records.`);
  const sections = new Map<string, Section>();
  const headers = new Map<string, string[]>();
  for (const record of records) {
    const [name, kind, ...cells] = record;
    if (name === undefined) continue;
    const section = sections.get(name) ?? { rows: [], columns: new Set<string>() };
    sections.set(name, section);
    if (kind === "Header") {
      headers.set(name, cells);
      for (const column of cells) if (column) section.columns.add(column);
      continue;
    }
    if (kind !== "Data") continue;
    const header = headers.get(name) ?? [];
    const row: Row = {};
    cells.forEach((cell, index) => {
      const column = header[index];
      if (column) row[column] = cell.trim();
    });
    section.rows.push({ row, cells, width: header.length });
  }
  return sections;
}

/** A number as the statement prints it: digits, an optional fraction, and commas only between groups of three. */
const PLAIN_NUMBER = /^-?\d+(\.\d+)?$/;
const GROUPED_NUMBER = /^-?\d{1,3}(,\d{3})+(\.\d+)?$/;

/** A cell's number, or null when the cell is empty or "--" (the statement's blank). */
function optionalDecimal(value: string | undefined, what: string): Decimal | null {
  const text = (value ?? "").trim();
  if (text === "" || text === "--") return null;
  if (!PLAIN_NUMBER.test(text) && !GROUPED_NUMBER.test(text)) throw new RowError(`${what}: "${value}" is not a number`);
  const decimal = new Decimal(text.replaceAll(",", ""));
  // More places than the ledger stores would be rounded silently (review 2, finding 10).
  if (decimal.decimalPlaces() > 12) throw new RowError(`${what}: "${value}" has more than 12 decimal places, which the ledger cannot store exactly`);
  return decimal;
}

/** A cell's number; an empty cell holds the row out, because a figure the statement does not give is never taken as zero. */
function decimal(value: string | undefined, what: string, column: string): Decimal {
  const number = optionalDecimal(value, what);
  if (number === null) throw new RowError(`${what}: the ${column} cell is empty`);
  return number;
}

/** The number of decimal places a cell prints (0 for "100", 7 for "107.3170732"). */
function printedPlaces(value: string | undefined): number {
  const fraction = /\.(\d+)$/.exec((value ?? "").trim());
  return fraction ? fraction[1].length : 0;
}

/** Whether YYYY-MM-DD names a day of the calendar (not 2024-02-30). */
function isCalendarDate(text: string): boolean {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text);
  if (!match) return false;
  const [year, month, day] = [Number(match[1]), Number(match[2]), Number(match[3])];
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
}

function isoDate(value: string | undefined, what: string): string {
  const text = (value ?? "").trim();
  if (!isCalendarDate(text)) throw new RowError(`${what}: "${value}" is not a YYYY-MM-DD date`);
  return text;
}

/** "YYYY-MM-DD, HH:MM:SS": a calendar day and a time of day on a 24-hour clock. */
function dateAndTime(value: string | undefined, what: string): { date: string; time: string } {
  const match = /^(\d{4}-\d{2}-\d{2}), (\d{2}):(\d{2}):(\d{2})$/.exec(value ?? "");
  if (!match || !isCalendarDate(match[1]) || Number(match[2]) > 23 || Number(match[3]) > 59 || Number(match[4]) > 59) {
    throw new RowError(`${what}: "${value}" is not a date and time`);
  }
  return { date: match[1], time: `${match[2]}:${match[3]}:${match[4]}` };
}

function currencyCode(value: string | undefined, what: string): string {
  const text = (value ?? "").trim();
  if (!/^[A-Z]{3}$/.test(text)) throw new RowError(`${what}: "${value}" is not a currency code`);
  return text;
}

function longDate(value: string): string {
  const match = /^([A-Za-z]+) (\d{1,2}), (\d{4})$/.exec(value.trim());
  const month = match ? MONTHS.indexOf(match[1].toLowerCase()) : -1;
  const date = match && month >= 0 ? `${match[3]}-${String(month + 1).padStart(2, "0")}-${match[2].padStart(2, "0")}` : "";
  if (!isCalendarDate(date)) throw new Error(`Statement period: "${value}" is not a date`);
  return date;
}

/** How far `timeZone`'s wall clock is ahead of UTC at `instant`, in milliseconds. */
export function zoneOffsetMs(instant: number, timeZone: string): number {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit"
  }).formatToParts(new Date(instant));
  const part = (type: string) => Number(parts.find((entry) => entry.type === type)?.value);
  return Date.UTC(part("year"), part("month") - 1, part("day"), part("hour"), part("minute"), part("second")) - instant;
}

/** The instant at which a wall clock in `timeZone` shows `date` and `time`. */
export function zonedInstant(date: string, time: string, timeZone: string): Date {
  const [year, month, day] = date.split("-").map(Number);
  const [hour, minute, second] = time.split(":").map(Number);
  const wall = Date.UTC(year, month - 1, day, hour, minute, second);
  const first = wall - zoneOffsetMs(wall, timeZone);
  return new Date(wall - zoneOffsetMs(first, timeZone));
}

/**
 * The one instant a wall clock in `timeZone` shows `date` and `time`, or null when there is not
 * exactly one: the clocks skipped that time (it never happened) or showed it twice (it cannot be
 * told which).
 */
export function exactZonedInstant(date: string, time: string, timeZone: string): Date | null {
  const [year, month, day] = date.split("-").map(Number);
  const [hour, minute, second] = time.split(":").map(Number);
  const wall = Date.UTC(year, month - 1, day, hour, minute, second);
  const instant = zonedInstant(date, time, timeZone).getTime();
  if (instant + zoneOffsetMs(instant, timeZone) !== wall) return null;
  const HOURS_3 = 3 * 60 * 60 * 1000;
  for (const nearby of [instant - HOURS_3, instant + HOURS_3]) {
    const offset = zoneOffsetMs(nearby, timeZone);
    const other = wall - offset;
    if (other !== instant && zoneOffsetMs(other, timeZone) === offset) return null;
  }
  return new Date(instant);
}

function shortHash(text: string): string {
  return createHash("sha256").update(text).digest("hex").slice(0, 10);
}

type StatementMetadata = { section: string; period: string; symbol?: string; position?: string; summaryOnly?: boolean; [key: string]: unknown };

function statementMetadata(tx: CanonicalTransaction): StatementMetadata | undefined {
  return (tx.metadata as { ibkrStatement?: StatementMetadata } | undefined)?.ibkrStatement;
}

/** The zone Interactive Brokers writes statement times in unless the account is set to another. */
export const IBKR_DEFAULT_TIME_ZONE = "America/New_York";

/** Whether the runtime knows `zone` as an IANA time zone. */
export function isTimeZone(zone: string): boolean {
  if (!/^[A-Za-z_]+(\/[A-Za-z0-9_+-]+){0,2}$/.test(zone) && zone !== "UTC") return false;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: zone });
    return true;
  } catch {
    return false;
  }
}

/** "SYM(ISIN) <action> (TAIL SYMBOL, NAME, TAIL ISIN)": the instrument a corporate action names at its end. */
function corporateActionTail(description: string): { head: string; symbol: string; isin: string } | null {
  const match = /^(.*\S) \(([^()]*(?:\([^()]*\)[^()]*)*)\)$/.exec(description);
  if (!match) return null;
  const parts = match[2].split(", ");
  if (parts.length < 2) return null;
  return { head: match[1], symbol: parts[0].trim(), isin: parts[parts.length - 1].trim() };
}

/** The longest contract id accepted; Interactive Brokers' contract ids are decimal numbers of up to ten digits. */
export const MAX_CONTRACT_ID_DIGITS = 12;

/** Whether `value` is an Interactive Brokers contract id: decimal digits only, at most `MAX_CONTRACT_ID_DIGITS`. */
export function isContractId(value: string): boolean {
  return new RegExp(`^[0-9]{1,${MAX_CONTRACT_ID_DIGITS}}$`).test(value);
}

/** Whether `value` is an exchange code as the statement writes one: capital letters and digits, in parts joined by "." or "-" ("NASDAQ", "LSEETF", "BVME.ETF"). */
export function isExchangeCode(value: string): boolean {
  return value.length <= 16 && /^[A-Z0-9]+(?:[.-][A-Z0-9]+)*$/.test(value);
}

const MONTH_CODES = ["JAN", "FEB", "MAR", "APR", "MAY", "JUN", "JUL", "AUG", "SEP", "OCT", "NOV", "DEC"];

/**
 * An option's name built from its parsed parts in Financial Instrument Information: underlying
 * ticker, expiry, strike, and right, as Interactive Brokers writes it ("ABC 16FEB24 100 P").
 * Null when a part is missing or not of its shape.
 */
function optionNameOf(row: Row): string | null {
  const underlying = (row.Underlying ?? "").trim();
  const expiry = (row.Expiry ?? "").trim();
  const strikeText = (row.Strike ?? "").trim();
  const right = ({ C: "C", P: "P", CALL: "C", PUT: "P" } as Record<string, string>)[(row.Type ?? "").trim().toUpperCase()];
  if (!isTickerSymbol(underlying) || !isCalendarDate(expiry) || !right || !PLAIN_NUMBER.test(strikeText)) return null;
  const strike = new Decimal(strikeText);
  if (!strike.gt(0) || strike.decimalPlaces() > 6) return null;
  const [year, month, day] = expiry.split("-");
  const name = `${underlying} ${day}${MONTH_CODES[Number(month) - 1]}${year.slice(2)} ${strike.toFixed()} ${right}`;
  return isInstrumentName(name) ? name : null;
}

/**
 * Each entry's identity with its occurrence number: the first of a key is the key itself, the
 * others `key#2`, `key#3`, in the order of `rank` and only then of `order` (the file). Groups are
 * built by appending, so a long run of one key costs linear time before its sort.
 */
export function numberRepeated(entries: ReadonlyArray<{ key: string; rank: string; order: number }>): string[] {
  const byKey = new Map<string, number[]>();
  entries.forEach(({ key }, index) => {
    const group = byKey.get(key);
    if (group) group.push(index);
    else byKey.set(key, [index]);
  });
  const ids = new Array<string>(entries.length);
  for (const [key, group] of byKey) {
    group
      .sort((a, b) => {
        const [x, y] = [entries[a], entries[b]];
        return x.rank < y.rank ? -1 : x.rank > y.rank ? 1 : x.order - y.order;
      })
      .forEach((index, occurrence) => (ids[index] = occurrence > 0 ? `${key}#${occurrence + 1}` : key));
  }
  return ids;
}

export function parseIbkrStatement(content: string, options: IbkrStatementOptions): IbkrStatementResult {
  const timeZone = options.timeZone ?? IBKR_DEFAULT_TIME_ZONE;
  if (!isTimeZone(timeZone)) throw new Error(`"${timeZone}" is not a time zone this importer knows. Choose the zone the statement's times are written in.`);
  const sections = readSections(content);
  const rows = (name: string) => sections.get(name)?.rows.map((entry) => entry.row) ?? [];
  const problems: string[] = [];
  const ignored: Record<string, number> = {};
  const heldOut: IbkrHeldOutRow[] = [];
  const unknownColumns: string[] = [];
  const ignore = (reason: string, count = 1) => (ignored[reason] = (ignored[reason] ?? 0) + count);

  const field = (section: string, name: string) =>
    rows(section).find((row) => row["Field Name"] === name)?.["Field Value"] ?? "";
  if (field("Statement", "Title") !== "Activity Statement") {
    throw new Error("Not an Interactive Brokers activity statement");
  }
  const accountId = field("Account Information", "Account");
  const baseCurrency = field("Account Information", "Base Currency");
  const [fromText, toText] = field("Statement", "Period").split(" - ");
  if (!accountId || !baseCurrency || !fromText || !toText) {
    throw new Error("The statement has no account, base currency, or period");
  }
  const statement = { accountId, baseCurrency, from: longDate(fromText), to: longDate(toText) };

  for (const [name, section] of sections) {
    if (CONVERTED_SECTIONS.has(name)) {
      if (section.columns.has("Account")) {
        throw new Error("This statement covers several accounts. Download one activity statement per account and upload each.");
      }
      const known = new Set(KNOWN_COLUMNS[name] ?? []);
      for (const column of section.columns) {
        if (!known.has(column) && !KNOWN_COLUMN_PATTERNS.some((pattern) => pattern.test(column))) unknownColumns.push(`${name}: ${column}`);
      }
      continue;
    }
    if (INFORMATIONAL_SECTIONS.has(name)) continue;
    if (NOTED_SECTIONS[name]) {
      if (section.rows.length) ignore(NOTED_SECTIONS[name], section.rows.length);
      continue;
    }
    const reason = `The section "${name}" is not understood by this importer.`;
    section.rows.forEach((entry, index) => heldOut.push({ section: name, row: index + 1, reason, text: entry.cells.join(", ") }));
  }

  /** Why a row is held out when its cell count differs from its section's header (review 2, finding 10). */
  const widthReason = (entry: { cells: string[]; width: number }) =>
    `The row has ${entry.cells.length} cells but the section's header has ${entry.width}, so its values may sit under the wrong columns or be cut short; the row is not imported.`;

  /** Runs one row; a cell it cannot read holds the row out instead of failing the statement. */
  function eachRow(section: string, body: (row: Row, index: number) => void) {
    (sections.get(section)?.rows ?? []).forEach((entry, index) => {
      if (entry.cells.length !== entry.width) {
        heldOut.push({ section, row: index + 1, reason: widthReason(entry), text: entry.cells.join(", ") });
        return;
      }
      try {
        body(entry.row, index);
      } catch (error) {
        if (!(error instanceof RowError)) throw error;
        heldOut.push({ section, row: index + 1, reason: `${error.message}; the row is not imported.`, text: entry.cells.join(", ") });
      }
    });
  }
  /** Runs `read` and returns how many rows of `section` it held out because they could not be read. */
  function unreadableRows(section: string, read: () => void): number {
    const before = heldOut.filter((row) => row.section === section).length;
    read();
    return heldOut.filter((row) => row.section === section).length - before;
  }
  const holdOut = (section: string, index: number, reason: string) =>
    heldOut.push({ section, row: index + 1, reason, text: sections.get(section)!.rows[index].cells.join(", ") });

  // ---- Instruments, by contract id ----

  const instrumentRows = (sections.get("Financial Instrument Information")?.rows ?? []).filter((entry, index) => {
    if (entry.cells.length === entry.width) return true;
    heldOut.push({ section: "Financial Instrument Information", row: index + 1, reason: widthReason(entry), text: entry.cells.join(", ") });
    return false;
  });
  type Info = IbkrStatementInstrument & { id: string; contractSize: Decimal | null; optionName: string | null; problem: string | null };
  const infos: Info[] = instrumentRows.map(({ row }) => {
    const symbols = (row.Symbol ?? "").split(",").map((symbol) => symbol.trim()).filter(Boolean);
    let contractSize: Decimal | null = null;
    try {
      const size = optionalDecimal(row.Multiplier, "Multiplier");
      contractSize = size && size.gt(0) ? size : null;
    } catch (error) {
      if (!(error instanceof RowError)) throw error;
    }
    const symbol = symbols[symbols.length - 1] ?? "";
    const category = row["Asset Category"] ?? "";
    const conid = (row.Conid ?? "").trim();
    const exchange = (row["Listing Exch"] ?? "").trim();
    const optionName = category === OPTIONS ? optionNameOf(row) : null;
    // These cells reach the shared instrument catalogue, so text of any other shape never does:
    // every row naming such an instrument is held out with the problem.
    let problem: string | null = null;
    if (conid && !isContractId(conid)) problem = `The contract id of an instrument in Financial Instrument Information is not a number of at most ${MAX_CONTRACT_ID_DIGITS} digits`;
    else if (!conid && category === OPTIONS) problem = "An option in Financial Instrument Information has no contract id, so nothing would identify it to a later statement";
    // A row's identity names its instrument by contract id; without one it would take another
    // identity when a later statement supplies the id, and the same event would be added twice.
    else if (!conid) problem = "An instrument in Financial Instrument Information has no contract id, so its rows would take another identity in a statement that states one";
    else if (exchange && !isExchangeCode(exchange)) problem = "The listing exchange of an instrument in Financial Instrument Information is not an exchange code (capital letters and digits)";
    else if (category === OPTIONS && !optionName) problem = "An option in Financial Instrument Information does not state its underlying ticker, expiry date, strike, and right (P or C) in a form that can be read, so it has no name to record";
    return {
      id: isContractId(conid) ? conid : `?${symbol}`,
      symbol,
      symbols,
      category,
      description: row.Description,
      conid: row.Conid,
      isin: row["Security ID"],
      listingExchange: row["Listing Exch"],
      type: row.Type,
      multiplier: contractSize ? contractSize.toFixed() : null,
      contractSize,
      optionName,
      problem
    };
  });
  const byId = new Map<string, Info>();
  for (const info of infos) if (!byId.has(info.id)) byId.set(info.id, info);
  /** Every name a row may use for an instrument: its tickers, and an option's description (trades name options by it). */
  const byName = new Map<string, Set<string>>();
  for (const info of byId.values()) {
    const names = [...info.symbols, ...(info.category === OPTIONS && info.description ? [info.description] : [])];
    for (const name of names) byName.set(name, (byName.get(name) ?? new Set<string>()).add(info.id));
  }

  // Identifier changes: each maps an old conid to its successor.
  const successor = new Map<string, string>();
  function newest(id: string): string {
    const seen = new Set<string>([id]);
    let current = id;
    while (successor.has(current) && !seen.has(successor.get(current)!)) {
      current = successor.get(current)!;
      seen.add(current);
    }
    return current;
  }
  /** Every conid one instrument has had, oldest first. */
  function lineage(id: string): string[] {
    const predecessor = new Map([...successor].map(([from, to]) => [to, from]));
    const ids = [newest(id)];
    while (predecessor.has(ids[0]) && !ids.includes(predecessor.get(ids[0])!)) ids.unshift(predecessor.get(ids[0])!);
    return ids;
  }
  /** When each replaced conid was replaced (the identifier change's instant, in ms). */
  const changedAt = new Map<string, number>();
  /**
   * The conid an instrument had at `at`: the one a statement covering only that time lists. A
   * row's import identity uses it, so a statement that also covers a later identifier change
   * gives the row the same identity as one that does not.
   */
  function contractAt(id: string, at: number): string {
    const ids = lineage(id);
    let index = 0;
    while (index + 1 < ids.length && (changedAt.get(ids[index]) ?? Infinity) <= at) index += 1;
    return ids[index];
  }

  /**
   * The instrument a row's name means (its conid), or `?name` for a name Financial Instrument
   * Information does not list. A name two instruments share is narrowed by the ISIN when the row
   * gives one; if it still means two different instruments the row is held out.
   */
  function resolveName(name: string, isin?: string): string {
    let candidates = [...(byName.get(name) ?? [])];
    if (candidates.length > 1 && isin) {
      const narrowed = candidates.filter((id) => byId.get(id)?.isin === isin);
      if (narrowed.length) candidates = narrowed;
    }
    if (!candidates.length) return `?${name}`;
    const instruments = new Set(candidates.map(newest));
    if (instruments.size > 1) throw new RowError(`Financial Instrument Information lists more than one instrument as "${name.slice(0, 40)}", so the row cannot be told apart`);
    return candidates.length === 1 ? candidates[0] : [...instruments][0];
  }
  /** The key positions are compared on: the newest conid of the instrument a name means. */
  const positionKey = (name: string, isin?: string) => newest(resolveName(name, isin));
  const labelOf = (key: string) => {
    const info = byId.get(key);
    if (!info) return key.startsWith("?") ? key.slice(1) : key;
    return info.category === OPTIONS && info.description ? info.description : info.symbol;
  };
  /** An option's contract size; holds the row out when the statement does not state it. */
  function contractSize(id: string, name: string): Decimal {
    const info = byId.get(id);
    if (!info) throw new RowError(`The option "${name.slice(0, 40)}" is not described in Financial Instrument Information, so its contract size is not known`);
    if (!info.contractSize) throw new RowError(`Financial Instrument Information states no multiplier for the option "${name.slice(0, 40)}", so its contract size is not known`);
    return info.contractSize;
  }
  function units(quantity: Decimal, size: Decimal, what: string): Decimal {
    const product = quantity.times(size);
    if (product.decimalPlaces() > 12) throw new RowError(`${what}: ${quantity.toFixed()} contracts of ${size.toFixed()} has more than 12 decimal places`);
    return product;
  }

  // The currency each instrument trades in: its trades', else its open position's.
  const instrumentCurrency = new Map<string, string>();
  const noteCurrency = (name: string | undefined, currency: string | undefined, category: string | undefined) => {
    if (!name || !SECURITY_CATEGORIES.has(category ?? "") || !/^[A-Z]{3}$/.test(currency ?? "")) return;
    try {
      const key = positionKey(name);
      if (!instrumentCurrency.has(key)) instrumentCurrency.set(key, currency!);
    } catch (error) {
      if (!(error instanceof RowError)) throw error;
    }
  };

  const missingInfo = new Set<string>();

  /** The instrument behind a conid, as every row of this statement names it. Text not of an instrument's shape holds the row out (review 2, finding 3). */
  function identity(id: string): InstrumentIdentity {
    const ids = lineage(id);
    const current = ids[ids.length - 1];
    const info = byId.get(current);
    const currency = ids.map((each) => instrumentCurrency.get(each)).find(Boolean);
    const conids = ids.filter((each) => byId.has(each) && !each.startsWith("?"));
    const aliasesOf = (hint: Partial<InstrumentIdentity>) => [
      ...conids.map((conid) => ({ source: "ibkr", aliasType: "conid", aliasValue: conid })),
      ...(hint.aliases ?? [])
    ];
    if (info?.problem) throw new RowError(info.problem);
    const exchange = info?.listingExchange?.trim() || undefined;
    if (info?.category === OPTIONS) {
      // An option's statement symbol ("ABC   250620C00200000") is not a ticker and must not
      // reach a price provider, and its description is the statement's free text: it is known
      // by its conid and named from its parsed parts ("ABC 20JUN25 200 C").
      return { name: info.optionName!, exchange, currency, assetType: "option", aliases: aliasesOf({}) };
    }
    const symbol = info?.symbol ?? current.slice(1);
    if (!isTickerSymbol(symbol)) throw new RowError(`The symbol "${symbol.slice(0, 40)}" is not a ticker`);
    if (info?.description && !isInstrumentName(info.description)) {
      throw new RowError(`The description of ${symbol} in Financial Instrument Information is longer than ${MAX_INSTRUMENT_NAME_LENGTH} characters or contains control characters`);
    }
    if (!info) {
      if (!missingInfo.has(symbol)) {
        missingInfo.add(symbol);
        problems.push(`symbol ${symbol} is missing from Financial Instrument Information`);
      }
      // Without a contract id the row's identity would change once a statement describes the instrument.
      throw new RowError(`${symbol} is not described in Financial Instrument Information, so it has no contract id to identify its rows to a later statement`);
    }
    // A caller's override may be keyed by any ticker the instrument has had; the newest wins.
    const names = ids.flatMap((each) => byId.get(each)?.symbols ?? []).reverse();
    const hint = [symbol, ...names].map((name) => options.instruments?.[name]).find(Boolean) ?? {};
    if (info?.category === "Mutual Funds") {
      // A fund is identified by its ISIN when the statement gives one.
      const checked = checkInstrumentText({ symbol, isin: info.isin, name: info.description });
      if (!checked.ok) throw new RowError(checked.reason);
      return {
        symbol,
        isin: checked.isin,
        name: checked.name,
        exchange,
        currency,
        assetType: "fund",
        ...hint,
        aliases: aliasesOf(hint)
      };
    }
    // A stock's or ETF's Security ID is its ISIN when it is one whose check digit agrees (WP22), so
    // the catalogue can tell it is the share another broker's file names. A CUSIP or an empty cell
    // leaves it known by its conid, as before; neither holds the row out. After an identifier change
    // this is the newest conid's ISIN; the catalogue finds the instrument by its conid (see
    // `findInstrumentByIdentity`).
    const securityId = info?.isin?.trim().toUpperCase();
    return {
      symbol,
      ...(securityId && isIsin(securityId) ? { isin: securityId } : {}),
      name: info?.description,
      exchange,
      currency,
      ...hint,
      aliases: aliasesOf(hint)
    };
  }

  /**
   * "EXI2(DE0006289382) Cash Dividend ..." names the payer by ticker and ISIN. A row whose payer
   * cannot be found in Financial Instrument Information is held out: written without its
   * instrument it would be income from nothing, and the statement that describes the payer would
   * write the same row with it.
   */
  function payer(description: string): string {
    const match = /^(\S+?)\s*\(([A-Z]{2}[A-Z0-9]{9}\d)\)/.exec(description);
    if (!match) {
      throw new RowError(
        "The description does not name the paying instrument by ticker and ISIN, so the income cannot be given to a holding; download the statement again from the broker's Activity Statement"
      );
    }
    const [, ticker, isin] = match;
    // Security IDs are compared in the form the description prints (upper case, trimmed): a payer
    // described in lower case must not miss here and fall to the ticker (review finding 4).
    const securityIdOf = (id: string) => (byId.get(id)?.isin ?? "").trim().toUpperCase();
    const sameIsin = [...byId.values()].filter((instrument) => securityIdOf(instrument.id) === isin);
    const found =
      sameIsin.find((instrument) => instrument.symbols.includes(ticker)) ?? (sameIsin.length === 1 ? sameIsin[0] : undefined);
    if (found) return found.id;
    if (sameIsin.length) {
      throw new RowError(`Financial Instrument Information lists more than one instrument with ISIN ${isin} and none as ${ticker.slice(0, 40)}, so which one paid cannot be told`);
    }
    // A stock whose Security ID is blank or a CUSIP is described without its ISIN: the ticker
    // finds it, when exactly one instrument (one contract lineage) carries the ticker and it
    // states no other ISIN. A ticker two instruments carry cannot say which paid (review finding 4).
    const carriers = [...(byName.get(ticker) ?? [])];
    if (new Set(carriers.map(newest)).size > 1) {
      throw new RowError(
        `Financial Instrument Information lists more than one instrument as ${ticker.slice(0, 40)} and none with ISIN ${isin}, so which one paid cannot be told`
      );
    }
    const byTicker = carriers.filter((id) => !isIsin(securityIdOf(id)));
    if (byTicker.length) return byTicker[0];
    throw new RowError(
      `The paying instrument (${ticker.slice(0, 40)}, ISIN ${isin}) is not described in Financial Instrument Information, so the income cannot be given to a holding; download the statement again with that section included`
    );
  }

  const transactions: CanonicalTransaction[] = [];
  const periodTotals: CanonicalTransaction[] = [];
  /** Each row's identity before numbering, and what orders rows that share one. */
  const identities = new Map<CanonicalTransaction, { key: string; rank: string; order: number }>();

  /**
   * Adds a row with the identity `key`. Rows sharing a key are numbered (`#2`, `#3`) in the order
   * of `rank`, their other figures, and only then of the file, so a statement listing them in
   * another order gives each the same id. The id is set by `numberIdentities` once every row is in.
   */
  function emit(
    key: string,
    tx: Pick<CanonicalTransaction, "type" | "tradeDate" | "currency" | "amount"> & Partial<CanonicalTransaction>,
    section: string,
    extra: Record<string, unknown> = {},
    rank = ""
  ): CanonicalTransaction {
    const amount = new Decimal(tx.amount as Decimal.Value);
    const row: CanonicalTransaction = {
      source: TransactionSource.CSV,
      account: options.account,
      fees: "0",
      taxes: "0",
      ...tx,
      amount: amount.toFixed(),
      externalId: `ibkr:${accountId}:${key}`,
      metadata: { ibkrStatement: { section, period: `${statement.from}_${statement.to}`, ...extra } }
    };
    identities.set(row, { key, rank, order: identities.size });
    transactions.push(row);
    return row;
  }
  function numberIdentities() {
    const rows = [...identities.keys()];
    numberRepeated([...identities.values()]).forEach((id, index) => (rows[index].externalId = `ibkr:${accountId}:${id}`));
  }

  // Each day's start is worked out once per statement (a zone conversion is costly and cash rows
  // repeat their days); every row gets its own Date.
  const dayStarts = new Map<string, number>();
  const midnight = (date: string) => {
    let start = dayStarts.get(date);
    if (start === undefined) {
      start = zonedInstant(date, "00:00:00", timeZone).getTime();
      dayStarts.set(date, start);
    }
    return new Date(start);
  };
  /** The instant a row's wall-clock time names; a time the zone skipped or showed twice holds the row out. */
  function instant(date: string, time: string, what: string): Date {
    const exact = exactZonedInstant(date, time, timeZone);
    if (!exact) throw new RowError(`${what}: ${date} ${time} is not one moment in ${timeZone} (the clocks skipped it or showed it twice)`);
    return exact;
  }
  const isTotal = (value: string | undefined) => (value ?? "").startsWith("Total");
  /** A section's data rows with an index, after the width check; rows of other widths are held out. */
  const readable = (section: string) =>
    (sections.get(section)?.rows ?? []).flatMap((entry, index) => {
      if (entry.cells.length === entry.width) return [{ row: entry.row, index }];
      heldOut.push({ section, row: index + 1, reason: widthReason(entry), text: entry.cells.join(", ") });
      return [];
    });
  const rowError = (section: string, index: number, error: unknown) => {
    if (!(error instanceof RowError)) throw error;
    holdOut(section, index, `${error.message}; the row is not imported.`);
  };

  // ---- Corporate actions: identifier changes first, so every row names the instrument by its newest conid ----

  type Split = { index: number; row: Row; key: string; name: string; from: Decimal; to: Decimal; quantity: Decimal; when: Date; wall: string };
  const splits: Split[] = [];
  const changes = new Map<string, Array<{ index: number; id: string; quantity: Decimal; at: number }>>();
  for (const { row, index } of readable("Corporate Actions")) {
    if (isTotal(row["Asset Category"])) continue;
    try {
      const description = row.Description ?? "";
      const tail = corporateActionTail(description);
      const change = tail && /^\S+?\([A-Z0-9]{12}\) CUSIP\/ISIN Change to \([A-Z0-9]{9,12}\)$/.test(tail.head);
      const split = tail && /^\S+?\([A-Z0-9]{12}\) Split (\d+) for (\d+)$/.exec(tail.head);
      if (!tail || (!change && !split) || !SECURITY_CATEGORIES.has(row["Asset Category"]) || row["Asset Category"] === OPTIONS) {
        holdOut("Corporate Actions", index, CORPORATE_ACTION_REASON);
        continue;
      }
      const what = `Corporate Actions ${row["Report Date"] ?? ""}`.trim();
      const quantity = decimal(row.Quantity, what, "Quantity");
      if (!decimal(row.Proceeds, what, "Proceeds").isZero() || quantity.isZero()) {
        holdOut("Corporate Actions", index, `${CORPORATE_ACTION_REASON} (This one moves cash or no shares.)`);
        continue;
      }
      const stamp = dateAndTime(row["Date/Time"], what);
      const when = instant(stamp.date, stamp.time, what);
      const id = resolveName(tail.symbol, tail.isin);
      if (change) {
        const group = `${row["Date/Time"]}|${tail.head}`;
        const entries = changes.get(group) ?? [];
        entries.push({ index, id, quantity, at: when.getTime() });
        changes.set(group, entries);
        continue;
      }
      const [, to, from] = split!;
      if (Number(from) <= 0 || Number(to) <= 0) {
        holdOut("Corporate Actions", index, CORPORATE_ACTION_REASON);
        continue;
      }
      splits.push({ index, row, key: id, name: tail.symbol, from: new Decimal(from), to: new Decimal(to), quantity, when, wall: `${stamp.date}T${stamp.time}` });
    } catch (error) {
      rowError("Corporate Actions", index, error);
    }
  }
  for (const entries of changes.values()) {
    const removed = entries.filter((entry) => entry.quantity.lt(0));
    const added = entries.filter((entry) => entry.quantity.gt(0));
    const pair = removed.length === 1 && added.length === 1 ? { from: removed[0], to: added[0] } : null;
    let reason: string | null = null;
    if (!pair) reason = "This identifier change does not have exactly one row taking the holding off the old identifier and one putting it on the new one, so it cannot be followed.";
    else if (!pair.from.quantity.abs().eq(pair.to.quantity)) reason = "This identifier change removes and adds different quantities, so it is not only a change of identifier.";
    else if (pair.from.id.startsWith("?") || pair.to.id.startsWith("?")) reason = "Financial Instrument Information does not describe both sides of this identifier change, so it cannot be followed.";
    if (reason || !pair) {
      for (const entry of entries) holdOut("Corporate Actions", entry.index, `${reason} ${CORPORATE_ACTION_REASON}`);
      continue;
    }
    if (pair.from.id !== pair.to.id && newest(pair.to.id) !== pair.from.id) {
      successor.set(pair.from.id, pair.to.id);
      changedAt.set(pair.from.id, pair.to.at);
    }
    ignore("Corporate Actions identifier-change rows (the same holding under a new identifier)", 2);
  }
  const identifierChanges = [...successor].map(([from, to]) => ({ from, to }));

  for (const entry of rows("Trades")) {
    if (entry.DataDiscriminator === "Order") noteCurrency(entry.Symbol, entry.Currency, entry["Asset Category"]);
  }
  for (const entry of rows("Open Positions")) {
    if (entry.DataDiscriminator === "Summary") noteCurrency(entry.Symbol, entry.Currency, entry["Asset Category"]);
  }

  // ---- Transaction fees: stamp tax and similar, already inside a trade's Comm/Fee ----

  type FeeGroup = { indexes: number[]; tax: Decimal; total: Decimal; currencies: Set<string>; refund: boolean; used: boolean };
  const transactionFees = new Map<string, FeeGroup>();
  for (const { row, index } of readable("Transaction Fees")) {
    if (isTotal(row["Asset Category"])) continue;
    try {
      const key = `${row.Symbol}|${row["Date/Time"]}`;
      const what = `Transaction Fees ${row["Date/Time"]}`;
      const amount = decimal(row.Amount, what, "Amount");
      const currency = currencyCode(row.Currency, what);
      const group = transactionFees.get(key) ?? { indexes: [], tax: ZERO, total: ZERO, currencies: new Set<string>(), refund: false, used: false };
      group.indexes.push(index);
      group.total = group.total.plus(amount);
      if (amount.gt(0)) group.refund = true;
      if (/tax/i.test(row.Description ?? "")) group.tax = group.tax.plus(amount);
      group.currencies.add(currency);
      transactionFees.set(key, group);
    } catch (error) {
      rowError("Transaction Fees", index, error);
    }
  }
  const ordersAt = new Map<string, number>();
  for (const entry of rows("Trades")) {
    if (entry.DataDiscriminator !== "Order") continue;
    const key = `${entry.Symbol}|${entry["Date/Time"]}`;
    ordersAt.set(key, (ordersAt.get(key) ?? 0) + 1);
  }
  /** The tax inside a trade's commission, from Transaction Fees; their rows are held out when they cannot be inside it. */
  function taxInside(symbol: string, stamp: string, currency: string, commission: Decimal): Decimal {
    const group = transactionFees.get(`${symbol}|${stamp}`);
    if (!group) return ZERO;
    group.used = true;
    let reason: string | null = null;
    if ((ordersAt.get(`${symbol}|${stamp}`) ?? 0) > 1) reason = "More than one order has this symbol and time, so which order's commission holds this fee cannot be told.";
    else if (group.currencies.size !== 1 || !group.currencies.has(currency)) reason = "The fee is in another currency than its trade, so it cannot be inside the trade's commission.";
    // Every part must be a charge: a refund among them could make the tax larger than the fees it sits in.
    else if (group.refund || group.total.abs().gt(commission.abs())) reason = "The fees exceed the trade's commission (or are refunds), so they cannot be inside it.";
    if (reason) {
      for (const index of group.indexes) holdOut("Transaction Fees", index, `${reason} The trade's commission is imported as a whole.`);
      return ZERO;
    }
    ignore("Transaction Fees rows (already inside a trade's commission)", group.indexes.length);
    return group.tax.abs();
  }

  /**
   * Holds a trade out unless its proceeds are what its quantity and price say: money paid for a
   * purchase and received for a sale, equal to quantity times price (in the ledger's units) to
   * within the rounding of the printed price and a cent.
   */
  function checkProceeds(units: Decimal, price: Decimal, priceText: string | undefined, proceeds: Decimal, what: string) {
    if (units.isZero()) throw new RowError(`${what}: the quantity is zero`);
    if (!price.gt(0)) throw new RowError(`${what}: the price is not above zero, so the trade's value is not stated`);
    if (units.gt(0) ? !proceeds.lt(0) : !proceeds.gt(0)) {
      throw new RowError(`${what}: the proceeds ${proceeds.toFixed()} ${units.gt(0) ? "do not pay for a purchase" : "are not received for a sale"}`);
    }
    const tolerance = units.abs().times(new Decimal(10).pow(-printedPlaces(priceText)).div(2)).plus("0.01");
    const gross = units.times(price);
    if (proceeds.plus(gross).abs().gt(tolerance)) {
      throw new RowError(`${what}: the proceeds ${proceeds.toFixed()} are not the quantity times the price (${gross.neg().toFixed()})`);
    }
  }

  // ---- Trades ----

  eachRow("Trades", (row, index) => {
    const category = row["Asset Category"];
    const discriminator = row.DataDiscriminator;
    if (DETAIL_DISCRIMINATORS.has(discriminator)) {
      ignore(`Trades ${discriminator} rows (detail of an Order row)`);
      return;
    }
    if (discriminator !== "Order") {
      holdOut("Trades", index, `Trades rows of kind "${discriminator}" are not understood by this importer.`);
      return;
    }
    if (category !== "Forex" && !SECURITY_CATEGORIES.has(category)) {
      holdOut("Trades", index, `Trades in "${category}" are not imported yet (only stocks, ETFs, mutual funds, options, and currency conversions are).`);
      return;
    }
    if (category !== "Forex") {
      const codes = (row.Code ?? "").split(";").map((code) => code.trim());
      const lifecycle = codes.find((code) => LIFECYCLE_CODES[code]);
      if (lifecycle) {
        holdOut(
          "Trades",
          index,
          `This trade is part of ${LIFECYCLE_CODES[lifecycle]} (code ${lifecycle}). The ledger does not model option expiry, exercise, or assignment yet, so it is not imported; record it as a correction. The self-check shows its effect on positions and cash.`
        );
        return;
      }
    }
    // Fund orders carry a "Trade Date" with no time; they are dated at midnight in the statement's zone.
    let date: string;
    let time: string | undefined;
    if (row["Date/Time"] !== undefined && row["Date/Time"] !== "") {
      ({ date, time } = dateAndTime(row["Date/Time"], "Trades"));
    } else if (row["Trade Date"] !== undefined && category !== "Forex") {
      date = isoDate(row["Trade Date"], "Trades");
    } else {
      throw new RowError(`Trades: "${row["Date/Time"] ?? ""}" is not a date and time`);
    }
    const stampText = row["Date/Time"] || row["Trade Date"];
    const what = `Trades ${row.Symbol} ${stampText}`;
    const tradeDate = time ? instant(date, time, what) : midnight(date);
    const quantity = decimal(row.Quantity, what, "Quantity");
    const price = decimal(row["T. Price"], what, "T. Price");
    const proceeds = decimal(row.Proceeds, what, "Proceeds");
    const currency = currencyCode(row.Currency, what);
    // The wall-clock time as written (a date-only order at midnight), whatever the zone chosen.
    const wall = `${date}T${time ?? "00:00:00"}`;

    if (category !== "Forex") {
      const id = resolveName(row.Symbol ?? "");
      const position = newest(id);
      const option = category === OPTIONS;
      const size = option ? contractSize(id, row.Symbol ?? "") : ONE;
      const shares = units(quantity, size, what);
      checkProceeds(shares, price, row["T. Price"], proceeds, what);
      const commission = decimal(row["Comm/Fee"], what, "Comm/Fee");
      if (commission.gt(0)) throw new RowError(`${what}: the commission ${commission.toFixed()} pays the account, so it cannot be recorded as a fee`);
      const instrument = identity(id);
      const tax = taxInside(row.Symbol ?? "", stampText, currency, commission);
      const buy = quantity.gt(0);
      // Identified by the contract the trade was in, its wall-clock time, quantity, and price,
      // never by how the statement prints its ticker; executions alike in all of those are
      // numbered by their proceeds and commission, not by their place in the file. A changed
      // commission or proceeds keeps the identity, so it shows as a conflict, never a second row.
      const facts = [contractAt(id, tradeDate.getTime()), wall, quantity.toFixed(), price.toFixed()];
      emit(
        `trade:${facts.join(":")}`,
        {
          type: buy ? TransactionType.BUY : TransactionType.SELL,
          tradeDate,
          currency,
          amount: proceeds.plus(commission),
          quantity: shares.toFixed(),
          price: price.toFixed(),
          fees: commission.abs().minus(tax).toFixed(),
          taxes: tax.toFixed(),
          description:
            `${buy ? "Buy" : "Sell"} ${shares.abs().toFixed()} ${row.Symbol} at ${price.toFixed()} ${currency}` +
            (option ? ` (${quantity.abs().toFixed()} contracts of ${size.toFixed()})` : ""),
          instrument
        },
        "Trades",
        {
          symbol: row.Symbol,
          position,
          codes: row.Code || undefined,
          ...(category === "Stocks" ? {} : { category }),
          ...(option ? { contracts: quantity.toFixed(), multiplier: size.toFixed() } : {})
        },
        `${proceeds.toFixed()}|${commission.toFixed()}`
      );
      return;
    }
    // "EUR.GBP": Quantity is the first currency, Proceeds the second, both signed.
    const pair = /^([A-Z]{3})\.([A-Z]{3})$/.exec(row.Symbol ?? "");
    if (!pair || pair[2] !== currency || pair[1] === pair[2]) throw new RowError(`${what}: unexpected currency pair`);
    const [, base, quote] = pair;
    // A conversion of no quantity is the broker's rounding residue (proceeds of a billionth of a
    // unit, either sign). It is taken as the statement writes it while its proceeds are under a
    // cent; nothing else about it can be checked.
    const residue = quantity.isZero() && price.gt(0) && proceeds.abs().lt("0.01");
    if (!residue) checkProceeds(quantity, price, row["T. Price"], proceeds, what);
    // A conversion's commission is stated in its own column with its currency ("Comm in GBP").
    // Without exactly one such column the commission is not stated in a currency that can be
    // told (a "Comm/Fee" cell names none), so the row is held out rather than read as free.
    const commissionColumns = Object.keys(row).filter((column) => /^Comm in [A-Z]{3}$/.test(column));
    if (commissionColumns.length !== 1) {
      throw new RowError(`${what}: the conversion's commission is not stated in one "Comm in" column that names its currency`);
    }
    const [commissionColumn] = commissionColumns;
    const commission = decimal(row[commissionColumn], what, commissionColumn);
    if (commission.gt(0)) throw new RowError(`${what}: the commission ${commission.toFixed()} pays the account, so it cannot be recorded as a fee`);
    const key = [`${base}.${quote}`, wall, quantity.toFixed(), price.toFixed()].join(":");
    const rank = `${proceeds.toFixed()}|${commission.toFixed()}`;
    const description =
      `Currency conversion ${row.Symbol} at ${price.toFixed()}: ` +
      (quantity.gt(0)
        ? `bought ${quantity.toFixed()} ${base} for ${proceeds.abs().toFixed()} ${quote}`
        : `sold ${quantity.abs().toFixed()} ${base} for ${proceeds.abs().toFixed()} ${quote}`);
    const leg = { type: TransactionType.FX, tradeDate, price: price.toFixed(), description };
    emit(`fx:${key}:${base}`, { ...leg, currency: base, amount: quantity }, "Trades", { pair: row.Symbol }, rank);
    emit(`fx:${key}:${quote}`, { ...leg, currency: quote, amount: proceeds }, "Trades", { pair: row.Symbol }, rank);
    if (!commission.isZero() && commissionColumn) {
      emit(
        `fx:${key}:commission`,
        {
          type: TransactionType.FEE,
          tradeDate,
          currency: commissionColumn.slice("Comm in ".length),
          amount: commission,
          description: `Commission on currency conversion ${row.Symbol}`
        },
        "Trades",
        { pair: row.Symbol },
        rank
      );
    }
  });

  for (const group of transactionFees.values()) {
    if (group.used) continue;
    for (const index of group.indexes) {
      holdOut("Transaction Fees", index, "No imported trade of this statement has this fee's symbol and time, so whether its cash is counted cannot be told; the row is not imported.");
    }
  }

  eachRow("Deposits & Withdrawals", (row) => {
    if (isTotal(row.Currency)) return;
    const what = `Deposits & Withdrawals ${row["Settle Date"]}`;
    const date = isoDate(row["Settle Date"], what);
    const amount = decimal(row.Amount, what, "Amount");
    const currency = currencyCode(row.Currency, what);
    emit(
      `cash:${currency}:${date}:${amount.toFixed()}:${shortHash(row.Description ?? "")}`,
      {
        type: amount.gte(0) ? TransactionType.DEPOSIT : TransactionType.WITHDRAWAL,
        tradeDate: midnight(date),
        currency,
        amount,
        description: row.Description
      },
      "Deposits & Withdrawals"
    );
  });

  const dated: Array<{ section: string; type: TransactionType; instrument: boolean; total: (row: Row) => boolean }> = [
    { section: "Dividends", type: TransactionType.DIVIDEND, instrument: true, total: (row) => isTotal(row.Currency) },
    { section: "Withholding Tax", type: TransactionType.TAX, instrument: true, total: (row) => isTotal(row.Currency) },
    { section: "Interest", type: TransactionType.INTEREST, instrument: false, total: (row) => isTotal(row.Currency) },
    { section: "Fees", type: TransactionType.FEE, instrument: false, total: (row) => isTotal(row.Subtitle) }
  ];
  for (const { section, type, instrument, total } of dated) {
    eachRow(section, (row) => {
      if (total(row)) return;
      const what = `${section} ${row.Date}`;
      const date = isoDate(row.Date, what);
      const amount = decimal(row.Amount, what, "Amount");
      const currency = currencyCode(row.Currency, what);
      const id = instrument ? payer(row.Description ?? "") : undefined;
      const identified = id ? identity(id) : undefined;
      emit(
        `${type.toLowerCase()}:${currency}:${date}:${amount.toFixed()}:${shortHash(row.Description ?? "")}`,
        {
          type,
          tradeDate: midnight(date),
          currency,
          amount,
          description: row.Description,
          instrument: identified
        },
        section,
        id ? { symbol: byId.get(id)?.symbol } : {}
      );
    });
  }

  // Cash Report: one block of lines per currency, plus a base-currency summary that is ignored.
  const report = new Map<string, Map<string, Decimal>>();
  /** The lines the ledger depends on: each must state its figure. */
  const cashLinesRead = new Set(["Starting Cash", "Ending Cash", ...Object.keys(SUMMARY_ONLY_LINES)]);
  const cashUnreadable = unreadableRows("Cash Report", () =>
    eachRow("Cash Report", (row) => {
      // The base-currency summary restates the per-currency blocks in the base currency. Any other
      // row whose currency cannot be read is unreadable, so the cash it belongs to is not complete.
      if (row.Currency === BASE_CURRENCY_SUMMARY) return;
      const currency = currencyCode(row.Currency, `Cash Report ${row["Currency Summary"] ?? ""}`.trim());
      const lines = report.get(currency) ?? new Map<string, Decimal>();
      report.set(currency, lines);
      const line = row["Currency Summary"];
      const what = `Cash Report ${currency} ${line}`;
      const amount = cashLinesRead.has(line) ? decimal(row.Total, what, "Total") : optionalDecimal(row.Total, what);
      if (amount === null) return;
      if (lines.has(line) && !lines.get(line)!.eq(amount)) throw new RowError(`${what}: the Cash Report states this line twice with different figures`);
      lines.set(line, amount);
    })
  );
  /** Whether a currency's block states both its starting and its ending cash. */
  const cashStated = (lines: Map<string, Decimal> | undefined) => Boolean(lines?.has("Starting Cash") && lines.has("Ending Cash"));
  for (const [currency, lines] of report) {
    for (const [line, type] of Object.entries(SUMMARY_ONLY_LINES)) {
      const amount = lines.get(line) ?? ZERO;
      if (amount.isZero()) continue;
      periodTotals.push(
        emit(
          `summary:${line.toLowerCase().replaceAll(" ", "-")}:${currency}:${statement.from}_${statement.to}`,
          {
            type,
            tradeDate: midnight(statement.to),
            currency,
            amount,
            description: `${line} for ${statement.from} to ${statement.to} (the statement gives a total only, so it is dated at the period end)`
          },
          "Cash Report",
          { summaryOnly: true }
        )
      );
    }
  }

  // The quantities the statement opens with. The list is the statement's whole opening only when
  // the section is there and every row of it was read, holdings of kinds not read included.
  const prior = new Map<string, Decimal>();
  let unreadOpeningHolding = false;
  const priorUnreadable = unreadableRows("Mark-to-Market Performance Summary", () =>
    eachRow("Mark-to-Market Performance Summary", (row) => {
      const category = row["Asset Category"];
      const what = `Mark-to-Market ${row.Symbol}`;
      if (!SECURITY_CATEGORIES.has(category) || !row.Symbol) {
        if (row.Symbol && category !== "Forex" && !isTotal(category) && !(optionalDecimal(row["Prior Quantity"], what)?.isZero() ?? true)) unreadOpeningHolding = true;
        return;
      }
      const id = resolveName(row.Symbol);
      const size = category === OPTIONS ? contractSize(id, row.Symbol) : ONE;
      const quantity = units(decimal(row["Prior Quantity"], what, "Prior Quantity"), size, what);
      const key = newest(id);
      prior.set(key, (prior.get(key) ?? ZERO).plus(quantity));
    })
  );
  const openingComplete = sections.has("Mark-to-Market Performance Summary") && priorUnreadable === 0 && !unreadOpeningHolding;

  // Splits, now that the holding before each one is known: the statement's quantity must be
  // exactly what the stated ratio does to the shares held at the time.
  splits.sort((a, b) => a.when.getTime() - b.when.getTime());
  for (const split of splits) {
    try {
      const key = newest(split.key);
      const before = transactions
        .filter((tx) => statementMetadata(tx)?.position === key && tx.tradeDate.getTime() < split.when.getTime() && tx.quantity !== undefined && tx.quantity !== null)
        .reduce((sum, tx) => sum.plus(new Decimal(tx.quantity as Decimal.Value)), prior.get(key) ?? ZERO);
      if (!split.quantity.times(split.from).eq(before.times(split.to.minus(split.from)))) {
        holdOut(
          "Corporate Actions",
          split.index,
          `The split's quantity (${split.quantity.toFixed()}) is not what ${split.to.toFixed()} for ${split.from.toFixed()} does to the ${before.toFixed()} shares held before it, so it is not imported; record it as a correction. The self-check shows its effect on positions.`
        );
        continue;
      }
      const ratio = `${split.to.toFixed()} for ${split.from.toFixed()}`;
      const instrument = identity(split.key);
      const currency = currencyCode(split.row.Currency, "Corporate Actions");
      emit(
        `split:${contractAt(split.key, split.when.getTime())}:${split.wall}:${split.quantity.toFixed()}`,
        {
          type: TransactionType.SPLIT,
          tradeDate: split.when,
          currency,
          amount: ZERO,
          quantity: split.quantity.toFixed(),
          description: `${split.name} split ${ratio}: ${split.quantity.toFixed()} shares ${split.quantity.gt(0) ? "added to" : "removed from"} ${before.toFixed()}`,
          instrument
        },
        "Corporate Actions",
        { symbol: split.name, position: key, ratio }
      );
    } catch (error) {
      rowError("Corporate Actions", split.index, error);
    }
  }

  // Ending positions: a complete record only when the section is there and every row of it was read.
  const openRows: IbkrOpenPosition[] = [];
  let openNote: string | undefined = sections.has("Open Positions") ? undefined : "The statement has no Open Positions section, so it states no positions to store as evidence.";
  let unreadCategory = 0;
  const open = new Map<string, Decimal>();
  /** The instruments (category and symbol) that lots name, and those whose Summary row was read. */
  const lotInstruments = new Map<string, string>();
  const summariesRead = new Set<string>();
  const instrumentOf = (row: Row) => `${row["Asset Category"] ?? ""}|${row.Symbol ?? ""}`;
  const openHeldOut = unreadableRows("Open Positions", () =>
    eachRow("Open Positions", (row, index) => {
      if (POSITION_DETAIL_DISCRIMINATORS.has(row.DataDiscriminator)) {
        lotInstruments.set(instrumentOf(row), row.Symbol ?? "");
        ignore(`Open Positions ${row.DataDiscriminator} rows (detail of a Summary row)`);
        return;
      }
      // A row of a kind not known could be a position, so the list is not complete without it.
      if (row.DataDiscriminator !== "Summary") throw new RowError(`Open Positions rows of kind "${(row.DataDiscriminator ?? "").slice(0, 40)}" are not understood by this importer`);
      const category = row["Asset Category"];
      if (!SECURITY_CATEGORIES.has(category)) {
        unreadCategory += 1;
        openNote = "The statement holds positions this importer does not read, so its position list is not stored as complete evidence.";
        holdOut("Open Positions", index, `Positions in "${category}" are not imported yet (only stocks, ETFs, mutual funds, and options are).`);
        return;
      }
      const what = `Open Positions ${row.Symbol}`;
      const option = category === OPTIONS;
      if (!option && !isTickerSymbol(row.Symbol ?? "")) throw new RowError(`${what}: the symbol is not a ticker`);
      const id = resolveName(row.Symbol ?? "");
      const size = option ? contractSize(id, row.Symbol ?? "") : ONE;
      const mult = optionalDecimal(row.Mult, what);
      if (option && mult !== null && !mult.eq(size)) {
        throw new RowError(`${what}: the multiplier ${row.Mult} differs from the ${size.toFixed()} Financial Instrument Information states`);
      }
      const quantity = units(decimal(row.Quantity, what, "Quantity"), size, what);
      const currency = currencyCode(row.Currency, what);
      const value = optionalDecimal(row.Value, what);
      const instrument = identity(id);
      const key = newest(id);
      open.set(key, (open.get(key) ?? ZERO).plus(quantity));
      openRows.push({ symbol: labelOf(key), key, currency, quantity, value, instrument });
      summariesRead.add(instrumentOf(row));
    })
  );
  const openUnreadable = openHeldOut - unreadCategory;
  if (openUnreadable) openNote = "A position row could not be read, so the position list is not stored as complete evidence.";
  // A lot is part of a position its Summary row states; lots with no Summary row read for their
  // instrument are a position the list would leave out.
  const lotsWithoutSummary = [...lotInstruments].filter(([instrument]) => !summariesRead.has(instrument)).map(([, symbol]) => symbol);
  if (lotsWithoutSummary.length && !openUnreadable) {
    openNote =
      `Open Positions lists lots of ${lotsWithoutSummary.map((symbol) => symbol.slice(0, 40)).join(", ")} without a Summary row of the position that could be read, ` +
      "so the position list is not stored as complete evidence; download the statement again with Open Positions in full.";
  }
  const openComplete = sections.has("Open Positions") && openHeldOut === 0 && lotsWithoutSummary.length === 0;
  // A row the self-check depends on that could not be read means the check cannot vouch for the statement.
  for (const [section, count] of [["Cash Report", cashUnreadable], ["Mark-to-Market Performance Summary", priorUnreadable], ["Open Positions", openUnreadable]] as const) {
    if (count) problems.push(`${count} ${count === 1 ? "row" : "rows"} of ${section} could not be read, so the figures it states are not complete`);
  }

  /** The self-check over a set of this statement's rows. */
  function check(subset: CanonicalTransaction[]): IbkrSelfCheck {
    const found: string[] = [];
    const cashMoved = new Map<string, Decimal>();
    const quantityMoved = new Map<string, Decimal>();
    for (const tx of subset) {
      cashMoved.set(tx.currency, (cashMoved.get(tx.currency) ?? ZERO).plus(new Decimal(tx.amount as Decimal.Value)));
      const metadata = statementMetadata(tx);
      const key = metadata?.position ?? metadata?.symbol;
      const moves = tx.type === TransactionType.BUY || tx.type === TransactionType.SELL || tx.type === TransactionType.SPLIT;
      if (moves && key && tx.quantity !== undefined && tx.quantity !== null) {
        quantityMoved.set(key, (quantityMoved.get(key) ?? ZERO).plus(new Decimal(tx.quantity as Decimal.Value)));
      }
    }
    const cash = [...new Set([...report.keys(), ...cashMoved.keys()])].sort().map((currency) => {
      const lines = report.get(currency);
      const stated = cashStated(lines);
      const starting = lines?.get("Starting Cash") ?? ZERO;
      const reported = lines?.get("Ending Cash") ?? ZERO;
      const computed = starting.plus(cashMoved.get(currency) ?? ZERO);
      if (!lines) found.push(`${currency}: the rows move cash but the Cash Report has no ${currency} block`);
      else if (!stated) {
        const missing = ["Starting Cash", "Ending Cash"].filter((line) => !lines.has(line)).join(" and ");
        found.push(`${currency}: the Cash Report does not state its ${missing}, so the cash cannot be checked`);
      } else if (!computed.minus(reported).abs().lt(CASH_TOLERANCE)) {
        found.push(
          `${currency} cash: rows give ${computed.toFixed()}, the Cash Report ends with ${reported.toFixed()} ` +
            `(difference ${computed.minus(reported).toFixed()})`
        );
      }
      return { currency, starting, computed, reported, stated };
    });
    const positions = [...new Set([...prior.keys(), ...quantityMoved.keys(), ...open.keys()])]
      .map((key) => ({ key, symbol: labelOf(key) }))
      .sort((a, b) => (a.symbol < b.symbol ? -1 : a.symbol > b.symbol ? 1 : a.key < b.key ? -1 : a.key > b.key ? 1 : 0))
      .map(({ key, symbol }) => {
        const before = prior.get(key) ?? ZERO;
        const computed = before.plus(quantityMoved.get(key) ?? ZERO);
        const reported = open.get(key) ?? ZERO;
        if (!computed.eq(reported)) found.push(`${symbol}: trades give ${computed.toFixed()}, Open Positions has ${reported.toFixed()}`);
        return { symbol, key, prior: before, computed, reported };
      });
    // With no figure compared the check vouches for nothing: it could not be made, which is not a pass.
    const unchecked = cash.length === 0 && positions.length === 0 ? [NOTHING_TO_CHECK] : [];
    return { cash, positions, problems: [...found, ...problems, ...unchecked], otherProblems: [...problems, ...unchecked] };
  }

  numberIdentities();
  transactions.sort((a, b) => a.tradeDate.getTime() - b.tradeDate.getTime());
  const full = check(transactions);
  const openingPositions = full.positions
    .filter((line) => !line.prior.isZero())
    .map((line) => {
      let instrument: InstrumentIdentity | null = null;
      try {
        instrument = identity(line.key);
      } catch (error) {
        if (!(error instanceof RowError)) throw error;
      }
      return { symbol: line.symbol, key: line.key, quantity: line.prior, instrument };
    });
  // Cash is evidence only when the Cash Report was read whole and states every currency's ending cash.
  const blocks = [...report.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  const endingCashComplete = blocks.length > 0 && cashUnreadable === 0 && blocks.every(([, lines]) => lines.has("Ending Cash"));
  const endingCash = endingCashComplete ? blocks.map(([currency, lines]) => ({ currency, balance: lines.get("Ending Cash")! })) : null;
  const endingCashNote = endingCashComplete
    ? undefined
    : blocks.length
      ? "The Cash Report does not state every currency's ending cash in a row that could be read, so no cash is stored as evidence."
      : "The statement has no Cash Report, so it states no cash to store as evidence.";
  const openingCash = {
    lines: blocks.flatMap(([currency, lines]) => (lines.has("Starting Cash") ? [{ currency, balance: lines.get("Starting Cash")! }] : [])),
    complete: blocks.length > 0 && cashUnreadable === 0 && blocks.every(([, lines]) => lines.has("Starting Cash"))
  };

  return {
    statement,
    transactions,
    instruments: infos.map(({ id: _id, contractSize: _size, ...instrument }) => instrument),
    cash: full.cash,
    positions: full.positions,
    identifierChanges,
    ignored,
    heldOut,
    unknownColumns,
    problems: full.problems,
    periodTotals,
    openPositions: { rows: openRows, complete: openComplete, ...(openNote ? { note: openNote } : {}) },
    endingCash,
    ...(endingCashNote ? { endingCashNote } : {}),
    openingCash,
    openingPositions,
    openingComplete,
    asOf: zonedInstant(statement.to, "23:59:59", timeZone),
    check
  };
}

/** The calendar day after a YYYY-MM-DD date. */
export function nextDay(date: string): string {
  const [year, month, day] = date.split("-").map(Number);
  return new Date(Date.UTC(year, month - 1, day + 1)).toISOString().slice(0, 10);
}

/**
 * Checks that statements of one account follow on from each other: no gap or overlap between
 * periods, and each statement's ending cash and positions are the next one's opening. Pass the
 * statements of a single account in any order. Returns what does not line up, one sentence each.
 */
export function checkIbkrStatementChain(statements: IbkrStatementResult[]): string[] {
  const problems: string[] = [];
  const ordered = [...statements].sort((a, b) =>
    a.statement.from < b.statement.from ? -1 : a.statement.from > b.statement.from ? 1 : a.statement.to > b.statement.to ? -1 : a.statement.to < b.statement.to ? 1 : 0
  );
  let before = ordered[0];
  for (let index = 1; index < ordered.length; index += 1) {
    const after = ordered[index];
    const label = `${before.statement.to} -> ${after.statement.from}`;
    if (before.statement.accountId !== after.statement.accountId) {
      problems.push(`${label}: statements of different accounts (${before.statement.accountId}, ${after.statement.accountId})`);
      before = after;
      continue;
    }
    if (after.statement.to <= before.statement.to) {
      // A statement inside another's period (a narrower download of the same months) is reported
      // once; the chain carries on from the wider one.
      problems.push(
        `${after.statement.from} to ${after.statement.to} lies within the statement for ${before.statement.from} to ${before.statement.to}, so importing both would load its rows twice; leave one out`
      );
      continue;
    }
    const previous = before;
    before = after;
    if (after.statement.from <= previous.statement.to) {
      problems.push(`${label}: the periods overlap, so rows would be loaded twice`);
      continue;
    }
    if (after.statement.from !== nextDay(previous.statement.to)) problems.push(`${label}: there is a gap between the periods`);
    const ending = new Map(previous.cash.map((line) => [line.currency, line]));
    const opening = new Map(after.cash.map((line) => [line.currency, line]));
    for (const currency of [...new Set([...ending.keys(), ...opening.keys()])].sort()) {
      const end = ending.get(currency);
      const start = opening.get(currency);
      // A figure a statement does not state is never compared as zero.
      if ((end && !end.stated) || (start && !start.stated)) {
        problems.push(`${label}: ${currency} cash cannot be compared, because a Cash Report does not state it`);
        continue;
      }
      const [ended, reopened] = [end?.reported ?? ZERO, start?.starting ?? ZERO];
      if (!ended.minus(reopened).abs().lt(CASH_TOLERANCE)) problems.push(`${label}: ${currency} cash ends at ${ended.toFixed()} and reopens at ${reopened.toFixed()}`);
    }
    // A holding that changes conid during the later period is listed there under the new one.
    const renamed = new Map(after.identifierChanges.map((change) => [change.from, change.to]));
    const newest = (key: string) => {
      const seen = new Set<string>([key]);
      let current = key;
      while (renamed.has(current) && !seen.has(renamed.get(current)!)) {
        current = renamed.get(current)!;
        seen.add(current);
      }
      return current;
    };
    if (!previous.openPositions.complete || !after.openingComplete) {
      problems.push(`${label}: positions cannot be compared, because ${!previous.openPositions.complete ? "the earlier statement's Open Positions" : "the later statement's opening quantities"} are not complete`);
      continue;
    }
    const held = new Map<string, { symbol: string; quantity: Decimal }>();
    for (const position of previous.positions) {
      const key = newest(position.key);
      held.set(key, { symbol: position.symbol, quantity: (held.get(key)?.quantity ?? ZERO).plus(position.reported) });
    }
    const reopened = new Map(after.positions.map((position) => [position.key, position]));
    for (const key of new Set([...held.keys(), ...reopened.keys()])) {
      const end = held.get(key)?.quantity ?? ZERO;
      const start = reopened.get(key)?.prior ?? ZERO;
      if (!end.eq(start)) problems.push(`${label}: ${reopened.get(key)?.symbol ?? held.get(key)?.symbol ?? key} ends at ${end.toFixed()} and reopens at ${start.toFixed()}`);
    }
  }
  return problems;
}
