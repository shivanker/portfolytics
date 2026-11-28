import { createHash } from "node:crypto";
import { parse } from "csv-parse/sync";
import { TransactionSource, TransactionType } from "@prisma/client";
import { Decimal } from "@/lib/decimal";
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
 *
 * The statement then checks itself: opening cash plus the rows must equal the Cash Report's
 * ending cash in every currency, and opening quantities plus the trades must equal Open
 * Positions. Sections this parser does not know are reported, never skipped silently.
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

export type IbkrStatementResult = {
  statement: { accountId: string; baseCurrency: string; from: string; to: string };
  transactions: CanonicalTransaction[];
  instruments: IbkrStatementInstrument[];
  cash: Array<{ currency: string; starting: Decimal; computed: Decimal; reported: Decimal }>;
  positions: Array<{ symbol: string; prior: Decimal; computed: Decimal; reported: Decimal }>;
  /** Rows read but not turned into ledger rows, by reason (order executions, closed lots). */
  ignored: Record<string, number>;
  /** Anything that stops the statement from being trusted as a complete record. */
  problems: string[];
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

/** Cash Report lines with no detail section in the statement; each becomes one row at period end. */
const SUMMARY_ONLY_LINES: Record<string, TransactionType> = { "Sales Tax": TransactionType.TAX };

const MONTHS = ["january", "february", "march", "april", "may", "june", "july", "august", "september", "october", "november", "december"];
const ZERO = new Decimal(0);

type Row = Record<string, string>;
type Section = { rows: Row[] };

function readSections(content: string): Map<string, Section> {
  const records = parse(content, { bom: true, relax_column_count: true, skip_empty_lines: true }) as string[][];
  const sections = new Map<string, Section>();
  const headers = new Map<string, string[]>();
  for (const record of records) {
    const [name, kind, ...cells] = record;
    if (kind === "Header") {
      headers.set(name, cells);
      if (!sections.has(name)) sections.set(name, { rows: [] });
      continue;
    }
    const section = sections.get(name) ?? { rows: [] };
    sections.set(name, section);
    if (kind !== "Data") continue;
    const header = headers.get(name) ?? [];
    const row: Row = {};
    cells.forEach((cell, index) => {
      const column = header[index];
      if (column) row[column] = cell.trim();
    });
    section.rows.push(row);
  }
  return sections;
}

function decimal(value: string | undefined, what: string): Decimal {
  const text = (value ?? "").replaceAll(",", "").trim();
  if (text === "" || text === "--") return ZERO;
  if (!/^-?\d+(\.\d+)?$/.test(text)) throw new Error(`${what}: "${value}" is not a number`);
  return new Decimal(text);
}

function isoDate(value: string | undefined, what: string): string {
  const text = (value ?? "").trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(text)) throw new Error(`${what}: "${value}" is not a YYYY-MM-DD date`);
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

export function parseIbkrStatement(content: string, options: IbkrStatementOptions): IbkrStatementResult {
  const timeZone = options.timeZone ?? "America/New_York";
  const sections = readSections(content);
  const rows = (name: string) => sections.get(name)?.rows ?? [];
  const problems: string[] = [];
  const ignored: Record<string, number> = {};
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
    if (CONVERTED_SECTIONS.has(name) || INFORMATIONAL_SECTIONS.has(name)) continue;
    problems.push(`section "${name}" (${section.rows.length} rows) is not understood by this parser`);
  }

  const instruments: IbkrStatementInstrument[] = rows("Financial Instrument Information").map((row) => ({
    symbol: row.Symbol,
    description: row.Description,
    conid: row.Conid,
    isin: row["Security ID"],
    listingExchange: row["Listing Exch"],
    type: row.Type
  }));
  const instrumentBySymbol = new Map(instruments.map((instrument) => [instrument.symbol, instrument]));
  const tradedCurrency = new Map<string, string>();

  function identity(symbol: string): InstrumentIdentity {
    const info = instrumentBySymbol.get(symbol);
    if (!info) problems.push(`symbol ${symbol} is missing from Financial Instrument Information`);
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
  const seenKeys = new Map<string, number>();
  const cashMoved = new Map<string, Decimal>();
  const quantityMoved = new Map<string, Decimal>();

  function emit(
    key: string,
    tx: Pick<CanonicalTransaction, "type" | "tradeDate" | "currency" | "amount"> & Partial<CanonicalTransaction>,
    section: string,
    extra: Record<string, unknown> = {}
  ) {
    const occurrence = (seenKeys.get(key) ?? 0) + 1;
    seenKeys.set(key, occurrence);
    const amount = new Decimal(tx.amount as Decimal.Value);
    cashMoved.set(tx.currency, (cashMoved.get(tx.currency) ?? ZERO).plus(amount));
    transactions.push({
      source: TransactionSource.CSV,
      account: options.account,
      fees: "0",
      taxes: "0",
      ...tx,
      amount: amount.toFixed(),
      externalId: `ibkr:${accountId}:${key}${occurrence > 1 ? `#${occurrence}` : ""}`,
      metadata: { ibkrStatement: { section, period: `${statement.from}_${statement.to}`, ...extra } }
    });
  }

  const midnight = (date: string) => zonedInstant(date, "00:00:00", timeZone);
  const isTotal = (value: string | undefined) => (value ?? "").startsWith("Total");

  for (const row of rows("Trades")) {
    const category = row["Asset Category"];
    const discriminator = row.DataDiscriminator;
    if (discriminator !== "Order") {
      ignore(`Trades ${discriminator} rows (detail of an Order row)`);
      continue;
    }
    const match = /^(\d{4}-\d{2}-\d{2}), (\d{2}:\d{2}:\d{2})$/.exec(row["Date/Time"] ?? "");
    if (!match) throw new Error(`Trades: "${row["Date/Time"]}" is not a date and time`);
    const [, date, time] = match;
    const tradeDate = zonedInstant(date, time, timeZone);
    const what = `Trades ${row.Symbol} ${row["Date/Time"]}`;
    const quantity = decimal(row.Quantity, what);
    const price = decimal(row["T. Price"], what);
    const proceeds = decimal(row.Proceeds, what);
    const key = `${row.Symbol}:${date}T${time}:${quantity.toFixed()}:${price.toFixed()}`;

    if (category === "Stocks") {
      const commission = decimal(row["Comm/Fee"], what);
      const buy = quantity.gt(0);
      tradedCurrency.set(row.Symbol, row.Currency);
      quantityMoved.set(row.Symbol, (quantityMoved.get(row.Symbol) ?? ZERO).plus(quantity));
      emit(
        `trade:${key}`,
        {
          type: buy ? TransactionType.BUY : TransactionType.SELL,
          tradeDate,
          currency: row.Currency,
          amount: proceeds.plus(commission),
          quantity: quantity.toFixed(),
          price: price.toFixed(),
          fees: commission.abs().toFixed(),
          description: `${buy ? "Buy" : "Sell"} ${quantity.abs().toFixed()} ${row.Symbol} at ${price.toFixed()} ${row.Currency}`,
          instrument: identity(row.Symbol)
        },
        "Trades",
        { codes: row.Code || undefined }
      );
    } else if (category === "Forex") {
      // "EUR.GBP": Quantity is the first currency, Proceeds the second, both signed.
      const [base, quote] = (row.Symbol ?? "").split(".");
      if (!base || !quote || quote !== row.Currency) throw new Error(`${what}: unexpected currency pair`);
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
    } else {
      problems.push(`${what}: asset category "${category}" is not understood by this parser`);
    }
  }

  for (const row of rows("Deposits & Withdrawals")) {
    if (isTotal(row.Currency)) continue;
    const what = `Deposits & Withdrawals ${row["Settle Date"]}`;
    const date = isoDate(row["Settle Date"], what);
    const amount = decimal(row.Amount, what);
    emit(
      `cash:${row.Currency}:${date}:${amount.toFixed()}:${shortHash(row.Description)}`,
      {
        type: amount.gte(0) ? TransactionType.DEPOSIT : TransactionType.WITHDRAWAL,
        tradeDate: midnight(date),
        currency: row.Currency,
        amount,
        description: row.Description
      },
      "Deposits & Withdrawals"
    );
  }

  const dated: Array<{ section: string; type: TransactionType; instrument: boolean; total: (row: Row) => boolean }> = [
    { section: "Dividends", type: TransactionType.DIVIDEND, instrument: true, total: (row) => isTotal(row.Currency) },
    { section: "Withholding Tax", type: TransactionType.TAX, instrument: true, total: (row) => isTotal(row.Currency) },
    { section: "Interest", type: TransactionType.INTEREST, instrument: false, total: (row) => isTotal(row.Currency) },
    { section: "Fees", type: TransactionType.FEE, instrument: false, total: (row) => isTotal(row.Subtitle) }
  ];
  for (const { section, type, instrument, total } of dated) {
    for (const row of rows(section)) {
      if (total(row)) continue;
      const what = `${section} ${row.Date}`;
      const date = isoDate(row.Date, what);
      const amount = decimal(row.Amount, what);
      const symbol = instrument ? payer(row.Description, what) : undefined;
      emit(
        `${type.toLowerCase()}:${row.Currency}:${date}:${amount.toFixed()}:${shortHash(row.Description)}`,
        {
          type,
          tradeDate: midnight(date),
          currency: row.Currency,
          amount,
          description: row.Description,
          instrument: symbol ? identity(symbol) : undefined
        },
        section
      );
    }
  }

  // Cash Report: one block of lines per currency, plus a base-currency summary that is ignored.
  const report = new Map<string, Map<string, Decimal>>();
  for (const row of rows("Cash Report")) {
    const currency = row.Currency;
    if (!/^[A-Z]{3}$/.test(currency ?? "")) continue;
    const lines = report.get(currency) ?? new Map<string, Decimal>();
    report.set(currency, lines);
    lines.set(row["Currency Summary"], decimal(row.Total, `Cash Report ${currency} ${row["Currency Summary"]}`));
  }
  for (const [currency, lines] of report) {
    for (const [line, type] of Object.entries(SUMMARY_ONLY_LINES)) {
      const amount = lines.get(line) ?? ZERO;
      if (amount.isZero()) continue;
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
      );
    }
  }

  const cash = [...new Set([...report.keys(), ...cashMoved.keys()])].sort().map((currency) => {
    const lines = report.get(currency);
    const starting = lines?.get("Starting Cash") ?? ZERO;
    const reported = lines?.get("Ending Cash") ?? ZERO;
    const computed = starting.plus(cashMoved.get(currency) ?? ZERO);
    if (!lines) problems.push(`${currency}: the rows move cash but the Cash Report has no ${currency} block`);
    else if (!computed.minus(reported).abs().lt("0.000001")) {
      problems.push(
        `${currency} cash: rows give ${computed.toFixed()}, the Cash Report ends with ${reported.toFixed()} ` +
          `(difference ${computed.minus(reported).toFixed()})`
      );
    }
    return { currency, starting, computed, reported };
  });

  const prior = new Map<string, Decimal>();
  for (const row of rows("Mark-to-Market Performance Summary")) {
    if (row["Asset Category"] !== "Stocks" || !row.Symbol) continue;
    prior.set(row.Symbol, decimal(row["Prior Quantity"], `Mark-to-Market ${row.Symbol}`));
  }
  const open = new Map<string, Decimal>();
  for (const row of rows("Open Positions")) {
    if (row.DataDiscriminator !== "Summary") continue;
    if (row["Asset Category"] !== "Stocks") {
      problems.push(`Open Positions ${row.Symbol}: asset category "${row["Asset Category"]}" is not understood by this parser`);
      continue;
    }
    open.set(row.Symbol, decimal(row.Quantity, `Open Positions ${row.Symbol}`));
  }
  const positions = [...new Set([...prior.keys(), ...quantityMoved.keys(), ...open.keys()])].sort().map((symbol) => {
    const before = prior.get(symbol) ?? ZERO;
    const computed = before.plus(quantityMoved.get(symbol) ?? ZERO);
    const reported = open.get(symbol) ?? ZERO;
    if (!computed.eq(reported)) {
      problems.push(`${symbol}: trades give ${computed.toFixed()}, Open Positions has ${reported.toFixed()}`);
    }
    return { symbol, prior: before, computed, reported };
  });

  transactions.sort((a, b) => a.tradeDate.getTime() - b.tradeDate.getTime());
  return { statement, transactions, instruments, cash, positions, ignored, problems };
}
