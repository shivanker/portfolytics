/**
 * Any broker's transaction CSV with a header row: the fallback when no broker's own format
 * matches.
 *
 * - Detection (`possible`, never certain): the header has a date column, an action or type
 *   column, and an amount column, under the names in `fieldAliases` (`src/lib/import/csv.ts`).
 * - Account: the file does not name it, so the user chooses an account of any institution, or a
 *   new one.
 * - Mapping: the action's words decide the type (buy, sell, deposit, withdrawal, dividend,
 *   interest, fee or commission, tax). The amount column is the net cash moved (fees and taxes
 *   already inside it), signed by the type: out for buys, withdrawals, fees, and taxes; in for
 *   the rest. Its currency is the amount-currency column, else the price currency, else the
 *   account's. A fee or tax column is the breakdown only. The price is kept only when it is in
 *   the amount's currency. Dates are `YYYY-MM-DD` (optionally with a UTC time) or `DD/MM/YYYY`.
 * - Held out, with reasons: an action that is not one of those words, transfers, vests, and
 *   splits (they need a market value or a ratio the file does not give; record them as a
 *   correction), a trade without a positive quantity or an instrument, and any cell that cannot
 *   be read.
 * - Identity: the id column when there is one (numbered `#2`, `#3` if it repeats), otherwise the
 *   row's facts and its occurrence among rows with the same identity facts (the day, not the
 *   instant: `numberOccurrences`).
 * - No self-check and no evidence.
 */
import { TransactionSource, TransactionType } from "@prisma/client";
import { Decimal } from "@/lib/decimal";
import { fieldAliases, inferType } from "@/lib/import/csv";
import { checkInstrumentText } from "@/lib/ledger/identifiers";
import type { CanonicalTransaction } from "@/lib/ledger/types";
import { CellError, RowHeldOut, cellCountReason, cellDecimal, currencyCell, heldOutReason, STORED_DECIMAL_PLACES, csvHeader, decimalString, numberOccurrences, occurrenceCounter, readCsv, ukDate, utcTime } from "./values";
import { StatementFormatError, type HeldOutRow, type ParsedStatement, type StatementFormat } from "./types";

export const GENERIC_CSV_PROVIDER = "generic-csv";

type Field = keyof typeof fieldAliases;

const SUPPORTED = new Set<TransactionType>([
  TransactionType.BUY,
  TransactionType.SELL,
  TransactionType.DEPOSIT,
  TransactionType.WITHDRAWAL,
  TransactionType.DIVIDEND,
  TransactionType.INTEREST,
  TransactionType.FEE,
  TransactionType.TAX
]);

function columnIndexes(header: string[]): Partial<Record<Field, number[]>> {
  const out: Partial<Record<Field, number[]>> = {};
  for (const field of Object.keys(fieldAliases) as Field[]) {
    const indexes: number[] = [];
    for (const alias of fieldAliases[field]) {
      const index = header.findIndex((column) => column.trim().toLowerCase() === alias);
      if (index !== -1 && !indexes.includes(index)) indexes.push(index);
    }
    if (indexes.length) out[field] = indexes;
  }
  return out;
}

function hasCore(columns: Partial<Record<Field, number[]>>): boolean {
  return Boolean(columns.date && columns.action && columns.total);
}

/** Types that bring cash in: a negative amount contradicts them. */
const INFLOW = new Set<TransactionType>([TransactionType.DEPOSIT, TransactionType.SELL, TransactionType.DIVIDEND]);
/** Types that take cash out: written negative, or positive in a file that writes every outflow as a positive amount. */
const OUTFLOW = new Set<TransactionType>([TransactionType.BUY, TransactionType.WITHDRAWAL, TransactionType.FEE, TransactionType.TAX]);
const NOUN: Partial<Record<TransactionType, string>> = {
  [TransactionType.DEPOSIT]: "deposit",
  [TransactionType.SELL]: "sale",
  [TransactionType.DIVIDEND]: "dividend",
  [TransactionType.BUY]: "purchase",
  [TransactionType.WITHDRAWAL]: "withdrawal",
  [TransactionType.FEE]: "fee",
  [TransactionType.TAX]: "tax"
};
/** Actions that undo an earlier movement; their sign cannot be told from the action word. */
const REVERSAL = /\b(refund(ed)?|revers(al|ed|e)|rebate|cancel(led|lation)?|correction)\b/i;

/**
 * The signed amount of a row: the cell as written when its sign agrees with the action, an outflow
 * written as a positive amount negated only when the file writes every outflow that way, and
 * interest as written (it runs both ways). A sign that contradicts the action holds the row out;
 * nothing is flipped (review 2, finding 5).
 */
function directedAmount(type: TransactionType, total: Decimal, cell: string, column: string, outflowsNegative: boolean): Decimal {
  if (type === TransactionType.INTEREST || total.isZero()) return total.isZero() ? new Decimal(0) : total;
  const noun = NOUN[type] ?? type.toLowerCase();
  if (INFLOW.has(type)) {
    if (total.isNegative()) {
      throw new RowHeldOut(`${column} "${cell}" is negative, but a ${noun} brings cash in. The importer never changes a sign: if the row reverses a ${noun}, record it as a correction.`);
    }
    return total;
  }
  if (total.isNegative()) return total;
  if (outflowsNegative) {
    throw new RowHeldOut(
      `${column} "${cell}" is positive, but a ${noun} takes cash out and this file writes cash out as negative amounts. The importer never changes a sign: if the row is a refund, record it as a correction.`
    );
  }
  return total.negated();
}

function readDate(value: string, column: string): Date {
  return value.includes("/") ? ukDate(value, column) : utcTime(value, column);
}

/** Field names as a user knows them, for refusals. */
const FIELD_LABEL: Record<Field, string> = {
  action: "the action",
  date: "the date",
  id: "the reference",
  isin: "the ISIN",
  symbol: "the symbol",
  name: "the name",
  quantity: "the quantity",
  price: "the price",
  priceCurrency: "the price's currency",
  total: "the amount",
  totalCurrency: "the amount's currency",
  fees: "fees",
  taxes: "taxes"
};

/**
 * Refuses a file with two columns for one field (`Total` and `Value`, say): reading the second
 * when the first is empty would mix two figures without saying so (review 2, finding 10).
 */
function refuseRepeatedFields(header: string[], columns: Partial<Record<Field, number[]>>) {
  for (const [field, indexes] of Object.entries(columns) as Array<[Field, number[]]>) {
    if (indexes.length > 1) {
      throw new StatementFormatError(
        `The file has more than one column for ${FIELD_LABEL[field]} (${indexes.map((index) => header[index]).join(", ")}). Remove all but one, so the importer never has to choose between them.`
      );
    }
  }
}

const SLASH_DATE = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/;
const realDate = (y: number, m: number, d: number) => {
  const date = new Date(Date.UTC(y, m - 1, d));
  return date.getUTCFullYear() === y && date.getUTCMonth() === m - 1 && date.getUTCDate() === d;
};

/**
 * Slash dates are read day first (`DD/MM/YYYY`). A file in which any slash date can only be read
 * month first is refused: its other dates would be read with day and month swapped wherever the
 * day is twelve or less, and nothing would notice (review 2, finding 10).
 */
function refuseMonthFirstDates(dates: Array<string | undefined>) {
  for (const text of dates) {
    const match = SLASH_DATE.exec((text ?? "").trim());
    if (!match) continue;
    const [first, second, year] = [Number(match[1]), Number(match[2]), Number(match[3])];
    if (!realDate(year, second, first) && realDate(year, first, second)) {
      throw new StatementFormatError(
        `The date ${text!.trim()} can only be read month first, but the importer reads slash dates day first (DD/MM/YYYY) and cannot tell which order the file's other dates use. Export the file with dates written YYYY-MM-DD, or day first.`
      );
    }
  }
}

export const genericCsv: StatementFormat = {
  id: "generic-csv",
  label: "Generic transactions CSV",
  provider: GENERIC_CSV_PROVIDER,
  identifiesAccount: false,
  institutionSlug: null,
  defaultTimeZone: null,

  detect(content) {
    const header = csvHeader(content);
    if (!header || !hasCore(columnIndexes(header))) return null;
    return { confidence: "possible", reason: "The header has a date, an action, and an amount column." };
  },

  parse(content, options): ParsedStatement {
    const account = options.account;
    if (!account) throw new StatementFormatError("Choose the account this file belongs to.");
    const { header, rows } = readCsv(content);
    const columns = columnIndexes(header);
    if (!hasCore(columns)) throw new StatementFormatError("The file needs a date, an action (or type), and an amount column.");
    refuseRepeatedFields(header, columns);
    const used = new Set(Object.values(columns).flat());
    const notes = header.filter((name, index) => name && !used.has(index)).map((name) => `Column not read: ${name}.`);

    const transactions: CanonicalTransaction[] = [];
    const heldOut: HeldOutRow[] = [];
    const ids = occurrenceCounter();
    const getter = (cells: string[]) => (field: Field): string | undefined => {
      const index = columns[field]?.[0];
      const value = index === undefined ? "" : (cells[index] ?? "").trim();
      return value === "" ? undefined : value;
    };
    refuseMonthFirstDates(rows.map(({ cells }) => getter(cells)("date")));
    // How the file writes cash out: when any outflow row is negative, every outflow must be.
    let outflowsNegative = false;
    let outflowsPositive = false;
    for (const { cells } of rows) {
      const get = getter(cells);
      const type = inferType(get("action"));
      if (!OUTFLOW.has(type) || REVERSAL.test(get("action") ?? "")) continue;
      const cell = get("total") ?? "";
      if (/^-\d/.test(cell)) outflowsNegative = true;
      else if (/^\+?\d/.test(cell) && !/^\+?0*(\.0*)?$/.test(cell)) outflowsPositive = true;
    }

    for (const { line, cells } of rows) {
      const get = getter(cells);
      const label = (field: Field) => header[(columns[field] ?? [0])[0]] ?? field;
      const hold = (reason: string) => heldOut.push({ location: `line ${line}`, reason, text: cells.join(", ") });
      if (cells.length !== header.length) {
        hold(cellCountReason(cells.length, header.length));
        continue;
      }
      try {
        const action = get("action");
        if (action && REVERSAL.test(action)) {
          hold(`The action "${action}" reverses or refunds an earlier movement, which the importer does not record from a generic CSV. Record it as a correction.`);
          continue;
        }
        const type = inferType(action);
        if (type === TransactionType.UNKNOWN) {
          hold(`The action "${action ?? ""}" is not recognised (an action must say buy, sell, deposit, withdrawal, dividend, interest, fee, or tax).`);
          continue;
        }
        if (!SUPPORTED.has(type)) {
          hold("Transfers, vests, and splits are not imported from a generic CSV: they need a market value or a ratio the file does not give. Record them as a correction.");
          continue;
        }
        const dateText = get("date");
        if (!dateText) throw new CellError("The date is empty");
        const tradeDate = readDate(dateText, label("date"));
        const total = cellDecimal(get("total"), label("total"));
        if (total === null) throw new CellError("The amount is empty");
        const priceCurrency = currencyCell(get("priceCurrency"));
        // The amount's currency is its own column's, else the account's; never the price's (review 2, finding 10).
        let currency = currencyCell(get("totalCurrency"));
        if (!currency) {
          const accountCurrency = currencyCell(account.currency);
          if (priceCurrency && priceCurrency !== accountCurrency && !(priceCurrency === "GBX" && accountCurrency === "GBP")) {
            throw new RowHeldOut(
              `The price is in ${priceCurrency} and the file gives no currency for the amount, which may then be in ${priceCurrency} or in the account's ${accountCurrency || "currency"}; add an amount currency column. The row is not imported.`
            );
          }
          if (!accountCurrency) throw new RowHeldOut("The file gives no currency for the amount and the account has none; add an amount currency column. The row is not imported.");
          currency = accountCurrency;
        }
        if (!/^[A-Z]{3}$/.test(currency)) throw new CellError(`The currency "${currency}" is not a currency code`);
        const trade = type === TransactionType.BUY || type === TransactionType.SELL;
        const instrumentRow = trade || type === TransactionType.DIVIDEND;
        const text = checkInstrumentText(instrumentRow ? { symbol: get("symbol"), isin: get("isin"), name: get("name") } : {});
        if (!text.ok) throw new CellError(text.reason);
        const { symbol, isin, name } = text;
        if (instrumentRow && !symbol && !isin) throw new CellError("The row names no instrument (no symbol or ISIN)");
        const quantity = cellDecimal(get("quantity"), label("quantity"));
        if (trade && (quantity === null || !quantity.gt(0))) throw new CellError("A trade needs a positive quantity");
        const quotedPrice = cellDecimal(get("price"), label("price"));
        let price: Decimal | null = null;
        if (trade && quotedPrice !== null) {
          if (priceCurrency === "" || priceCurrency === currency) price = quotedPrice;
          else if (priceCurrency === "GBX" && currency === "GBP") {
            // Pence of a pounds amount: dividing by 100 is definitional.
            price = quotedPrice.div(100);
            if (price.decimalPlaces() > STORED_DECIMAL_PLACES) {
              throw new CellError(`${label("price")} in pounds (${get("price")} GBX divided by 100) has more than ${STORED_DECIMAL_PLACES} decimal places, which the ledger cannot store exactly`);
            }
          }
        }
        const fees = cellDecimal(get("fees"), label("fees"))?.abs() ?? new Decimal(0);
        const taxes = cellDecimal(get("taxes"), label("taxes"))?.abs() ?? new Decimal(0);
        const amount = directedAmount(type, total, get("total") ?? "", label("total"), outflowsNegative);
        const signedQuantity = trade ? (type === TransactionType.SELL ? quantity!.abs().negated() : quantity!.abs()) : null;

        const id = get("id");
        const externalId = id ? (() => {
          const n = ids(id);
          return n > 1 ? `${id}#${n}` : id;
        })() : undefined;

        transactions.push({
          source: TransactionSource.CSV,
          account,
          type,
          tradeDate,
          currency,
          quantity: signedQuantity === null ? null : decimalString(signedQuantity),
          price: price === null ? null : decimalString(price),
          amount: decimalString(amount),
          fees: decimalString(fees),
          taxes: decimalString(taxes),
          externalId,
          description: action,
          instrument: instrumentRow
            ? {
                name,
                symbol,
                isin,
                currency: priceCurrency || currency,
                // No broker-scoped alias: a generic file is assembled by its user, not exported by the
                // broker, so its symbol is a canonical symbol only and never claims the broker's own
                // name for an instrument in the shared catalogue (review 2, finding 2).
                aliases: []
              }
            : undefined,
          metadata: { csv: { line, columns: Object.fromEntries(header.map((column, index) => [column, cells[index] ?? ""])) } }
        });
      } catch (error) {
        if (!(error instanceof CellError)) throw error;
        hold(heldOutReason(error));
      }
    }

    if (outflowsPositive && !outflowsNegative) notes.push("This file writes buys, withdrawals, fees, and taxes as positive amounts; they are recorded as cash out.");
    numberOccurrences(transactions);
    transactions.sort((a, b) => a.tradeDate.getTime() - b.tradeDate.getTime());
    return {
      format: "generic-csv",
      accounts: [account],
      transactions,
      heldOut,
      notes,
      period: null,
      evidence: [],
      periodTotals: [],
      opening: [],
      check: null
    };
  }
};
