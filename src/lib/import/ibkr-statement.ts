import { createHash } from "node:crypto";
import { parse } from "csv-parse/sync";
import { TransactionSource, TransactionType } from "@prisma/client";
import { Decimal } from "@/lib/decimal";
import { MAX_FILE_LINES } from "@/lib/import/limits";
import { isInstrumentName, isTickerSymbol, MAX_INSTRUMENT_NAME_LENGTH } from "@/lib/ledger/identifiers";
import type { CanonicalAccount, CanonicalTransaction, InstrumentIdentity } from "@/lib/ledger/types";

/**
 * Interactive Brokers activity statements in CSV form (Client Portal: Performance & Reports
 * -> Statements -> Activity -> CSV). IBKR's own statement is the complete record of an
 * account: unlike an aggregator feed it has currency conversions, exact trade times, and
 * history back to the account's opening.
 *
 * Every cash-moving row becomes one ledger row in the currency IBKR moved it in:
 *
 *   Trades / Stocks          -> BUY or SELL; the commission is inside `amount`
 *   Trades / Forex           -> two FX rows (one per currency) and a FEE for the commission
 *   Deposits & Withdrawals   -> DEPOSIT or WITHDRAWAL
 *   Dividends                -> DIVIDEND (gross)
 *   Withholding Tax          -> TAX
 *   Interest                 -> INTEREST
 *   Fees                     -> FEE
 *   Cash Report "Sales Tax"  -> TAX, dated at the period end (the statement gives a total only)
 *
 * The statement then checks itself: opening cash plus the rows must equal the Cash Report's
 * ending cash in every currency, and opening quantities plus the trades must equal Open
 * Positions. `check()` runs that comparison over any subset of the rows, so an upload can run it
 * on exactly the rows it stages.
 *
 * Nothing is skipped silently. A row this parser cannot support (a section it does not know, a
 * corporate action, an asset category other than stocks and forex, a cell it cannot read) is
 * returned in `heldOut` with its reason; a column it does not know in a section it reads is
 * listed in `unknownColumns`; detail rows that restate an order (executions, closed lots) are
 * counted in `ignored`.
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
  symbol: string;
  description: string;
  conid: string;
  isin: string;
  listingExchange: string;
  type: string;
};

export type IbkrHeldOutRow = { section: string; row: number; reason: string; text: string };

export type IbkrCashLine = { currency: string; starting: Decimal; computed: Decimal; reported: Decimal };
export type IbkrPositionLine = { symbol: string; prior: Decimal; computed: Decimal; reported: Decimal };

export type IbkrSelfCheck = {
  cash: IbkrCashLine[];
  positions: IbkrPositionLine[];
  /** One sentence per figure that disagrees, then every other problem. Empty when the rows reproduce the statement. */
  problems: string[];
  /** The problems that are not a disagreeing figure (an instrument the statement does not describe, a dividend with no payer). */
  otherProblems: string[];
};

export type IbkrOpenPosition = { symbol: string; currency: string; quantity: Decimal; value: Decimal | null };

export type IbkrStatementResult = {
  statement: { accountId: string; baseCurrency: string; from: string; to: string };
  transactions: CanonicalTransaction[];
  instruments: IbkrStatementInstrument[];
  cash: IbkrCashLine[];
  positions: IbkrPositionLine[];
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
  /** Ending positions (Open Positions summary rows of stocks), and whether that list is the complete record. */
  openPositions: { rows: IbkrOpenPosition[]; complete: boolean; note?: string };
  /** Ending cash per currency from the Cash Report, or null when it has none. */
  endingCash: Array<{ currency: string; balance: Decimal }> | null;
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

/** Why a known kind of section is held out, in words a user can act on. */
const HELD_OUT_SECTION_REASONS: Record<string, string> = {
  "Corporate Actions":
    "Corporate actions (splits, mergers, spin-offs) are not imported yet. Record the action as a correction; the self-check shows its effect on positions and cash."
};

/**
 * The columns each read section may have: those this parser reads and those it knowingly leaves
 * (descriptive or derived figures). Any other column is reported, never ignored.
 */
const KNOWN_COLUMNS: Record<string, string[]> = {
  Statement: ["Field Name", "Field Value"],
  "Account Information": ["Field Name", "Field Value"],
  "Cash Report": ["Currency Summary", "Currency", "Total", "Securities", "Futures", "Month to Date", "Year to Date", "IBUKL", "Paxos"],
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
    "DataDiscriminator", "Asset Category", "Currency", "Symbol", "Date/Time", "Exchange", "Quantity", "T. Price",
    "C. Price", "Proceeds", "Comm/Fee", "Basis", "Realized P/L", "Realized P/L %", "MTM P/L", "Code"
  ],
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

const MONTHS = ["january", "february", "march", "april", "may", "june", "july", "august", "september", "october", "november", "december"];
const ZERO = new Decimal(0);
const CASH_TOLERANCE = "0.000001";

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

function decimal(value: string | undefined, what: string): Decimal {
  const text = (value ?? "").replaceAll(",", "").trim();
  if (text === "" || text === "--") return ZERO;
  if (!/^-?\d+(\.\d+)?$/.test(text)) throw new RowError(`${what}: "${value}" is not a number`);
  const decimal = new Decimal(text);
  // More places than the ledger stores would be rounded silently (review 2, finding 10).
  if (decimal.decimalPlaces() > 12) throw new RowError(`${what}: "${value}" has more than 12 decimal places, which the ledger cannot store exactly`);
  return decimal;
}

function isoDate(value: string | undefined, what: string): string {
  const text = (value ?? "").trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(text)) throw new RowError(`${what}: "${value}" is not a YYYY-MM-DD date`);
  return text;
}

function currencyCode(value: string | undefined, what: string): string {
  const text = (value ?? "").trim();
  if (!/^[A-Z]{3}$/.test(text)) throw new RowError(`${what}: "${value}" is not a currency code`);
  return text;
}

function longDate(value: string): string {
  const match = /^([A-Za-z]+) (\d{1,2}), (\d{4})$/.exec(value.trim());
  const month = match ? MONTHS.indexOf(match[1].toLowerCase()) : -1;
  if (!match || month < 0) throw new Error(`Statement period: "${value}" is not a date`);
  return `${match[3]}-${String(month + 1).padStart(2, "0")}-${match[2].padStart(2, "0")}`;
}

function zoneOffsetMs(instant: number, timeZone: string): number {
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

function shortHash(text: string): string {
  return createHash("sha256").update(text).digest("hex").slice(0, 10);
}

type StatementMetadata = { section: string; period: string; symbol?: string; summaryOnly?: boolean; [key: string]: unknown };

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

export function parseIbkrStatement(content: string, options: IbkrStatementOptions): IbkrStatementResult {
  const timeZone = options.timeZone ?? IBKR_DEFAULT_TIME_ZONE;
  if (!isTimeZone(timeZone)) throw new Error(`"${timeZone}" is not a time zone this importer knows. Choose the zone the statement's times are written in.`);
  const sections = readSections(content);
  const rows = (name: string) => sections.get(name)?.rows.map((entry) => entry.row) ?? [];
  const problems: string[] = [];
  const ignored: Record<string, number> = {};
  const heldOut: IbkrHeldOutRow[] = [];
  const unknownColumns: string[] = [];
  const ignore = (reason: string) => (ignored[reason] = (ignored[reason] ?? 0) + 1);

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
    const reason = HELD_OUT_SECTION_REASONS[name] ?? `The section "${name}" is not understood by this importer.`;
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
  const holdOut = (section: string, index: number, reason: string) =>
    heldOut.push({ section, row: index + 1, reason, text: sections.get(section)!.rows[index].cells.join(", ") });

  const instrumentRows = (sections.get("Financial Instrument Information")?.rows ?? []).filter((entry, index) => {
    if (entry.cells.length === entry.width) return true;
    heldOut.push({ section: "Financial Instrument Information", row: index + 1, reason: widthReason(entry), text: entry.cells.join(", ") });
    return false;
  });
  const instruments: IbkrStatementInstrument[] = instrumentRows.map(({ row }) => ({
    symbol: row.Symbol,
    description: row.Description,
    conid: row.Conid,
    isin: row["Security ID"],
    listingExchange: row["Listing Exch"],
    type: row.Type
  }));
  const instrumentBySymbol = new Map(instruments.map((instrument) => [instrument.symbol, instrument]));
  const tradedCurrency = new Map<string, string>();
  const missingInfo = new Set<string>();

  /** The instrument a row names. A symbol or description not of an instrument's shape holds the row out (review 2, finding 3). */
  function identity(symbol: string): InstrumentIdentity {
    if (!isTickerSymbol(symbol)) throw new RowError(`The symbol "${symbol.slice(0, 40)}" is not a ticker`);
    const info = instrumentBySymbol.get(symbol);
    if (info?.description && !isInstrumentName(info.description)) {
      throw new RowError(`The description of ${symbol} in Financial Instrument Information is longer than ${MAX_INSTRUMENT_NAME_LENGTH} characters or contains control characters`);
    }
    if (!info && !missingInfo.has(symbol)) {
      missingInfo.add(symbol);
      problems.push(`symbol ${symbol} is missing from Financial Instrument Information`);
    }
    const hint = options.instruments?.[symbol] ?? {};
    return {
      symbol,
      name: info?.description,
      exchange: info?.listingExchange,
      currency: tradedCurrency.get(symbol),
      ...hint,
      aliases: [...(info?.conid ? [{ source: "ibkr", aliasType: "conid", aliasValue: info.conid }] : []), ...(hint.aliases ?? [])]
    };
  }

  /** "EXI2(DE0006289382) Cash Dividend ..." names the payer by ticker and ISIN. */
  function payer(description: string, what: string): string | undefined {
    const match = /^(\S+?)\s*\(([A-Z]{2}[A-Z0-9]{9}\d)\)/.exec(description);
    if (!match) {
      problems.push(`${what}: no instrument in "${description}"`);
      return undefined;
    }
    const [, ticker, isin] = match;
    const sameIsin = instruments.filter((instrument) => instrument.isin === isin);
    const found =
      sameIsin.find((instrument) => instrument.symbol === ticker) ?? (sameIsin.length === 1 ? sameIsin[0] : undefined);
    if (!found) problems.push(`${what}: cannot tell which listing of ${isin} paid "${description}"`);
    return found?.symbol;
  }

  const transactions: CanonicalTransaction[] = [];
  const periodTotals: CanonicalTransaction[] = [];
  const seenKeys = new Map<string, number>();

  function emit(
    key: string,
    tx: Pick<CanonicalTransaction, "type" | "tradeDate" | "currency" | "amount"> & Partial<CanonicalTransaction>,
    section: string,
    extra: Record<string, unknown> = {}
  ): CanonicalTransaction {
    const occurrence = (seenKeys.get(key) ?? 0) + 1;
    seenKeys.set(key, occurrence);
    const amount = new Decimal(tx.amount as Decimal.Value);
    const row: CanonicalTransaction = {
      source: TransactionSource.CSV,
      account: options.account,
      fees: "0",
      taxes: "0",
      ...tx,
      amount: amount.toFixed(),
      externalId: `ibkr:${accountId}:${key}${occurrence > 1 ? `#${occurrence}` : ""}`,
      metadata: { ibkrStatement: { section, period: `${statement.from}_${statement.to}`, ...extra } }
    };
    transactions.push(row);
    return row;
  }

  const midnight = (date: string) => zonedInstant(date, "00:00:00", timeZone);
  const isTotal = (value: string | undefined) => (value ?? "").startsWith("Total");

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
    if (category !== "Stocks" && category !== "Forex") {
      holdOut("Trades", index, `Trades in "${category}" are not imported yet (only stocks, ETFs, and currency conversions are).`);
      return;
    }
    const match = /^(\d{4}-\d{2}-\d{2}), (\d{2}:\d{2}:\d{2})$/.exec(row["Date/Time"] ?? "");
    if (!match) throw new RowError(`Trades: "${row["Date/Time"]}" is not a date and time`);
    const [, date, time] = match;
    const tradeDate = zonedInstant(date, time, timeZone);
    const what = `Trades ${row.Symbol} ${row["Date/Time"]}`;
    const quantity = decimal(row.Quantity, what);
    const price = decimal(row["T. Price"], what);
    const proceeds = decimal(row.Proceeds, what);
    const currency = currencyCode(row.Currency, what);
    const key = `${row.Symbol}:${date}T${time}:${quantity.toFixed()}:${price.toFixed()}`;

    if (category === "Stocks") {
      const commission = decimal(row["Comm/Fee"], what);
      const buy = quantity.gt(0);
      tradedCurrency.set(row.Symbol, currency);
      emit(
        `trade:${key}`,
        {
          type: buy ? TransactionType.BUY : TransactionType.SELL,
          tradeDate,
          currency,
          amount: proceeds.plus(commission),
          quantity: quantity.toFixed(),
          price: price.toFixed(),
          fees: commission.abs().toFixed(),
          description: `${buy ? "Buy" : "Sell"} ${quantity.abs().toFixed()} ${row.Symbol} at ${price.toFixed()} ${currency}`,
          instrument: identity(row.Symbol)
        },
        "Trades",
        { symbol: row.Symbol, codes: row.Code || undefined }
      );
      return;
    }
    // "EUR.GBP": Quantity is the first currency, Proceeds the second, both signed.
    const [base, quote] = (row.Symbol ?? "").split(".");
    if (!base || !quote || quote !== currency) throw new RowError(`${what}: unexpected currency pair`);
    const commissionColumn = Object.keys(row).find((column) => column.startsWith("Comm in "));
    const commission = commissionColumn ? decimal(row[commissionColumn], what) : ZERO;
    const description =
      `Currency conversion ${row.Symbol} at ${price.toFixed()}: ` +
      (quantity.gt(0)
        ? `bought ${quantity.toFixed()} ${base} for ${proceeds.abs().toFixed()} ${quote}`
        : `sold ${quantity.abs().toFixed()} ${base} for ${proceeds.abs().toFixed()} ${quote}`);
    const leg = { type: TransactionType.FX, tradeDate, price: price.toFixed(), description };
    emit(`fx:${key}:${base}`, { ...leg, currency: base, amount: quantity }, "Trades", { pair: row.Symbol });
    emit(`fx:${key}:${quote}`, { ...leg, currency: quote, amount: proceeds }, "Trades", { pair: row.Symbol });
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
        { pair: row.Symbol }
      );
    }
  });

  eachRow("Deposits & Withdrawals", (row) => {
    if (isTotal(row.Currency)) return;
    const what = `Deposits & Withdrawals ${row["Settle Date"]}`;
    const date = isoDate(row["Settle Date"], what);
    const amount = decimal(row.Amount, what);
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
      const amount = decimal(row.Amount, what);
      const currency = currencyCode(row.Currency, what);
      const symbol = instrument ? payer(row.Description ?? "", what) : undefined;
      emit(
        `${type.toLowerCase()}:${currency}:${date}:${amount.toFixed()}:${shortHash(row.Description ?? "")}`,
        {
          type,
          tradeDate: midnight(date),
          currency,
          amount,
          description: row.Description,
          instrument: symbol ? identity(symbol) : undefined
        },
        section,
        symbol ? { symbol } : {}
      );
    });
  }

  // Cash Report: one block of lines per currency, plus a base-currency summary that is ignored.
  const report = new Map<string, Map<string, Decimal>>();
  eachRow("Cash Report", (row) => {
    const currency = row.Currency;
    if (!/^[A-Z]{3}$/.test(currency ?? "")) return;
    const lines = report.get(currency) ?? new Map<string, Decimal>();
    report.set(currency, lines);
    lines.set(row["Currency Summary"], decimal(row.Total, `Cash Report ${currency} ${row["Currency Summary"]}`));
  });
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

  const prior = new Map<string, Decimal>();
  eachRow("Mark-to-Market Performance Summary", (row) => {
    if (row["Asset Category"] !== "Stocks" || !row.Symbol) return;
    prior.set(row.Symbol, decimal(row["Prior Quantity"], `Mark-to-Market ${row.Symbol}`));
  });

  const openRows: IbkrOpenPosition[] = [];
  let openComplete = sections.has("Open Positions");
  let openNote: string | undefined;
  const open = new Map<string, Decimal>();
  eachRow("Open Positions", (row, index) => {
    if (row.DataDiscriminator !== "Summary") return;
    if (row["Asset Category"] !== "Stocks") {
      openComplete = false;
      openNote = "The statement holds positions this importer does not read, so its position list is not stored as complete evidence.";
      holdOut("Open Positions", index, `Positions in "${row["Asset Category"]}" are not imported yet (only stocks and ETFs are).`);
      return;
    }
    const what = `Open Positions ${row.Symbol}`;
    try {
      if (!isTickerSymbol(row.Symbol ?? "")) throw new RowError(`${what}: the symbol is not a ticker`);
      const quantity = decimal(row.Quantity, what);
      const currency = currencyCode(row.Currency, what);
      const value = row.Value === undefined || row.Value === "" ? null : decimal(row.Value, what);
      open.set(row.Symbol, quantity);
      openRows.push({ symbol: row.Symbol, currency, quantity, value });
    } catch (error) {
      openComplete = false;
      openNote = "A position row could not be read, so the position list is not stored as complete evidence.";
      throw error;
    }
  });

  /** The self-check over a set of this statement's rows. */
  function check(subset: CanonicalTransaction[]): IbkrSelfCheck {
    const found: string[] = [];
    const cashMoved = new Map<string, Decimal>();
    const quantityMoved = new Map<string, Decimal>();
    for (const tx of subset) {
      cashMoved.set(tx.currency, (cashMoved.get(tx.currency) ?? ZERO).plus(new Decimal(tx.amount as Decimal.Value)));
      const symbol = statementMetadata(tx)?.symbol;
      if ((tx.type === TransactionType.BUY || tx.type === TransactionType.SELL) && symbol && tx.quantity !== undefined && tx.quantity !== null) {
        quantityMoved.set(symbol, (quantityMoved.get(symbol) ?? ZERO).plus(new Decimal(tx.quantity as Decimal.Value)));
      }
    }
    const cash = [...new Set([...report.keys(), ...cashMoved.keys()])].sort().map((currency) => {
      const lines = report.get(currency);
      const starting = lines?.get("Starting Cash") ?? ZERO;
      const reported = lines?.get("Ending Cash") ?? ZERO;
      const computed = starting.plus(cashMoved.get(currency) ?? ZERO);
      if (!lines) found.push(`${currency}: the rows move cash but the Cash Report has no ${currency} block`);
      else if (!computed.minus(reported).abs().lt(CASH_TOLERANCE)) {
        found.push(
          `${currency} cash: rows give ${computed.toFixed()}, the Cash Report ends with ${reported.toFixed()} ` +
            `(difference ${computed.minus(reported).toFixed()})`
        );
      }
      return { currency, starting, computed, reported };
    });
    const positions = [...new Set([...prior.keys(), ...quantityMoved.keys(), ...open.keys()])].sort().map((symbol) => {
      const before = prior.get(symbol) ?? ZERO;
      const computed = before.plus(quantityMoved.get(symbol) ?? ZERO);
      const reported = open.get(symbol) ?? ZERO;
      if (!computed.eq(reported)) found.push(`${symbol}: trades give ${computed.toFixed()}, Open Positions has ${reported.toFixed()}`);
      return { symbol, prior: before, computed, reported };
    });
    return { cash, positions, problems: [...found, ...problems], otherProblems: [...problems] };
  }

  transactions.sort((a, b) => a.tradeDate.getTime() - b.tradeDate.getTime());
  const full = check(transactions);
  if (!sections.has("Open Positions") && full.positions.every((line) => line.computed.isZero() && line.reported.isZero())) {
    openComplete = true;
    openNote = undefined;
  } else if (!sections.has("Open Positions")) {
    openNote = "The statement has no Open Positions section, so it states no positions to store as evidence.";
  }
  const endingCash = report.size
    ? [...report.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([currency, lines]) => ({ currency, balance: lines.get("Ending Cash") ?? ZERO }))
    : null;

  return {
    statement,
    transactions,
    instruments,
    cash: full.cash,
    positions: full.positions,
    ignored,
    heldOut,
    unknownColumns,
    problems: full.problems,
    periodTotals,
    openPositions: { rows: openRows, complete: openComplete, ...(openNote ? { note: openNote } : {}) },
    endingCash,
    asOf: zonedInstant(statement.to, "23:59:59", timeZone),
    check
  };
}
