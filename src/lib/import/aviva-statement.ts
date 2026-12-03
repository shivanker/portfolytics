import { AccountType, TransactionSource, TransactionType } from "@prisma/client";
import { z } from "zod";
import { Decimal } from "@/lib/decimal";
import { STORED_DECIMAL_PLACES } from "@/lib/import/formats/values";
import { MAX_FILE_LINES, MAX_INFLATED_BYTES } from "@/lib/import/limits";
import { isFigi, isInstrumentName, isIsin, MAX_INSTRUMENT_NAME_LENGTH } from "@/lib/ledger/identifiers";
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
 * The statement then checks itself: the rows must add up to its summary (payments in,
 * charges, interest), the trades must equal their cash rows, and the holdings table must add
 * up to the closing value. A statement lists no opening holdings, so units and cash are
 * checked across statements by `checkAvivaStatementChain`. Anything this reader does not
 * recognise, and any identifier or figure the ledger's boundary rules would not accept (an ISIN
 * whose check digit disagrees, a name that is not a security name, more than twelve decimal
 * places, a date that is not a calendar date), is reported as a problem, never skipped or
 * repaired silently.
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
  statement: { planNumber: string; from: string; to: string };
  opening: Decimal;
  closing: Decimal;
  transactions: CanonicalTransaction[];
  /** Units bought less units sold in the period, per fund. */
  unitMovements: Array<{ isin: string; name: string; units: Decimal }>;
  /** The holdings table at the end of the period. */
  holdings: Array<{ isin: string; name: string; units: Decimal; price: Decimal; value: Decimal }>;
  /** Cash in less cash out over the period's rows, and the cash the holdings table reports. */
  cash: { movement: Decimal; reported: Decimal };
  /** Rows read but not turned into ledger rows, by reason. */
  ignored: Record<string, number>;
  /** Anything that stops the statement from being trusted as a complete record. */
  problems: string[];
};

const ZERO = new Decimal(0);
const PENNY = new Decimal("0.01");
const MONTHS = ["january", "february", "march", "april", "may", "june", "july", "august", "september", "october", "november", "december"];

const BALANCE_LINE = /(?:Total amount of money in your pension plan on|Value of your account at)\s+(\d{1,2} [A-Za-z]+ \d{4})\s+£(-?[\d,]+\.\d\d)/;
const PLAN_NUMBER = /(?:Account number|plan number is)\W+([A-Z]{2}\d{6,})/;
const TRADE_LINE =
  /\b(buy|sell)\s+Best\s+(\d\d\/\d\d\/\d{4})\s+(.*?)\s*\b([A-Z]{2}[0-9A-Z]{9}\d)\s+(-?[\d,]+(?:\.\d+)?)\s+(-?[\d,]+(?:\.\d+)?)\s+(-?[\d,]+(?:\.\d+)?)\s+(-?[\d,]+(?:\.\d+)?)\s*$/i;
const CASH_LINE = /^\s*(\d\d\/\d\d\/\d{4})\s+(.+?)\s+(-?£[\d,]+\.\d\d)\s*$/;
/** The older layout: paid in or out, then the running balance, without pound signs. */
const CASH_LINE_WITH_BALANCE = /^\s*(\d\d\/\d\d\/\d{4})\s+(.+?)\s+(-?[\d,]+\.\d\d)\s+(-?[\d,]+\.\d\d)\s*$/;
const HOLDING_LINE = /^\s*(\S.*?)\s+(-?[\d,]+\.\d+)\s+([\d,]+\.\d+)p\s+(-?£[\d,]+\.\d\d)\s*$/;
const CASH_HOLDING_WITHOUT_UNITS = /^\s*Cash\s+(-?£[\d,]+\.\d\d)\s*$/;
const STARTS_WITH_DATE = /^\s*\d\d\/\d\d\/\d{4}\s/;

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

/**
 * Units times price against the stated value. It is a check that the columns were read
 * right, not an accounting check: Aviva rounds units to three or four places and prices to
 * a hundredth of a penny, which moves a large trade by a few pence. The value is what moved.
 */
function priceGivesValue(units: Decimal, price: Decimal, value: Decimal): boolean {
  const slack = Decimal.max("0.02", value.abs().mul("0.0001"));
  return units.mul(price).minus(value).abs().lte(slack);
}

function decimal(text: string): Decimal {
  return new Decimal(text.replace(/[£,]/g, ""));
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

/** Letters and digits only, so a name compares the same however the PDF spaced or hyphenated it. */
function squash(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]/g, "");
}

/** The first figure after a label, e.g. "Charges this year  £12.34". */
function summaryFigure(lines: string[], label: RegExp): Decimal | null {
  for (const line of lines) {
    const match = label.exec(line);
    if (match) return decimal(match[1]);
  }
  return null;
}

/** One statement line with its spacing collapsed, as problems and evidence quote it. */
function compact(line: string): string {
  return line.trim().replace(/\s+/g, " ");
}

export function parseAvivaStatement(text: string, options: AvivaStatementOptions): AvivaStatementResult {
  const { account } = options;
  const lines = text.split(/\r?\n/);
  const problems: string[] = [];
  const ignored: Record<string, number> = {};
  const ignore = (reason: string) => {
    ignored[reason] = (ignored[reason] ?? 0) + 1;
  };

  const planNumber = PLAN_NUMBER.exec(text)?.[1];
  if (!planNumber) throw new Error("No plan number found: this is not an Aviva pension statement");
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

  const paidIn = summaryFigure(lines, /^\s*Payments in(?: this year)?\s+£(-?[\d,]+\.\d\d)/i);
  const paidOut = summaryFigure(lines, /^\s*Payments out(?: this year)?\s+£(-?[\d,]+\.\d\d)/i);
  const charges = summaryFigure(lines, /^\s*Charges(?: this year)?\s+£(-?[\d,]+\.\d\d)/);
  const interest = summaryFigure(lines, /^\s*Interest(?: this year)?\s+£(-?[\d,]+\.\d\d)/);
  const adjustments = summaryFigure(lines, /^\s*Adjustments(?: this year)?\s+£(-?[\d,]+\.\d\d)/);
  for (const [label, figure] of [["Payments in", paidIn], ["Payments out", paidOut], ["Charges", charges], ["Interest", interest], ["Adjustments", adjustments]] as const) {
    if (!figure) problems.push(`the summary has no "${label}" figure`);
  }
  if (paidOut && !paidOut.isZero()) problems.push(`payments out of ${paidOut.toFixed(2)} are not handled`);
  if (adjustments && !adjustments.isZero()) problems.push(`adjustments of ${adjustments.toFixed(2)} are not handled`);

  type Trade = { side: "BUY" | "SELL"; date: string; name: string; isin: string; units: Decimal; price: Decimal; value: Decimal; line: string };
  type CashRow = { kind: CashKind; date: string; amount: Decimal; description: string; line: string };
  const trades: Trade[] = [];
  const cashRows: CashRow[] = [];
  const holdingRows: Array<{ name: string; units: Decimal; price: Decimal; value: Decimal }> = [];
  let reportedCash: Decimal | null = null;

  for (const raw of lines) {
    const line = raw.trimEnd();
    const trade = TRADE_LINE.exec(line);
    if (trade) {
      const [, side, dateText, name, isin, units, pence, charge, value] = trade;
      const date = slashDate(dateText);
      if (!date) {
        problems.push(`a trade's date "${dateText}" is not a calendar date: ${compact(line)}`);
        continue;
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
      if (!decimal(charge).isZero()) problems.push(`${row.date} ${row.side} ${isin}: a trade charge of ${charge} is not handled`);
      if (!row.units.gt(0) || !row.price.gt(0) || !row.value.gt(0)) problems.push(`${row.date} ${row.side} ${isin}: units, price, and value must be positive`);
      if (!priceGivesValue(row.units, row.price, row.value)) {
        problems.push(`${row.date} ${row.side} ${isin}: ${row.units.toFixed()} units at ${row.price.toFixed()} is not ${row.value.toFixed(2)}`);
      }
      trades.push(row);
      continue;
    }
    if (/\bBest\b/.test(line) && /\b(buy|sell)\b/i.test(line)) {
      problems.push(`unreadable trade row: ${compact(line)}`);
      continue;
    }

    const cash = CASH_LINE.exec(line) ?? CASH_LINE_WITH_BALANCE.exec(line);
    if (cash) {
      const [, dateText, description, amount] = cash;
      const kind = cashKind(description.trim());
      if (!kind) {
        problems.push(`unknown kind of row: ${compact(line)}`);
        continue;
      }
      const date = slashDate(dateText);
      if (!date) {
        problems.push(`a row's date "${dateText}" is not a calendar date: ${compact(line)}`);
        continue;
      }
      cashRows.push({ kind, date, amount: decimal(amount), description: description.trim(), line: compact(line) });
      continue;
    }
    if (STARTS_WITH_DATE.test(line)) {
      if (/Balance (brought|carried) forward/.test(line)) ignore("balance brought or carried forward");
      else problems.push(`unreadable dated row: ${compact(line)}`);
      continue;
    }

    const holding = HOLDING_LINE.exec(line);
    if (holding) {
      const [, label, units, pence, value] = holding;
      // The older layout has a "fund range" column between the name and the units.
      const name = label.replace(/\s+(Select|Core) fund\b.*$/i, "").trim();
      if (/^cash$/i.test(name)) reportedCash = decimal(value);
      else holdingRows.push({ name, units: decimal(units), price: decimal(pence).div(100), value: decimal(value) });
      continue;
    }
    const cashHolding = CASH_HOLDING_WITHOUT_UNITS.exec(line);
    if (cashHolding) reportedCash = decimal(cashHolding[1]);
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

  const total = (kind: CashKind) => periodRows.filter((row) => row.kind === kind).reduce((sum, row) => sum.plus(row.amount), ZERO);
  const tradeTotal = (side: "BUY" | "SELL") => trades.filter((trade) => trade.side === side).reduce((sum, trade) => sum.plus(trade.value), ZERO);
  const expect = (what: string, rows: Decimal, statement: Decimal | null) => {
    if (statement && !rows.eq(statement)) problems.push(`${what}: the rows add up to ${rows.toFixed(2)}, the statement says ${statement.toFixed(2)}`);
  };
  expect("payments in", total("CONTRIBUTION").plus(total("TRANSFER_IN")), paidIn);
  expect("charges", total("CHARGE").negated(), charges);
  expect("interest", total("INTEREST"), interest);
  expect("purchases against their cash rows", tradeTotal("BUY"), total("BUY_CASH").negated());
  expect("sales against their cash rows", tradeTotal("SELL"), total("SELL_CASH"));
  for (const row of periodRows) {
    const positive = row.kind === "CONTRIBUTION" || row.kind === "TRANSFER_IN" || row.kind === "INTEREST" || row.kind === "SELL_CASH";
    if (positive ? !row.amount.gt(0) : !row.amount.lt(0)) problems.push(`${row.date} ${row.description}: ${row.amount.toFixed(2)} has the wrong sign`);
  }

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
    if (!priceGivesValue(row.units, row.price, row.value)) {
      problems.push(`holding "${row.name}": ${row.units.toFixed()} units at ${row.price.toFixed()} is not ${row.value.toFixed(2)}`);
    }
    if (holdings.some((holding) => holding.isin === isins[0])) problems.push(`holding "${row.name}" is listed twice`);
    holdings.push({ isin: isins[0], ...row });
  }
  const cashReported = reportedCash ?? ZERO;
  const holdingsValue = holdings.reduce((sum, holding) => sum.plus(holding.value), cashReported);
  if (!holdingsValue.eq(closing)) {
    problems.push(`the holdings add up to ${holdingsValue.toFixed(2)}, the closing value is ${closing.toFixed(2)}`);
  }

  const fundName = (isin: string) =>
    options.funds?.[isin]?.name ?? holdings.find((holding) => holding.isin === isin)?.name ?? traded.get(isin) ?? isin;
  for (const isin of traded.keys()) {
    const name = fundName(isin);
    if (!isInstrumentName(name)) problems.push(`fund ${isin}: its name is longer than ${MAX_INSTRUMENT_NAME_LENGTH} characters or contains control characters`);
    const figi = options.funds?.[isin]?.figi;
    if (figi !== undefined && !isFigi(figi)) problems.push(`fund ${isin}: the FIGI "${figi}" is not twelve upper-case letters and digits`);
  }
  const instrumentFor = (isin: string): InstrumentIdentity => ({
    isin,
    name: fundName(isin),
    figi: options.funds?.[isin]?.figi,
    currency: "GBP",
    assetType: "fund"
  });

  // Ledger rows. Noon UTC is the same calendar day in every zone the ledger is read in; one
  // second per row keeps money arriving before it is spent on the same day.
  type Pending = { date: string; order: number; facts: string; build: (tradeDate: Date, externalId: string) => CanonicalTransaction };
  const pending: Pending[] = [];
  const base = { source: TransactionSource.CSV, account, currency: "GBP", fees: "0", taxes: "0" } as const;
  const meta = (line: string, rule: string) => ({ aviva: { planNumber, statementTo: to, line, rule } });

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

  const order = new Map(pending.map((row, index) => [row, index]));
  pending.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : a.order - b.order || (order.get(a) as number) - (order.get(b) as number)));
  const emittedOnDate = new Map<string, number>();
  const occurrences = new Map<string, number>();
  const transactions = pending.map((row) => {
    const index = emittedOnDate.get(row.date) ?? 0;
    emittedOnDate.set(row.date, index + 1);
    // Identical rows happen (two equal sales on one day); a counter keeps them apart.
    const occurrence = (occurrences.get(row.facts) ?? 0) + 1;
    occurrences.set(row.facts, occurrence);
    return row.build(new Date(Date.parse(`${row.date}T12:00:00Z`) + index * 1000), `aviva:${planNumber}:${row.facts}:${occurrence}`);
  });

  const movements = new Map<string, Decimal>();
  for (const trade of trades) {
    movements.set(trade.isin, (movements.get(trade.isin) ?? ZERO).plus(trade.side === "BUY" ? trade.units : trade.units.negated()));
  }

  return {
    statement: { planNumber, from, to },
    opening,
    closing,
    transactions,
    unitMovements: [...movements.entries()].map(([isin, units]) => ({ isin, name: fundName(isin), units })),
    holdings,
    cash: { movement: periodRows.reduce((sum, row) => sum.plus(row.amount), ZERO), reported: cashReported },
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
      problems.push(`${current.statement.to}: cash comes to ${cash.toFixed(2)} from the rows, the statement holds ${current.cash.reported.toFixed(2)}`);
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
 *     "planNumber": "AB1234567",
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
    planNumber: z.string().min(1),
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
    if (parsed.statement.planNumber !== profile.planNumber) {
      problems.push(`${file.filename} is a statement of plan ${parsed.statement.planNumber}, not of ${profile.planNumber}`);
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
