/**
 * Trading 212 history exports (CSV): app or web, Menu → History → Export, with Orders,
 * Dividends, Transactions, and Interest ticked. Each export covers at most twelve months.
 *
 * - Detection: a header with `Action`, `Time` (or `Time (UTC)`), `No. of shares`, and
 *   `Price / share`.
 * - Account: the file does not name it, so the user chooses a Trading 212 account (or a new
 *   one). The ledger account key is the chosen account's.
 * - Mapping. `Total` is the cash that moved, in `Currency (Total)` (the account currency), with
 *   every fee and tax already inside it; it becomes `amount`, signed by the action, in that
 *   currency. The fee columns (`Currency conversion fee`, `Transaction fee`, `Finra fee`,
 *   `Charge amount`, `Deposit fee`) are the `fees` breakdown and the tax columns
 *   (`Stamp duty reserve tax`, `Stamp duty`, `French transaction tax`, and a dividend's
 *   `Withholding tax`) the `taxes` breakdown, each only when it is in the same currency as
 *   `Total`; a breakdown in another currency stays in the row's metadata.
 *     buy actions (`Market buy`, `Limit buy`, `Stop buy`, `Stop limit buy`) → BUY
 *     sell actions (the same four with `sell`) → SELL
 *     `Deposit` → DEPOSIT, `Withdrawal` → WITHDRAWAL
 *     `Dividend (...)` → DIVIDEND (net of withholding tax, as paid)
 *     `Interest on cash`, `Lending interest` → INTEREST
 *   `Price / share` is in the instrument's currency. It is the row's `price` when that is the
 *   `Total` currency, or pence (`GBX`) of a pounds total (divided by 100, which is definitional);
 *   otherwise `price` is left empty and the quoted price and `Exchange rate` stay in metadata,
 *   because no price in the cash currency was reported. The cash never needs converting: every
 *   amount is already in the account currency.
 * - Held out, with reasons: stock split rows, currency conversions, card spending, dividends
 *   that are a tax, a return of capital, or negative, any other action, and any row whose time,
 *   number, or currency cannot be read.
 * - Identity: the export's `ID` (numbered `#2`, `#3` if it repeats within the file); a row
 *   without one (dividends) is identified by its facts and its occurrence among rows with the
 *   same identity facts (the day, not the instant: `numberOccurrences`), so a later export that
 *   overlaps adds only new rows.
 * - No self-check and no evidence: the export states no balances.
 */
import { TransactionSource, TransactionType } from "@prisma/client";
import { Decimal } from "@/lib/decimal";
import { checkInstrumentText } from "@/lib/ledger/identifiers";
import type { CanonicalTransaction } from "@/lib/ledger/types";
import { CellError, RowHeldOut, cellCountReason, cellDecimal, currencyCell, heldOutReason, STORED_DECIMAL_PLACES, csvHeader, decimalString, numberOccurrences, occurrenceCounter, readCsv, utcTime } from "./values";
import { StatementFormatError, type HeldOutRow, type ParsedStatement, type StatementFormat } from "./types";

export const TRADING212_INSTITUTION = "trading212";
export const TRADING212_PROVIDER = "trading212-csv";

const BUY = /^(market|limit|stop|stop limit) buy$/i;
const SELL = /^(market|limit|stop|stop limit) sell$/i;
const FEE_COLUMNS = ["Currency conversion fee", "Transaction fee", "Finra fee", "Charge amount", "Deposit fee"];
const TAX_COLUMNS = ["Stamp duty reserve tax", "Stamp duty", "French transaction tax"];
/** Columns read, or knowingly left (descriptive, or Trading 212's own figures such as Result). */
const KNOWN = new Set([
  "Action", "Time", "Time (UTC)", "ISIN", "Ticker", "Name", "Notes", "ID", "No. of shares", "Price / share",
  "Currency (Price / share)", "Exchange rate", "Result", "Currency (Result)", "Total", "Currency (Total)",
  "Withholding tax", "Currency (Withholding tax)", "Merchant name", "Merchant category"
]);

const HELD_OUT_ACTIONS: Array<[RegExp, string]> = [
  [/^stock split (open|close)$/i, "Trading 212 records a stock split as a closing and an opening row. Splits are not imported from this file yet; record the split as a correction."],
  [/^currency conversion$/i, "Currency conversions inside the account are not imported yet."],
  [/^(card debit|card credit|spending cashback|new card cost)$/i, "Card spending and cashback are not imported. Add the cash movement as a correction if the account's cash must include it."]
];

type Column = { index: number; currency: string | null };

const NEVER_FLIPPED = "The importer never changes a sign:";

/**
 * The signed amount of a row from its Total. Trading 212 writes deposits, sales, and purchases as
 * positive amounts (a purchase's Total is the amount paid), withdrawals as negative amounts, and
 * interest with its own sign. A Total whose sign contradicts that holds the row out; nothing is
 * flipped (review 2, finding 5). A positive withdrawal is read as an amount paid out only in an
 * export that writes no withdrawal as negative.
 */
function directedTotal(type: TransactionType, total: Decimal, cell: string, withdrawalsNegative: boolean): Decimal {
  if (total.isZero()) return new Decimal(0);
  const text = cell.trim();
  if (type === TransactionType.DEPOSIT || type === TransactionType.SELL) {
    const noun = type === TransactionType.DEPOSIT ? "deposit" : "sale";
    if (total.isNegative()) throw new RowHeldOut(`Total "${text}" is negative, but a ${noun} brings cash in. ${NEVER_FLIPPED} if the row reverses a ${noun}, record it as a correction.`);
    return total;
  }
  if (type === TransactionType.BUY) {
    if (total.isNegative()) {
      throw new RowHeldOut(`Total "${text}" is negative, but Trading 212 writes a purchase's Total as the positive amount paid. ${NEVER_FLIPPED} if the row reverses a purchase, record it as a correction.`);
    }
    return total.negated();
  }
  if (type === TransactionType.WITHDRAWAL) {
    if (total.isNegative()) return total;
    if (withdrawalsNegative) {
      throw new RowHeldOut(
        `Total "${text}" is positive, but a withdrawal takes cash out and this file writes withdrawals as negative amounts. ${NEVER_FLIPPED} if the row returns a withdrawal, record it as a correction.`
      );
    }
    return total.negated();
  }
  return total;
}

/** The column of a name, with its currency: from a `Currency (<name>)` column, or from an old-style `<name> (GBP)` heading. */
function columnsOf(header: string[]) {
  const find = (name: string): Column | null => {
    const exact = header.indexOf(name);
    if (exact !== -1) {
      const currencyIndex = header.indexOf(`Currency (${name})`);
      return { index: exact, currency: currencyIndex === -1 ? null : `col:${currencyIndex}` };
    }
    const suffixed = header.findIndex((column) => new RegExp(`^${name.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&")} \\(([A-Z]{3})\\)$`).test(column));
    if (suffixed === -1) return null;
    return { index: suffixed, currency: header[suffixed].slice(-4, -1) };
  };
  return find;
}

function hasCoreHeader(header: string[]): boolean {
  const set = new Set(header);
  return set.has("Action") && (set.has("Time") || set.has("Time (UTC)")) && set.has("No. of shares") && set.has("Price / share");
}

export const trading212Csv: StatementFormat = {
  id: "trading212-csv",
  label: "Trading 212 history export (CSV)",
  provider: TRADING212_PROVIDER,
  identifiesAccount: false,
  institutionSlug: TRADING212_INSTITUTION,
  defaultTimeZone: null,

  detect(content) {
    const header = csvHeader(content);
    if (!header || !hasCoreHeader(header)) return null;
    return { confidence: "certain", reason: "The header has Trading 212's Action, Time, No. of shares, and Price / share columns." };
  },

  parse(content, options): ParsedStatement {
    const account = options.account;
    if (!account) throw new StatementFormatError("Choose the Trading 212 account this file belongs to.");
    if (account.institutionSlug !== TRADING212_INSTITUTION) throw new StatementFormatError("A Trading 212 export can only be imported into a Trading 212 account.");
    const { header, rows } = readCsv(content);
    if (!hasCoreHeader(header)) throw new StatementFormatError("The file is not a Trading 212 history export.");
    const find = columnsOf(header);
    const timeColumn = header.includes("Time") ? "Time" : "Time (UTC)";
    const total = find("Total");
    if (!total) throw new StatementFormatError("The export has no Total column.");
    const fees = FEE_COLUMNS.map((name) => [name, find(name)] as const).filter((entry): entry is [string, Column] => entry[1] !== null);
    const taxes = TAX_COLUMNS.map((name) => [name, find(name)] as const).filter((entry): entry is [string, Column] => entry[1] !== null);
    const withholding = find("Withholding tax");

    const consumed = new Set<number>([total.index, ...fees.map(([, c]) => c.index), ...taxes.map(([, c]) => c.index)]);
    for (const column of [total, withholding, ...fees.map(([, c]) => c), ...taxes.map(([, c]) => c)]) {
      if (column?.currency?.startsWith("col:")) consumed.add(Number(column.currency.slice(4)));
    }
    const notes = header
      .map((name, index) => ({ name, index }))
      .filter(({ name, index }) => name && !KNOWN.has(name) && !consumed.has(index))
      .map(({ name }) => `Column not read: ${name}.`);

    const transactions: CanonicalTransaction[] = [];
    const heldOut: HeldOutRow[] = [];
    const ids = occurrenceCounter();
    const totalsCurrencies = new Set<string>();

    // Trading 212 writes a withdrawal's Total as a negative amount; an export that does is held to it.
    const actionIndex = header.indexOf("Action");
    const withdrawalsNegative = rows.some(({ cells }) => /^withdrawal$/i.test((cells[actionIndex] ?? "").trim()) && /^-\d/.test((cells[total.index] ?? "").trim()));

    for (const { line, cells } of rows) {
      const cell = (name: string) => {
        const index = header.indexOf(name);
        return index === -1 ? "" : (cells[index] ?? "").trim();
      };
      const currencyOf = (column: Column): string => {
        const value = column.currency === null ? "" : column.currency.startsWith("col:") ? (cells[Number(column.currency.slice(4))] ?? "").trim() : column.currency;
        return currencyCell(value);
      };
      const hold = (reason: string) => heldOut.push({ location: `line ${line}`, reason, text: cells.join(", ") });
      if (cells.length !== header.length) {
        hold(cellCountReason(cells.length, header.length));
        continue;
      }
      try {
        const action = cell("Action");
        if (!action) {
          hold("The row has no Action.");
          continue;
        }
        const held = HELD_OUT_ACTIONS.find(([pattern]) => pattern.test(action));
        if (held) {
          hold(held[1]);
          continue;
        }
        const dividend = /^dividend \((.*)\)$/i.exec(action);
        const type = BUY.test(action)
          ? TransactionType.BUY
          : SELL.test(action)
            ? TransactionType.SELL
            : /^deposit$/i.test(action)
              ? TransactionType.DEPOSIT
              : /^withdrawal$/i.test(action)
                ? TransactionType.WITHDRAWAL
                : dividend
                  ? TransactionType.DIVIDEND
                  : /^(interest on cash|lending interest)$/i.test(action)
                    ? TransactionType.INTEREST
                    : null;
        if (!type) {
          hold(`The action "${action}" is not supported by this importer.`);
          continue;
        }
        if (dividend && /tax|return of capital/i.test(dividend[1])) {
          hold(`"${action}" rows are not imported yet: the dividend income is imported from the dividend row itself.`);
          continue;
        }

        const tradeDate = utcTime(cell(timeColumn), timeColumn);
        const totalValue = cellDecimal(cells[total.index], "Total");
        if (totalValue === null) throw new CellError("Total is empty");
        const currency = currencyOf(total);
        if (!/^[A-Z]{3}$/.test(currency)) throw new CellError(`Currency (Total) "${currency}" is not a currency code`);
        totalsCurrencies.add(currency);
        if (dividend && totalValue.isNegative()) {
          hold("A negative dividend row is not imported; record the reversal as a correction.");
          continue;
        }

        const trade = type === TransactionType.BUY || type === TransactionType.SELL;
        const instrumentRow = trade || type === TransactionType.DIVIDEND;
        const text = checkInstrumentText(instrumentRow ? { symbol: cell("Ticker"), isin: cell("ISIN"), name: cell("Name") } : {});
        if (!text.ok) throw new CellError(text.reason);
        const { symbol: ticker, isin, name } = text;
        if (instrumentRow && !isin && !ticker) throw new CellError("The row names no instrument (no ISIN or Ticker)");
        const quantity = cellDecimal(cell("No. of shares"), "No. of shares");
        if (trade && (quantity === null || !quantity.gt(0))) throw new CellError("No. of shares must be a positive number on a trade");
        const quotedPrice = cellDecimal(cell("Price / share"), "Price / share");
        const priceCurrency = currencyCell(cell("Currency (Price / share)"));
        let price: Decimal | null = null;
        // A price quoted in another currency than the cash is kept with that currency, for the
        // price anchors and the cross-check only (never for cash or cost).
        let foreignPriceCurrency: string | undefined;
        if (trade && quotedPrice !== null) {
          if (priceCurrency === currency || priceCurrency === "") price = quotedPrice;
          else if (/^[A-Z]{3}$/.test(priceCurrency) && !(priceCurrency === "GBX" && currency === "GBP")) {
            price = quotedPrice;
            foreignPriceCurrency = priceCurrency;
          }
          else if (priceCurrency === "GBX" && currency === "GBP") {
            price = quotedPrice.div(100);
            if (price.decimalPlaces() > STORED_DECIMAL_PLACES) {
              throw new CellError(`Price / share in pounds (${cell("Price / share")} GBX divided by 100) has more than ${STORED_DECIMAL_PLACES} decimal places, which the ledger cannot store exactly`);
            }
          }
        }

        const breakdown = (columns: Array<[string, Column]>, extra: Array<[string, Column | null]> = []) => {
          let sum = new Decimal(0);
          const elsewhere: Record<string, string> = {};
          for (const [label, column] of [...columns, ...extra]) {
            if (!column) continue;
            const value = cellDecimal(cells[column.index], label);
            if (value === null || value.isZero()) continue;
            const valueCurrency = currencyOf(column) || currency;
            if (valueCurrency === currency) sum = sum.plus(value.abs());
            else elsewhere[label] = `${decimalString(value)} ${valueCurrency}`;
          }
          return { sum, elsewhere };
        };
        const feeBreakdown = breakdown(fees);
        const taxBreakdown = breakdown(taxes, type === TransactionType.DIVIDEND ? [["Withholding tax", withholding]] : []);

        const amount = directedTotal(type, totalValue, cells[total.index] ?? "", withdrawalsNegative);

        const id = cell("ID");
        const externalId = id ? (() => {
          const n = ids(id);
          return n > 1 ? `${id}#${n}` : id;
        })() : undefined;
        const signedQuantity = quantity === null ? null : type === TransactionType.SELL ? quantity.abs().negated() : quantity.abs();

        const metadata: Record<string, unknown> = { trading212: { line, action } };
        const extra: Record<string, string> = { ...feeBreakdown.elsewhere, ...taxBreakdown.elsewhere };
        if (quotedPrice !== null && priceCurrency) extra.quotedPrice = `${decimalString(quotedPrice)} ${priceCurrency}`;
        const rate = cell("Exchange rate");
        if (rate && rate !== "Not available") extra.exchangeRate = rate;
        const notesCell = cell("Notes");
        if (notesCell) extra.notes = notesCell;
        Object.assign(metadata.trading212 as object, extra);

        transactions.push({
          source: TransactionSource.CSV,
          account,
          type,
          tradeDate,
          currency,
          quantity: trade ? decimalString(signedQuantity!) : null,
          price: price === null ? null : decimalString(price),
          ...(foreignPriceCurrency ? { priceCurrency: foreignPriceCurrency } : {}),
          amount: decimalString(amount),
          fees: decimalString(feeBreakdown.sum),
          taxes: decimalString(taxBreakdown.sum),
          externalId,
          description: [action, instrumentRow ? (name ?? ticker) : cell("Name") || cell("Ticker")].filter(Boolean).join(" "),
          instrument: instrumentRow
            ? {
                isin,
                symbol: ticker,
                name,
                currency: priceCurrency || undefined,
                aliases: ticker ? [{ source: TRADING212_INSTITUTION, aliasType: "symbol", aliasValue: ticker }] : []
              }
            : undefined,
          metadata
        });
      } catch (error) {
        if (!(error instanceof CellError)) throw error;
        hold(heldOutReason(error));
      }
    }

    if (account.currency && totalsCurrencies.size && ![...totalsCurrencies].every((c) => c === account.currency)) {
      notes.push(`The file's totals are in ${[...totalsCurrencies].sort().join(", ")}, but the account's currency is ${account.currency}. Amounts are recorded in the currency the file gives.`);
    }

    numberOccurrences(transactions);
    transactions.sort((a, b) => a.tradeDate.getTime() - b.tradeDate.getTime());
    return {
      format: "trading212-csv",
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
