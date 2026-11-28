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
 *   row's facts and its occurrence among identical rows.
 * - No self-check and no evidence.
 */
import { TransactionSource, TransactionType } from "@prisma/client";
import { Decimal } from "@/lib/decimal";
import { fieldAliases, inferType, signedAmount } from "@/lib/import/csv";
import type { CanonicalTransaction } from "@/lib/ledger/types";
import { CellError, cellDecimal, csvHeader, decimalString, occurrenceCounter, readCsv, ukDate, utcTime } from "./values";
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

function readDate(value: string, column: string): Date {
  return value.includes("/") ? ukDate(value, column) : utcTime(value, column);
}

export const genericCsv: StatementFormat = {
  id: "generic-csv",
  label: "Generic transactions CSV",
  provider: GENERIC_CSV_PROVIDER,
  identifiesAccount: false,
  institutionSlug: null,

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
    const used = new Set(Object.values(columns).flat());
    const notes = header.filter((name, index) => name && !used.has(index)).map((name) => `Column not read: ${name}.`);

    const transactions: CanonicalTransaction[] = [];
    const heldOut: HeldOutRow[] = [];
    const ids = occurrenceCounter();
    const facts = occurrenceCounter();

    for (const { line, cells } of rows) {
      const get = (field: Field): string | undefined => {
        for (const index of columns[field] ?? []) {
          const value = (cells[index] ?? "").trim();
          if (value !== "") return value;
        }
        return undefined;
      };
      const label = (field: Field) => header[(columns[field] ?? [0])[0]] ?? field;
      const hold = (reason: string) => heldOut.push({ location: `line ${line}`, reason, text: cells.join(", ") });
      try {
        const action = get("action");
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
        const currency = (get("totalCurrency") ?? get("priceCurrency") ?? account.currency ?? "").toUpperCase();
        if (!/^[A-Z]{3}$/.test(currency)) throw new CellError(`The currency "${currency}" is not a currency code`);
        const trade = type === TransactionType.BUY || type === TransactionType.SELL;
        const symbol = get("symbol");
        const isin = get("isin");
        const name = get("name");
        const instrumentRow = trade || type === TransactionType.DIVIDEND;
        if (instrumentRow && !symbol && !isin) throw new CellError("The row names no instrument (no symbol or ISIN)");
        const quantity = cellDecimal(get("quantity"), label("quantity"));
        if (trade && (quantity === null || !quantity.gt(0))) throw new CellError("A trade needs a positive quantity");
        const quotedPrice = cellDecimal(get("price"), label("price"));
        const priceCurrency = (get("priceCurrency") ?? "").toUpperCase();
        const price = trade && quotedPrice !== null && (priceCurrency === "" || priceCurrency === currency) ? quotedPrice : null;
        const fees = cellDecimal(get("fees"), label("fees"))?.abs() ?? new Decimal(0);
        const taxes = cellDecimal(get("taxes"), label("taxes"))?.abs() ?? new Decimal(0);
        const amount = signedAmount(type, total);
        const signedQuantity = trade ? (type === TransactionType.SELL ? quantity!.abs().negated() : quantity!.abs()) : null;

        const id = get("id");
        const externalId = id ? (() => {
          const n = ids(id);
          return n > 1 ? `${id}#${n}` : id;
        })() : undefined;
        const stableRowKey = externalId
          ? undefined
          : String(facts([type, tradeDate.toISOString(), isin ?? symbol ?? "", signedQuantity?.toFixed() ?? "", decimalString(amount), currency].join("|")));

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
          stableRowKey,
          description: action ?? name,
          instrument: instrumentRow
            ? {
                name,
                symbol,
                isin,
                currency: priceCurrency || currency,
                aliases: symbol ? [{ source: account.institutionSlug, aliasType: "symbol", aliasValue: symbol }] : []
              }
            : undefined,
          metadata: { csv: { line, columns: Object.fromEntries(header.map((column, index) => [column, cells[index] ?? ""])) } }
        });
      } catch (error) {
        if (!(error instanceof CellError)) throw error;
        hold(`${error.message}; the row is not imported.`);
      }
    }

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
