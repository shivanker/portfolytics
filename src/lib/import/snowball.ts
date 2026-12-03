import { parse } from "csv-parse/sync";
import { AccountType, TransactionSource, TransactionType } from "@prisma/client";
import { z } from "zod";
import { D, Decimal } from "@/lib/decimal";
import { STORED_DECIMAL_PLACES } from "@/lib/import/formats/values";
import { createInternalCash, internalCashSchema, type InternalCashOptions } from "@/lib/import/internal-cash";
import { checkInstrumentText, isFigi } from "@/lib/ledger/identifiers";
import { isCatalogueInstitution } from "@/lib/ledger/institutions";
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
 *
 * An account that pays nothing out (a pension) names its fund switches and the size of its
 * charge sales in the profile (`internalCash`). A switch's trades then get no cash row, and
 * a charge sale gets a FEE in place of the WITHDRAWAL.
 *
 * Values are read exactly and never repaired: a cell with more than twelve decimal places, an
 * ISIN whose check digit does not agree, a symbol that is not a ticker, or a name that cannot be
 * an instrument's stops the file with its line (src/lib/ledger/identifiers.ts).
 *
 * Pure: no database, network, or logging. `src/lib/import/snowball-load.ts` checks the rows
 * against a user's ledger and commits them through the vault.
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
  /**
   * Rows dated on or after this day (YYYY-MM-DD) are held out: the broker's own statement
   * covers the account from then on and is loaded by its own importer.
   */
  supersededFrom?: string;
  /**
   * Rows dated on or before this day (YYYY-MM-DD) are held out: the broker's own statements
   * cover the account up to then, and this file supplies only what came after.
   */
  supersededThrough?: string;
  /**
   * Import a dividend on an instrument the file never recorded buying, instead of holding
   * it out. For an account whose holder says the income was real although the export has no
   * record of the shares that paid it. Such a dividend is timed after the day's other rows,
   * so turning this on leaves every other row's id and time as it was.
   */
  keepDividendsWithoutHolding?: boolean;
  /**
   * For an account that pays nothing out (a pension): the fund switches, whose trades get no
   * deposit or withdrawal, and the largest sale that pays a charge, which gets a fee in place
   * of a withdrawal. See `internal-cash.ts`.
   */
  internalCash?: InternalCashOptions;
};

export type SnowballHeldOutReason =
  /** A price point for a custom holding; not a transaction. */
  | "CUSTOM_PRICE"
  /** Display settings for a custom holding; only its fund name is used. */
  | "CUSTOM_SETTINGS"
  /** A cash row in a file whose cash is not tracked; replaced by per-trade deposits. */
  | "CASH_ROW"
  /**
   * A dividend on an instrument the file never recorded buying before that date. Imported
   * instead when the profile sets `keepDividendsWithoutHolding`.
   */
  | "DIVIDEND_WITHOUT_HOLDING"
  /** A split dated when the file holds none of the instrument, so it changes nothing. */
  | "SPLIT_WITHOUT_HOLDING"
  /** A row in the period the broker's own statement covers; that statement is loaded instead. */
  | "SUPERSEDED";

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
  const parsed = new Decimal(text);
  if (parsed.decimalPlaces() > STORED_DECIMAL_PLACES) {
    throw new Error(`Line ${line}: ${column} "${text}" has more than ${STORED_DECIMAL_PLACES} decimal places, which the ledger cannot store exactly`);
  }
  return parsed;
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
    if (hint?.figi !== undefined && !isFigi(hint.figi)) throw new Error(`The profile's FIGI for ${row.symbol} is not twelve upper-case letters and digits`);
    const checked = (identity: InstrumentIdentity): InstrumentIdentity => {
      const result = checkInstrumentText(identity);
      if (!result.ok) throw new Error(`Line ${row.line}: ${result.reason}`);
      return identity;
    };
    if (ISIN.test(row.symbol)) {
      return checked({
        isin: row.symbol,
        name: hint?.name ?? fundNames.get(row.symbol) ?? row.symbol,
        figi: hint?.figi,
        currency: row.currency,
        assetType: "fund"
      });
    }
    if (!row.exchange) throw new Error(`Line ${row.line}: ${row.symbol} has no Exchange`);
    return checked({
      symbol: row.symbol,
      exchange: row.exchange,
      figi: hint?.figi,
      name: hint?.name,
      currency: row.currency
    });
  }

  const transactions: CanonicalTransaction[] = [];
  const heldOut: SnowballHeldOut[] = [];
  const oversold: SnowballParseResult["oversold"] = [];
  const quantities = new Map<string, Decimal>();
  const acquired = new Set<string>();
  const occurrences = new Map<string, number>();
  const emittedOnDate = new Map<string, number>();
  const keptDividends: Array<() => void> = [];
  const internalCash = createInternalCash(options.internalCash);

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

  for (const key of ["supersededFrom", "supersededThrough"] as const) {
    const day = options[key];
    if (day !== undefined && !/^\d{4}-\d{2}-\d{2}$/.test(day)) throw new Error(`${key} "${day}" is not a YYYY-MM-DD date`);
  }

  for (const row of rows) {
    // Row ids and times depend only on a row's own date, so the rows kept are unchanged.
    if (options.supersededFrom && row.date >= options.supersededFrom) {
      holdOut(row, "SUPERSEDED");
      continue;
    }
    if (options.supersededThrough && row.date <= options.supersededThrough) {
      // The statements supply these rows, but the file still has to know what it holds
      // afterwards: a later sale is not oversold, and a later dividend has its holding.
      if (row.event === "BUY") {
        acquired.add(row.symbol);
        move(row, row.quantity);
      } else if (row.event === "SELL") {
        move(row, row.quantity.negated());
      } else if (row.event === "SPLIT") {
        const held = quantities.get(row.symbol) ?? new Decimal(0);
        if (held.gt(0)) move(row, held.mul(row.price.minus(1)));
      }
      holdOut(row, "SUPERSEDED");
      continue;
    }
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
        const leg = internalCash.legFor({ date: row.date, fund: row.symbol, side: "BUY", value: cost });
        if (leg.kind === "EXTERNAL") {
          emit(
            row,
            id,
            "deposit",
            { type: TransactionType.DEPOSIT, amount: cost.toFixed(), description: `Contribution funding the purchase of ${label}` },
            "Source has no cash record: deposit of the purchase cost, then the purchase, at Snowball's recorded price"
          );
        }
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
          leg.kind === "SWITCH"
            ? `Purchase at Snowball's recorded price, paid for by the sale in the same switch, so no deposit: ${leg.note}`
            : "Purchase at Snowball's recorded price"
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
        const leg = internalCash.legFor({ date: row.date, fund: row.symbol, side: "SELL", value: proceeds });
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
          leg.kind === "SWITCH"
            ? `Sale at Snowball's recorded price; the proceeds stay in the account and pay for the purchases in the same switch, so no withdrawal: ${leg.note}`
            : "Sale at Snowball's recorded price"
        );
        if (leg.kind === "CHARGE") {
          emit(
            row,
            id,
            "fee",
            { type: TransactionType.FEE, amount: proceeds.negated().toFixed(), description: `Charge paid by the sale of ${label}` },
            "The account pays nothing out: a sale that is not part of a switch pays a charge, so the sale, then a fee for its proceeds"
          );
        } else if (leg.kind === "EXTERNAL") {
          emit(
            row,
            id,
            "withdrawal",
            { type: TransactionType.WITHDRAWAL, amount: proceeds.negated().toFixed(), description: `Proceeds of the ${label} sale leaving the account` },
            "Source has no cash record: the sale, then a withdrawal of its proceeds"
          );
        }
        move(row, row.quantity.negated());
        break;
      }
      case "DIVIDEND": {
        feeInTradeCurrency(row);
        // Snowball puts the gross dividend in Quantity and the tax withheld in FeeTax.
        const net = money(row.quantity.minus(row.feeTax));
        if (!net.gt(0)) throw new Error(`Line ${row.line}: DIVIDEND is not positive after tax`);
        const unheld = !acquired.has(row.symbol);
        if (unheld && !options.keepDividendsWithoutHolding) {
          holdOut(row, "DIVIDEND_WITHOUT_HOLDING", net);
          break;
        }
        const id = rowId(row);
        const instrument = instrumentFor(row);
        const label = instrument.symbol ?? instrument.name ?? row.symbol;
        const write = () => {
          emit(
            row,
            id,
            "dividend",
            { type: TransactionType.DIVIDEND, amount: net.toFixed(), taxes: row.feeTax.toFixed(), description: `${label} dividend`, instrument },
            unheld
              ? "Dividend net of the tax Snowball recorded. The file has no purchase of the shares that paid it; kept because the profile says to"
              : "Dividend net of the tax Snowball recorded"
          );
          emit(
            row,
            id,
            "withdrawal",
            { type: TransactionType.WITHDRAWAL, amount: net.negated().toFixed(), description: `${label} dividend leaving the account` },
            "Source has no cash record: the dividend, then a withdrawal of it"
          );
        };
        // Written after every other row so it takes the last times of its day.
        if (unheld) keptDividends.push(write);
        else write();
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

  if (keptDividends.length) {
    for (const write of keptDividends) write();
    const order = new Map(transactions.map((tx, index) => [tx, index]));
    transactions.sort((a, b) => a.tradeDate.getTime() - b.tradeDate.getTime() || (order.get(a) as number) - (order.get(b) as number));
  }

  const unusedSwitchTrades = internalCash.unused();
  if (unusedSwitchTrades.length) {
    const first = unusedSwitchTrades[0];
    throw new Error(
      `The profile names ${unusedSwitchTrades.length} switch trade(s) the file does not import, the first being ` +
        `${first.date} ${first.side} ${first.fund} for ${first.value}. A switch trade must equal a row's date, symbol, direction, and cash value`
    );
  }

  return {
    transactions,
    heldOut,
    positions: [...quantities.entries()].map(([symbol, quantity]) => ({ symbol, quantity })),
    oversold
  };
}

/**
 * The import profile (`scripts/import-snowball.ts --profile`), in the predecessor's format so a
 * profile written for it keeps working. `institutionName` is accepted and not used: the
 * institution must be one of the shared catalogue's, whose name is shown.
 */
export const snowballProfileSchema = z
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
    instruments: z
      .record(z.string(), z.object({ figi: z.string().min(1).optional(), name: z.string().min(1).optional() }).strict())
      .default({}),
    supersededFrom: z
      .string()
      .regex(/^\d{4}-\d{2}-\d{2}$/)
      .optional(),
    supersededThrough: z
      .string()
      .regex(/^\d{4}-\d{2}-\d{2}$/)
      .optional(),
    keepDividendsWithoutHolding: z.boolean().optional(),
    internalCash: internalCashSchema.optional()
  })
  .strict();

export type SnowballProfile = z.infer<typeof snowballProfileSchema>;

export type CheckedSnowballExport = {
  filename: string;
  /** The file exactly as read; stored verbatim as the batch's raw payload. */
  content: string;
  profile: SnowballProfile;
  account: CanonicalAccount;
  /** The ledger account key (`<institution slug>:<durable key>`). */
  accountKey: string;
  /** Null when the file could not be read (the reason is in `problems`). */
  parsed: SnowballParseResult | null;
  /** Cash in less cash out over the rows; a file without a cash record must leave none. */
  cashLeft: Decimal;
  /** Everything that stops the file from being loaded; empty when it may be. */
  problems: string[];
};

/**
 * The offline check: the profile against this repository's rules (a catalogue institution) and
 * the file read under the profile's options. Reads nothing but its arguments.
 */
export function checkSnowballExport(file: { filename: string; content: string }, profile: SnowballProfile): CheckedSnowballExport {
  const problems: string[] = [];
  const { institutionName: _institutionName, ...account } = profile.account;
  void _institutionName;
  if (!isCatalogueInstitution(account.institutionSlug)) {
    problems.push(`the profile's institutionSlug "${account.institutionSlug}" is not in the institution catalogue (src/lib/ledger/institutions.ts)`);
  }
  let parsed: SnowballParseResult | null = null;
  try {
    parsed = parseSnowballExport(file.content, {
      account,
      instruments: profile.instruments,
      supersededFrom: profile.supersededFrom,
      supersededThrough: profile.supersededThrough,
      keepDividendsWithoutHolding: profile.keepDividendsWithoutHolding,
      internalCash: profile.internalCash
    });
  } catch (error) {
    problems.push(`${file.filename}: ${error instanceof Error ? error.message : "unreadable"}`);
  }
  const cashLeft = (parsed?.transactions ?? []).reduce((total, tx) => total.plus(D(tx.amount ?? 0)), new Decimal(0));
  if (!cashLeft.isZero()) problems.push(`the import would leave ${cashLeft.toFixed(2)} of cash in an account without a cash record`);
  return { filename: file.filename, content: file.content, profile, account, accountKey: `${account.institutionSlug}:${account.durableKey}`, parsed, cashLeft, problems };
}
