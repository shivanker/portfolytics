import { parse } from "csv-parse/sync";
import { AccountType, TransactionSource, TransactionType } from "@prisma/client";
import { z } from "zod";
import { D, Decimal } from "@/lib/decimal";
import { checkInstrumentText, isExchangeCode, isIsin, isValidFigi } from "@/lib/ledger/identifiers";
import type { CanonicalAccount, CanonicalTransaction, InstrumentIdentity } from "@/lib/ledger/types";

/**
 * Charles Schwab's two transaction exports, loaded into one ledger account:
 *
 *   brokerage  History -> Export (CSV) of a brokerage account
 *   awards     Equity Award Center -> Transaction History -> Export (CSV)
 *
 * The brokerage export is a full cash record, so its rows carry real cash. The award export
 * records vests, which arrive with no cash paid, so the rule in `AGENTS.md`
 * "Acquisitions Without A Cash Record" applies to them: a DEPOSIT of the vest's value and a
 * BUY for the same amount, on the vest date, at the fair market value Schwab states.
 *
 *   brokerage
 *     Buy, Sell, Reinvest Shares        -> BUY or SELL on the trade ("as of") date
 *     Qualified Dividend, Qual Div Reinvest -> DIVIDEND (gross)
 *     NRA Tax Adj, Foreign Tax Paid     -> TAX on the paying instrument
 *     Credit Interest                   -> INTEREST
 *     MoneyLink Transfer, Wire Sent     -> WITHDRAWAL or DEPOSIT by sign
 *     Stock Plan Activity               -> DEPOSIT + BUY: a vest delivered here, dated the
 *                                          vest date at the fair market value of a vest of
 *                                          the same security that date (exactly one such
 *                                          vest in the days before; none or two is a
 *                                          problem). The deposit is the value less the tax
 *                                          taken on the vest; the purchase is the whole
 *                                          value.
 *     Journal "... RS Lapse Tax"        -> no row: tax on a vest, taken from the account. It
 *                                          was never the account holder's money, so it
 *                                          comes off the vest's deposit. Cash is short by it
 *                                          from the vest date until the sale.
 *     Journal named in `externalJournals` -> WITHDRAWAL or DEPOSIT by sign
 *     Service Fee                       -> FEE, unless an entry that says it waives the fee
 *                                          gives it back the same day
 *   awards
 *     Deposit                           -> DEPOSIT + BUY on the vest date at Schwab's value
 *     Sale                              -> SELL
 *     Dividend, Tax Withholding         -> DIVIDEND (gross), TAX
 *
 * Cash and shares journaled between the two accounts are movements inside the one ledger
 * account and write no rows; where both exports cover the date, each side must have its
 * counterpart. Shares journaled into the brokerage account before the award export begins
 * are an arrival the ledger has no earlier record of: DEPOSIT + BUY at the price the row
 * gives. Anything this parser does not know is a problem, never skipped silently.
 *
 * Nothing is repaired to make it importable: a cell that is not a plain dollar figure, a figure
 * with more than twelve decimal places (more than the ledger stores exactly), a row whose cells
 * do not line up with the header, or a date that is not an MM/DD/YYYY day on the calendar
 * refuses the file. A problem stops the import: an instrument identity in the profile that is
 * not of the shape `src/lib/ledger/identifiers.ts` requires, an amount or quantity whose sign
 * contradicts its action, an export written in dollars loaded into an account in another
 * currency, tax on a vest that is not less than the vest's value, and a vest value or sale price
 * that would have to be rounded to fit the ledger.
 *
 * A row's identity is its file, the facts it states, and its place among identical rows; its
 * time is its date, its file's hour, its type's block of minutes, and that same place (see
 * `emitter`). Neither depends on the other rows of the export, so a re-ordered export or a newer
 * one with more rows gives every row it shares with an older one the same identity and time.
 * Pure: no database, network, or logging.
 */
export const SCHWAB_PROVIDER = "schwab-export";

export type SchwabFile = "brokerage" | "awards";

export type SchwabInstrumentHint = { exchange: string; figi?: string; isin?: string; name?: string };

export type SchwabImportOptions = {
  account: CanonicalAccount;
  /** Identity for each Symbol the exports trade or pay income on. */
  instruments: Record<string, SchwabInstrumentHint>;
  /** How the award account names the brokerage account in a journal, e.g. "...111". */
  brokerageRef?: string;
  /** How the brokerage account names the award account in a journal, e.g. "...222". */
  awardsRef?: string;
  /**
   * Fair market value per share for vest dates the award export does not list (vests
   * delivered straight to the brokerage account), by vest date: a price, when the exports
   * deliver vests of one security, or `{ "<Symbol>": "<price>" }`. Checked against the tax
   * taken on them.
   */
  vestFairMarketValues?: Record<string, string | Record<string, string>>;
  /** Brokerage journals that left or entered the portfolio, by exact Description. */
  externalJournals?: Record<string, string>;
  /** Cash the account held before its export begins, and how that is known. */
  openingCash?: { date: string; amount: string; evidence: string };
};

export type SchwabHeldOutReason =
  /** Cash moved between the two Schwab accounts, which are one ledger account. */
  | "INTERNAL_CASH"
  /** Shares moved between the two Schwab accounts. */
  | "INTERNAL_SHARES"
  /** A fee and its waiver on the same day. */
  | "FEE_WAIVED"
  /** Tax taken on a vest delivered to the brokerage account; it comes off that vest's deposit. */
  | "VEST_TAX_NETTED";

export type SchwabHeldOut = {
  file: SchwabFile;
  /** 1-based line in the file; the header is line 1. */
  line: number;
  date: string;
  action: string;
  reason: SchwabHeldOutReason;
  quantity?: string;
  amount?: string;
};

export type SchwabVest = {
  vestDate: string;
  shares: Decimal;
  fairMarketValue: Decimal;
  /** Where the shares were delivered. */
  file: SchwabFile;
  /** Where the fair market value came from. */
  valueSource: "awards" | "profile";
};

export type SchwabFileResult = {
  from: string;
  to: string;
  transactions: CanonicalTransaction[];
  heldOut: SchwabHeldOut[];
};

export type SchwabParseResult = {
  brokerage?: SchwabFileResult;
  awards?: SchwabFileResult;
  /** Every ledger row from both files, in ledger order. */
  transactions: CanonicalTransaction[];
  vests: SchwabVest[];
  /** Net quantity per Symbol after every row, including closed positions. */
  positions: Array<{ symbol: string; quantity: Decimal }>;
  /** Cash after every row. */
  cash: Decimal;
  /**
   * The lowest end-of-day cash balance and the day it fell on, not counting the tax owed on
   * a vest between its vest date and the day Schwab takes it. Below zero means a deposit,
   * a sale, or the opening cash is missing.
   */
  lowestCash: { date: string; balance: Decimal } | null;
  /**
   * The lowest end-of-day cash balance as the ledger will show it. It is below zero while
   * tax on a vest is owed and the shares are not yet sold.
   */
  lowestLedgerCash: { date: string; balance: Decimal } | null;
  /** Tax taken on vests delivered to the brokerage account, as a share of their value. */
  lapseTaxRates: Array<{ vestDate: string; rate: Decimal }>;
  /** Anything that stops the exports from being trusted as a complete record. */
  problems: string[];
};

type BrokerageRow = {
  line: number;
  posted: string;
  asOf: string | null;
  action: string;
  symbol: string;
  description: string;
  quantity: Decimal | null;
  price: Decimal | null;
  fee: Decimal;
  amount: Decimal;
  record: Record<string, string>;
};

type AwardLot = Record<string, string>;

type AwardEvent = {
  line: number;
  date: string;
  action: string;
  symbol: string;
  description: string;
  quantity: Decimal | null;
  fee: Decimal;
  amount: Decimal;
  lots: AwardLot[];
  record: Record<string, string>;
};

const ZERO = new Decimal(0);
const BROKERAGE_COLUMNS = ["Date", "Action", "Symbol", "Description", "Quantity", "Price", "Fees & Comm", "Amount"];
const AWARD_COLUMNS = ["Date", "Action", "Symbol", "Description", "Quantity", "FeesAndCommissions", "Amount", "VestDate", "VestFairMarketValue"];
const DIVIDEND_ACTIONS = new Set(["Qualified Dividend", "Qual Div Reinvest"]);
const DIVIDEND_TAX_ACTIONS = new Set(["NRA Tax Adj", "Foreign Tax Paid"]);
const EXTERNAL_TRANSFER_ACTIONS = new Set(["MoneyLink Transfer", "Wire Sent"]);
const LAPSE_TAX = /^Gencash transaction for SPS RS Lapse/i;
/** How a brokerage "Misc Cash Entry" says it waives a fee. */
const WAIVER = /\bWAIVE/i;
/** The columns that hold money; Schwab writes them with a dollar sign. */
const MONEY_COLUMNS = ["Amount", "Price", "Fees & Comm", "FeesAndCommissions", "VestFairMarketValue", "SalePrice"];
/**
 * The minute within its file's hour at which each type of row sits: money arrives, shares are
 * bought before any are sold (a vest sold the day it vests), then income, charges, and money
 * leaving. Each block holds `SLOT_SECONDS` identical rows.
 */
const SLOT_MINUTE: Record<TransactionType, number> = {
  [TransactionType.DEPOSIT]: 0,
  [TransactionType.TRANSFER_IN]: 0,
  [TransactionType.VEST]: 0,
  [TransactionType.BUY]: 5,
  [TransactionType.SELL]: 10,
  [TransactionType.DIVIDEND]: 15,
  [TransactionType.TAX]: 20,
  [TransactionType.INTEREST]: 25,
  [TransactionType.FEE]: 30,
  [TransactionType.WITHDRAWAL]: 35,
  [TransactionType.TRANSFER_OUT]: 35,
  [TransactionType.FX]: 40,
  [TransactionType.SPLIT]: 40,
  [TransactionType.ADJUSTMENT]: 40,
  [TransactionType.UNKNOWN]: 40
};
const SLOT_SECONDS = 5 * 60;

type RowId = { id: string; occurrence: number };

/** Days a vest may precede the day the brokerage account shows its delivery. */
const VEST_DELIVERY_DAYS = 10;
/** Days between the two accounts' records of one journal. */
const JOURNAL_DAYS = 3;
/** How far one vest's tax rate may sit from the median before its value is doubted. */
const LAPSE_RATE_TOLERANCE = new Decimal("0.01");

/** True for a YYYY-MM-DD text that names a day on the calendar (not 2024-02-30). */
function isCalendarDay(iso: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(iso)) return false;
  const time = Date.parse(`${iso}T00:00:00Z`);
  return !Number.isNaN(time) && new Date(time).toISOString().slice(0, 10) === iso;
}

function isoDate(text: string, what: string): string {
  const match = /^(\d{2})\/(\d{2})\/(\d{4})$/.exec(text.trim());
  if (!match) throw new Error(`${what}: "${text}" is not a MM/DD/YYYY date`);
  const iso = `${match[3]}-${match[1]}-${match[2]}`;
  if (!isCalendarDay(iso)) throw new Error(`${what}: "${text}" is not a day on the calendar`);
  return iso;
}

/** A dollar figure as Schwab writes it: `-$1,234.56`, `$0.07`, `12.5`, `0.0007`. */
const FIGURE = /^(-?)\$?(\d{1,3}(?:,\d{3})+|\d+)(\.\d+)?$/;

/** The decimal places the ledger stores exactly (`numeric(36,12)`). */
const STORED_DECIMAL_PLACES = 12;

function number(text: string | undefined, what: string): Decimal | null {
  const trimmed = (text ?? "").trim();
  if (trimmed === "") return null;
  const match = FIGURE.exec(trimmed);
  if (!match) throw new Error(`${what}: "${trimmed.slice(0, 40)}" is not a number`);
  const value = new Decimal(`${match[1]}${match[2].replaceAll(",", "")}${match[3] ?? ""}`);
  if (value.decimalPlaces() > STORED_DECIMAL_PLACES) {
    throw new Error(`${what}: "${trimmed.slice(0, 40)}" has more than ${STORED_DECIMAL_PLACES} decimal places, which the ledger cannot store exactly`);
  }
  return value;
}


/** Problems with the profile's instrument identities: they become shared catalogue rows and provider requests. */
function identityProblems(instruments: Record<string, SchwabInstrumentHint>): string[] {
  const problems: string[] = [];
  for (const [symbol, hint] of Object.entries(instruments)) {
    const label = `instruments "${symbol.slice(0, 40)}"`;
    const checked = checkInstrumentText({ symbol, name: hint.name });
    if (!checked.ok) problems.push(`${label}: ${checked.reason}`);
    else if (checked.symbol !== symbol || checked.name !== hint.name) problems.push(`${label}: the symbol and name must not start or end with spaces`);
    if (hint.figi !== undefined && !isValidFigi(hint.figi)) problems.push(`${label}: the FIGI "${hint.figi.slice(0, 40)}" is not a FIGI (twelve upper-case letters and digits ending in a check digit that agrees)`);
    if (hint.isin !== undefined && !isIsin(hint.isin)) problems.push(`${label}: the ISIN "${hint.isin.slice(0, 40)}" is not a valid ISIN (12 upper-case characters ending in a check digit that agrees)`);
    if (!isExchangeCode(hint.exchange)) problems.push(`${label}: the exchange "${hint.exchange.slice(0, 40)}" is not an exchange code (upper-case letters and digits)`);
  }
  return problems;
}

function daysBetween(from: string, to: string): number {
  return Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000);
}

function nonEmpty(record: Record<string, string>): Record<string, string> {
  return Object.fromEntries(Object.entries(record).filter(([, value]) => value !== ""));
}

function readRecords(content: string, required: string[], what: string): Array<Record<string, string>> {
  const records = parse(content, { columns: true, skip_empty_lines: true, bom: true, trim: true }) as Array<Record<string, string>>;
  if (!records.length) throw new Error(`The ${what} export has no rows`);
  const missing = required.filter((column) => !(column in records[0]));
  if (missing.length) throw new Error(`Not a Schwab ${what} export: missing column(s) ${missing.join(", ")}`);
  return records;
}

function readBrokerage(content: string): BrokerageRow[] {
  const rows = readRecords(content, BROKERAGE_COLUMNS, "brokerage").flatMap((record, index) => {
    const line = index + 2;
    const what = `brokerage line ${line}`;
    // Schwab ends the file with a totals line that has no date.
    if (/^Transactions Total$/i.test(record.Date)) return [];
    const match = /^(\S+)(?: as of (\S+))?$/.exec(record.Date);
    if (!match) throw new Error(`${what}: Date "${record.Date}" is not understood`);
    return [
      {
        line,
        posted: isoDate(match[1], what),
        asOf: match[2] ? isoDate(match[2], what) : null,
        action: record.Action,
        symbol: record.Symbol,
        description: record.Description,
        quantity: number(record.Quantity, `${what} Quantity`),
        price: number(record.Price, `${what} Price`),
        fee: number(record["Fees & Comm"], `${what} Fees & Comm`) ?? ZERO,
        amount: number(record.Amount, `${what} Amount`) ?? ZERO,
        record: nonEmpty(record)
      }
    ];
  });
  // Oldest first, keeping the file's order within a day whichever way it was exported.
  const ascending = rows.length < 2 || rows[0].posted <= rows[rows.length - 1].posted;
  return ascending ? rows : rows.reverse();
}

function readAwards(content: string): AwardEvent[] {
  const events: AwardEvent[] = [];
  readRecords(content, AWARD_COLUMNS, "award").forEach((record, index) => {
    const line = index + 2;
    const what = `award line ${line}`;
    if (record.Date === "") {
      const last = events[events.length - 1];
      if (!last) throw new Error(`${what}: a detail line with no event before it`);
      last.lots.push(nonEmpty(record));
      return;
    }
    events.push({
      line,
      date: isoDate(record.Date, what),
      action: record.Action,
      symbol: record.Symbol,
      description: record.Description,
      quantity: number(record.Quantity, `${what} Quantity`),
      fee: number(record.FeesAndCommissions, `${what} FeesAndCommissions`) ?? ZERO,
      amount: number(record.Amount, `${what} Amount`) ?? ZERO,
      lots: [],
      record: nonEmpty(record)
    });
  });
  const ascending = events.length < 2 || events[0].date <= events[events.length - 1].date;
  return ascending ? events : events.reverse();
}

export function parseSchwabExports(files: { brokerage?: string; awards?: string }, options: SchwabImportOptions): SchwabParseResult {
  if (files.brokerage === undefined && files.awards === undefined) throw new Error("No Schwab export given");
  const { account } = options;
  const accountKey = `${account.institutionSlug}:${account.durableKey}`;
  const currency = account.currency ?? "USD";
  const problems: string[] = identityProblems(options.instruments);
  const vests: SchwabVest[] = [];

  const brokerageRows = files.brokerage === undefined ? null : readBrokerage(files.brokerage);
  const awardEvents = files.awards === undefined ? null : readAwards(files.awards);

  function instrumentFor(symbol: string, what: string): InstrumentIdentity | undefined {
    const hint = options.instruments[symbol];
    if (!hint) {
      problems.push(`${what}: ${symbol || "(no symbol)"} has no identity in the profile`);
      return undefined;
    }
    return { symbol, exchange: hint.exchange, figi: hint.figi, isin: hint.isin, name: hint.name, currency };
  }

  /**
   * A vest's or an arrival's value: shares times price, exactly. A value the ledger cannot store
   * exactly (more than twelve decimal places) is a problem rather than a rounded deposit.
   */
  function exactValue(quantity: Decimal, price: Decimal, what: string): Decimal | null {
    const value = quantity.mul(price);
    if (value.decimalPlaces() > STORED_DECIMAL_PLACES) {
      problems.push(`${what}: ${quantity.toFixed()} shares at ${price.toFixed()} is ${value.toFixed()}, more than ${STORED_DECIMAL_PLACES} decimal places, which the ledger cannot store exactly`);
      return null;
    }
    return value;
  }

  function emitter(file: SchwabFile, hour: string) {
    const transactions: CanonicalTransaction[] = [];
    const heldOut: SchwabHeldOut[] = [];
    const occurrences = new Map<string, number>();

    /**
     * A row's time depends only on what it states: its date, the hour of its file (the award
     * export's rows come an hour before the brokerage export's, so shares exist before they are
     * sold), the block of minutes of its type (money in, then purchases, then sales, then income
     * and charges, then money out), and its place among identical rows. A row added to a day by
     * a newer export, or a re-ordered export, leaves every other row's time as it was.
     */
    function timeOf(date: string, type: TransactionType, occurrence: number): Date {
      if (occurrence > SLOT_SECONDS) throw new Error(`${file}: more than ${SLOT_SECONDS} identical rows on ${date}`);
      return new Date(Date.parse(`${date}T${hour}:00:00Z`) + (SLOT_MINUTE[type] * 60 + occurrence - 1) * 1000);
    }

    /** Stable across re-exports: the row's own facts, plus a counter for identical rows. */
    function rowId(facts: Array<string | null | undefined>): RowId {
      const key = facts.map((fact) => fact ?? "").join(":");
      const occurrence = (occurrences.get(key) ?? 0) + 1;
      occurrences.set(key, occurrence);
      return { id: `schwab:${accountKey}:${file}:${key}:${occurrence}`, occurrence };
    }

    function emit(
      source: { line: number; record: Record<string, unknown> },
      row: RowId,
      suffix: string,
      date: string,
      fields: Pick<CanonicalTransaction, "type" | "amount" | "description"> &
        Partial<Pick<CanonicalTransaction, "quantity" | "price" | "fees" | "taxes" | "instrument">>,
      rule: string,
      evidence: Record<string, unknown> = {}
    ) {
      transactions.push({
        source: TransactionSource.CSV,
        account,
        tradeDate: timeOf(date, fields.type, row.occurrence),
        currency,
        fees: "0",
        taxes: "0",
        externalId: `${row.id}${suffix}`,
        metadata: { schwab: { file, line: source.line, row: source.record, rule, ...evidence } },
        ...fields
      });
    }

    /**
     * Shares that arrive with no cash paid: a deposit of their value, then the purchase.
     * Where tax was taken on the vest in cash, the deposit is the value less that tax and
     * the purchase is still the whole value.
     */
    function arrive(
      source: { line: number; record: Record<string, unknown> },
      id: RowId,
      date: string,
      symbol: string,
      quantity: Decimal,
      price: Decimal,
      what: string,
      priceRule: string,
      tax?: { line: number; amount: Decimal; record: Record<string, unknown> }
    ) {
      const instrument = instrumentFor(symbol, `${file} line ${source.line}`);
      const value = exactValue(quantity, price, `${file} line ${source.line}`);
      if (!value) return;
      if (tax) {
        emit(
          source,
          id,
          ":deposit",
          date,
          {
            type: TransactionType.DEPOSIT,
            amount: value.minus(tax.amount).toFixed(),
            description: `${what}: value of ${quantity.toFixed()} ${symbol} at ${price.toFixed()} (${value.toFixed()}) less ${tax.amount.toFixed(2)} tax taken on the vest`
          },
          `Shares arrived with no cash paid: deposit of their value after the tax Schwab took on the vest (line ${tax.line}), then the purchase at the whole value. ` +
            `Cash is short by the tax until the shares are sold. ${priceRule}`,
          { vestValue: value.toFixed(), vestTax: { line: tax.line, amount: tax.amount.toFixed(2), row: tax.record } }
        );
      } else {
        emit(
          source,
          id,
          ":deposit",
          date,
          { type: TransactionType.DEPOSIT, amount: value.toFixed(), description: `${what}: value of ${quantity.toFixed()} ${symbol} at ${price.toFixed()}` },
          `Shares arrived with no cash paid: deposit of their value, then the purchase. ${priceRule}`
        );
      }
      emit(
        source,
        id,
        ":buy",
        date,
        {
          type: TransactionType.BUY,
          amount: value.negated().toFixed(),
          quantity: quantity.toFixed(),
          price: price.toFixed(),
          description: `${what}: ${quantity.toFixed()} ${symbol}`,
          instrument
        },
        priceRule
      );
    }

    function holdOut(line: number, date: string, action: string, reason: SchwabHeldOutReason, quantity?: Decimal | null, amount?: Decimal) {
      heldOut.push({ file, line, date, action, reason, quantity: quantity?.toFixed(), amount: amount && !amount.isZero() ? amount.toFixed() : undefined });
    }

    return { transactions, heldOut, emit, arrive, holdOut, rowId };
  }

  // ---- Currency: an export that writes "$" states dollars, whatever the profile says. ----
  const records = [...(brokerageRows ?? []).map((row) => row.record), ...(awardEvents ?? []).flatMap((event) => [event.record, ...event.lots])];
  if (records.some((record) => MONEY_COLUMNS.some((column) => (record[column] ?? "").includes("$"))) && currency !== "USD") {
    problems.push(`the exports write their amounts in dollars ($); the profile's account is in ${currency}`);
  }

  // ---- Fair market values per security and vest date: the award export's, then the profile's. ----
  const valueKey = (symbol: string, date: string) => `${symbol} ${date}`;
  const fairMarketValues = new Map<string, { value: Decimal; source: "awards" | "profile" }>();
  function addValue(symbol: string, date: string, value: Decimal, source: "awards" | "profile", what: string) {
    const key = valueKey(symbol, date);
    const known = fairMarketValues.get(key);
    if (!known) fairMarketValues.set(key, { value, source });
    else if (!known.value.eq(value)) {
      problems.push(
        source === "profile"
          ? `${what}: the profile says ${value.toFixed()}, the award export ${known.value.toFixed()}`
          : `${what}: ${symbol} vested on ${date} at two fair market values (${known.value.toFixed()}, ${value.toFixed()})`
      );
    }
  }
  for (const event of awardEvents ?? []) {
    if (event.action !== "Deposit") continue;
    for (const lot of event.lots) {
      if (!lot.VestDate || !lot.VestFairMarketValue) continue;
      const what = `award line ${event.line}`;
      const value = number(lot.VestFairMarketValue, what) as Decimal;
      if (!value.gt(0)) problems.push(`${what}: the vest fair market value ${value.toFixed()} is not positive`);
      else addValue(event.symbol, isoDate(lot.VestDate, what), value, "awards", what);
    }
  }
  // The securities the exports deliver vests of. A bare price in the profile is for the one
  // security there is; with more than one, the profile must say whose price it is.
  const planSymbols = new Set([
    ...(awardEvents ?? []).filter((event) => event.action === "Deposit").map((event) => event.symbol),
    ...(brokerageRows ?? []).filter((row) => row.action === "Stock Plan Activity").map((row) => row.symbol)
  ]);
  for (const [date, entry] of Object.entries(options.vestFairMarketValues ?? {})) {
    if (!isCalendarDay(date)) throw new Error(`vestFairMarketValues: "${date}" is not a YYYY-MM-DD day on the calendar`);
    let prices: Array<[string, string]>;
    if (typeof entry !== "string") prices = Object.entries(entry);
    else if (planSymbols.size > 1) {
      problems.push(`vestFairMarketValues ${date}: the exports deliver vests of ${planSymbols.size} securities; name the security, as { "<Symbol>": "<price>" }`);
      continue;
    } else prices = planSymbols.size ? [[[...planSymbols][0], entry]] : [];
    for (const [symbol, text] of prices) {
      const value = number(text, `vestFairMarketValues ${date}`);
      if (!value || !value.gt(0)) throw new Error(`vestFairMarketValues ${date}: needs a positive value`);
      addValue(symbol, date, value, "profile", `vestFairMarketValues ${date}`);
    }
  }
  const vestDatesOf = new Map<string, string[]>();
  for (const key of [...fairMarketValues.keys()].sort()) {
    const [symbol, date] = [key.slice(0, key.lastIndexOf(" ")), key.slice(key.lastIndexOf(" ") + 1)];
    vestDatesOf.set(symbol, [...(vestDatesOf.get(symbol) ?? []), date]);
  }

  // ---- Award export ----
  const awards = emitter("awards", "11");
  const awardCashJournals: AwardEvent[] = [];
  const awardShareJournals: AwardEvent[] = [];
  const lots = new Map<string, Decimal>();
  const lotKey = (grant: string | undefined, vestDate: string) => `${grant ?? "?"} vested ${vestDate}`;

  function takeLots(event: AwardEvent, what: string) {
    const quantity = event.quantity ?? ZERO;
    const total = event.lots.reduce((sum, lot) => sum.plus(number(lot.Shares, what) ?? ZERO), ZERO);
    if (!total.eq(quantity)) problems.push(`${what}: its lots add up to ${total.toFixed()}, not ${quantity.toFixed()}`);
    for (const lot of event.lots) {
      const shares = number(lot.Shares, what);
      if (!shares?.gt(0)) problems.push(`${what}: a lot needs a positive number of shares`);
      if (!lot.VestDate) continue;
      const key = lotKey(lot.GrantId, isoDate(lot.VestDate, what));
      lots.set(key, (lots.get(key) ?? ZERO).minus(shares ?? ZERO));
    }
  }

  for (const event of awardEvents ?? []) {
    const what = `award line ${event.line}`;
    const source = { line: event.line, record: event.lots.length ? { ...event.record, lots: event.lots } : event.record };
    switch (event.action) {
      case "Deposit": {
        const lot = event.lots[0];
        if (event.lots.length !== 1 || !lot.VestDate || !lot.VestFairMarketValue || !event.quantity?.gt(0) || !event.amount.isZero()) {
          problems.push(`${what}: a deposit needs a quantity, no amount, and one detail line with its vest date and fair market value`);
          break;
        }
        const vestDate = isoDate(lot.VestDate, what);
        const value = number(lot.VestFairMarketValue, what) as Decimal;
        if (!value.gt(0)) break;
        const key = lotKey(lot.AwardId, vestDate);
        lots.set(key, (lots.get(key) ?? ZERO).plus(event.quantity));
        vests.push({ vestDate, shares: event.quantity, fairMarketValue: value, file: "awards", valueSource: "awards" });
        awards.arrive(
          source,
          awards.rowId([vestDate, "Deposit", event.symbol, event.quantity.toFixed(), lot.AwardId]),
          vestDate,
          event.symbol,
          event.quantity,
          value,
          `Vest of award ${lot.AwardId ?? "?"}`,
          "Dated the vest date at the vest fair market value Schwab states"
        );
        break;
      }
      case "Sale": {
        if (!event.quantity?.gt(0) || !event.lots.length || !event.amount.gt(0) || event.fee.isNegative()) {
          problems.push(`${what}: a sale needs a quantity, its lots, a positive amount, and no negative fee`);
          break;
        }
        takeLots(event, what);
        const lotPrices = event.lots.map((lot) => number(lot.SalePrice, what) ?? ZERO);
        if (lotPrices.some((price) => !price.gt(0))) {
          problems.push(`${what}: every lot of a sale needs a positive sale price`);
          break;
        }
        const gross = event.lots.reduce((sum, lot, index) => sum.plus((number(lot.Shares, what) ?? ZERO).mul(lotPrices[index])), ZERO);
        const expected = gross.minus(event.fee);
        if (expected.minus(event.amount).abs().gt(new Decimal("0.01").plus(event.quantity.mul("0.00005")))) {
          problems.push(`${what}: ${event.quantity.toFixed()} shares at the lots' prices less fees is ${expected.toFixed(2)}, not ${event.amount.toFixed()}`);
        }
        // One price for every lot is the price Schwab states. Lots sold at different prices
        // have no one price; the row carries their average when it is exact, and says so.
        const single = lotPrices.every((price) => price.eq(lotPrices[0]));
        const average = gross.div(event.quantity);
        if (!single && !(average.decimalPlaces() <= STORED_DECIMAL_PLACES && average.mul(event.quantity).eq(gross))) {
          problems.push(`${what}: its lots were sold at different prices whose average per share has more than ${STORED_DECIMAL_PLACES} decimal places`);
          break;
        }
        awards.emit(
          source,
          awards.rowId([event.date, "Sale", event.symbol, event.quantity.toFixed(), event.amount.toFixed()]),
          "",
          event.date,
          {
            type: TransactionType.SELL,
            amount: event.amount.toFixed(),
            quantity: event.quantity.toFixed(),
            price: (single ? lotPrices[0] : average).toFixed(),
            fees: event.fee.toFixed(),
            description: `Sell ${event.quantity.toFixed()} ${event.symbol}`,
            instrument: instrumentFor(event.symbol, what)
          },
          single
            ? "Sale at the price Schwab states for its lots; the proceeds stay in the account"
            : "Sale of lots Schwab sold at different prices: the price is their average per share (the lots' gross over the shares), exact; the proceeds stay in the account"
        );
        break;
      }
      case "Dividend":
      case "Tax Withholding": {
        const dividend = event.action === "Dividend";
        if (event.quantity !== null || (dividend ? !event.amount.gt(0) : !event.amount.isNegative())) {
          problems.push(`${what}: ${event.action} needs ${dividend ? "a positive" : "a negative"} amount and no quantity`);
          break;
        }
        awards.emit(
          source,
          awards.rowId([event.date, event.action, event.symbol, event.amount.toFixed()]),
          "",
          event.date,
          {
            type: dividend ? TransactionType.DIVIDEND : TransactionType.TAX,
            amount: event.amount.toFixed(),
            description: dividend ? `${event.symbol} dividend` : `Tax withheld on the ${event.symbol} dividend`,
            instrument: instrumentFor(event.symbol, what)
          },
          dividend ? "Dividend before tax" : "Tax withheld on a dividend"
        );
        break;
      }
      case "Journal": {
        if (event.description === "Share Transfer" && event.quantity?.gt(0) && event.amount.isZero()) {
          takeLots(event, what);
          awardShareJournals.push(event);
          awards.holdOut(event.line, event.date, event.action, "INTERNAL_SHARES", event.quantity);
        } else if (options.brokerageRef && event.description === `Journal To Account ${options.brokerageRef}` && event.amount.isNegative() && event.quantity === null) {
          awardCashJournals.push(event);
          awards.holdOut(event.line, event.date, event.action, "INTERNAL_CASH", null, event.amount);
        } else {
          problems.push(`${what}: journal "${event.description}" is not a movement of shares, or of cash out, to the brokerage account`);
        }
        break;
      }
      default:
        problems.push(`${what}: unsupported action "${event.action}"`);
    }
  }

  // Every lot sold or transferred out must have vested inside the export; otherwise the
  // account held shares before the export begins and its record is not complete. Checked
  // once at the end because Schwab posts a vest's deposit days after its vest date.
  for (const [key, left] of lots) {
    if (left.isNegative()) problems.push(`award export: ${left.negated().toFixed()} more shares of lot ${key} left the account than the export shows vesting`);
  }

  // ---- Brokerage export ----
  const brokerage = emitter("brokerage", "12");
  const awardsFrom = awardEvents?.length ? awardEvents[0].date : null;
  const awardsTo = awardEvents?.length ? awardEvents[awardEvents.length - 1].date : null;
  const rows = brokerageRows ?? [];
  const brokerageFrom = rows.length ? rows.reduce((first, row) => (row.asOf && row.asOf < first ? row.asOf : first), rows[0].posted) : null;
  const brokerageTo = rows.length ? rows[rows.length - 1].posted : null;

  // A fee and the entry that waives it the same day cancel; neither is a ledger row. The
  // waiver must say it is one: an unrelated credit of the same amount is not a waiver.
  const waived = new Set<BrokerageRow>();
  for (const fee of rows.filter((row) => row.action === "Service Fee" && row.amount.isNegative())) {
    const waiver = rows.find(
      (row) =>
        row.action === "Misc Cash Entry" && WAIVER.test(row.description) && !waived.has(row) && row.posted === fee.posted && row.amount.eq(fee.amount.negated())
    );
    if (waiver) {
      waived.add(fee);
      waived.add(waiver);
    }
  }

  const unmatchedShareJournals = new Set(awardShareJournals);
  const unmatchedCashJournals = new Set(awardCashJournals);

  // Each delivered vest's date and value: a vest of the delivery's own security, on a date
  // within the days before the delivery. None, or more than one, is a problem.
  const vestOf = new Map<BrokerageRow, { vestDate: string; value: Decimal; source: "awards" | "profile" }>();
  for (const row of rows.filter((candidate) => candidate.action === "Stock Plan Activity" && candidate.quantity?.gt(0))) {
    const what = `brokerage line ${row.line}`;
    const dates = (vestDatesOf.get(row.symbol) ?? []).filter((date) => date <= row.posted && daysBetween(date, row.posted) <= VEST_DELIVERY_DAYS);
    if (!dates.length) {
      problems.push(`${what}: no fair market value for a vest of ${row.symbol || "(no symbol)"} delivered on ${row.posted}; add its vest date to vestFairMarketValues in the profile`);
    } else if (dates.length > 1) {
      problems.push(`${what}: ${row.symbol} vested on ${dates.join(" and ")}, both within ${VEST_DELIVERY_DAYS} days before the delivery on ${row.posted}; cannot tell which vest it is`);
    } else {
      const known = fairMarketValues.get(valueKey(row.symbol, dates[0])) as { value: Decimal; source: "awards" | "profile" };
      vestOf.set(row, { vestDate: dates[0], value: known.value, source: known.source });
    }
  }
  const vestValue = (row: BrokerageRow) => (row.quantity as Decimal).mul((vestOf.get(row) as { value: Decimal }).value);

  // Schwab takes the tax on each delivered vest as its own journal on the day it posts the
  // delivery, and the journal names no vest. The tax is one share of a vest's value, so on a
  // day with several of each, the smallest journal belongs to the delivery of least value,
  // and so on up. Two deliveries of equal value given different tax cannot be told apart.
  const taxOf = new Map<BrokerageRow, BrokerageRow>();
  const nettedTax = new Set<BrokerageRow>();
  const isLapseTax = (row: BrokerageRow) => row.action === "Journal" && LAPSE_TAX.test(row.description) && !waived.has(row);
  for (const posted of new Set(rows.filter(isLapseTax).map((row) => row.posted))) {
    const journals = rows.filter((row) => isLapseTax(row) && row.posted === posted).sort((a, b) => b.amount.cmp(a.amount));
    const deliveries = rows.filter((row) => row.action === "Stock Plan Activity" && row.posted === posted && row.quantity?.gt(0));
    if (journals.some((row) => !row.amount.isNegative())) {
      problems.push(`brokerage: a tax journal on ${posted} does not take cash out of the account`);
    } else if (!deliveries.length) {
      problems.push(`brokerage: tax on a vest was taken on ${posted} but no stock plan delivery was posted that day`);
    } else if (journals.length !== deliveries.length) {
      problems.push(`brokerage: ${journals.length} tax journal(s) for ${deliveries.length} stock plan deliveries on ${posted}; cannot tell which vest each is for`);
    } else if (deliveries.every((row) => vestOf.has(row))) {
      deliveries.sort((a, b) => vestValue(a).cmp(vestValue(b)));
      deliveries.forEach((delivery, index) => {
        const journal = journals[index];
        const tie = deliveries.findIndex((other) => vestValue(other).eq(vestValue(delivery)));
        if (!journals[tie].amount.eq(journal.amount)) {
          problems.push(`brokerage line ${delivery.line}: deliveries of equal value on ${posted} had different tax taken; cannot tell which tax is whose`);
        } else if (journal.amount.negated().gte(vestValue(delivery))) {
          problems.push(
            `brokerage line ${journal.line}: the tax taken (${journal.amount.negated().toFixed(2)}) is not less than the value of the vest it is for (${vestValue(delivery).toFixed(2)})`
          );
        } else {
          taxOf.set(delivery, journal);
          nettedTax.add(journal);
        }
      });
    }
  }
  const lapseTaxRates: SchwabParseResult["lapseTaxRates"] = [];
  /** Tax owed on a vest from its vest date until Schwab takes it: [from, until, amount]. */
  const taxOwed: Array<{ from: string; until: string; amount: Decimal }> = [];

  /**
   * A cash row: no shares, no price, no fee, and an amount whose sign is what the action means
   * (a dividend in, a fee out, and so on). Anything else is a problem and writes no row.
   */
  function cashOk(row: BrokerageRow, what: string, sign: "positive" | "negative" | "non-zero"): boolean {
    const signOk = sign === "positive" ? row.amount.gt(0) : sign === "negative" ? row.amount.isNegative() : !row.amount.isZero();
    if (row.quantity !== null || row.price !== null || !row.fee.isZero() || !signOk) {
      problems.push(`${what}: ${row.action} needs ${sign === "non-zero" ? "a non-zero" : `a ${sign}`} amount and no quantity, price, or fee`);
      return false;
    }
    return true;
  }

  function trade(row: BrokerageRow, what: string) {
    const buy = row.action !== "Sell";
    const reinvest = row.action === "Reinvest Shares";
    const date = row.asOf ?? row.posted;
    if (!row.quantity?.gt(0) || !row.price?.gt(0) || row.amount.isZero() || row.amount.isNegative() !== buy || row.fee.isNegative()) {
      problems.push(`${what}: ${row.action} needs a positive quantity and price, ${buy ? "a negative" : "a positive"} amount, and no negative fee`);
      return;
    }
    const expected = buy ? row.quantity.mul(row.price).plus(row.fee).negated() : row.quantity.mul(row.price).minus(row.fee);
    // Schwab rounds a reinvested quantity to four places, so price times quantity is the cash
    // only to within one unit of the quantity's last printed place at that price.
    const unit = new Decimal(10).pow(-Math.max(row.quantity.decimalPlaces(), 4));
    const slack = reinvest ? unit.mul(row.price).plus("0.01") : new Decimal("0.01").plus(row.quantity.mul("0.00005"));
    if (expected.minus(row.amount).abs().gt(slack)) {
      problems.push(`${what}: quantity times price ${buy ? "plus" : "less"} fees is ${expected.toFixed(2)}, not ${row.amount.toFixed()}`);
      return;
    }
    brokerage.emit(
      row,
      brokerage.rowId([row.posted, row.asOf, row.action, row.symbol, row.quantity.toFixed(), row.price.toFixed(), row.amount.toFixed()]),
      "",
      date,
      {
        type: buy ? TransactionType.BUY : TransactionType.SELL,
        amount: row.amount.toFixed(),
        quantity: row.quantity.toFixed(),
        price: row.price.toFixed(),
        fees: row.fee.toFixed(),
        description: reinvest ? `Dividend reinvested in ${row.quantity.toFixed()} ${row.symbol}` : `${row.action} ${row.quantity.toFixed()} ${row.symbol}`,
        instrument: instrumentFor(row.symbol, what)
      },
      row.asOf ? `Dated the trade date ${row.asOf}; Schwab posted it on ${row.posted}` : "Trade as Schwab states it"
    );
  }

  function cashRow(row: BrokerageRow, type: TransactionType, description: string, rule: string, symbol?: string) {
    brokerage.emit(
      row,
      // The description is left out: Schwab words the same bank differently from row to row.
      brokerage.rowId([row.posted, row.action, row.symbol, row.amount.toFixed()]),
      "",
      row.posted,
      { type, amount: row.amount.toFixed(), description, instrument: symbol ? instrumentFor(symbol, `brokerage line ${row.line}`) : undefined },
      rule
    );
  }

  for (const row of rows) {
    const what = `brokerage line ${row.line}`;
    if (waived.has(row)) {
      brokerage.holdOut(row.line, row.posted, row.action, "FEE_WAIVED", null, row.amount);
      continue;
    }
    if (DIVIDEND_ACTIONS.has(row.action)) {
      if (cashOk(row, what, "positive")) cashRow(row, TransactionType.DIVIDEND, `${row.symbol} dividend`, "Dividend before tax", row.symbol);
    } else if (DIVIDEND_TAX_ACTIONS.has(row.action)) {
      // Tax given back (a positive adjustment) has not been seen and is not handled.
      if (cashOk(row, what, "negative")) {
        cashRow(row, TransactionType.TAX, `Tax withheld on the ${row.symbol} dividend (${row.action})`, "Tax withheld on a dividend", row.symbol);
      }
    } else if (row.action === "Credit Interest") {
      if (cashOk(row, what, "positive")) cashRow(row, TransactionType.INTEREST, "Interest on cash", "Interest as Schwab states it");
    } else if (EXTERNAL_TRANSFER_ACTIONS.has(row.action)) {
      if (cashOk(row, what, row.action === "Wire Sent" ? "negative" : "non-zero")) {
        cashRow(row, row.amount.isNegative() ? TransactionType.WITHDRAWAL : TransactionType.DEPOSIT, `${row.action}: ${row.description}`, "Cash moved to or from a bank");
      }
    } else if (row.action === "Service Fee") {
      if (cashOk(row, what, "negative")) cashRow(row, TransactionType.FEE, row.description, "Fee as Schwab states it");
    } else if (row.action === "Buy" || row.action === "Sell" || row.action === "Reinvest Shares") {
      trade(row, what);
    } else if (row.action === "Stock Plan Activity") {
      if (!row.quantity?.gt(0) || row.price !== null || !row.amount.isZero()) {
        problems.push(`${what}: a stock plan delivery needs a positive quantity and no price or amount`);
        continue;
      }
      const vest = vestOf.get(row);
      if (!vest) continue;
      const { vestDate } = vest;
      vests.push({ vestDate, shares: row.quantity, fairMarketValue: vest.value, file: "brokerage", valueSource: vest.source });
      const journal = taxOf.get(row);
      const tax = journal ? { line: journal.line, amount: journal.amount.negated(), record: journal.record } : undefined;
      if (tax) {
        lapseTaxRates.push({ vestDate, rate: tax.amount.div(row.quantity.mul(vest.value)) });
        taxOwed.push({ from: vestDate, until: row.posted, amount: tax.amount });
      }
      brokerage.arrive(
        row,
        brokerage.rowId([row.posted, row.action, row.symbol, row.quantity.toFixed()]),
        vestDate,
        row.symbol,
        row.quantity,
        vest.value,
        "Vest delivered to the brokerage account",
        vest.source === "awards"
          ? `Dated the vest date ${vestDate} at the fair market value the award export states for a vest of ${row.symbol} that day; Schwab posted the delivery on ${row.posted}`
          : `Dated the vest date ${vestDate} at the fair market value the profile gives for ${row.symbol} that day; Schwab posted the delivery on ${row.posted}`,
        tax
      );
    } else if (row.action === "Journaled Shares") {
      if (!row.quantity?.gt(0) || !row.amount.isZero()) {
        problems.push(`${what}: shares journaled into the account need a positive quantity and no amount; shares journaled out are not supported`);
        continue;
      }
      const date = row.asOf ?? row.posted;
      const match = [...unmatchedShareJournals].find(
        (event) => event.symbol === row.symbol && event.quantity?.eq(row.quantity as Decimal) && Math.abs(daysBetween(event.date, row.posted)) <= JOURNAL_DAYS
      );
      if (match) {
        unmatchedShareJournals.delete(match);
        brokerage.holdOut(row.line, row.posted, row.action, "INTERNAL_SHARES", row.quantity);
      } else if (awardsFrom && date < awardsFrom && row.price?.gt(0)) {
        brokerage.arrive(
          row,
          brokerage.rowId([row.posted, row.asOf, row.action, row.symbol, row.quantity.toFixed()]),
          date,
          row.symbol,
          row.quantity,
          row.price,
          "Shares journaled in before the award export begins",
          `Dated ${date} at the price the row gives for that day; the vest behind it predates both exports`
        );
      } else {
        problems.push(`${what}: ${row.quantity.toFixed()} ${row.symbol} journaled in on ${row.posted} with no counterpart in the award export`);
      }
    } else if (row.action === "Journal") {
      const internal = options.awardsRef && (row.description === `JOURNAL FRM ${options.awardsRef}` || row.description === `JOURNAL TO ${options.awardsRef}`);
      const external = options.externalJournals?.[row.description];
      if (row.amount.isZero() || row.quantity !== null) {
        problems.push(`${what}: journal "${row.description}" moves no cash`);
      } else if (internal) {
        const match = [...unmatchedCashJournals].find(
          (event) => event.amount.eq(row.amount.negated()) && Math.abs(daysBetween(event.date, row.posted)) <= JOURNAL_DAYS
        );
        if (match) unmatchedCashJournals.delete(match);
        else if (awardsFrom && awardsTo && row.posted >= awardsFrom && row.posted <= awardsTo) {
          problems.push(`${what}: ${row.amount.toFixed()} journaled on ${row.posted} has no counterpart in the award export`);
        }
        brokerage.holdOut(row.line, row.posted, row.action, "INTERNAL_CASH", null, row.amount);
      } else if (LAPSE_TAX.test(row.description)) {
        // Unpaired journals were reported above; a paired one comes off its vest's deposit.
        if (nettedTax.has(row)) brokerage.holdOut(row.line, row.posted, row.action, "VEST_TAX_NETTED", null, row.amount);
      } else if (external) {
        cashRow(row, row.amount.isNegative() ? TransactionType.WITHDRAWAL : TransactionType.DEPOSIT, `${row.description}: ${external}`, `Named in the profile as leaving or entering the portfolio: ${external}`);
      } else {
        problems.push(`${what}: journal "${row.description}" is neither a movement between the two accounts nor named in externalJournals`);
      }
    } else {
      problems.push(`${what}: unsupported action "${row.action}"`);
    }
  }

  // Each side of a journal between the accounts must appear in the other export where both cover the date.
  const bothCover = (date: string) => brokerageFrom !== null && brokerageTo !== null && date >= brokerageFrom && date <= brokerageTo;
  if (brokerageRows) {
    for (const event of unmatchedShareJournals) {
      if (bothCover(event.date)) problems.push(`award line ${event.line}: ${event.quantity?.toFixed()} shares transferred on ${event.date} never arrive in the brokerage export`);
    }
    for (const event of unmatchedCashJournals) {
      if (bothCover(event.date)) problems.push(`award line ${event.line}: ${event.amount.toFixed()} journaled on ${event.date} never arrives in the brokerage export`);
    }
  }

  // The tax taken on each delivered vest, as a share of its value, should be one rate. A
  // value that does not fit is a wrong fair market value, a wrong vest date, or a journal
  // paired with the wrong delivery.
  if (lapseTaxRates.length > 1) {
    const sorted = lapseTaxRates.map((entry) => entry.rate).sort((a, b) => a.cmp(b));
    const median = sorted[Math.floor(sorted.length / 2)];
    const doubted = new Set<string>();
    for (const { vestDate, rate } of lapseTaxRates) {
      const message = `${vestDate}:${rate.mul(100).toFixed(2)}`;
      if (rate.minus(median).abs().gt(median.mul(LAPSE_RATE_TOLERANCE)) && !doubted.has(message)) {
        doubted.add(message);
        problems.push(
          `vest of ${vestDate}: the tax taken is ${rate.mul(100).toFixed(2)}% of its value against a usual ${median.mul(100).toFixed(2)}%; check its fair market value`
        );
      }
    }
  }

  // ---- Opening cash ----
  if (options.openingCash) {
    const { date, amount, evidence } = options.openingCash;
    const value = number(amount, "openingCash amount");
    if (!isCalendarDay(date) || !value || value.isZero()) throw new Error("openingCash needs a YYYY-MM-DD day on the calendar and a non-zero amount");
    const target = brokerageRows ? brokerage : awards;
    target.transactions.push({
      source: TransactionSource.CSV,
      account,
      tradeDate: new Date(`${date}T10:00:00Z`),
      currency,
      type: value.isNegative() ? TransactionType.WITHDRAWAL : TransactionType.DEPOSIT,
      amount: value.toFixed(),
      fees: "0",
      taxes: "0",
      externalId: `schwab:${accountKey}:opening-cash:${date}`,
      description: "Cash in the account before its export begins",
      metadata: { schwab: { file: "profile", rule: `Opening cash from the profile, not from a row of the export. ${evidence}` } }
    });
  }

  // ---- The combined record: order, positions, cash ----
  const transactions = [...awards.transactions, ...brokerage.transactions]
    .map((tx, index) => ({ tx, index }))
    .sort((a, b) => a.tx.tradeDate.getTime() - b.tx.tradeDate.getTime() || a.index - b.index)
    .map(({ tx }) => tx);

  const quantities = new Map<string, Decimal>();
  const oversold = new Set<string>();
  let cash = ZERO;
  let lowestCash: SchwabParseResult["lowestCash"] = null;
  let lowestLedgerCash: SchwabParseResult["lowestLedgerCash"] = null;
  for (const [index, tx] of transactions.entries()) {
    cash = cash.plus(new Decimal(tx.amount as Decimal.Value));
    const symbol = tx.instrument?.symbol;
    if (symbol && (tx.type === TransactionType.BUY || tx.type === TransactionType.SELL)) {
      const quantity = new Decimal(tx.quantity as Decimal.Value);
      const held = (quantities.get(symbol) ?? ZERO).plus(tx.type === TransactionType.BUY ? quantity : quantity.negated());
      quantities.set(symbol, held);
      if (held.isNegative() && !oversold.has(symbol)) {
        oversold.add(symbol);
        problems.push(
          `${symbol}: sold more than held on ${tx.tradeDate.toISOString().slice(0, 10)} (${held.toFixed()}); a purchase or vest is missing or misdated`
        );
      }
    }
    const day = tx.tradeDate.toISOString().slice(0, 10);
    const next = transactions[index + 1];
    const endOfDay = !next || next.tradeDate.toISOString().slice(0, 10) !== day;
    if (!endOfDay) continue;
    if (lowestLedgerCash === null || cash.lt(lowestLedgerCash.balance)) lowestLedgerCash = { date: day, balance: cash };
    // Tax on a vest is off the ledger's cash from the vest date; Schwab takes it days later.
    const beforeTax = taxOwed.reduce((total, owed) => (owed.from <= day && day < owed.until ? total.plus(owed.amount) : total), cash);
    if (lowestCash === null || beforeTax.lt(lowestCash.balance)) lowestCash = { date: day, balance: beforeTax };
  }

  return {
    brokerage:
      brokerageFrom && brokerageTo
        ? { from: brokerageFrom, to: brokerageTo, transactions: brokerage.transactions, heldOut: brokerage.heldOut }
        : undefined,
    awards: awardsFrom && awardsTo ? { from: awardsFrom, to: awardsTo, transactions: awards.transactions, heldOut: awards.heldOut } : undefined,
    transactions,
    vests,
    positions: [...quantities.entries()].map(([symbol, quantity]) => ({ symbol, quantity })),
    cash,
    lowestCash,
    lowestLedgerCash,
    lapseTaxRates,
    problems
  };
}

/**
 * Whether a stored row (by external id and UTC day) is one these exports, as parsed, account for
 * completely: a row of a file given here dated within that file's period, or the profile's
 * opening cash (the profile states it whole). Each export lists every movement of its period, so
 * such a row that the exports no longer write was written from an export since corrected.
 *
 * A file's period runs from its first event to its last, widened to the ledger date of every
 * row it writes: a vest's deposit and purchase are dated on the vest date, which can be earlier
 * than the export's first event (the day Schwab posted the shares). A corrected vest writes its
 * rows under new identities on that same date, so the rows written from the earlier export must
 * be inside the period to be found.
 */
export function schwabCovers(parsed: Pick<SchwabParseResult, SchwabFile>, account: Pick<CanonicalAccount, "institutionSlug" | "durableKey">): (externalId: string, day: string) => boolean {
  const own = `schwab:${account.institutionSlug}:${account.durableKey}:`;
  const periodOf = (file: SchwabFileResult | undefined) => {
    if (!file) return undefined;
    let { from, to } = file;
    for (const tx of file.transactions) {
      const date = tx.tradeDate.toISOString().slice(0, 10);
      if (date < from) from = date;
      if (date > to) to = date;
    }
    return { from, to };
  };
  const periods = { brokerage: periodOf(parsed.brokerage), awards: periodOf(parsed.awards) };
  return (externalId, day) => {
    if (!externalId.startsWith(own)) return false;
    const part = externalId.slice(own.length).split(":")[0];
    if (part === "opening-cash") return true;
    const period = part === "brokerage" || part === "awards" ? periods[part] : undefined;
    return period !== undefined && day >= period.from && day <= period.to;
  };
}

// ---- The profile: what the exports lack, written once per account by its owner ----

const day = z.string().refine(isCalendarDay, { error: "needs a YYYY-MM-DD day on the calendar" });
/** A plain decimal of at most twelve places (the ledger stores no more exactly). */
const amount = z.string().regex(/^-?\d+(\.\d{1,12})?$/, { error: "needs a plain decimal of at most twelve places" });

/**
 * The profile `scripts/import-schwab.ts` reads (the same format as the predecessor's loader, so
 * a profile written for it keeps working). The account must be the catalogue's Charles Schwab
 * (`schwab`); `institutionName` is accepted and not used, because the catalogue names it.
 * `sources` records where each figure came from and is not used.
 */
export const schwabProfileSchema = z
  .object({
    account: z
      .object({
        institutionSlug: z.literal("schwab", { error: 'must be "schwab", the catalogue\'s Charles Schwab' }),
        institutionName: z.string().min(1).optional(),
        durableKey: z.string().min(1),
        name: z.string().min(1),
        accountType: z.nativeEnum(AccountType),
        currency: z.string().regex(/^[A-Z]{3}$/)
      })
      .strict(),
    brokerageRef: z.string().min(1).optional(),
    awardsRef: z.string().min(1).optional(),
    instruments: z.record(
      z.string(),
      z
        .object({ exchange: z.string().min(1), figi: z.string().min(1).optional(), isin: z.string().min(1).optional(), name: z.string().min(1).optional() })
        .strict()
    ),
    vestFairMarketValues: z.record(day, z.union([amount, z.record(z.string(), amount)])).optional(),
    externalJournals: z.record(z.string(), z.string().min(1)).optional(),
    openingCash: z.object({ date: day, amount, evidence: z.string().min(1) }).strict().optional(),
    expected: z
      .object({ asOf: day, source: z.string().min(1), cash: amount, positions: z.record(z.string(), amount) })
      .strict()
      .optional(),
    sources: z.record(z.string(), z.string()).optional()
  })
  .strict();

export type SchwabProfile = z.infer<typeof schwabProfileSchema>;

/** The ledger account a profile names (without the catalogue's display name). */
export function schwabAccount(profile: SchwabProfile): CanonicalAccount {
  const { institutionName: _name, ...account } = profile.account;
  void _name;
  return account;
}

export function schwabParseOptions(profile: SchwabProfile): SchwabImportOptions {
  return {
    account: schwabAccount(profile),
    instruments: profile.instruments,
    brokerageRef: profile.brokerageRef,
    awardsRef: profile.awardsRef,
    vestFairMarketValues: profile.vestFairMarketValues,
    externalJournals: profile.externalJournals,
    openingCash: profile.openingCash
  };
}

/** Differences between a set of positions and cash and the profile's expected closing state. */
export function differencesFromExpected(
  expected: { cash: string; positions: Record<string, string> },
  cash: Decimal,
  positions: Array<{ symbol: string; quantity: Decimal }>
): string[] {
  const differences: string[] = [];
  if (!cash.minus(expected.cash).abs().lt("0.005")) differences.push(`cash is ${cash.toFixed(2)}, expected ${expected.cash}`);
  const held = new Map<string, Decimal>();
  for (const position of positions) {
    if (!position.quantity.isZero()) held.set(position.symbol, (held.get(position.symbol) ?? ZERO).plus(position.quantity));
  }
  for (const symbol of new Set([...held.keys(), ...Object.keys(expected.positions)])) {
    const quantity = held.get(symbol) ?? ZERO;
    const want = D(expected.positions[symbol] ?? 0);
    if (!quantity.eq(want)) differences.push(`${symbol} is ${quantity.toFixed()}, expected ${want.toFixed()}`);
  }
  return differences;
}

/** The end of a YYYY-MM-DD day, UTC: the instant `expected` describes. */
export function endOfDay(date: string): Date {
  return new Date(Date.parse(`${date}T23:59:59.999Z`));
}

/** Cash and positions after every row dated on or before `asOf` (the whole of that day), and how many rows come later. */
export function stateAsOf(
  transactions: CanonicalTransaction[],
  asOf: string
): { cash: Decimal; positions: Array<{ symbol: string; quantity: Decimal }>; rowsAfter: number } {
  const end = endOfDay(asOf).getTime();
  const quantities = new Map<string, Decimal>();
  let cash = ZERO;
  let rowsAfter = 0;
  for (const tx of transactions) {
    if (tx.tradeDate.getTime() > end) {
      rowsAfter += 1;
      continue;
    }
    cash = cash.plus(new Decimal(tx.amount as Decimal.Value));
    const symbol = tx.instrument?.symbol;
    if (symbol && (tx.type === TransactionType.BUY || tx.type === TransactionType.SELL)) {
      const quantity = new Decimal(tx.quantity as Decimal.Value);
      quantities.set(symbol, (quantities.get(symbol) ?? ZERO).plus(tx.type === TransactionType.BUY ? quantity : quantity.negated()));
    }
  }
  return { cash, positions: [...quantities.entries()].map(([symbol, quantity]) => ({ symbol, quantity })), rowsAfter };
}

export type SchwabCheck = {
  parsed: SchwabParseResult;
  /** The parser's problems, cash that goes missing, and every difference from `expected`. */
  problems: string[];
  /**
   * Rows dated after `expected.asOf`. `expected` is compared with the cash and positions as of
   * its own date, so these rows are imported but not covered by it; null without `expected`.
   */
  rowsAfterExpected: number | null;
};

/**
 * The offline check: both exports against each other, against themselves, and against the
 * profile's opening and expected state (as of `expected.asOf`; rows after it are counted in
 * `rowsAfterExpected`, not refused). No database. An import goes no further while `problems`
 * is not empty.
 */
export function checkSchwabExports(files: { brokerage?: string; awards?: string }, profile: SchwabProfile): SchwabCheck {
  const parsed = parseSchwabExports(files, schwabParseOptions(profile));
  const problems = [...parsed.problems];
  if (parsed.lowestCash?.balance.lt("-0.005")) {
    problems.push(`cash falls to ${parsed.lowestCash.balance.toFixed(2)} on ${parsed.lowestCash.date}; a deposit, sale, or the opening cash is missing`);
  }
  let rowsAfterExpected: number | null = null;
  if (profile.expected) {
    const state = stateAsOf(parsed.transactions, profile.expected.asOf);
    rowsAfterExpected = state.rowsAfter;
    for (const difference of differencesFromExpected(profile.expected, state.cash, state.positions)) {
      problems.push(`on ${profile.expected.asOf} ${difference} (${profile.expected.source})`);
    }
  }
  return { parsed, problems, rowsAfterExpected };
}
