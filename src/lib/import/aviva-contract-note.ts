import { AccountType, TransactionSource, TransactionType } from "@prisma/client";
import { z } from "zod";
import { Decimal } from "@/lib/decimal";
import { AVIVA_INSTITUTION_SLUG, avivaProfileSchema } from "@/lib/import/aviva-statement";
import { STORED_DECIMAL_PLACES } from "@/lib/import/formats/values";
import { createInternalCash, internalCashSchema, isRealDay, zDay, type InternalCashOptions, type SwitchTrade } from "@/lib/import/internal-cash";
import { unstorableReason } from "@/lib/import/storable";
import { isInstrumentName, isIsin, isValidFigi, MAX_INSTRUMENT_NAME_LENGTH } from "@/lib/ledger/identifiers";
import type { CanonicalAccount, CanonicalTransaction, InstrumentIdentity } from "@/lib/ledger/types";

/**
 * Aviva workplace pension trade confirmations ("Contract note" and "Deal confirmation
 * notice"), read from the text `pdftotext -layout` makes of the PDF. Aviva sends one after
 * each trade, so they reach months the yearly statement has not covered yet.
 *
 * A confirmation records the trade and nothing else: no contribution, no charge, no cash
 * balance. It is therefore a source without a cash record, and its rows follow the rule
 * for such sources (AGENTS.md "Acquisitions Without A Cash Record"): a purchase is a
 * deposit of its cost followed by the buy, a sale is the sell followed by a withdrawal of
 * its proceeds. The yearly statement for the same period is the complete record; when it
 * arrives it replaces these rows.
 *
 * Confirmations overlap what the ledger already has from statements and other sources, and
 * a set of them is rarely complete. `matchAvivaNoteTrades` finds the trades the ledger
 * already holds so only the rest are loaded.
 *
 * The plan's online "Transaction history" lists the same trades (date, fund, direction,
 * units, order number, value) and, like a confirmation, nothing about cash. It has no
 * download, so it is transcribed into a JSON file; `parseAvivaTransactionHistory` reads that
 * into the same trades, which then take the same route.
 *
 * Nothing is repaired: units, prices, and considerations are read with their own grammars
 * (pounds with a `£` and thousands grouped correctly; a consideration to the penny), units
 * times price must give the consideration within what the printed precision allows, dates
 * must be real, a printed ISIN must agree with the SEDOL and the fund chosen, a trade field
 * outside a trade block or a line inside one that is neither a field nor the wrapped fund name
 * is a problem, and so is any figure the ledger cannot store exactly.
 *
 * Pure: no database, network, or logging. `src/lib/import/pdf-text.ts` makes the text, and
 * `src/lib/import/aviva-contract-note-load.ts` matches the trades against a user's ledger and
 * writes the rest through the vault.
 */
export const AVIVA_CONTRACT_NOTE_PROVIDER = "aviva-contract-note";
export const AVIVA_HISTORY_PROVIDER = "aviva-transaction-history";

export type AvivaNoteTrade = {
  side: "BUY" | "SELL";
  /** The fund's name as the confirmation prints it, unwrapped. */
  name: string;
  planNumber: string;
  orderReference: string;
  /** YYYY-MM-DD, the day the trade was priced. */
  executedOn: string;
  executedAt: string;
  settlesOn: string | null;
  orderType: string | null;
  units: Decimal;
  /** The decimal places the units were printed with (`7.9310` has four). */
  unitPlaces: number;
  price: Decimal;
  value: Decimal;
  /** Only funds bought on an exchange carry one; Aviva's own funds have a name only. */
  sedol: string | null;
  /** The ISIN the confirmation prints, when it prints one. */
  printedIsin: string | null;
  /** The 1-based line of the trade's heading in its file's text (a history row: its position in `rows`). */
  line: number;
  /** Set when the trade was read from the online transaction history, not a confirmation. */
  history?: { shownOn: string; code: string };
};

export type AvivaNoteResult = {
  trades: AvivaNoteTrade[];
  /** Anything that stops the confirmation from being trusted. */
  problems: string[];
};

export type AvivaNoteFundHint = { name?: string; figi?: string; statementNames?: string[] };

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
const HEADING = /You have (SOLD|PURCHASED)\b:?/;
const FIELD =
  /^(Investment Name|Account number|Order reference|Execution date(?:\/time)?|Settlement date|Exchange|Order type|Number of units|Price|ISIN|SEDOL|Citicode|(?:Total )?Consideration)\b:?\s*(.*)$/;
/** A trade's own fields, which belong inside a block; seen outside one, a block's heading was not recognised. */
const TRADE_FIELD = /^(Investment Name|Order reference|Execution date|Settlement date|Number of units|(?:Total )?Consideration|SEDOL|ISIN|Order type)\b\s*:?\s*\S/;
/** A wrapped name continues at the column its first line's value starts in; `pdftotext -layout` may move it a character or two. */
const WRAP_COLUMN_SLACK = 2;

/** Thousands grouped by commas (`1,234`) or not grouped (`1234`), never a stray comma. */
const GROUPED = "(?:\\d{1,3}(?:,\\d{3})+|\\d+)";
const UNITS = new RegExp(`^(${GROUPED})(?:\\.(\\d+))?$`);
const POUNDS = new RegExp(`^£(${GROUPED})(?:\\.(\\d+))?$`);
const PENCE_EXACT = new RegExp(`^£(${GROUPED})\\.(\\d{2})$`);

type Printed = { value: Decimal; places: number };

function printed(text: string, grammar: RegExp): Printed | null {
  const match = grammar.exec(text.trim());
  if (!match) return null;
  const fraction = match[2] ?? "";
  return { value: new Decimal(`${match[1].replace(/,/g, "")}${fraction ? `.${fraction}` : ""}`), places: fraction.length };
}

function squash(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]/g, "");
}

/** "14 Mar 2025 23:59:00.000" -> 2025-03-14; null unless the whole text is a real date and time. */
function executionDate(text: string): string | null {
  const match = /^(\d{1,2}) ([A-Za-z]{3}) (\d{4})(?: (\d{2}):(\d{2})(?::(\d{2})(?:\.\d{1,3})?)?)?$/.exec(text.trim());
  if (!match) return null;
  const month = MONTHS.indexOf(match[2].toLowerCase());
  if (month < 0) return null;
  const day = `${match[3]}-${String(month + 1).padStart(2, "0")}-${match[1].padStart(2, "0")}`;
  if (!isRealDay(day)) return null;
  if (match[4] !== undefined && (Number(match[4]) > 23 || Number(match[5]) > 59 || Number(match[6] ?? 0) > 59)) return null;
  return day;
}

function slashDate(text: string): string | null {
  const match = /^(\d\d)\/(\d\d)\/(\d{4})$/.exec(text.trim());
  const day = match ? `${match[3]}-${match[2]}-${match[1]}` : null;
  return day && isRealDay(day) ? day : null;
}

/**
 * An order reference, as every reader of this importer accepts it and as the loader recognises
 * it in the identities of its own rows: letters and digits, with `-` or `_` allowed inside, at
 * most 40 characters. Aviva's are digits.
 */
export const ORDER_REFERENCE_PATTERN = "[A-Za-z0-9](?:[A-Za-z0-9_-]{0,38}[A-Za-z0-9])?";
const ORDER_REFERENCE = new RegExp(`^${ORDER_REFERENCE_PATTERN}$`);

/**
 * The bounds of the underlying values a printed figure can stand for, δ being one unit of its last
 * printed place. Units and a price, rounded half-up, stand for [X − δ/2, X + δ/2); truncated
 * (confirmations of exchange-traded funds truncate), for [X, X + δ). Together [X − δ/2, X + δ):
 * the lower bound can be reached, the upper cannot. A consideration may also be rounded up, which
 * stands for (X − δ, X]; with the other two that is (X − δ, X + δ), and neither bound is reached.
 */
function printedBounds(figure: Printed, below: 0.5 | 1): [Decimal, Decimal] {
  const unit = new Decimal(1).div(new Decimal(10).pow(figure.places));
  return [figure.value.minus(unit.mul(below)), figure.value.plus(unit)];
}

/**
 * Whether units, price, and consideration as printed can be one trade: some units and price each
 * figure could stand for (`printedBounds`) must multiply to a value the consideration could stand
 * for. The consideration is allowed up to a penny either way, as it may be rounded half-up,
 * truncated, or rounded up. The slack is only what each figure's own printed precision explains:
 * units printed to four places add less than a ten-thousandth of a unit at the price, never a
 * whole unit. Products of positive figures run from the reachable lower bounds' product up to,
 * not including, the upper bounds' product, and the consideration's values exclude both its
 * bounds, so both comparisons are strict.
 */
export function considerationAgrees(units: Printed, price: Printed, value: Printed): boolean {
  const [unitsLow, unitsHigh] = printedBounds(units, 0.5);
  const [priceLow, priceHigh] = printedBounds(price, 0.5);
  const [valueLow, valueHigh] = printedBounds(value, 1);
  return unitsLow.mul(priceLow).lt(valueHigh) && unitsHigh.mul(priceHigh).gt(valueLow);
}

export function parseAvivaContractNote(text: string): AvivaNoteResult {
  const problems: string[] = [];
  const trades: AvivaNoteTrade[] = [];
  const raw = text.split(/\r?\n/);
  const lines = raw.map((line) => line.trim());

  let index = 0;
  let headings = 0;
  while (index < lines.length) {
    const heading = HEADING.exec(lines[index]);
    const headingLine = index + 1;
    index += 1;
    if (!heading) {
      const line = lines[index - 1];
      if (TRADE_FIELD.test(line) || (/^You have\b/i.test(line) && !HEADING.test(line))) {
        problems.push(`line ${headingLine}: "${line.slice(0, 60)}" is a trade's field outside any trade block this reader recognises`);
      }
      continue;
    }
    headings += 1;
    const fields = new Map<string, string>();
    let last = "";
    let nameColumn = -1;
    let wrapOpen = false;
    // A block runs from its heading to its consideration; a long name wraps onto the next line.
    for (; index < lines.length && !HEADING.test(lines[index]); index += 1) {
      const line = lines[index];
      if (!line) {
        wrapOpen = false;
        continue;
      }
      const field = FIELD.exec(line);
      if (field) {
        last = field[1].replace(/^Total /, "").replace(/\/time$/, "");
        if (fields.has(last)) problems.push(`line ${index + 1}: "${last}" appears twice in one trade`);
        fields.set(last, field[2].trim());
        wrapOpen = last === "Investment Name";
        if (wrapOpen) {
          const value = /^(\s*Investment Name\b:?\s*)/.exec(raw[index]);
          nameColumn = value ? value[1].length : -1;
        }
        if (last === "Consideration") {
          index += 1;
          break;
        }
        continue;
      }
      const column = raw[index].length - raw[index].trimStart().length;
      if (wrapOpen && nameColumn >= 0 && Math.abs(column - nameColumn) <= WRAP_COLUMN_SLACK) {
        fields.set("Investment Name", `${fields.get("Investment Name")} ${line}`.trim());
      } else {
        problems.push(`line ${index + 1}: unreadable line in a trade: ${line}`);
      }
    }

    const label = `${heading[1]} ${fields.get("Investment Name") ?? "?"} (order ${fields.get("Order reference") ?? "?"})`;
    const missing = ["Investment Name", "Account number", "Order reference", "Execution date", "Number of units", "Price", "Consideration"].filter(
      (name) => !fields.get(name)
    );
    if (missing.length) {
      problems.push(`${label}: no ${missing.join(", ")}`);
      continue;
    }
    const orderReference = fields.get("Order reference") as string;
    if (!ORDER_REFERENCE.test(orderReference)) {
      problems.push(`${label}: the order reference is not letters and digits (with - or _ inside), at most 40 characters`);
      continue;
    }
    const executedAt = fields.get("Execution date") as string;
    const executedOn = executionDate(executedAt);
    const planNumber = /^([A-Z]{2}\d{6,})(?:-\d+)?$/.exec(fields.get("Account number") as string)?.[1];
    if (!executedOn || !planNumber) {
      problems.push(`${label}: unreadable ${executedOn ? "account number" : "execution date"}`);
      continue;
    }
    const settlement = fields.get("Settlement date");
    const settlesOn = settlement ? slashDate(settlement) : null;
    if (settlement && !settlesOn) {
      problems.push(`${label}: settlement date "${settlement}" is not a real DD/MM/YYYY date`);
      continue;
    }
    const printedIsin = fields.get("ISIN") || null;
    if (printedIsin && !isIsin(printedIsin)) {
      problems.push(`${label}: the printed ISIN "${printedIsin.slice(0, 20)}" is not a valid ISIN`);
      continue;
    }
    const units = printed(fields.get("Number of units") as string, UNITS);
    const price = printed(fields.get("Price") as string, POUNDS);
    const value = printed(fields.get("Consideration") as string, PENCE_EXACT);
    if (!units || !price || !value) {
      const bad = [!units && "units (a number, thousands grouped by commas)", !price && "price (pounds with a £)", !value && "consideration (pounds and pence with a £)"].filter(Boolean);
      problems.push(`${label}: unreadable ${bad.join(", ")}`);
      continue;
    }
    const figures = [units.value, price.value, value.value];
    if (figures.some((figure) => figure.decimalPlaces() > STORED_DECIMAL_PLACES)) {
      problems.push(`${label}: units, price, or consideration has more than ${STORED_DECIMAL_PLACES} decimal places`);
      continue;
    }
    if (figures.some((figure) => unstorableReason(figure))) {
      problems.push(`${label}: units, price, or consideration is larger than the ledger can store`);
      continue;
    }
    if (!units.value.gt(0) || !price.value.gt(0) || !value.value.gt(0)) {
      problems.push(`${label}: units, price, and consideration must be positive`);
      continue;
    }
    if (!considerationAgrees(units, price, value)) {
      problems.push(`${label}: ${units.value.toFixed()} units at ${price.value.toFixed()} is not ${value.value.toFixed(2)}`);
    }
    trades.push({
      side: heading[1] === "SOLD" ? "SELL" : "BUY",
      name: fields.get("Investment Name") as string,
      planNumber,
      orderReference,
      executedOn,
      executedAt,
      settlesOn,
      orderType: fields.get("Order type") || null,
      units: units.value,
      unitPlaces: units.places,
      price: price.value,
      value: value.value,
      sedol: fields.get("SEDOL") || null,
      printedIsin,
      line: headingLine
    });
  }

  if (!headings) problems.push("no trades found: this is not an Aviva trade confirmation");
  return { trades, problems };
}

// ---------------------------------------------------------------------------------------
// England and Wales bank holidays, for the history's working-day lag
// ---------------------------------------------------------------------------------------

/** Easter Sunday (anonymous Gregorian computus) as YYYY-MM-DD. */
function easter(year: number): Date {
  const a = year % 19;
  const b = Math.floor(year / 100);
  const c = year % 100;
  const d = Math.floor(b / 4);
  const e = b % 4;
  const f = Math.floor((b + 8) / 25);
  const g = Math.floor((b - f + 1) / 3);
  const h = (19 * a + b - d - g + 15) % 30;
  const i = Math.floor(c / 4);
  const k = c % 4;
  const l = (32 + 2 * e + 2 * i - h - k) % 7;
  const m = Math.floor((a + 11 * h + 22 * l) / 451);
  const month = Math.floor((h + l - 7 * m + 114) / 31);
  const day = ((h + l - 7 * m + 114) % 31) + 1;
  return new Date(Date.UTC(year, month - 1, day));
}

/** One-off bank holidays, and the days a regular one moved to. */
const SPECIAL_HOLIDAYS = ["2002-06-03", "2002-06-04", "2011-04-29", "2012-06-04", "2012-06-05", "2020-05-08", "2022-06-02", "2022-06-03", "2022-09-19", "2023-05-08"];

/**
 * The England and Wales bank holidays the regular rules give (with weekend substitutes), plus the
 * one-off holidays above. A superset where a regular holiday was moved (both days are in it). A
 * one-off holiday declared after this list was written is not in it.
 */
export function bankHolidays(year: number): Set<string> {
  const iso = (date: Date) => date.toISOString().slice(0, 10);
  const at = (month: number, day: number) => new Date(Date.UTC(year, month - 1, day));
  const shift = (date: Date, days: number) => new Date(date.getTime() + days * 86_400_000);
  const mondayOnOrAfter = (date: Date) => shift(date, (8 - date.getUTCDay()) % 7);
  const lastMonday = (month: number) => {
    const last = new Date(Date.UTC(year, month, 0));
    return shift(last, -((last.getUTCDay() + 6) % 7));
  };
  const days = new Set<string>();
  const newYear = at(1, 1);
  days.add(iso(newYear.getUTCDay() === 0 || newYear.getUTCDay() === 6 ? mondayOnOrAfter(newYear) : newYear));
  const sunday = easter(year);
  days.add(iso(shift(sunday, -2)));
  days.add(iso(shift(sunday, 1)));
  days.add(iso(mondayOnOrAfter(at(5, 1))));
  days.add(iso(lastMonday(5)));
  days.add(iso(lastMonday(8)));
  const christmas = at(12, 25).getUTCDay();
  if (christmas === 6) {
    days.add(iso(at(12, 27)));
    days.add(iso(at(12, 28)));
  } else if (christmas === 0) {
    days.add(iso(at(12, 26)));
    days.add(iso(at(12, 27)));
  } else if (christmas === 5) {
    days.add(iso(at(12, 25)));
    days.add(iso(at(12, 28)));
  } else {
    days.add(iso(at(12, 25)));
    days.add(iso(at(12, 26)));
  }
  for (const special of SPECIAL_HOLIDAYS) if (special.startsWith(`${year}-`)) days.add(special);
  return days;
}

function isBankHoliday(day: string): boolean {
  return bankHolidays(Number(day.slice(0, 4))).has(day);
}

const historySchema = z
  .object({
    source: z.string().min(1),
    planNumber: z.string().min(1),
    from: zDay,
    to: zDay,
    readOn: zDay,
    /** How many rows the page said it listed, when it says; the rows must number exactly that. */
    rowCount: z.number().int().min(0).optional(),
    /** The page's fund codes. `shownWorkingDaysAfterExecution` is how many working days after a trade was priced the page dates it. */
    funds: z.record(
      z.string().min(1),
      z.object({ isin: z.string().regex(/^[A-Z]{2}[0-9A-Z]{9}\d$/), shownWorkingDaysAfterExecution: z.number().int().min(0).max(5).optional() }).strict()
    ),
    rows: z.array(
      z
        .object({
          date: zDay,
          /** The day the trade was priced, when the account holder knows it: overrides the fund's lag (a bank holiday in the way). */
          executedOn: zDay.optional(),
          name: z.string().min(1),
          code: z.string().min(1),
          type: z.enum(["Buy", "Sell"]),
          units: z.string().regex(/^\d+\.\d+$/),
          order: z.string().regex(ORDER_REFERENCE),
          value: z.string().regex(/^\d+\.\d\d$/)
        })
        .strict()
    )
  })
  .strict();

export type AvivaHistoryTrade = AvivaNoteTrade & {
  isin: string;
  history: { shownOn: string; code: string };
  /** False when the file does not say how the page's date relates to the day the fund was priced. */
  executionDateKnown: boolean;
  /** Set when the working-day lag crossed a bank holiday and the row gives no `executedOn`: the date is a guess. */
  executionDateUncertain: string | null;
};

const dayShift = (day: string, days: number) => new Date(Date.parse(`${day}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);
const weekday = (day: string) => new Date(`${day}T00:00:00Z`).getUTCDay();

/**
 * Trades from a transcription of the plan's online transaction history. The page gives no
 * price, so it is the value over the units to four places, as a confirmation prints it. The
 * page dates a trade in one of Aviva's own funds a working day after it was priced; the file
 * says so per fund, and `executedOn` is the page's date less that many working days, Saturdays
 * and Sundays skipped. Bank holidays cannot be known for certain offline: when a bank holiday
 * (`bankHolidays`) falls between the day so found and the page's date, the date is marked
 * uncertain, and the loader refuses such a trade if it is new unless its row gives `executedOn`.
 */
export function parseAvivaTransactionHistory(input: unknown): { planNumber: string | null; trades: AvivaHistoryTrade[]; problems: string[] } {
  const parsed = historySchema.safeParse(input);
  if (!parsed.success) {
    return { planNumber: null, trades: [], problems: parsed.error.issues.map((issue) => `${issue.path.join(".") || "file"}: ${issue.message}`) };
  }
  const file = parsed.data;
  const problems: string[] = [];
  const trades: AvivaHistoryTrade[] = [];
  const seen = new Map<string, string>();
  const namesByCode = new Map<string, Set<string>>();
  if (file.from > file.to) problems.push(`from (${file.from}) is after to (${file.to})`);
  if (file.rowCount !== undefined && file.rowCount !== file.rows.length) problems.push(`the page listed ${file.rowCount} rows and the file has ${file.rows.length}`);
  file.rows.forEach((row, position) => {
    const label = `${row.date} ${row.type} ${row.units} ${row.name} (order ${row.order})`;
    const details = JSON.stringify(row);
    if (seen.has(row.order)) {
      if (seen.get(row.order) !== details) problems.push(`order ${row.order} appears twice with different details`);
      return;
    }
    seen.set(row.order, details);
    namesByCode.set(row.code, (namesByCode.get(row.code) ?? new Set()).add(row.name));
    const fund = file.funds[row.code];
    if (!fund) {
      problems.push(`${label}: fund code ${row.code} is not in the file's funds`);
      return;
    }
    if (row.date < file.from || row.date > file.to) problems.push(`${label}: outside ${file.from} to ${file.to}`);
    if (!isIsin(fund.isin)) {
      problems.push(`${label}: fund code ${row.code} has ISIN ${fund.isin}, whose check digit does not agree`);
      return;
    }
    const units = new Decimal(row.units);
    const value = new Decimal(row.value);
    if (units.decimalPlaces() > STORED_DECIMAL_PLACES) {
      problems.push(`${label}: the units have more than ${STORED_DECIMAL_PLACES} decimal places`);
      return;
    }
    if (unstorableReason(units) || unstorableReason(value)) {
      problems.push(`${label}: the units or the value is larger than the ledger can store`);
      return;
    }
    if (!units.gt(0) || !value.gt(0)) {
      problems.push(`${label}: units and value must be positive`);
      return;
    }
    const offset = fund.shownWorkingDaysAfterExecution;
    let executedOn = row.date;
    let uncertain: string | null = null;
    if (row.executedOn !== undefined) {
      if (row.executedOn > row.date || row.executedOn < dayShift(row.date, -10) || weekday(row.executedOn) === 0 || weekday(row.executedOn) === 6) {
        problems.push(`${label}: executedOn ${row.executedOn} is not a weekday in the ten days up to the page's date`);
        return;
      }
      executedOn = row.executedOn;
    } else {
      for (let back = offset ?? 0; back > 0; back -= 1) {
        do executedOn = dayShift(executedOn, -1);
        while (weekday(executedOn) === 0 || weekday(executedOn) === 6);
      }
      for (let day = executedOn; offset && day <= row.date; day = dayShift(day, 1)) {
        if (isBankHoliday(day)) {
          uncertain = `a bank holiday (${day}) falls between ${executedOn} and the page's date ${row.date}`;
          break;
        }
      }
    }
    trades.push({
      side: row.type === "Buy" ? "BUY" : "SELL",
      name: row.name,
      planNumber: file.planNumber,
      orderReference: row.order,
      executedOn,
      executedAt: executedOn,
      settlesOn: null,
      orderType: null,
      units,
      unitPlaces: row.units.split(".")[1].length,
      price: value.div(units).toDecimalPlaces(4),
      value,
      sedol: null,
      printedIsin: null,
      line: position + 1,
      isin: fund.isin,
      history: { shownOn: row.date, code: row.code },
      executionDateKnown: offset !== undefined || row.executedOn !== undefined,
      executionDateUncertain: uncertain
    });
  });
  for (const [code, names] of namesByCode) {
    if (names.size > 1) problems.push(`fund code ${code} appears with ${names.size} different names; a code mistyped on one row would book it to the wrong fund`);
  }
  if (!file.rows.length) problems.push("the file has no rows");
  return { planNumber: file.planNumber, trades, problems };
}

/** The profile funds whose `name` or one of whose `statementNames` the printed name starts with. */
function fundsByName(name: string, funds: Record<string, AvivaNoteFundHint>): string[] {
  const target = squash(name);
  return Object.keys(funds).filter((isin) => [funds[isin].name, ...(funds[isin].statementNames ?? [])].some((known) => known && squash(known) && target.startsWith(squash(known))));
}

/**
 * The ISIN of a confirmed trade's fund, from the profile's funds. A UK SEDOL is characters
 * five to eleven of its ISIN; a fund without a SEDOL is matched on how its name starts. A
 * printed ISIN must be a profile fund and agree with the SEDOL. A name that names exactly one
 * other fund contradicts the fund the identifiers give, whether that is a printed ISIN or a SEDOL
 * alone. Null when the identifiers do not give exactly one fund.
 */
export function avivaNoteFundIsin(trade: Pick<AvivaNoteTrade, "name" | "sedol"> & { printedIsin?: string | null }, funds: Record<string, AvivaNoteFundHint>): string | null {
  const isins = Object.keys(funds);
  const bySedol = trade.sedol ? isins.filter((isin) => isin.slice(4, 11) === trade.sedol) : null;
  if (trade.printedIsin) {
    if (!funds[trade.printedIsin]) return null;
    if (bySedol && (bySedol.length !== 1 || bySedol[0] !== trade.printedIsin)) return null;
    const named = fundsByName(trade.name, funds);
    if (named.length === 1 && named[0] !== trade.printedIsin) return null;
    return trade.printedIsin;
  }
  if (bySedol) {
    if (bySedol.length !== 1) return null;
    const named = fundsByName(trade.name, funds);
    return named.length === 1 && named[0] !== bySedol[0] ? null : bySedol[0];
  }
  const byName = fundsByName(trade.name, funds);
  return byName.length === 1 ? byName[0] : null;
}

// ---------------------------------------------------------------------------------------
// Matching against the ledger
// ---------------------------------------------------------------------------------------

export type LedgerTradeForMatching = {
  id: string;
  isin: string | null;
  side: "BUY" | "SELL";
  units: Decimal;
  date: string;
  /** The cash the trade moved, without its sign. */
  value: Decimal;
  /** The currency of that cash: a trade confirmed in pounds is never another currency's row. */
  currency: string;
  /**
   * How the row's source gave its cash value: `stated` when the source printed it (a yearly
   * statement's consideration, to the penny), `fromPrice` when the source gave units and a rounded
   * price and the value was reconstructed from them (a Snowball export's).
   */
  valueSource: "stated" | "fromPrice";
  price: Decimal | null;
  /** The Aviva order the row records (rows this importer wrote, from either kind of evidence); null for every other row. */
  orderReference: string | null;
  /** The order an earlier run recorded this row as answering for, when it recorded one. */
  claimedBy?: string | null;
};

type MatchableTrade = { isin: string; side: "BUY" | "SELL"; units: Decimal; unitPlaces: number; value: Decimal; executedOn: string; orderReference: string };

const MATCH_DAYS = 5;
const dayNumber = (date: string) => Date.parse(`${date}T00:00:00Z`) / 86_400_000;

/** Units agree when both round to the same figure at the coarser of the two precisions (another source prints at least three places). */
function unitsAgree(trade: MatchableTrade, row: LedgerTradeForMatching): boolean {
  const places = Math.min(trade.unitPlaces, Math.max(row.units.decimalPlaces(), 3));
  return trade.units.toDecimalPlaces(places, Decimal.ROUND_HALF_UP).eq(row.units.toDecimalPlaces(places, Decimal.ROUND_HALF_UP));
}

/** The plan's trades are confirmed in pounds. */
const TRADE_CURRENCY = "GBP";

/**
 * Whether a ledger row's cash can be a consideration stated to the penny. Two values each stated
 * to the penny (a yearly statement's and a confirmation's) agree only when they are equal. A value
 * reconstructed from units and a rounded price may also be off by what that price's rounding, at
 * the places it is stored with (four at least), allows over the units, plus a penny.
 */
function valueAgrees(trade: MatchableTrade, row: LedgerTradeForMatching): boolean {
  if (row.valueSource === "stated") return row.value.eq(trade.value);
  const places = Math.max(row.price?.decimalPlaces() ?? 4, 4);
  const tolerance = new Decimal("0.01").plus(row.units.abs().mul(new Decimal(5).div(new Decimal(10).pow(places + 1))));
  return row.value.minus(trade.value).abs().lte(tolerance);
}

function sameEconomics(trade: MatchableTrade, row: LedgerTradeForMatching): boolean {
  return row.isin === trade.isin && row.side === trade.side && row.currency === TRADE_CURRENCY && unitsAgree(trade, row) && valueAgrees(trade, row);
}

function signature(parts: { isin: string | null; side: string; units: Decimal; value: Decimal; date: string }): string {
  return [parts.isin, parts.side, parts.units.toFixed(), parts.value.toFixed(2), parts.date].join("|");
}

/**
 * Pair each trade with the ledger row that already records it.
 *
 * - A row that records an Aviva order (one this importer wrote) answers only for that order,
 *   and the trade must agree with it: fund, direction, units and value exactly, and a date
 *   within five days (the history dates trades by a working-day lag). A disagreement is a problem,
 *   and so is a trade of another order number with that row's economics (a number copied wrongly).
 * - Any other row (a yearly statement's, a Snowball export's) answers for a trade with the same
 *   fund, direction, and currency, units that agree at the precision both print, a cash value
 *   equal to the consideration when the row's source stated it, or within what the row's rounded
 *   price allows when the value was reconstructed from it, and a date within five days (other
 *   sources date a trade by its posting or settlement); never for an order an earlier run recorded
 *   it answering for. An order an earlier run recorded as answered by a row is answered by that
 *   row or is a problem, never by another. When a
 *   trade could be more than one row, or a row more than one trade, and the candidates are not
 *   interchangeable copies of each other, that is a problem, not a guess.
 */
export function matchAvivaNoteTrades<T extends MatchableTrade>(
  trades: T[],
  ledger: LedgerTradeForMatching[]
): { fresh: T[]; matched: Array<{ trade: T; ledger: LedgerTradeForMatching }>; problems: string[] } {
  const fresh: T[] = [];
  const matched: Array<{ trade: T; ledger: LedgerTradeForMatching }> = [];
  const problems: string[] = [];
  const byOrder = new Map<string, LedgerTradeForMatching[]>();
  for (const row of ledger) if (row.orderReference) byOrder.set(row.orderReference, [...(byOrder.get(row.orderReference) ?? []), row]);
  const open = ledger.filter((row) => !row.orderReference);

  const pending: Array<{ trade: T; candidates: LedgerTradeForMatching[] }> = [];
  for (const trade of trades) {
    const recorded = byOrder.get(trade.orderReference);
    if (recorded) {
      const disagree = recorded.filter(
        (row) =>
          row.isin !== trade.isin ||
          row.side !== trade.side ||
          row.currency !== TRADE_CURRENCY ||
          !row.units.eq(trade.units) ||
          !row.value.eq(trade.value) ||
          Math.abs(dayNumber(row.date) - dayNumber(trade.executedOn)) > MATCH_DAYS
      );
      if (disagree.length) {
        const row = disagree[0];
        problems.push(
          `order ${trade.orderReference} is in the ledger as ${row.date} ${row.side} ${row.units.toFixed()} of ${row.isin ?? "?"} for ${row.value.toFixed(2)}, ` +
            `and here as ${trade.executedOn} ${trade.side} ${trade.units.toFixed()} of ${trade.isin} for ${trade.value.toFixed(2)}; roll back the batch that loaded it, then load again`
        );
        continue;
      }
      matched.push({ trade, ledger: recorded[0] });
      continue;
    }
    // A row that records another order with the same economics may be this trade under a number
    // copied wrongly; loading it again would count the trade twice.
    const lookalike = ledger.find(
      (row) => row.orderReference && row.orderReference !== trade.orderReference && sameEconomics(trade, row) && Math.abs(dayNumber(row.date) - dayNumber(trade.executedOn)) <= MATCH_DAYS
    );
    if (lookalike) {
      problems.push(
        `order ${trade.orderReference} (${trade.executedOn} ${trade.side} ${trade.units.toFixed()} of ${trade.isin} for ${trade.value.toFixed(2)}) ` +
          `has the economics of order ${lookalike.orderReference}, already in the ledger; check the order numbers`
      );
      continue;
    }
    const candidates = open.filter(
      (row) => sameEconomics(trade, row) && Math.abs(dayNumber(row.date) - dayNumber(trade.executedOn)) <= MATCH_DAYS && (!row.claimedBy || row.claimedBy === trade.orderReference)
    );
    const claimed = candidates.find((row) => row.claimedBy === trade.orderReference);
    // An order an earlier run bound to a row stays bound to it: it may not answer for a second row.
    if (!claimed && open.some((row) => row.claimedBy === trade.orderReference)) {
      problems.push(
        `order ${trade.orderReference} (${trade.executedOn} ${trade.side} ${trade.units.toFixed()} of ${trade.isin} for ${trade.value.toFixed(2)}) ` +
          "was recorded by an earlier run as answering for a ledger row it no longer agrees with; roll back the batch that recorded it, then load again"
      );
      continue;
    }
    pending.push({ trade, candidates: claimed ? [claimed] : candidates });
  }

  // Group trades by their candidate rows; a row shared between groups is ambiguous.
  const owners = new Map<string, Set<string>>();
  const groupKey = (candidates: LedgerTradeForMatching[]) => candidates.map((row) => row.id).sort().join(",");
  for (const { candidates } of pending) for (const row of candidates) owners.set(row.id, (owners.get(row.id) ?? new Set()).add(groupKey(candidates)));
  const groups = new Map<string, Array<{ trade: T; candidates: LedgerTradeForMatching[] }>>();
  for (const entry of pending) {
    if (!entry.candidates.length) {
      fresh.push(entry.trade);
      continue;
    }
    const key = groupKey(entry.candidates);
    groups.set(key, [...(groups.get(key) ?? []), entry]);
  }
  for (const entries of groups.values()) {
    const rows = entries[0].candidates;
    const shared = rows.some((row) => (owners.get(row.id)?.size ?? 0) > 1);
    const sameTrades = new Set(entries.map(({ trade }) => signature({ ...trade, date: trade.executedOn }))).size === 1;
    const sameRows = new Set(rows.map((row) => signature(row))).size === 1;
    // Copies of one trade can take copies of one row in any order; anything else is a choice.
    const decidable = !shared && (entries.length === rows.length ? sameTrades || sameRows : entries.length < rows.length ? sameRows : sameTrades);
    if (decidable) {
      const ordered = [...rows].sort((a, b) => Math.abs(dayNumber(a.date) - dayNumber(entries[0].trade.executedOn)) - Math.abs(dayNumber(b.date) - dayNumber(entries[0].trade.executedOn)) || a.id.localeCompare(b.id));
      const byOrder = [...entries].sort((a, b) => a.trade.orderReference.localeCompare(b.trade.orderReference));
      byOrder.forEach((entry, position) => (position < ordered.length ? matched.push({ trade: entry.trade, ledger: ordered[position] }) : fresh.push(entry.trade)));
      continue;
    }
    for (const { trade } of entries) {
      problems.push(
        `order ${trade.orderReference} (${trade.executedOn} ${trade.side} ${trade.units.toFixed()} of ${trade.isin} for ${trade.value.toFixed(2)}) ` +
          `could be any of ${rows.length} ledger row(s), which are not copies of one another or which another trade could also be; this importer will not choose`
      );
    }
  }
  fresh.sort((a, b) => a.executedOn.localeCompare(b.executedOn) || a.orderReference.localeCompare(b.orderReference));
  return { fresh, matched, problems };
}

// ---------------------------------------------------------------------------------------
// Ledger rows
// ---------------------------------------------------------------------------------------

/** The identity prefix of the rows written for one order: `aviva-note:<plan>:<order>` or `aviva-history:<plan>:<order>`. */
export function avivaOrderPrefix(trade: Pick<AvivaNoteTrade, "planNumber" | "orderReference" | "history">): string {
  return `${trade.history ? "aviva-history" : "aviva-note"}:${trade.planNumber}:${trade.orderReference}`;
}

/**
 * Ledger rows for confirmed trades under the rule for a source without a cash record. A trade's
 * legs are at fixed seconds after noon UTC of its execution day (a deposit at noon, the trade one
 * second later, a fee or withdrawal two seconds after noon), whatever else is loaded and whichever
 * cash rule applies: noon is the same calendar day in every zone the ledger is read in, and a time
 * that depends on nothing but the trade itself stays the same across runs that load different
 * sets of trades or under a changed cash rule.
 *
 * With `internalCash` the plan is treated as paying nothing out (`internal-cash.ts`): the
 * trades of a switch the profile names get no cash row, and every other sale pays a charge,
 * so it is followed by a fee in place of a withdrawal. `incompleteSwitches` lists the switches
 * some of whose named trades were among `trades` and some not; the loader looks for the rest in
 * the ledger.
 */
/** Each leg's second after noon: the cash leg before the trade, the trade, the cash leg after it. */
const LEG_SECOND = { deposit: 0, buy: 1, sell: 1, fee: 2, withdrawal: 2 } as const;

export function avivaNoteTransactions(
  trades: Array<AvivaNoteTrade & { isin: string; file?: string }>,
  options: { account: CanonicalAccount; funds: Record<string, AvivaNoteFundHint>; internalCash?: InternalCashOptions }
): { transactions: CanonicalTransaction[]; incompleteSwitches: Array<{ note: string; missing: SwitchTrade[] }> } {
  const internalCash = createInternalCash(options.internalCash, { currency: "GBP" });
  const ordered = [...trades].sort((a, b) => a.executedOn.localeCompare(b.executedOn) || a.orderReference.localeCompare(b.orderReference));
  const transactions: CanonicalTransaction[] = [];
  for (const trade of ordered) {
    const name = options.funds[trade.isin]?.name ?? trade.name;
    const instrument: InstrumentIdentity = { isin: trade.isin, name, figi: options.funds[trade.isin]?.figi, currency: "GBP", assetType: "fund" };
    // A history row keeps its own prefix, so a confirmation for the same order that turns up
    // later is matched to it by the order the row records.
    const id = avivaOrderPrefix(trade);
    const evidence = trade.history ? "Transaction history" : "Confirmation";
    const priced = trade.history ? "the history's value over its units" : "the confirmed price";
    const emit = (leg: "deposit" | "buy" | "sell" | "fee" | "withdrawal", fields: Pick<CanonicalTransaction, "type" | "amount" | "description"> & Partial<CanonicalTransaction>, rule: string) => {
      transactions.push({
        source: TransactionSource.CSV,
        account: options.account,
        tradeDate: new Date(Date.parse(`${trade.executedOn}T12:00:00Z`) + LEG_SECOND[leg] * 1000),
        currency: "GBP",
        fees: "0",
        taxes: "0",
        externalId: `${id}:${leg}`,
        metadata: trade.history
          ? {
              avivaHistory: {
                orderReference: trade.orderReference,
                shownOn: trade.history.shownOn,
                executedOn: trade.executedOn,
                code: trade.history.code,
                name: trade.name,
                price: "value over units, to four places",
                file: trade.file ?? null,
                row: trade.line,
                rule
              }
            }
          : {
              avivaNote: {
                orderReference: trade.orderReference,
                executedAt: trade.executedAt,
                settlesOn: trade.settlesOn,
                orderType: trade.orderType,
                name: trade.name,
                file: trade.file ?? null,
                line: trade.line,
                rule
              }
            },
        ...fields
      });
    };
    const trading = { quantity: trade.units.toFixed(), price: trade.price.toFixed(), instrument };
    const leg = internalCash.legFor({ date: trade.executedOn, fund: trade.isin, side: trade.side, value: trade.value, currency: "GBP" });
    if (trade.side === "BUY") {
      if (leg.kind === "EXTERNAL") {
        emit(
          "deposit",
          { type: TransactionType.DEPOSIT, amount: trade.value.toFixed(2), description: `Contribution funding the purchase of ${name}` },
          `${evidence} has no cash record: deposit of the purchase cost, then the purchase`
        );
      }
      emit(
        "buy",
        { type: TransactionType.BUY, amount: trade.value.negated().toFixed(2), description: `Buy ${name}`, ...trading },
        leg.kind === "SWITCH" ? `Purchase at ${priced}, paid for by the sale in the same switch, so no deposit: ${leg.note}` : `Purchase at ${priced}`
      );
    } else {
      emit(
        "sell",
        { type: TransactionType.SELL, amount: trade.value.toFixed(2), description: `Sell ${name}`, ...trading },
        leg.kind === "SWITCH"
          ? `Sale at ${priced}; the proceeds stay in the account and pay for the purchases in the same switch, so no withdrawal: ${leg.note}`
          : `Sale at ${priced}`
      );
      if (leg.kind === "CHARGE") {
        emit(
          "fee",
          { type: TransactionType.FEE, amount: trade.value.negated().toFixed(2), description: `Charge paid by the sale of ${name}` },
          "The plan pays nothing out: a sale that is not part of a switch pays a charge, so the sale, then a fee for its proceeds"
        );
      } else if (leg.kind === "EXTERNAL") {
        emit(
          "withdrawal",
          { type: TransactionType.WITHDRAWAL, amount: trade.value.negated().toFixed(2), description: `Proceeds of the ${name} sale leaving the account` },
          `${evidence} has no cash record: the sale, then a withdrawal of its proceeds`
        );
      }
    }
  }
  return { transactions, incompleteSwitches: internalCash.incomplete() };
}

/**
 * The plan's profile: the same file the Aviva statement importer reads (`avivaProfileSchema`,
 * docs/importers/aviva-pension.md), in the predecessor's format, with `internalCash` read here
 * (`internal-cash.ts`); a statement has the plan's cash rows and ignores it. `institutionName` is
 * accepted and not used: the catalogue's name is shown.
 */
export const avivaContractNoteProfileSchema = avivaProfileSchema.extend({ internalCash: internalCashSchema.optional() });

export type AvivaContractNoteProfile = z.infer<typeof avivaContractNoteProfileSchema>;

/** One file's text: a confirmation as `readStatementText` returned it, or the history JSON as read. */
export type AvivaTradeFile = { filename: string; text: string; extraction: Record<string, string> };

export type CheckedAvivaTrade = AvivaNoteTrade & { isin: string; file: string };

export type CheckedAvivaTrades = {
  profile: AvivaContractNoteProfile;
  account: CanonicalAccount;
  /** The ledger account key (`<institution slug>:<durable key>`). */
  accountKey: string;
  /** True when the trades come from a transcribed transaction history, not confirmations. */
  fromHistory: boolean;
  files: AvivaTradeFile[];
  /** One per order, oldest first (then by order reference). */
  trades: CheckedAvivaTrade[];
  /** History orders whose fund does not say how the page's date relates to the execution date. */
  undatedOrders: Set<string>;
  /** History orders whose execution date the lag may have put on the wrong day (a bank holiday in the way), with why. */
  uncertainDates: Map<string, string>;
  /** Everything that stops the trades from being loaded; empty when they may be. */
  problems: string[];
};

function checkProfile(profile: AvivaContractNoteProfile): { account: CanonicalAccount; problems: string[] } {
  const problems: string[] = [];
  const { institutionName: _institutionName, ...account } = profile.account;
  void _institutionName;
  if (account.institutionSlug !== AVIVA_INSTITUTION_SLUG) {
    problems.push(`the profile's institutionSlug is "${account.institutionSlug}"; an Aviva workplace pension belongs to the catalogue institution "${AVIVA_INSTITUTION_SLUG}"`);
  }
  if (account.currency !== "GBP") problems.push(`the profile's currency is ${account.currency}; the plan's trades are in GBP`);
  for (const [isin, fund] of Object.entries(profile.funds)) {
    if (!isIsin(isin)) problems.push(`the profile's fund ${isin} is not a valid ISIN (its check digit does not agree)`);
    if (!isInstrumentName(fund.name) || fund.name !== fund.name.trim()) {
      problems.push(`the profile's name for fund ${isin} is longer than ${MAX_INSTRUMENT_NAME_LENGTH} characters, contains control characters, or starts or ends with a space`);
    }
    if (fund.figi !== undefined && !isValidFigi(fund.figi)) problems.push(`the profile's FIGI for fund ${isin} is not a FIGI (twelve upper-case letters and digits whose check digit agrees)`);
  }
  if (profile.internalCash) {
    if (account.accountType !== AccountType.PENSION) problems.push(`the profile has internalCash, which says the plan pays nothing out, but its accountType is ${account.accountType}, not PENSION`);
    try {
      createInternalCash(profile.internalCash, { currency: "GBP" });
    } catch (error) {
      problems.push(`the profile's internalCash: ${error instanceof Error ? error.message : "unreadable"}`);
    }
  }
  return { account, problems };
}

function byExecution(a: CheckedAvivaTrade, b: CheckedAvivaTrade): number {
  return a.executedOn.localeCompare(b.executedOn) || a.orderReference.localeCompare(b.orderReference);
}

/** Everything a confirmation prints about a trade, for comparing two copies of one order. */
function printedRecord(trade: CheckedAvivaTrade): string {
  return JSON.stringify([
    trade.planNumber,
    trade.isin,
    trade.side,
    trade.units.toFixed(),
    trade.price.toFixed(),
    trade.value.toFixed(2),
    trade.executedOn,
    trade.executedAt,
    trade.settlesOn,
    trade.orderType,
    trade.sedol,
    trade.printedIsin
  ]);
}

/**
 * The offline check of trade confirmations: each file read, each trade's plan and fund matched
 * to the profile, and an order that appears twice must agree in everything printed. Reads
 * nothing but its arguments.
 */
export function checkAvivaContractNotes(files: AvivaTradeFile[], profile: AvivaContractNoteProfile): CheckedAvivaTrades {
  const { account, problems } = checkProfile(profile);
  if (!files.length) problems.push("no confirmations");
  const names = new Set<string>();
  for (const { filename } of files) {
    if (names.has(filename)) problems.push(`two files are named ${filename}; the stored evidence names each file, so give them different names`);
    names.add(filename);
  }
  const byReference = new Map<string, CheckedAvivaTrade>();
  for (const { filename, text } of files) {
    const parsed = parseAvivaContractNote(text);
    for (const problem of parsed.problems) problems.push(`${filename}: ${problem}`);
    for (const trade of parsed.trades) {
      if (trade.planNumber !== profile.planNumber) {
        problems.push(`${filename}: order ${trade.orderReference} is for plan ${trade.planNumber}, not ${profile.planNumber}`);
        continue;
      }
      const isin = avivaNoteFundIsin(trade, profile.funds);
      if (!isin) {
        const ids = [trade.sedol && `SEDOL ${trade.sedol}`, trade.printedIsin && `ISIN ${trade.printedIsin}`].filter(Boolean).join(", ");
        problems.push(`${filename}: order ${trade.orderReference}: "${trade.name}"${ids ? ` (${ids})` : ""} matches no one fund in the profile, or its identifiers disagree`);
        continue;
      }
      const checked = { ...trade, isin, file: filename };
      const seen = byReference.get(trade.orderReference);
      if (seen) {
        if (printedRecord(seen) !== printedRecord(checked)) problems.push(`order ${trade.orderReference} is in ${seen.file} and ${filename} with different details`);
        continue;
      }
      byReference.set(trade.orderReference, checked);
    }
  }
  return {
    profile,
    account,
    accountKey: `${account.institutionSlug}:${account.durableKey}`,
    fromHistory: false,
    files,
    trades: [...byReference.values()].sort(byExecution),
    undatedOrders: new Set(),
    uncertainDates: new Map(),
    problems
  };
}

/**
 * The offline check of a transcribed transaction history: the file read and validated, its plan
 * and every fund matched to the profile, and each row's name checked against the fund its code
 * selects. Reads nothing but its arguments.
 */
export function checkAvivaTransactionHistory(file: AvivaTradeFile, profile: AvivaContractNoteProfile): CheckedAvivaTrades {
  const { account, problems } = checkProfile(profile);
  const trades: CheckedAvivaTrade[] = [];
  const undatedOrders = new Set<string>();
  const uncertainDates = new Map<string, string>();
  let input: unknown;
  let readable = true;
  try {
    input = JSON.parse(file.text);
  } catch {
    readable = false;
    problems.push(`${file.filename}: not JSON`);
  }
  if (readable) {
    const parsed = parseAvivaTransactionHistory(input);
    for (const problem of parsed.problems) problems.push(`${file.filename}: ${problem}`);
    if (parsed.planNumber && parsed.planNumber !== profile.planNumber) problems.push(`${file.filename}: is for plan ${parsed.planNumber}, not ${profile.planNumber}`);
    for (const trade of parsed.trades) {
      if (!profile.funds[trade.isin]) {
        problems.push(`${file.filename}: order ${trade.orderReference}: fund ${trade.isin} (${trade.history.code}) is not in the profile`);
        continue;
      }
      const named = fundsByName(trade.name, profile.funds);
      if (named.length && !named.includes(trade.isin)) {
        problems.push(`${file.filename}: order ${trade.orderReference}: the name "${trade.name}" is the profile's fund ${named.join(", ")}, but its code ${trade.history.code} is fund ${trade.isin}`);
        continue;
      }
      if (!trade.executionDateKnown) undatedOrders.add(trade.orderReference);
      if (trade.executionDateUncertain) uncertainDates.set(trade.orderReference, trade.executionDateUncertain);
      const { executionDateKnown: _known, executionDateUncertain: _uncertain, ...rest } = trade;
      void _known;
      void _uncertain;
      trades.push({ ...rest, file: file.filename });
    }
  }
  return {
    profile,
    account,
    accountKey: `${account.institutionSlug}:${account.durableKey}`,
    fromHistory: true,
    files: [file],
    trades: trades.sort(byExecution),
    undatedOrders,
    uncertainDates,
    problems
  };
}
