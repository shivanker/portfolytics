import { parse } from "csv-parse/sync";
import { TransactionSource, TransactionType } from "@prisma/client";
import { Decimal } from "@/lib/decimal";
import type { CanonicalAccount, CanonicalTransaction, InstrumentIdentity } from "@/lib/ledger/types";

/**
 * Snowball Analytics portfolio exports for accounts whose export has no cash position.
 * The standing rule in `AGENTS.md` "Acquisitions Without A Cash Record" decides the cash legs:
 *
 *   BUY      -> DEPOSIT of the cost, then the BUY
 *   SELL     -> the SELL, then a WITHDRAWAL of the proceeds
 *   DIVIDEND -> the DIVIDEND (net of withholding), then a WITHDRAWAL of it
 *
 * so the account never holds cash and every purchase is an external contribution at the
 * price Snowball recorded for that day. Rows that are not ledger events, or that the file
 * itself cannot support, are returned in `heldOut` with a reason instead of being imported.
 * Nothing is dropped silently, and the raw file is stored whole by the import script.
 */
export const SNOWBALL_PROVIDER = "snowball";

export type SnowballInstrumentHint = { figi?: string; name?: string };

export type SnowballImportOptions = {
  account: CanonicalAccount;
  /**
   * Identifiers and names the export does not carry, keyed by the export's Symbol column.
   * A FIGI lets a later broker feed resolve to the same instrument instead of contradicting it.
   */
  instruments?: Record<string, SnowballInstrumentHint>;
};

export type SnowballHeldOutReason =
  /** A price point for a custom holding; not a transaction. */
  | "CUSTOM_PRICE"
  /** Display settings for a custom holding; only its fund name is used. */
  | "CUSTOM_SETTINGS"
  /** A cash row in a file whose cash is not tracked; replaced by per-trade deposits. */
  | "CASH_ROW"
  /** A dividend on an instrument the file never recorded buying before that date. */
  | "DIVIDEND_WITHOUT_HOLDING"
  /** A split dated when the file holds none of the instrument, so it changes nothing. */
  | "SPLIT_WITHOUT_HOLDING";

export type SnowballHeldOut = {
  /** 1-based line in the file; the header is line 1. */
  line: number;
  event: string;
  date: string;
  symbol: string;
  reason: SnowballHeldOutReason;
  /** The row's cash value where it has one (dividend amount, cash row amount). */
  amount?: string;
  currency?: string;
};

export type SnowballParseResult = {
  transactions: CanonicalTransaction[];
  heldOut: SnowballHeldOut[];
  /** Net quantity per Symbol after every imported row, including closed positions. */
  positions: Array<{ symbol: string; quantity: Decimal }>;
  /** Rows after which the file's own running quantity is below zero. */
  oversold: Array<{ line: number; date: string; symbol: string; quantity: Decimal }>;
};

type Row = {
  line: number;
  event: string;
  date: string;
  symbol: string;
  price: Decimal;
  quantity: Decimal;
  currency: string;
  feeTax: Decimal;
  exchange: string;
  feeCurrency: string;
  note: string;
  record: Record<string, string>;
};

const REQUIRED_COLUMNS = ["Event", "Date", "Symbol", "Price", "Quantity", "Currency", "FeeTax", "Exchange"];
const ISIN = /^[A-Z]{2}[A-Z0-9]{9}\d$/;
const DATE = /^(\d{4}-\d{2}-\d{2}) \d{2}:\d{2}:\d{2}$/;
const DECIMAL = /^-?\d+(\.\d+)?$/;

function decimal(value: string | undefined, column: string, line: number): Decimal {
  const text = (value ?? "").trim();
  if (text === "") return new Decimal(0);
  if (!DECIMAL.test(text)) throw new Error(`Line ${line}: ${column} "${text}" is not a plain decimal`);
  return new Decimal(text);
}

/** Cash moves in whole minor units; Snowball's per-unit prices carry rounding noise. */
function money(value: Decimal): Decimal {
  return value.toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
}

/** The fund name inside Snowball's CUSTOM_HOLDING_SETTINGS note, which is JSON with `@*@` for quotes. */
function customHoldingName(note: string): string | undefined {
  try {
    const parsed = JSON.parse(note.replaceAll("@*@", '"')) as { Holding?: { Description?: unknown } };
    const description = parsed.Holding?.Description;
    return typeof description === "string" && description.trim() ? description.trim() : undefined;
  } catch {
    return undefined;
  }
}

function readRows(content: string): Row[] {
  const records = parse(content, { columns: true, skip_empty_lines: true, bom: true, trim: true }) as Array<
    Record<string, string>
  >;
  if (!records.length) throw new Error("The Snowball export has no rows");
  const missing = REQUIRED_COLUMNS.filter((column) => !(column in records[0]));
  if (missing.length) throw new Error(`Not a Snowball export: missing column(s) ${missing.join(", ")}`);

  return records.map((record, index) => {
    const line = index + 2;
    const dateMatch = DATE.exec(record.Date ?? "");
    if (!dateMatch) throw new Error(`Line ${line}: Date "${record.Date}" is not YYYY-MM-DD HH:MM:SS`);
    const currency = (record.Currency ?? "").toUpperCase();
    if (!/^[A-Z]{3}$/.test(currency)) throw new Error(`Line ${line}: Currency "${record.Currency}" is not a currency code`);
    return {
      line,
      event: record.Event,
      date: dateMatch[1],
      symbol: record.Symbol,
      price: decimal(record.Price, "Price", line),
      quantity: decimal(record.Quantity, "Quantity", line),
      currency,
      feeTax: decimal(record.FeeTax, "FeeTax", line),
      exchange: record.Exchange ?? "",
      feeCurrency: (record.FeeCurrency ?? "").toUpperCase(),
      note: record.Note ?? "",
      record
    };
  });
}

export function parseSnowballExport(content: string, options: SnowballImportOptions): SnowballParseResult {
  const { account } = options;
  const accountKey = `${account.institutionSlug}:${account.durableKey}`;
  // The export is date-only, so same-day rows keep their order in the file.
  const rows = readRows(content).sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : a.line - b.line));

  const fundNames = new Map<string, string>();
  for (const row of rows) {
    if (row.event !== "CUSTOM_HOLDING_SETTINGS") continue;
    const name = customHoldingName(row.note);
    if (name) fundNames.set(row.symbol, name);
  }

  function instrumentFor(row: Row): InstrumentIdentity {
    const hint = options.instruments?.[row.symbol];
    if (ISIN.test(row.symbol)) {
      return {
        isin: row.symbol,
        name: hint?.name ?? fundNames.get(row.symbol) ?? row.symbol,
        figi: hint?.figi,
        currency: row.currency,
        assetType: "fund"
      };
    }
    if (!row.exchange) throw new Error(`Line ${row.line}: ${row.symbol} has no Exchange`);
    return {
      symbol: row.symbol,
      exchange: row.exchange,
      figi: hint?.figi,
      name: hint?.name,
      currency: row.currency
    };
  }

  const transactions: CanonicalTransaction[] = [];
  const heldOut: SnowballHeldOut[] = [];
  const oversold: SnowballParseResult["oversold"] = [];
  const quantities = new Map<string, Decimal>();
  const acquired = new Set<string>();
  const occurrences = new Map<string, number>();
  const emittedOnDate = new Map<string, number>();

  function holdOut(row: Row, reason: SnowballHeldOutReason, amount?: Decimal) {
    heldOut.push({
      line: row.line,
      event: row.event,
      date: row.date,
      symbol: row.symbol,
      reason,
      amount: amount?.toFixed(),
      currency: amount ? row.currency : undefined
    });
  }

  /**
   * Noon UTC is the same calendar day in every time zone the ledger is read in. One second
   * per ledger row keeps the file's order, and each cash leg next to its trade.
   */
  function nextTime(row: Row): Date {
    const index = emittedOnDate.get(row.date) ?? 0;
    emittedOnDate.set(row.date, index + 1);
    if (index >= 12 * 60 * 60) throw new Error(`Line ${row.line}: too many rows on ${row.date}`);
    return new Date(Date.parse(`${row.date}T12:00:00Z`) + index * 1000);
  }

  /** Stable across re-exports: the row's own facts, plus a counter for identical rows. */
  function rowId(row: Row): string {
    const facts = [row.date, row.symbol, row.event, row.price.toFixed(), row.quantity.toFixed(), row.feeTax.toFixed()].join(":");
    const occurrence = (occurrences.get(facts) ?? 0) + 1;
    occurrences.set(facts, occurrence);
    return `snowball:${accountKey}:${facts}:${occurrence}`;
  }

  function emit(
    row: Row,
    id: string,
    leg: string,
    fields: Pick<CanonicalTransaction, "type" | "amount" | "description"> &
      Partial<Pick<CanonicalTransaction, "quantity" | "price" | "fees" | "taxes" | "instrument">>,
    rule: string
  ) {
    transactions.push({
      source: TransactionSource.CSV,
      account,
      tradeDate: nextTime(row),
      currency: row.currency,
      fees: "0",
      taxes: "0",
      externalId: `${id}:${leg}`,
      metadata: { snowball: { line: row.line, row: row.record, rule } },
      ...fields
    });
  }

  function feeInTradeCurrency(row: Row) {
    if (!row.feeTax.isZero() && row.feeCurrency && row.feeCurrency !== row.currency) {
      throw new Error(`Line ${row.line}: fee currency ${row.feeCurrency} differs from ${row.currency}`);
    }
    if (row.feeTax.isNegative()) throw new Error(`Line ${row.line}: FeeTax is negative`);
  }

  function move(row: Row, delta: Decimal) {
    const quantity = (quantities.get(row.symbol) ?? new Decimal(0)).plus(delta);
    quantities.set(row.symbol, quantity);
    if (quantity.isNegative()) oversold.push({ line: row.line, date: row.date, symbol: row.symbol, quantity });
  }

  for (const row of rows) {
    switch (row.event) {
      case "CUSTOM_HOLDING_PRICE":
        holdOut(row, "CUSTOM_PRICE");
        break;
      case "CUSTOM_HOLDING_SETTINGS":
        holdOut(row, "CUSTOM_SETTINGS");
        break;
      case "CASH_IN":
      case "CASH_OUT":
        if (row.symbol !== row.currency) {
          throw new Error(`Line ${row.line}: cash row symbol ${row.symbol} differs from its currency ${row.currency}`);
        }
        holdOut(row, "CASH_ROW", row.price.mul(row.quantity));
        break;
      case "BUY": {
        feeInTradeCurrency(row);
        if (!row.quantity.gt(0) || !row.price.gt(0)) {
          throw new Error(`Line ${row.line}: BUY needs a positive price and quantity`);
        }
        const id = rowId(row);
        const instrument = instrumentFor(row);
        const cost = money(row.price.mul(row.quantity).plus(row.feeTax));
        const label = instrument.symbol ?? instrument.name ?? row.symbol;
        emit(
          row,
          id,
          "deposit",
          { type: TransactionType.DEPOSIT, amount: cost.toFixed(), description: `Contribution funding the purchase of ${label}` },
          "Source has no cash record: deposit of the purchase cost, then the purchase, at Snowball's recorded price"
        );
        emit(
          row,
          id,
          "buy",
          {
            type: TransactionType.BUY,
            amount: cost.negated().toFixed(),
            quantity: row.quantity.toFixed(),
            price: row.price.toFixed(),
            fees: row.feeTax.toFixed(),
            description: row.note || `Buy ${label}`,
            instrument
          },
          "Purchase at Snowball's recorded price"
        );
        acquired.add(row.symbol);
        move(row, row.quantity);
        break;
      }
      case "SELL": {
        feeInTradeCurrency(row);
        if (!row.quantity.gt(0) || !row.price.gt(0)) {
          throw new Error(`Line ${row.line}: SELL needs a positive price and quantity`);
        }
        const id = rowId(row);
        const instrument = instrumentFor(row);
        const proceeds = money(row.price.mul(row.quantity).minus(row.feeTax));
        const label = instrument.symbol ?? instrument.name ?? row.symbol;
        emit(
          row,
          id,
          "sell",
          {
            type: TransactionType.SELL,
            amount: proceeds.toFixed(),
            quantity: row.quantity.toFixed(),
            price: row.price.toFixed(),
            fees: row.feeTax.toFixed(),
            description: row.note || `Sell ${label}`,
            instrument
          },
          "Sale at Snowball's recorded price"
        );
        emit(
          row,
          id,
          "withdrawal",
          { type: TransactionType.WITHDRAWAL, amount: proceeds.negated().toFixed(), description: `Proceeds of the ${label} sale leaving the account` },
          "Source has no cash record: the sale, then a withdrawal of its proceeds"
        );
        move(row, row.quantity.negated());
        break;
      }
      case "DIVIDEND": {
        feeInTradeCurrency(row);
        // Snowball puts the gross dividend in Quantity and the tax withheld in FeeTax.
        const net = money(row.quantity.minus(row.feeTax));
        if (!net.gt(0)) throw new Error(`Line ${row.line}: DIVIDEND is not positive after tax`);
        if (!acquired.has(row.symbol)) {
          holdOut(row, "DIVIDEND_WITHOUT_HOLDING", net);
          break;
        }
        const id = rowId(row);
        const instrument = instrumentFor(row);
        const label = instrument.symbol ?? instrument.name ?? row.symbol;
        emit(
          row,
          id,
          "dividend",
          { type: TransactionType.DIVIDEND, amount: net.toFixed(), taxes: row.feeTax.toFixed(), description: `${label} dividend`, instrument },
          "Dividend net of the tax Snowball recorded"
        );
        emit(
          row,
          id,
          "withdrawal",
          { type: TransactionType.WITHDRAWAL, amount: net.negated().toFixed(), description: `${label} dividend leaving the account` },
          "Source has no cash record: the dividend, then a withdrawal of it"
        );
        break;
      }
      case "SPLIT": {
        // Snowball puts the ratio in Price. The ledger records a split as the shares it adds.
        const held = quantities.get(row.symbol) ?? new Decimal(0);
        if (!held.gt(0)) {
          holdOut(row, "SPLIT_WITHOUT_HOLDING");
          break;
        }
        if (!row.price.gt(0)) throw new Error(`Line ${row.line}: SPLIT needs a positive ratio in Price`);
        const id = rowId(row);
        const instrument = instrumentFor(row);
        const added = held.mul(row.price.minus(1));
        emit(
          row,
          id,
          "split",
          {
            type: TransactionType.SPLIT,
            amount: "0",
            quantity: added.toFixed(),
            description: `${instrument.symbol ?? row.symbol} split, ratio ${row.price.toFixed()}: ${added.toFixed()} shares added to ${held.toFixed()}`,
            instrument
          },
          "Split ratio applied to the quantity this file holds on the split date"
        );
        move(row, added);
        break;
      }
      default:
        throw new Error(`Line ${row.line}: unsupported Snowball event "${row.event}"`);
    }
  }

  return {
    transactions,
    heldOut,
    positions: [...quantities.entries()].map(([symbol, quantity]) => ({ symbol, quantity })),
    oversold
  };
}
