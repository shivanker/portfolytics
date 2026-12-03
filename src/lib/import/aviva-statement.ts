import { AccountType, TransactionSource, TransactionType } from "@prisma/client";
import { z } from "zod";
import { Decimal } from "@/lib/decimal";
import { STORED_DECIMAL_PLACES } from "@/lib/import/formats/values";
import { MAX_FILE_LINES, MAX_INFLATED_BYTES } from "@/lib/import/limits";
import { isInstrumentName, isIsin, isValidFigi, MAX_INSTRUMENT_NAME_LENGTH } from "@/lib/ledger/identifiers";
import type { CanonicalAccount, CanonicalTransaction, InstrumentIdentity } from "@/lib/ledger/types";

/**
 * Aviva workplace pension yearly statements ("Here's your pension update"), read from the
 * text `pdftotext -layout` makes of the PDF. A statement covers 1 February to 31 January and
 * is the complete record of the plan for that year: unlike a portfolio tracker's export it
 * has the contributions, the cash account, the charges, and every fund switch.
 *
 * Two tables supply the ledger rows:
 *
 *   contribution history ("Detailed transactions" in the older layout)
 *     Employer Regular contribution   -> DEPOSIT (salary sacrifice shows as the employer's)
 *     Transfer In                     -> DEPOSIT (money arriving from another pension)
 *     Aviva annual management charge  -> FEE
 *     Interest                        -> INTEREST
 *     Buy, Buying GBP, Sell           -> not loaded; they are the cash side of the trades
 *                                        below and are used to check them
 *   investment transaction history
 *     BUY / SELL                      -> BUY / SELL on the trade date, at the unit price
 *
 * The plan has a real cash record, so the rule for acquisitions without one (AGENTS.md) does
 * not apply: every contribution is a deposit and every trade is paid from the plan's cash.
 * Trades carry the day they were priced; their cash is posted up to three days later, so the
 * ledger's cash can differ from Aviva's by an unsettled trade for a day or two.
 *
 * The statement then checks itself: the rows as they will be written must add up to its
 * summary (payments in, charges, interest); each trade must have its own cash row of the same
 * side and amount (and units and fund, where the row's description tells them) posted within
 * days of the day it was priced, trades and cash rows paired one to one; the older layout's
 * running balance must follow from each row; units times price must give the value within what
 * the printed precision allows; and the holdings table, with its cash line, must add up to the
 * closing value (the newer layout prints no cash line when the plan holds no cash; two cash lines
 * that disagree are refused). A statement lists no opening holdings, so units and cash are checked
 * across statements by `checkAvivaStatementChain`. Anything this reader does not recognise (a
 * line with figures inside a transaction table included), and any identifier or figure the
 * ledger's boundary rules would not accept (an ISIN whose check digit disagrees, a name that is
 * not a security name, more than twelve decimal places, a trade value in fractions of a penny,
 * a figure whose thousands are not grouped in threes, a date that is not a calendar date), is
 * reported as a problem, never skipped or repaired silently.
 *
 * A row's identity is the plan number (without the older layout's suffix, which the newer one
 * does not print), the row's date, kind, fund, units, and value, and its place among identical
 * rows; its time is noon on its date plus its kind's block of minutes plus that same place.
 * Neither depends on the statement's other rows.
 *
 * Pure: no database, network, or logging. `src/lib/import/pdf-text.ts` makes the text, and
 * `src/lib/import/aviva-statement-load.ts` writes the rows through the vault.
 */
export const AVIVA_STATEMENT_PROVIDER = "aviva-statement";

/** The catalogue institution an Aviva workplace pension belongs to (src/lib/ledger/institutions.ts). */
export const AVIVA_INSTITUTION_SLUG = "aviva_mymoney";

export type AvivaFundHint = {
  /** The fund's full name; the statement abbreviates and wraps it. */
  name?: string;
  figi?: string;
  /**
   * How the statement's holdings table starts the fund's name, for a fund held through a
   * year without a trade (the holdings table has no ISIN; the trade table does).
   */
  statementNames?: string[];
};

export type AvivaStatementOptions = {
  account: CanonicalAccount;
  /** Fund details keyed by ISIN. */
  funds?: Record<string, AvivaFundHint>;
};

export type AvivaStatementResult = {
  /**
   * The plan number without its suffix, and the suffix where the statement prints one (the
   * older layout's "AB1234567-001"; the newer layout prints none).
   */
  statement: { planNumber: string; planSuffix: string | null; from: string; to: string };
  opening: Decimal;
  closing: Decimal;
  transactions: CanonicalTransaction[];
  /** Units bought less units sold in the period, per fund. */
  unitMovements: Array<{ isin: string; name: string; units: Decimal }>;
  /** The holdings table at the end of the period. */
  holdings: Array<{ isin: string; name: string; units: Decimal; price: Decimal; value: Decimal }>;
  /**
   * Cash in less cash out over the period's rows, and the closing cash. `stated` says whether the
   * holdings table prints a cash line; the newer layout prints none when the plan holds no cash,
   * and then `reported` is zero, which the holdings adding up to the closing value confirms (a
   * figure taken from the statement's totals, not a printed one).
   */
  cash: { movement: Decimal; reported: Decimal; stated: boolean };
  /** Rows read but not turned into ledger rows, by reason. */
  ignored: Record<string, number>;
  /** Anything that stops the statement from being trusted as a complete record. */
  problems: string[];
};

const ZERO = new Decimal(0);
const PENNY = new Decimal("0.01");
/** Each kind of row has its block of minutes after noon; a block holds this many identical rows. */
const SLOT_MINUTES = 5;
const SLOT_SECONDS = SLOT_MINUTES * 60;
const MONTHS = ["january", "february", "march", "april", "may", "june", "july", "august", "september", "october", "november", "december"];

/**
 * Figures as the statement prints them. Thousands are grouped by commas in threes or not at
 * all, and a figure ends where its digits end: "1,2.00" and the first digits of "£12.349" are
 * not figures.
 */
const GROUPED = String.raw`(?:\d{1,3}(?:,\d{3})+|\d+)`;
const END = String.raw`(?![\d.,])`;
/** Money to the penny without a pound sign: "1,234.56", "-0.50". */
const PENCE = String.raw`-?${GROUPED}\.\d\d${END}`;
/** Money with its pound sign: "£1,234.56", "-£0.50". */
const POUNDS = String.raw`-?£${GROUPED}\.\d\d${END}`;
/** A quantity or a price, to any number of places: "100", "0.5", "1,000.0000". */
const QUANTITY = String.raw`-?${GROUPED}(?:\.\d+)?${END}`;

const BALANCE_LINE = new RegExp(String.raw`(?:Total amount of money in your pension plan on|Value of your account at)\s+(\d{1,2} [A-Za-z]+ \d{4})\s+£(${PENCE})`);
/** The plan number and, in the older layout, its suffix ("AB1234567-001"). */
const PLAN_NUMBER = /(?:Account number|plan number is)\W+([A-Z]{2}\d{6,})(?:-(\d{1,4}))?(?![\w-])/;
const TRADE_LINE = new RegExp(
  String.raw`\b(buy|sell)\s+Best\s+(\d\d\/\d\d\/\d{4})\s+(.*?)\s*\b([A-Z]{2}[0-9A-Z]{9}\d)\s+(${QUANTITY})\s+(${QUANTITY})\s+(${QUANTITY})\s+(${QUANTITY})\s*$`,
  "i"
);
const CASH_LINE = new RegExp(String.raw`^\s*(\d\d\/\d\d\/\d{4})\s+(.+?)\s+(${POUNDS})\s*$`);
/** The older layout: paid in or out, then the running balance, without pound signs. */
const CASH_LINE_WITH_BALANCE = new RegExp(String.raw`^\s*(\d\d\/\d\d\/\d{4})\s+(.+?)\s+(${PENCE})\s+(${PENCE})\s*$`);
const BALANCE_FORWARD = new RegExp(String.raw`^\s*(\d\d\/\d\d\/\d{4})\s+Balance (brought|carried) forward\s+(${PENCE})\s*$`);
const HOLDING_LINE = new RegExp(String.raw`^\s*(\S.*?)\s+(${QUANTITY})\s+(${QUANTITY})p\s+(${POUNDS})\s*$`);
const CASH_HOLDING_WITHOUT_UNITS = new RegExp(String.raw`^\s*Cash\s+(${POUNDS})\s*$`);
const STARTS_WITH_DATE = /^\s*\d\d\/\d\d\/\d{4}\s/;
/** The headings of the two transaction tables, in either layout. */
const CASH_HEADING = /^\s*(?:Date of\s+Description\s+Paid In|Date\s+Type of contribution\s+Amount\s*$)/;
const TRADE_HEADING = /^\s*Buy\s*\/\s*Sell\s+Order\b/i;
const PAGE_FOOTER = /\bPage \d+ of \d+\s*$/;
/**
 * Something that could be part of a row: a date, a decimal figure, a sum in pounds, or a
 * number with a thousands comma. Inside a transaction table, a line with one of these that is
 * not a row the reader knows stops the read; a line without (a wrapped fund name, a heading's
 * second line, a time) carries nothing the ledger could miss.
 */
const LOOKS_LIKE_DATA = /\d\d\/\d\d\/\d{4}|\d\.\d|£\s*-?\d|\d,\d{3}/;
/** Days a trade's cash row may be posted after (or before) the day the trade was priced. */
const SETTLEMENT_DAYS_AFTER = 7;
const SETTLEMENT_DAYS_BEFORE = 3;

type CashKind = "CONTRIBUTION" | "TRANSFER_IN" | "CHARGE" | "INTEREST" | "BUY_CASH" | "SELL_CASH";

function cashKind(description: string): CashKind | null {
  if (/^Employer Regular contribution\b/.test(description)) return "CONTRIBUTION";
  if (/^Transfer In\b/.test(description)) return "TRANSFER_IN";
  if (/^Aviva annual management charge\b/.test(description)) return "CHARGE";
  if (/^Interest$/.test(description)) return "INTEREST";
  if (/^(Buying GBP|Buy) /.test(description)) return "BUY_CASH";
  if (/^Sell /.test(description)) return "SELL_CASH";
  return null;
}

/** The units a trade's cash row states ("Sell 0.5000 @ GBP2.00 ..."), when it states them. */
function statedUnits(description: string): Decimal | null {
  const match = new RegExp(String.raw`^(?:Buy|Sell) (${QUANTITY}) @ GBP`).exec(description);
  return match ? decimal(match[1]) : null;
}

/** The decimal places a figure is printed with ("400.0000" has four). */
function printedPlaces(text: string): number {
  return text.split(".")[1]?.length ?? 0;
}

/**
 * Units times price against the stated value. Aviva prints units and the price in pence to
 * a few places and the value to the penny, so units times price can miss the value by at most
 * one unit of the units' last printed place at that price, one unit of the price's last place
 * on those units, and a penny. Anything further is a misread column or a wrong figure.
 */
function priceGivesValue(units: { value: Decimal; text: string }, pence: { value: Decimal; text: string }, value: Decimal): boolean {
  const price = pence.value.div(100);
  const slack = new Decimal(10)
    .pow(-printedPlaces(units.text))
    .mul(price)
    .plus(new Decimal(10).pow(-printedPlaces(pence.text)).div(100).mul(units.value))
    .plus(PENNY);
  return units.value.mul(price).minus(value).abs().lte(slack);
}

/** A figure the statement prints, exactly; anything that is not one (a misgrouped "1,2.00") is refused. */
function decimal(text: string): Decimal {
  const match = /^(-?)£?(-?)((?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?)$/.exec(text.trim());
  if (!match || (match[1] && match[2])) throw new Error(`"${text.slice(0, 40)}" is not a figure`);
  return new Decimal(`${match[1] || match[2]}${match[3].replace(/,/g, "")}`);
}

/** A dd/mm/yyyy date as ISO, or null when it is not a calendar date. */
function slashDate(text: string): string | null {
  const [day, month, year] = text.split("/");
  const iso = `${year}-${month}-${day}`;
  const parsed = new Date(`${iso}T00:00:00Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === iso ? iso : null;
}

function longDate(text: string): string {
  const match = /^(\d{1,2}) ([A-Za-z]+) (\d{4})$/.exec(text.trim());
  const month = match ? MONTHS.indexOf(match[2].toLowerCase()) : -1;
  if (!match || month < 0) throw new Error(`"${text}" is not a date`);
  const iso = `${match[3]}-${String(month + 1).padStart(2, "0")}-${match[1].padStart(2, "0")}`;
  const parsed = new Date(`${iso}T00:00:00Z`);
  if (Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== iso) throw new Error(`"${text}" is not a date`);
  return iso;
}

function nextDay(date: string): string {
  return new Date(Date.parse(`${date}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10);
}

function daysBetween(from: string, to: string): number {
  return Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000);
}

/** Letters and digits only, so a name compares the same however the PDF spaced or hyphenated it. */
function squash(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]/g, "");
}

/** The figure after a label, e.g. "Charges this year  £12.34", to the penny and no further. */
function summaryFigure(lines: string[], label: string, flags = ""): Decimal | null {
  const pattern = new RegExp(String.raw`^\s*${label}(?: this year)?\s+£(${PENCE})`, flags);
  for (const line of lines) {
    const match = pattern.exec(line);
    if (match) return decimal(match[1]);
  }
  return null;
}

/** One statement line with its spacing collapsed, as problems and evidence quote it. */
function compact(line: string): string {
  return line.trim().replace(/\s+/g, " ");
}

/** The prefix of every external id this reader writes for a plan (its number without a suffix). */
export function avivaIdPrefix(planNumber: string): string {
  return `aviva:${planNumber}:`;
}

/** The fund name a trade's cash row prints after its amount ("Buying GBP 200.00 Av MyM Fund One"), squashed; "" when it prints none. */
function cashFund(description: string): string {
  const match = new RegExp(String.raw`^(?:Buying GBP ${QUANTITY}|(?:Buy|Sell) ${QUANTITY} @ GBP${QUANTITY})\s*(.*)$`).exec(description);
  return squash(match?.[1] ?? "");
}

/**
 * The funds a cash row's printed name can be, by ISIN: those with a name (as the trade table
 * prints it, as the profile gives it, or a statement name from the profile) that the row's name
 * starts with or that starts with the row's name, since either can be cut short where the PDF
 * wraps it. Null, which rules no fund out, when the row prints no name. A printed name that is
 * none of these gives an empty set: the caller reports it, since the profile lacks that name.
 */
function fundNamer(trades: Array<{ isin: string; name: string }>, funds: AvivaStatementOptions["funds"]): (name: string) => Set<string> | null {
  const names: Array<{ name: string; isin: string }> = [];
  for (const trade of trades) names.push({ name: squash(trade.name), isin: trade.isin });
  for (const [isin, hint] of Object.entries(funds ?? {})) {
    for (const name of [hint.name ?? "", ...(hint.statementNames ?? [])]) names.push({ name: squash(name), isin });
  }
  return (name) => {
    if (!name) return null;
    return new Set(names.filter((entry) => entry.name && (name.startsWith(entry.name) || entry.name.startsWith(name))).map((entry) => entry.isin));
  };
}

/**
 * A one-to-one pairing of trades with cash rows in which each pair `fits`, pairing as many trades
 * as any pairing can (augmenting paths). Each trade tries its rows nearest in date first, so the
 * pairing is the nearest one wherever there is a choice. Which row answers for which trade does
 * not reach the ledger (cash rows of trades write no rows); it only decides what is unmatched.
 */
function pairTradesWithCash<T extends { date: string }, R extends { date: string }>(trades: T[], rows: R[], fits: (trade: T, row: R) => boolean): Map<T, R> {
  const options = trades.map((trade) =>
    rows
      .filter((row) => fits(trade, row))
      .sort((a, b) => Math.abs(daysBetween(trade.date, a.date)) - Math.abs(daysBetween(trade.date, b.date)) || a.date.localeCompare(b.date))
  );
  const owner = new Map<R, number>();
  const assign = (index: number, seen: Set<R>): boolean => {
    for (const row of options[index]) {
      if (seen.has(row)) continue;
      seen.add(row);
      const other = owner.get(row);
      if (other === undefined || assign(other, seen)) {
        owner.set(row, index);
        return true;
      }
    }
    return false;
  };
  trades.forEach((_, index) => assign(index, new Set()));
  return new Map([...owner.entries()].map(([row, index]) => [trades[index], row]));
}

/**
 * Whether a stored row (by external id and UTC day) is one these statements account for
 * completely: a row of the plan dated within a statement's period. A statement is the whole
 * record of its year, so such a row the statements no longer write was written from a statement
 * read differently or since corrected.
 */
export function avivaStatementsCover(planNumber: string, periods: Array<{ from: string; to: string }>): (externalId: string, day: string) => boolean {
  const own = avivaIdPrefix(planNumber);
  return (externalId, day) => externalId.startsWith(own) && periods.some((period) => day >= period.from && day <= period.to);
}

export function parseAvivaStatement(text: string, options: AvivaStatementOptions): AvivaStatementResult {
  const { account } = options;
  const lines = text.split(/\r?\n/);
  const problems: string[] = [];
  const ignored: Record<string, number> = {};
  const ignore = (reason: string) => {
    ignored[reason] = (ignored[reason] ?? 0) + 1;
  };

  const plan = PLAN_NUMBER.exec(text);
  if (!plan) throw new Error("No plan number found: this is not an Aviva pension statement");
  const planNumber = plan[1];
  const planSuffix = plan[2] ?? null;
  if (account.currency && account.currency !== "GBP") problems.push(`the account is in ${account.currency}; the statement is in GBP`);

  const balances = lines.flatMap((line) => {
    const match = BALANCE_LINE.exec(line);
    return match ? [{ date: longDate(match[1]), amount: decimal(match[2]) }] : [];
  });
  if (balances.length !== 2) {
    throw new Error(`Expected the plan's opening and closing value, found ${balances.length} such lines`);
  }
  const [{ date: from, amount: opening }, { date: to, amount: closing }] = balances;
  if (from >= to) throw new Error(`The statement runs from ${from} to ${to}`);

  const paidIn = summaryFigure(lines, "Payments in", "i");
  const paidOut = summaryFigure(lines, "Payments out", "i");
  const charges = summaryFigure(lines, "Charges");
  const interest = summaryFigure(lines, "Interest");
  const adjustments = summaryFigure(lines, "Adjustments");
  for (const [label, figure] of [["Payments in", paidIn], ["Payments out", paidOut], ["Charges", charges], ["Interest", interest], ["Adjustments", adjustments]] as const) {
    if (!figure) problems.push(`the summary has no "${label}" figure`);
  }
  if (paidOut && !paidOut.isZero()) problems.push(`payments out of ${paidOut.toFixed(2)} are not handled`);
  if (adjustments && !adjustments.isZero()) problems.push(`adjustments of ${adjustments.toFixed(2)} are not handled`);

  type Trade = { side: "BUY" | "SELL"; date: string; name: string; isin: string; units: Decimal; price: Decimal; value: Decimal; line: string };
  type CashRow = { kind: CashKind; date: string; amount: Decimal; description: string; line: string; units: Decimal | null };
  const trades: Trade[] = [];
  const cashRows: CashRow[] = [];
  const holdingRows: Array<{ name: string; units: Decimal; price: Decimal; value: Decimal }> = [];
  /** Every cash line of the holdings table; copies must agree. */
  const cashLines: Array<{ amount: Decimal; line: string }> = [];
  /** The older layout's running balance, in table order: brought forward, each row, carried forward. */
  const running: Array<{ kind: "brought" | "row" | "carried"; amount: Decimal; balance: Decimal; line: string }> = [];
  /** What each line was read as, to find lines inside a transaction table that were not. */
  const readAs: Array<"cash" | "trade" | "cash heading" | "trade heading" | "problem" | null> = lines.map(() => null);

  lines.forEach((raw, index) => {
    const line = raw.trimEnd();
    if (CASH_HEADING.test(line)) {
      readAs[index] = "cash heading";
      return;
    }
    if (TRADE_HEADING.test(line)) {
      readAs[index] = "trade heading";
      return;
    }
    const trade = TRADE_LINE.exec(line);
    if (trade) {
      readAs[index] = "trade";
      const [, side, dateText, name, isin, units, pence, charge, value] = trade;
      const date = slashDate(dateText);
      if (!date) {
        problems.push(`a trade's date "${dateText}" is not a calendar date: ${compact(line)}`);
        return;
      }
      const row: Trade = {
        side: side.toUpperCase() as "BUY" | "SELL",
        date,
        name: name.trim(),
        isin,
        units: decimal(units),
        price: decimal(pence).div(100),
        value: decimal(value),
        line: compact(line)
      };
      if (!isIsin(isin)) problems.push(`${row.date} ${row.side} ${isin}: not a valid ISIN (its check digit does not agree)`);
      for (const [what, figure] of [["units", row.units], ["price", row.price], ["value", row.value]] as const) {
        if (figure.decimalPlaces() > STORED_DECIMAL_PLACES) {
          problems.push(`${row.date} ${row.side} ${isin}: the ${what} ${figure.toFixed()} has more than ${STORED_DECIMAL_PLACES} decimal places`);
        }
      }
      // The value is the cash the trade moved: whole pennies, as every cash row is.
      if (row.value.decimalPlaces() > 2) problems.push(`${row.date} ${row.side} ${isin}: the value ${value} is not a sum of pounds and pence`);
      if (!decimal(charge).isZero()) problems.push(`${row.date} ${row.side} ${isin}: a trade charge of ${charge} is not handled`);
      if (!row.units.gt(0) || !row.price.gt(0) || !row.value.gt(0)) problems.push(`${row.date} ${row.side} ${isin}: units, price, and value must be positive`);
      if (!priceGivesValue({ value: row.units, text: units }, { value: decimal(pence), text: pence }, row.value)) {
        problems.push(`${row.date} ${row.side} ${isin}: ${row.units.toFixed()} units at ${row.price.toFixed()} is not ${row.value.toFixed(2)}`);
      }
      trades.push(row);
      return;
    }
    if (/\bBest\b/.test(line) && /\b(buy|sell)\b/i.test(line)) {
      readAs[index] = "problem";
      problems.push(`unreadable trade row: ${compact(line)}`);
      return;
    }

    const forward = BALANCE_FORWARD.exec(line);
    if (forward) {
      readAs[index] = "cash";
      ignore("balance brought or carried forward");
      running.push({ kind: forward[2] === "brought" ? "brought" : "carried", amount: ZERO, balance: decimal(forward[3]), line: compact(line) });
      return;
    }
    const withBalance = CASH_LINE_WITH_BALANCE.exec(line);
    const cash = CASH_LINE.exec(line) ?? withBalance;
    if (cash) {
      readAs[index] = "cash";
      const [, dateText, description, amount] = cash;
      if (withBalance) running.push({ kind: "row", amount: decimal(amount), balance: decimal(withBalance[4]), line: compact(line) });
      const kind = cashKind(description.trim());
      if (!kind) {
        problems.push(`unknown kind of row: ${compact(line)}`);
        return;
      }
      const date = slashDate(dateText);
      if (!date) {
        problems.push(`a row's date "${dateText}" is not a calendar date: ${compact(line)}`);
        return;
      }
      cashRows.push({ kind, date, amount: decimal(amount), description: description.trim(), line: compact(line), units: statedUnits(description.trim()) });
      return;
    }
    if (STARTS_WITH_DATE.test(line)) {
      readAs[index] = "problem";
      problems.push(`unreadable dated row: ${compact(line)}`);
      return;
    }

    const holding = HOLDING_LINE.exec(line);
    if (holding) {
      const [, label, units, pence, value] = holding;
      // The older layout has a "fund range" column between the name and the units.
      const name = label.replace(/\s+(Select|Core) fund\b.*$/i, "").trim();
      if (/^cash$/i.test(name)) cashLines.push({ amount: decimal(value), line: compact(line) });
      else {
        const row = { name, units: decimal(units), price: decimal(pence).div(100), value: decimal(value) };
        if (!priceGivesValue({ value: row.units, text: units }, { value: decimal(pence), text: pence }, row.value)) {
          problems.push(`holding "${row.name}": ${row.units.toFixed()} units at ${row.price.toFixed()} is not ${row.value.toFixed(2)}`);
        }
        holdingRows.push(row);
      }
      return;
    }
    const cashHolding = CASH_HOLDING_WITHOUT_UNITS.exec(line);
    if (cashHolding) cashLines.push({ amount: decimal(cashHolding[1]), line: compact(line) });
  });

  // A transaction table runs from its first heading to its last row. Inside it, a line that is
  // not a row, a heading, a page footer, or text without figures could be a row misread, so it
  // stops the read rather than vanishing.
  for (const [table, row, heading] of [
    ["contribution history", "cash", "cash heading"],
    ["investment transaction history", "trade", "trade heading"]
  ] as const) {
    const start = readAs.indexOf(heading);
    const end = readAs.lastIndexOf(row);
    for (let index = start + 1; start !== -1 && index < end; index += 1) {
      const line = lines[index];
      if (readAs[index] !== null || !line.trim() || PAGE_FOOTER.test(line) || !LOOKS_LIKE_DATA.test(line)) continue;
      problems.push(`a line inside the ${table} is not one this reader knows: ${compact(line)}`);
    }
  }

  // The older layout's running balance must follow from each row.
  if (running.length) {
    let balance: Decimal | null = null;
    for (const entry of running) {
      if (entry.kind === "row" && balance !== null && !balance.plus(entry.amount).eq(entry.balance)) {
        problems.push(`the running balance ${entry.balance.toFixed(2)} does not follow from ${balance.toFixed(2)} and the row: ${entry.line}`);
      }
      if (entry.kind === "carried" && balance !== null && !balance.eq(entry.balance)) {
        problems.push(`the balance carried forward ${entry.balance.toFixed(2)} is not the last running balance ${balance.toFixed(2)}`);
      }
      balance = entry.balance;
    }
    if (running[0].kind !== "brought") problems.push("the running balance has no balance brought forward to start from");
  }

  // A statement repeats the last rows of the one before it; they belong to that one.
  const periodRows = cashRows.filter((row) => {
    if (row.date >= from) return true;
    ignore("rows of the previous statement");
    return false;
  });
  for (const row of [...periodRows, ...trades]) {
    if (row.date > to) problems.push(`a row dated ${row.date} is after the statement's end ${to}`);
  }
  for (const trade of trades) {
    if (trade.date < from) problems.push(`a trade dated ${trade.date} is before the statement's start ${from}`);
  }
  for (const row of periodRows) {
    const positive = row.kind === "CONTRIBUTION" || row.kind === "TRANSFER_IN" || row.kind === "INTEREST" || row.kind === "SELL_CASH";
    if (positive ? !row.amount.gt(0) : !row.amount.lt(0)) problems.push(`${row.date} ${row.description}: ${row.amount.toFixed(2)} has the wrong sign`);
  }

  // Each trade has its own cash row: the same side and amount, the same units where the row
  // states them, the same fund where the row's name tells funds apart, posted within days of the
  // day it was priced. Annual totals alone would let a trade move to another month while its cash
  // stayed put. Trades and cash rows are paired one to one (`pairTradesWithCash`), so a trade is
  // reported unmatched only when no pairing of all of them gives it a row.
  const cashSide = periodRows.filter((row) => row.kind === "BUY_CASH" || row.kind === "SELL_CASH");
  const fundsOfName = fundNamer(trades, options.funds);
  // A cash row that prints a fund name no source of names knows is reported on its own: it is
  // paired as though it printed none, so the one problem says what to add to the profile.
  for (const row of cashSide) {
    if (fundsOfName(cashFund(row.description))?.size === 0) {
      problems.push(
        `${row.date} ${row.description} ${row.amount.toFixed(2)}: the fund name it prints is not a name the trade table, the profile's fund names, or their statementNames give; ` +
          "add the name as the statement prints it to that fund's statementNames in the profile"
      );
    }
  }
  const orderedTrades = [...trades].sort((a, b) => a.date.localeCompare(b.date));
  const pairing = pairTradesWithCash(orderedTrades, cashSide, (trade, row) => {
    const days = daysBetween(trade.date, row.date);
    const named = fundsOfName(cashFund(row.description));
    return (
      row.kind === (trade.side === "BUY" ? "BUY_CASH" : "SELL_CASH") &&
      row.amount.abs().eq(trade.value) &&
      (row.units === null || row.units.eq(trade.units)) &&
      (named === null || named.size === 0 || named.has(trade.isin)) &&
      days <= SETTLEMENT_DAYS_AFTER &&
      days >= -SETTLEMENT_DAYS_BEFORE
    );
  });
  for (const trade of orderedTrades) {
    if (pairing.has(trade)) continue;
    problems.push(
      `${trade.date} ${trade.side} ${trade.isin} ${trade.value.toFixed(2)}: no cash row of that amount and fund within ${SETTLEMENT_DAYS_BEFORE} days before or ${SETTLEMENT_DAYS_AFTER} after`
    );
  }
  const paired = new Set(pairing.values());
  for (const row of cashSide) if (!paired.has(row)) problems.push(`${row.date} ${row.description} ${row.amount.toFixed(2)}: no trade of that amount within days of it`);

  // Holdings: the table names funds without an ISIN, so match each to a traded fund's name.
  const traded = new Map<string, string>();
  for (const trade of trades) traded.set(trade.isin, trade.name);
  const prefixes: Array<{ prefix: string; isin: string }> = [];
  for (const [isin, name] of traded) prefixes.push({ prefix: squash(name), isin });
  for (const [isin, hint] of Object.entries(options.funds ?? {})) {
    for (const name of hint.statementNames ?? []) prefixes.push({ prefix: squash(name), isin });
  }
  const holdings: AvivaStatementResult["holdings"] = [];
  for (const row of holdingRows) {
    const target = squash(row.name);
    const isins = [...new Set(prefixes.filter(({ prefix }) => prefix && target.startsWith(prefix)).map(({ isin }) => isin))];
    if (isins.length !== 1) {
      problems.push(`holding "${row.name}" ${isins.length ? "matches more than one fund" : "has no ISIN: add its statement name to the profile"}`);
      continue;
    }
    if (holdings.some((holding) => holding.isin === isins[0])) problems.push(`holding "${row.name}" is listed twice`);
    holdings.push({ isin: isins[0], ...row });
  }
  // The closing cash: a printed figure, or, where the table prints no cash line (the newer
  // layout's way of showing none), zero, which only the holdings adding up to the closing value
  // can confirm. Two cash lines that disagree leave the cash unknown.
  const cashStated = cashLines.length > 0;
  const cashFigures = [...new Set(cashLines.map((entry) => entry.amount.toFixed(2)))];
  if (cashFigures.length > 1) problems.push(`the holdings table states the cash ${cashLines.length} times, as ${cashFigures.join(", ")}; which one holds is unknown`);
  const cashReported = cashStated ? cashLines[0].amount : ZERO;
  const holdingsValue = holdings.reduce((sum, holding) => sum.plus(holding.value), cashReported);
  if (!holdingsValue.eq(closing)) {
    problems.push(
      cashStated
        ? `the holdings add up to ${holdingsValue.toFixed(2)}, the closing value is ${closing.toFixed(2)}`
        : `the holdings add up to ${holdingsValue.toFixed(2)} and the statement states no cash, yet the closing value is ${closing.toFixed(2)}`
    );
  }

  const fundName = (isin: string) =>
    options.funds?.[isin]?.name ?? holdings.find((holding) => holding.isin === isin)?.name ?? traded.get(isin) ?? isin;
  for (const isin of traded.keys()) {
    const name = fundName(isin);
    if (!isInstrumentName(name)) problems.push(`fund ${isin}: its name is longer than ${MAX_INSTRUMENT_NAME_LENGTH} characters or contains control characters`);
    const figi = options.funds?.[isin]?.figi;
    if (figi !== undefined && !isValidFigi(figi)) problems.push(`fund ${isin}: the FIGI "${figi}" is not a FIGI (twelve upper-case letters and digits whose check digit agrees)`);
  }
  const instrumentFor = (isin: string): InstrumentIdentity => ({
    isin,
    name: fundName(isin),
    figi: options.funds?.[isin]?.figi,
    currency: "GBP",
    assetType: "fund"
  });

  // Ledger rows. Noon UTC is the same calendar day in every zone the ledger is read in. Each
  // kind has its block of minutes so money arrives before it is spent on the same day (a
  // fund order carries only its day, so it follows that day's contribution), and a row's
  // second is its place among identical rows: neither depends on the statement's other rows.
  type Pending = { date: string; order: number; facts: string; build: (tradeDate: Date, externalId: string) => CanonicalTransaction };
  const pending: Pending[] = [];
  const base = { source: TransactionSource.CSV, account, currency: "GBP", fees: "0", taxes: "0" } as const;
  const meta = (line: string, rule: string) => ({ aviva: { planNumber: planSuffix ? `${planNumber}-${planSuffix}` : planNumber, statementTo: to, line, rule } });

  for (const row of periodRows) {
    if (row.kind === "BUY_CASH" || row.kind === "SELL_CASH") {
      ignore("cash side of a trade");
      continue;
    }
    const spec = {
      CONTRIBUTION: { type: TransactionType.DEPOSIT, order: 0, description: "Employer regular contribution", rule: "Contribution paid into the plan" },
      TRANSFER_IN: { type: TransactionType.DEPOSIT, order: 0, description: "Transfer in from another pension", rule: "Money transferred into the plan" },
      INTEREST: { type: TransactionType.INTEREST, order: 1, description: "Interest on cash", rule: "Interest on the plan's cash" },
      CHARGE: { type: TransactionType.FEE, order: 4, description: "Aviva annual management charge", rule: "Charge taken from the plan's cash" }
    }[row.kind];
    pending.push({
      date: row.date,
      order: spec.order,
      facts: [row.date, row.kind, "cash", "", row.amount.toFixed(2)].join(":"),
      build: (tradeDate, externalId) => ({
        ...base,
        type: spec.type,
        tradeDate,
        amount: row.amount.toFixed(2),
        description: spec.description,
        externalId,
        metadata: meta(row.line, spec.rule)
      })
    });
  }
  for (const trade of trades) {
    const buy = trade.side === "BUY";
    pending.push({
      date: trade.date,
      order: buy ? 3 : 2,
      facts: [trade.date, trade.side, trade.isin, trade.units.toFixed(), trade.value.toFixed(2)].join(":"),
      build: (tradeDate, externalId) => ({
        ...base,
        type: buy ? TransactionType.BUY : TransactionType.SELL,
        tradeDate,
        amount: (buy ? trade.value.negated() : trade.value).toFixed(2),
        quantity: trade.units.toFixed(),
        price: trade.price.toFixed(),
        description: `${buy ? "Buy" : "Sell"} ${fundName(trade.isin)}`,
        instrument: instrumentFor(trade.isin),
        externalId,
        metadata: meta(trade.line, "Trade on the day it was priced, at the statement's unit price")
      })
    });
  }

  // Rows with the same facts are numbered in the order they reach here: by day and kind, then as
  // the statement lists them. A trade's facts leave out its price, so two trades of one day, side,
  // fund, units, and value at prices that differ within the printed precision would exchange
  // numbers (and so identities and times) if a statement listed them the other way round; their
  // stored rows would then conflict on price. Breaking the tie by price would change the number
  // of such a row already stored, so the numbering stays as it is (docs/importers/aviva-pension.md).
  const order = new Map(pending.map((row, index) => [row, index]));
  pending.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : a.order - b.order || (order.get(a) as number) - (order.get(b) as number)));
  const occurrences = new Map<string, number>();
  const transactions = pending.map((row) => {
    // Identical rows happen (two equal sales on one day); a counter keeps them apart.
    const occurrence = (occurrences.get(row.facts) ?? 0) + 1;
    occurrences.set(row.facts, occurrence);
    if (occurrence > SLOT_SECONDS) throw new Error(`More than ${SLOT_SECONDS} identical rows on ${row.date}`);
    const time = Date.parse(`${row.date}T12:00:00Z`) + (row.order * SLOT_MINUTES * 60 + occurrence - 1) * 1000;
    return row.build(new Date(time), `aviva:${planNumber}:${row.facts}:${occurrence}`);
  });

  // The statement's summary, checked against the rows as they will be written.
  const emitted = (type: TransactionType) => transactions.filter((tx) => tx.type === type).reduce((sum, tx) => sum.plus(String(tx.amount)), ZERO);
  const expect = (what: string, rows: Decimal, statement: Decimal | null) => {
    if (statement && !rows.eq(statement)) problems.push(`${what}: the rows add up to ${rows.toFixed(2)}, the statement says ${statement.toFixed(2)}`);
  };
  expect("payments in", emitted(TransactionType.DEPOSIT), paidIn);
  expect("charges", emitted(TransactionType.FEE).negated(), charges);
  expect("interest", emitted(TransactionType.INTEREST), interest);

  const movements = new Map<string, Decimal>();
  for (const tx of transactions) {
    if (tx.type !== TransactionType.BUY && tx.type !== TransactionType.SELL) continue;
    const isin = tx.instrument?.isin as string;
    const units = new Decimal(String(tx.quantity));
    movements.set(isin, (movements.get(isin) ?? ZERO).plus(tx.type === TransactionType.BUY ? units : units.negated()));
  }

  return {
    statement: { planNumber, planSuffix, from, to },
    opening,
    closing,
    transactions,
    unitMovements: [...movements.entries()].map(([isin, units]) => ({ isin, name: fundName(isin), units })),
    holdings,
    // The cash the written rows move, which the chain carries from statement to statement.
    cash: { movement: transactions.reduce((sum, tx) => sum.plus(String(tx.amount)), ZERO), reported: cashReported, stated: cashStated },
    ignored,
    problems
  };
}

/**
 * Statements must cover the plan without a gap from its opening: units bought less units
 * sold since then must equal every statement's holdings table, and cash likewise.
 */
export function checkAvivaStatementChain(statements: AvivaStatementResult[]): string[] {
  const problems: string[] = [];
  const ordered = [...statements].sort((a, b) => a.statement.from.localeCompare(b.statement.from));
  if (!ordered.length) return ["no statements"];
  if (!ordered[0].opening.isZero()) {
    problems.push(
      `the first statement opens with ${ordered[0].opening.toFixed(2)} already in the plan, so its opening holdings are unknown; an earlier statement is needed`
    );
  }
  // The older layout prints a suffix after the plan number; two suffixes are two plans.
  const suffixes = [...new Set(ordered.flatMap((statement) => (statement.statement.planSuffix ? [statement.statement.planSuffix] : [])))];
  if (suffixes.length > 1) {
    problems.push(`the statements are of ${suffixes.length} plans that differ only in their suffix (${suffixes.map((suffix) => `-${suffix}`).join(", ")})`);
  }
  const units = new Map<string, Decimal>();
  let cash = ZERO;
  for (let index = 0; index < ordered.length; index += 1) {
    const current = ordered[index];
    const before = ordered[index - 1];
    if (before) {
      const label = `${before.statement.to} -> ${current.statement.from}`;
      if (before.statement.planNumber !== current.statement.planNumber) {
        problems.push(`${label}: statements of different plans (${before.statement.planNumber}, ${current.statement.planNumber})`);
      }
      if (current.statement.from <= before.statement.to) problems.push(`${label}: the periods overlap, so rows would be loaded twice`);
      else if (current.statement.from !== nextDay(before.statement.to)) problems.push(`${label}: there is a gap between the periods`);
      // Aviva rounds the carried-forward value by a penny now and then.
      if (before.closing.minus(current.opening).abs().gt(PENNY)) {
        problems.push(`${label}: the plan closes at ${before.closing.toFixed(2)} and reopens at ${current.opening.toFixed(2)}`);
      }
    }
    for (const movement of current.unitMovements) units.set(movement.isin, (units.get(movement.isin) ?? ZERO).plus(movement.units));
    cash = cash.plus(current.cash.movement);
    const reported = new Map(current.holdings.map((holding) => [holding.isin, holding]));
    for (const isin of [...new Set([...units.keys(), ...reported.keys()])].sort()) {
      const running = units.get(isin) ?? ZERO;
      const stated = reported.get(isin)?.units ?? ZERO;
      if (!running.eq(stated)) {
        problems.push(`${current.statement.to}: ${isin} comes to ${running.toFixed()} units from the trades, the statement holds ${stated.toFixed()}`);
      }
    }
    if (!cash.eq(current.cash.reported)) {
      problems.push(
        current.cash.stated
          ? `${current.statement.to}: cash comes to ${cash.toFixed(2)} from the rows, the statement holds ${current.cash.reported.toFixed(2)}`
          : `${current.statement.to}: cash comes to ${cash.toFixed(2)} from the rows; the statement states no cash and its holdings make up its closing value`
      );
    }
  }
  return problems;
}

// ---------------------------------------------------------------------------------------
// The profile and the offline check of a set of statements
// ---------------------------------------------------------------------------------------

/**
 * The loader's profile, in the predecessor's format so a profile written for it keeps working
 * (only the institution slug must now name the catalogue's Aviva institution):
 *
 *   { "account": { "institutionSlug", "institutionName", "durableKey", "name",
 *                  "accountType", "currency" },
 *     "planNumber": "AB1234567" (without the older layout's suffix, "-001"),
 *     "funds": { "<ISIN>": { "name", "figi"?, "statementNames"? } },
 *     "internalCash"?: ... }
 *
 * `institutionName` is accepted and not used: the catalogue's name is shown. `internalCash` is
 * read by the trade-confirmation importer; a statement has the plan's cash rows, so nothing here
 * uses it.
 */
export const avivaProfileSchema = z
  .object({
    account: z
      .object({
        institutionSlug: z.string().regex(/^[a-z0-9_-]+$/),
        institutionName: z.string().min(1),
        durableKey: z.string().min(1),
        name: z.string().min(1),
        accountType: z.nativeEnum(AccountType),
        currency: z.string().regex(/^[A-Z]{3}$/)
      })
      .strict(),
    planNumber: z
      .string()
      .min(1)
      .refine((value) => !/-\d{1,4}$/.test(value), {
        message: "give the plan number without its suffix (AB1234567, not AB1234567-001), as the newer statements and the trade confirmations print it"
      }),
    funds: z.record(
      z.string().regex(/^[A-Z]{2}[0-9A-Z]{9}\d$/),
      z.object({ name: z.string().min(1), figi: z.string().min(1).optional(), statementNames: z.array(z.string().min(1)).optional() }).strict()
    ),
    internalCash: z.unknown().optional()
  })
  .strict();

export type AvivaProfile = z.infer<typeof avivaProfileSchema>;

/** One statement file's text, as `readStatementText` returned it. */
export type AvivaStatementFile = { filename: string; text: string; extraction: Record<string, string> };

export type CheckedAvivaStatement = AvivaStatementFile & { parsed: AvivaStatementResult };

export type CheckedAvivaStatements = {
  profile: AvivaProfile;
  account: CanonicalAccount;
  /** The ledger account key (`<institution slug>:<durable key>`, as `ledgerAccountKey` makes it). */
  accountKey: string;
  /** Oldest first. */
  statements: CheckedAvivaStatement[];
  transactions: CanonicalTransaction[];
  /** The funds the rows name, by ISIN. */
  funds: Map<string, InstrumentIdentity>;
  /** Everything that stops the statements from being loaded; empty when they may be. */
  problems: string[];
};

/**
 * The offline check: every statement against its own summary, the statements against each
 * other (`checkAvivaStatementChain`), the profile against the statements and this repository's
 * rules (the catalogue's Aviva institution, a name for every fund, the upload limits). Reads
 * nothing but its arguments.
 */
export function checkAvivaStatements(files: AvivaStatementFile[], profile: AvivaProfile): CheckedAvivaStatements {
  const problems: string[] = [];
  const { institutionName: _institutionName, ...account } = profile.account;
  void _institutionName;
  if (account.institutionSlug !== AVIVA_INSTITUTION_SLUG) {
    problems.push(`the profile's institutionSlug is "${account.institutionSlug}"; an Aviva workplace pension belongs to the catalogue institution "${AVIVA_INSTITUTION_SLUG}"`);
  }
  if (!files.length) problems.push("no statements");
  for (const [isin, fund] of Object.entries(profile.funds)) {
    if (!isIsin(isin)) problems.push(`the profile's fund ${isin} is not a valid ISIN (its check digit does not agree)`);
    if (!isInstrumentName(fund.name)) problems.push(`the profile's name for fund ${isin} is longer than ${MAX_INSTRUMENT_NAME_LENGTH} characters or contains control characters`);
  }

  const statements: CheckedAvivaStatement[] = [];
  for (const file of files) {
    const lineCount = file.text.split("\n").length;
    if (Buffer.byteLength(file.text, "utf8") > MAX_INFLATED_BYTES || lineCount > MAX_FILE_LINES) {
      problems.push(`${file.filename}: the text is larger than an upload may be (${MAX_INFLATED_BYTES} bytes, ${MAX_FILE_LINES} lines)`);
      continue;
    }
    let parsed: AvivaStatementResult;
    try {
      parsed = parseAvivaStatement(file.text, { account, funds: profile.funds });
    } catch (error) {
      problems.push(`${file.filename}: ${error instanceof Error ? error.message : "unreadable"}`);
      continue;
    }
    // The profile names the plan without its suffix, as the newer layout and the trade
    // confirmations print it; two suffixes on one number are refused by the chain.
    const { planNumber, planSuffix } = parsed.statement;
    if (planNumber !== profile.planNumber) {
      problems.push(`${file.filename} is a statement of plan ${planSuffix ? `${planNumber}-${planSuffix}` : planNumber}, not of ${profile.planNumber}`);
    }
    for (const problem of parsed.problems) problems.push(`${file.filename}: ${problem}`);
    statements.push({ ...file, parsed });
  }
  statements.sort((a, b) => a.parsed.statement.from.localeCompare(b.parsed.statement.from));
  if (statements.length) problems.push(...checkAvivaStatementChain(statements.map((statement) => statement.parsed)));

  const transactions = statements.flatMap((statement) => statement.parsed.transactions);
  const funds = new Map<string, InstrumentIdentity>();
  for (const tx of transactions) {
    const isin = tx.instrument?.isin;
    if (!isin || funds.has(isin)) continue;
    if (!profile.funds[isin]) problems.push(`fund ${isin} (${tx.instrument?.name}) has no name in the profile`);
    funds.set(isin, tx.instrument as InstrumentIdentity);
  }

  return { profile, account, accountKey: `${account.institutionSlug}:${account.durableKey}`, statements, transactions, funds, problems };
}

/** The last statement's end as the instant the ledger is compared at (the end of that day, UTC). */
export function endOfStatements(checked: CheckedAvivaStatements): Date {
  const last = checked.statements[checked.statements.length - 1];
  return new Date(Date.parse(`${last.parsed.statement.to}T23:59:59.999Z`));
}
