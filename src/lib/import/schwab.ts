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
 *                                          vest date at that date's fair market value. The
 *                                          deposit is the value less the tax taken on the
 *                                          vest; the purchase is the whole value.
 *     Journal "... RS Lapse Tax"        -> no row: tax on a vest, taken from the account. It
 *                                          was never the account holder's money, so it
 *                                          comes off the vest's deposit. Cash is short by it
 *                                          from the vest date until the sale.
 *     Journal named in `externalJournals` -> WITHDRAWAL or DEPOSIT by sign
 *     Service Fee                       -> FEE, unless waived the same day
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
 * do not line up with the header, or a date that is not MM/DD/YYYY refuses the file, and an
 * instrument identity in the profile that is not of the shape `src/lib/ledger/identifiers.ts`
 * requires is a problem. Pure: no database, network, or logging.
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
   * delivered straight to the brokerage account). Checked against the tax taken on them.
   */
  vestFairMarketValues?: Record<string, string>;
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
/** Days a vest may precede the day the brokerage account shows its delivery. */
const VEST_DELIVERY_DAYS = 10;
/** Days between the two accounts' records of one journal. */
const JOURNAL_DAYS = 3;
/** How far one vest's tax rate may sit from the median before its value is doubted. */
const LAPSE_RATE_TOLERANCE = new Decimal("0.01");

function isoDate(text: string, what: string): string {
  const match = /^(\d{2})\/(\d{2})\/(\d{4})$/.exec(text.trim());
  if (!match) throw new Error(`${what}: "${text}" is not a MM/DD/YYYY date`);
  return `${match[3]}-${match[1]}-${match[2]}`;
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

/** Cash moves in whole cents. */
function money(value: Decimal): Decimal {
  return value.toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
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

  function emitter(file: SchwabFile, hour: string) {
    const transactions: CanonicalTransaction[] = [];
    const heldOut: SchwabHeldOut[] = [];
    const emittedOnDate = new Map<string, number>();
    const occurrences = new Map<string, number>();

    /**
     * One second per ledger row keeps the file's order within a day. The award export's rows
     * come an hour before the brokerage export's, so shares exist before they are sold.
     */
    function nextTime(date: string): Date {
      const index = emittedOnDate.get(date) ?? 0;
      emittedOnDate.set(date, index + 1);
      if (index >= 3600) throw new Error(`${file}: too many rows on ${date}`);
      return new Date(Date.parse(`${date}T${hour}:00:00Z`) + index * 1000);
    }

    /** Stable across re-exports: the row's own facts, plus a counter for identical rows. */
    function rowId(facts: Array<string | null | undefined>): string {
      const key = facts.map((fact) => fact ?? "").join(":");
      const occurrence = (occurrences.get(key) ?? 0) + 1;
      occurrences.set(key, occurrence);
      return `schwab:${accountKey}:${file}:${key}:${occurrence}`;
    }

    function emit(
      source: { line: number; record: Record<string, unknown> },
      externalId: string,
      date: string,
      fields: Pick<CanonicalTransaction, "type" | "amount" | "description"> &
        Partial<Pick<CanonicalTransaction, "quantity" | "price" | "fees" | "taxes" | "instrument">>,
      rule: string,
      evidence: Record<string, unknown> = {}
    ) {
      transactions.push({
        source: TransactionSource.CSV,
        account,
        tradeDate: nextTime(date),
        currency,
        fees: "0",
        taxes: "0",
        externalId,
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
      id: string,
      date: string,
      symbol: string,
      quantity: Decimal,
      price: Decimal,
      what: string,
      priceRule: string,
      tax?: { line: number; amount: Decimal; record: Record<string, unknown> }
    ) {
      const instrument = instrumentFor(symbol, `${file} line ${source.line}`);
      const value = money(quantity.mul(price));
      if (tax) {
        emit(
          source,
          `${id}:deposit`,
          date,
          {
            type: TransactionType.DEPOSIT,
            amount: value.minus(tax.amount).toFixed(),
            description: `${what}: value of ${quantity.toFixed()} ${symbol} at ${price.toFixed()} (${value.toFixed(2)}) less ${tax.amount.toFixed(2)} tax taken on the vest`
          },
          `Shares arrived with no cash paid: deposit of their value after the tax Schwab took on the vest (line ${tax.line}), then the purchase at the whole value. ` +
            `Cash is short by the tax until the shares are sold. ${priceRule}`,
          { vestValue: value.toFixed(2), vestTax: { line: tax.line, amount: tax.amount.toFixed(2), row: tax.record } }
        );
      } else {
        emit(
          source,
          `${id}:deposit`,
          date,
          { type: TransactionType.DEPOSIT, amount: value.toFixed(), description: `${what}: value of ${quantity.toFixed()} ${symbol} at ${price.toFixed()}` },
          `Shares arrived with no cash paid: deposit of their value, then the purchase. ${priceRule}`
        );
      }
      emit(
        source,
        `${id}:buy`,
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

  // ---- Fair market values per vest date: the award export's, then the profile's. ----
  const fairMarketValues = new Map<string, { value: Decimal; source: "awards" | "profile" }>();
  for (const event of awardEvents ?? []) {
    if (event.action !== "Deposit") continue;
    for (const lot of event.lots) {
      if (!lot.VestDate || !lot.VestFairMarketValue) continue;
      const what = `award line ${event.line}`;
      const date = isoDate(lot.VestDate, what);
      const value = number(lot.VestFairMarketValue, what) as Decimal;
      const known = fairMarketValues.get(date);
      if (known && !known.value.eq(value)) problems.push(`${what}: vest date ${date} has two fair market values (${known.value.toFixed()}, ${value.toFixed()})`);
      fairMarketValues.set(date, { value, source: "awards" });
    }
  }
  for (const [date, text] of Object.entries(options.vestFairMarketValues ?? {})) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new Error(`vestFairMarketValues: "${date}" is not a YYYY-MM-DD date`);
    const value = number(text, `vestFairMarketValues ${date}`);
    if (!value || !value.gt(0)) throw new Error(`vestFairMarketValues ${date}: needs a positive value`);
    const known = fairMarketValues.get(date);
    if (known && !known.value.eq(value)) {
      problems.push(`vestFairMarketValues ${date}: the profile says ${value.toFixed()}, the award export ${known.value.toFixed()}`);
    } else if (!known) {
      fairMarketValues.set(date, { value, source: "profile" });
    }
  }
  const vestDates = [...fairMarketValues.keys()].sort();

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
      if (!lot.VestDate) continue;
      const key = lotKey(lot.GrantId, isoDate(lot.VestDate, what));
      lots.set(key, (lots.get(key) ?? ZERO).minus(number(lot.Shares, what) ?? ZERO));
    }
  }

  for (const event of awardEvents ?? []) {
    const what = `award line ${event.line}`;
    const source = { line: event.line, record: event.lots.length ? { ...event.record, lots: event.lots } : event.record };
    switch (event.action) {
      case "Deposit": {
        const lot = event.lots[0];
        if (event.lots.length !== 1 || !lot.VestDate || !lot.VestFairMarketValue || !event.quantity?.gt(0)) {
          problems.push(`${what}: a deposit needs a quantity and one detail line with its vest date and fair market value`);
          break;
        }
        const vestDate = isoDate(lot.VestDate, what);
        const value = number(lot.VestFairMarketValue, what) as Decimal;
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
        if (!event.quantity?.gt(0) || !event.lots.length) {
          problems.push(`${what}: a sale needs a quantity and its lots`);
          break;
        }
        takeLots(event, what);
        const gross = event.lots.reduce((sum, lot) => sum.plus((number(lot.Shares, what) ?? ZERO).mul(number(lot.SalePrice, what) ?? ZERO)), ZERO);
        const expected = gross.minus(event.fee);
        if (expected.minus(event.amount).abs().gt(new Decimal("0.01").plus(event.quantity.mul("0.00005")))) {
          problems.push(`${what}: ${event.quantity.toFixed()} shares at the lots' prices less fees is ${expected.toFixed(2)}, not ${event.amount.toFixed()}`);
        }
        awards.emit(
          source,
          awards.rowId([event.date, "Sale", event.symbol, event.quantity.toFixed(), event.amount.toFixed()]),
          event.date,
          {
            type: TransactionType.SELL,
            amount: event.amount.toFixed(),
            quantity: event.quantity.toFixed(),
            price: gross.div(event.quantity).toDecimalPlaces(6).toFixed(),
            fees: event.fee.toFixed(),
            description: `Sell ${event.quantity.toFixed()} ${event.symbol}`,
            instrument: instrumentFor(event.symbol, what)
          },
          "Sale at the price Schwab states; the proceeds stay in the account"
        );
        break;
      }
      case "Dividend":
      case "Tax Withholding": {
        const dividend = event.action === "Dividend";
        awards.emit(
          source,
          awards.rowId([event.date, event.action, event.symbol, event.amount.toFixed()]),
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
        if (event.description === "Share Transfer" && event.quantity?.gt(0)) {
          takeLots(event, what);
          awardShareJournals.push(event);
          awards.holdOut(event.line, event.date, event.action, "INTERNAL_SHARES", event.quantity);
        } else if (options.brokerageRef && event.description === `Journal To Account ${options.brokerageRef}` && !event.amount.isZero()) {
          awardCashJournals.push(event);
          awards.holdOut(event.line, event.date, event.action, "INTERNAL_CASH", null, event.amount);
        } else {
          problems.push(`${what}: journal "${event.description}" is not a movement to the brokerage account`);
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

  // A fee and the entry that waives it the same day cancel; neither is a ledger row.
  const waived = new Set<BrokerageRow>();
  for (const fee of rows.filter((row) => row.action === "Service Fee")) {
    const waiver = rows.find(
      (row) => row.action === "Misc Cash Entry" && !waived.has(row) && row.posted === fee.posted && row.amount.eq(fee.amount.negated())
    );
    if (waiver) {
      waived.add(fee);
      waived.add(waiver);
    }
  }

  const unmatchedShareJournals = new Set(awardShareJournals);
  const unmatchedCashJournals = new Set(awardCashJournals);

  // Schwab takes the tax on each delivered vest as its own journal on the day it posts the
  // delivery. The tax is a fixed share of the vest's value, so on a day with several of
  // each, the smallest journal belongs to the smallest delivery, and so on up.
  const taxOf = new Map<BrokerageRow, BrokerageRow>();
  const nettedTax = new Set<BrokerageRow>();
  const isLapseTax = (row: BrokerageRow) => row.action === "Journal" && LAPSE_TAX.test(row.description) && !waived.has(row);
  for (const posted of new Set(rows.filter(isLapseTax).map((row) => row.posted))) {
    const journals = rows.filter((row) => isLapseTax(row) && row.posted === posted).sort((a, b) => b.amount.cmp(a.amount));
    const deliveries = rows
      .filter((row) => row.action === "Stock Plan Activity" && row.posted === posted && row.quantity?.gt(0))
      .sort((a, b) => (a.quantity as Decimal).cmp(b.quantity as Decimal));
    if (journals.some((row) => !row.amount.isNegative())) {
      problems.push(`brokerage: a tax journal on ${posted} does not take cash out of the account`);
    } else if (!deliveries.length) {
      problems.push(`brokerage: tax on a vest was taken on ${posted} but no stock plan delivery was posted that day`);
    } else if (journals.length !== deliveries.length) {
      problems.push(`brokerage: ${journals.length} tax journal(s) for ${deliveries.length} stock plan deliveries on ${posted}; cannot tell which vest each is for`);
    } else {
      deliveries.forEach((delivery, index) => {
        taxOf.set(delivery, journals[index]);
        nettedTax.add(journals[index]);
      });
    }
  }
  const lapseTaxRates: SchwabParseResult["lapseTaxRates"] = [];
  /** Tax owed on a vest from its vest date until Schwab takes it: [from, until, amount]. */
  const taxOwed: Array<{ from: string; until: string; amount: Decimal }> = [];

  function trade(row: BrokerageRow, what: string, check: boolean) {
    const buy = row.action !== "Sell";
    const date = row.asOf ?? row.posted;
    if (!row.quantity?.gt(0) || !row.price?.gt(0) || row.amount.isZero() || row.amount.isNegative() !== buy) {
      problems.push(`${what}: ${row.action} needs a positive quantity and price and ${buy ? "a negative" : "a positive"} amount`);
      return;
    }
    const expected = buy ? row.quantity.mul(row.price).plus(row.fee).negated() : row.quantity.mul(row.price).minus(row.fee);
    if (check && expected.minus(row.amount).abs().gt(new Decimal("0.01").plus(row.quantity.mul("0.00005")))) {
      problems.push(`${what}: quantity times price ${buy ? "plus" : "less"} fees is ${expected.toFixed(2)}, not ${row.amount.toFixed()}`);
    }
    brokerage.emit(
      row,
      brokerage.rowId([row.posted, row.asOf, row.action, row.symbol, row.quantity.toFixed(), row.price.toFixed(), row.amount.toFixed()]),
      date,
      {
        type: buy ? TransactionType.BUY : TransactionType.SELL,
        amount: row.amount.toFixed(),
        quantity: row.quantity.toFixed(),
        price: row.price.toFixed(),
        fees: row.fee.toFixed(),
        description: row.action === "Reinvest Shares" ? `Dividend reinvested in ${row.quantity.toFixed()} ${row.symbol}` : `${row.action} ${row.quantity.toFixed()} ${row.symbol}`,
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
      cashRow(row, TransactionType.DIVIDEND, `${row.symbol} dividend`, "Dividend before tax", row.symbol);
    } else if (DIVIDEND_TAX_ACTIONS.has(row.action)) {
      cashRow(row, TransactionType.TAX, `Tax withheld on the ${row.symbol} dividend (${row.action})`, "Tax withheld on a dividend", row.symbol);
    } else if (row.action === "Credit Interest") {
      cashRow(row, TransactionType.INTEREST, "Interest on cash", "Interest as Schwab states it");
    } else if (EXTERNAL_TRANSFER_ACTIONS.has(row.action)) {
      if (row.amount.isZero()) problems.push(`${what}: ${row.action} moves no cash`);
      else cashRow(row, row.amount.isNegative() ? TransactionType.WITHDRAWAL : TransactionType.DEPOSIT, `${row.action}: ${row.description}`, "Cash moved to or from a bank");
    } else if (row.action === "Service Fee") {
      cashRow(row, TransactionType.FEE, row.description, "Fee as Schwab states it");
    } else if (row.action === "Buy" || row.action === "Sell") {
      trade(row, what, true);
    } else if (row.action === "Reinvest Shares") {
      // Schwab rounds the reinvested quantity to four places, so price times quantity is not the cash.
      trade(row, what, false);
    } else if (row.action === "Stock Plan Activity") {
      if (!row.quantity?.gt(0)) {
        problems.push(`${what}: a stock plan delivery needs a positive quantity`);
        continue;
      }
      const vestDate = vestDates.filter((date) => date <= row.posted && daysBetween(date, row.posted) <= VEST_DELIVERY_DAYS).pop();
      const known = vestDate ? fairMarketValues.get(vestDate) : undefined;
      if (!vestDate || !known) {
        problems.push(`${what}: no fair market value for the vest delivered on ${row.posted}; add its vest date to vestFairMarketValues in the profile`);
        continue;
      }
      vests.push({ vestDate, shares: row.quantity, fairMarketValue: known.value, file: "brokerage", valueSource: known.source });
      const journal = taxOf.get(row);
      const tax = journal ? { line: journal.line, amount: journal.amount.negated(), record: journal.record } : undefined;
      if (tax) {
        lapseTaxRates.push({ vestDate, rate: tax.amount.div(row.quantity.mul(known.value)) });
        taxOwed.push({ from: vestDate, until: row.posted, amount: tax.amount });
      }
      brokerage.arrive(
        row,
        brokerage.rowId([row.posted, row.action, row.symbol, row.quantity.toFixed()]),
        vestDate,
        row.symbol,
        row.quantity,
        known.value,
        "Vest delivered to the brokerage account",
        known.source === "awards"
          ? `Dated the vest date ${vestDate} at the fair market value the award export states for it; Schwab posted the delivery on ${row.posted}`
          : `Dated the vest date ${vestDate} at the fair market value the profile gives for it; Schwab posted the delivery on ${row.posted}`,
        tax
      );
    } else if (row.action === "Journaled Shares") {
      if (!row.quantity?.gt(0)) {
        problems.push(`${what}: shares journaled out of the account are not supported`);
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
      if (row.amount.isZero()) {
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
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !value || value.isZero()) throw new Error("openingCash needs a YYYY-MM-DD date and a non-zero amount");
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

// ---- The profile: what the exports lack, written once per account by its owner ----

const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, { error: "needs a YYYY-MM-DD date" });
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
    vestFairMarketValues: z.record(day, amount).optional(),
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

export type SchwabCheck = {
  parsed: SchwabParseResult;
  /** The parser's problems, cash that goes missing, and every difference from `expected`. */
  problems: string[];
};

/**
 * The offline check: both exports against each other, against themselves, and against the
 * profile's opening and expected closing state. No database. An import goes no further while
 * `problems` is not empty.
 */
export function checkSchwabExports(files: { brokerage?: string; awards?: string }, profile: SchwabProfile): SchwabCheck {
  const parsed = parseSchwabExports(files, schwabParseOptions(profile));
  const problems = [...parsed.problems];
  if (parsed.lowestCash?.balance.lt("-0.005")) {
    problems.push(`cash falls to ${parsed.lowestCash.balance.toFixed(2)} on ${parsed.lowestCash.date}; a deposit, sale, or the opening cash is missing`);
  }
  if (profile.expected) {
    for (const difference of differencesFromExpected(profile.expected, parsed.cash, parsed.positions)) {
      problems.push(`after the last row ${difference} (${profile.expected.source})`);
    }
  }
  return { parsed, problems };
}
