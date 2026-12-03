import { parse } from "csv-parse/sync";
import { AccountType, TransactionSource, TransactionType } from "@prisma/client";
import { z } from "zod";
import { D, Decimal } from "@/lib/decimal";
import { currencyCell, STORED_DECIMAL_PLACES } from "@/lib/import/formats/values";
import { createInternalCash, internalCashSchema, isRealDay, zDay, type InternalCashOptions } from "@/lib/import/internal-cash";
import { unstorableFields, unstorableReason } from "@/lib/import/storable";
import { checkInstrumentIdentity, checkInstrumentText, isValidFigi } from "@/lib/ledger/identifiers";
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
 * impossible date, an ISIN whose check digit does not agree, a symbol that is not a ticker, an
 * exchange that is not an exchange code as the shared catalogue accepts one, a name that cannot
 * be an instrument's, a figure the ledger cannot store exactly, a purchase whose cost rounds to
 * nothing, or a row priced in pence (`GBp`) stops the file with its line. Products are computed
 * exactly before any figure is checked or rounded.
 * A blank `FeeCurrency` is the trade's currency: Snowball's import format defines it so ("if the
 * currency of the transaction fee differs from the currency of the transaction itself, specify
 * the currency of the commission; in all other cases you can leave it blank"). A blank `FeeTax`
 * is not zero: the format marks the column required and gives blank no meaning, so a trade or
 * dividend without one stops the file.
 *
 * A row's identity and time depend only on the rows of its own day, never on where the rows sit
 * in the file: the rows of one day are put in a fixed order (time printed, then dividends, buys,
 * sales, splits, then the row's own facts) before ids and times are given.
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
   * cover the account up to then, and this file supplies only what came after. The file's
   * holdings at the end of that day are returned in `handoff`, for the loader to compare with
   * the ledger's.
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
   * A dividend on an instrument the file never recorded buying before that day. Imported
   * instead when the profile sets `keepDividendsWithoutHolding`.
   */
  | "DIVIDEND_WITHOUT_HOLDING"
  /** A split dated when the file holds none of the instrument, so it changes nothing. */
  | "SPLIT_WITHOUT_HOLDING"
  /** A row in the period the broker's own statement covers; that statement is loaded instead. */
  | "SUPERSEDED";

export type SnowballHeldOut = {
  /** 1-based physical line the row starts on in the file; the header is line 1. */
  line: number;
  event: string;
  date: string;
  symbol: string;
  reason: SnowballHeldOutReason;
  /** The row's cash value where it has one (dividend amount, cash row amount). */
  amount?: string;
  currency?: string;
};

export type SnowballPosition = {
  /** The export's Symbol value. */
  symbol: string;
  /** The instrument as the ledger will identify it (ISIN, or symbol, exchange, and currency). */
  instrument: InstrumentIdentity;
  quantity: Decimal;
};

export type SnowballParseResult = {
  transactions: CanonicalTransaction[];
  heldOut: SnowballHeldOut[];
  /** Net quantity per instrument after every row, including closed positions. */
  positions: SnowballPosition[];
  /** Rows after which the file's own running quantity is below zero. */
  oversold: Array<{ line: number; date: string; symbol: string; quantity: Decimal }>;
  /** With `supersededThrough`: what the file holds at the end of that day, every instrument it has touched. */
  handoff: { through: string; positions: SnowballPosition[] } | null;
};

type Row = {
  line: number;
  event: string;
  date: string;
  /** HH:MM:SS as printed; orders a day's rows (Snowball prints splits at 03:00). */
  time: string;
  symbol: string;
  price: Decimal;
  quantity: Decimal;
  currency: string;
  feeTax: Decimal;
  /** True when the FeeTax cell was empty (`feeTax` is then zero only as a placeholder). */
  feeTaxBlank: boolean;
  exchange: string;
  feeCurrency: string;
  note: string;
  record: Record<string, string>;
};

const REQUIRED_COLUMNS = ["Event", "Date", "Symbol", "Price", "Quantity", "Currency", "FeeTax", "Exchange"];
const ISIN = /^[A-Z]{2}[A-Z0-9]{9}\d$/;
const DATE = /^(\d{4}-\d{2}-\d{2}) (\d{2}):(\d{2}):(\d{2})$/;
const DECIMAL = /^-?\d+(\.\d+)?$/;
/**
 * Products of two cells, at enough precision for both operands: each cell has at most 24 integer
 * digits and 12 decimal places, so an exact product has at most 72 significant digits. The
 * project's `Decimal` keeps 40, which could round away a digit before the storage check sees it.
 */
const Exact = Decimal.clone({ precision: 100 });

function exact(value: Decimal): Decimal {
  return new Exact(value.toFixed());
}

/** Back to the project's `Decimal`, unrounded (a constructor does not round to precision). */
function settled(value: Decimal): Decimal {
  return new Decimal(value.toFixed());
}
/** The order of a day's events: income first (it belongs to what was held before), then buys, sales, splits. */
const EVENT_RANK: Record<string, number> = { DIVIDEND: 0, BUY: 1, SELL: 2, SPLIT: 3 };

function decimal(value: string | undefined, column: string, line: number): Decimal {
  const text = (value ?? "").trim();
  if (text === "") return new Decimal(0);
  if (!DECIMAL.test(text)) throw new Error(`Line ${line}: ${column} "${text}" is not a plain decimal`);
  const parsed = new Decimal(text);
  if (parsed.decimalPlaces() > STORED_DECIMAL_PLACES) {
    throw new Error(`Line ${line}: ${column} "${text}" has more than ${STORED_DECIMAL_PLACES} decimal places, which the ledger cannot store exactly`);
  }
  const range = unstorableReason(parsed);
  if (range) throw new Error(`Line ${line}: ${column} "${text}" ${range}`);
  return parsed;
}

/** Cash moves in whole minor units; Snowball's per-unit prices carry rounding noise. */
function money(value: Decimal): Decimal {
  return settled(value.toDecimalPlaces(2, Decimal.ROUND_HALF_UP));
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
  // Line numbers count physical lines. csv-parse reports the line a record ends on; the record's
  // raw text says how many lines it spans. Line endings are made uniform only for this count.
  const records = parse(content.replace(/\r\n?/g, "\n"), { columns: true, skip_empty_lines: true, bom: true, trim: true, info: true, raw: true }) as Array<{
    record: Record<string, string>;
    info: { lines: number };
    raw: string;
  }>;
  if (!records.length) throw new Error("The Snowball export has no rows");
  const missing = REQUIRED_COLUMNS.filter((column) => !(column in records[0].record));
  if (missing.length) throw new Error(`Not a Snowball export: missing column(s) ${missing.join(", ")}`);

  return records.map(({ record, info, raw }) => {
    const spans = (raw.replace(/^\n+/, "").replace(/\n$/, "").match(/\n/g) ?? []).length;
    const line = info.lines - spans;
    const dateMatch = DATE.exec(record.Date ?? "");
    if (!dateMatch) throw new Error(`Line ${line}: Date "${record.Date}" is not YYYY-MM-DD HH:MM:SS`);
    const [, day, hours, minutes, seconds] = dateMatch;
    if (!isRealDay(day) || Number(hours) > 23 || Number(minutes) > 59 || Number(seconds) > 59) {
      throw new Error(`Line ${line}: Date "${record.Date}" is not a real date and time`);
    }
    const currency = currencyCell(record.Currency);
    if (!/^[A-Z]{3}$/.test(currency)) throw new Error(`Line ${line}: Currency "${record.Currency}" is not a currency code`);
    const feeCurrency = currencyCell(record.FeeCurrency);
    if (feeCurrency && !/^[A-Z]{3}$/.test(feeCurrency)) throw new Error(`Line ${line}: FeeCurrency "${record.FeeCurrency}" is not a currency code`);
    return {
      line,
      event: record.Event,
      date: day,
      time: `${hours}:${minutes}:${seconds}`,
      symbol: record.Symbol,
      price: decimal(record.Price, "Price", line),
      quantity: decimal(record.Quantity, "Quantity", line),
      currency,
      feeTax: decimal(record.FeeTax, "FeeTax", line),
      feeTaxBlank: (record.FeeTax ?? "").trim() === "",
      exchange: record.Exchange ?? "",
      feeCurrency,
      note: record.Note ?? "",
      record
    };
  });
}

/** The facts a row's identity is made of; two rows with equal facts are interchangeable. */
function rowFacts(row: Row): string {
  return [row.date, row.symbol, row.exchange, row.currency, row.event, row.price.toFixed(), row.quantity.toFixed(), row.feeTax.toFixed()].join(":");
}

/** The fixed order of a day's rows: time printed, event, then the row's own facts (the file's order never counts). */
function dayOrder(a: Row, b: Row): number {
  if (a.date !== b.date) return a.date < b.date ? -1 : 1;
  if (a.time !== b.time) return a.time < b.time ? -1 : 1;
  const rank = (EVENT_RANK[a.event] ?? 9) - (EVENT_RANK[b.event] ?? 9);
  if (rank) return rank;
  if (a.event !== b.event) return a.event < b.event ? -1 : 1;
  const [x, y] = [rowFacts(a), rowFacts(b)];
  return x < y ? -1 : x > y ? 1 : 0;
}

export function parseSnowballExport(content: string, options: SnowballImportOptions): SnowballParseResult {
  const { account } = options;
  const accountKey = `${account.institutionSlug}:${account.durableKey}`;
  for (const key of ["supersededFrom", "supersededThrough"] as const) {
    const day = options[key];
    if (day !== undefined && !isRealDay(day)) throw new Error(`${key} "${day}" is not a real YYYY-MM-DD date`);
  }
  const rows = readRows(content).sort(dayOrder);

  const fundNames = new Map<string, string>();
  for (const row of rows) {
    if (row.event !== "CUSTOM_HOLDING_SETTINGS") continue;
    const name = customHoldingName(row.note);
    if (name) fundNames.set(row.symbol, name);
  }

  /**
   * The instrument as the shared catalogue will record it: identifiers checked against
   * `identifiers.ts` and passed on exactly as checked (trimmed), the exchange an exchange code.
   */
  function instrumentFor(row: Row): InstrumentIdentity {
    const hint = options.instruments?.[row.symbol];
    if (hint?.figi !== undefined && !isValidFigi(hint.figi)) throw new Error(`The profile's FIGI for ${row.symbol} is not a FIGI (twelve upper-case letters and digits whose check digit agrees)`);
    const name = hint?.name ?? (ISIN.test(row.symbol) ? (fundNames.get(row.symbol) ?? row.symbol) : undefined);
    const checked = checkInstrumentText(ISIN.test(row.symbol) ? { isin: row.symbol, name } : { symbol: row.symbol, name });
    if (!checked.ok) throw new Error(`Line ${row.line}: ${checked.reason}`);
    if (ISIN.test(row.symbol)) {
      return { isin: checked.isin, name: checked.name, figi: hint?.figi, currency: row.currency, assetType: "fund" };
    }
    if (!row.exchange) throw new Error(`Line ${row.line}: ${row.symbol} has no Exchange`);
    const identity = { symbol: checked.symbol, exchange: row.exchange, figi: hint?.figi, name: checked.name, currency: row.currency };
    // The shared catalogue's own write check, so an exchange it would refuse at commit stops the
    // file here, offline, with its line.
    const storable = checkInstrumentIdentity(identity);
    if (!storable.ok) throw new Error(`Line ${row.line}: ${storable.reason}`);
    return identity;
  }

  /** What the file's running holdings are keyed by: the instrument, not the bare symbol. */
  function holdingKey(row: Row): string {
    return ISIN.test(row.symbol) ? row.symbol : `${row.symbol}|${row.exchange}|${row.currency}`;
  }

  const transactions: CanonicalTransaction[] = [];
  const heldOut: SnowballHeldOut[] = [];
  const oversold: SnowballParseResult["oversold"] = [];
  const holdings = new Map<string, SnowballPosition>();
  /** Instruments bought on a day before the one being read. */
  const acquiredBefore = new Set<string>();
  const acquiredToday = new Set<string>();
  let today = "";
  const occurrences = new Map<string, number>();
  // Each source row owns three seconds of its day, by its place in the day's fixed order: the
  // cash leg before the trade, the trade, and the cash leg after it. A row's times therefore do
  // not depend on the cash rule, on which other rows are held out, or on the file's order.
  const rowsOnDate = new Map<string, number>();
  for (const row of rows) rowsOnDate.set(row.date, (rowsOnDate.get(row.date) ?? 0) + 1);
  const slotOf = new Map<Row, number>();
  const rowOfDay = new Map<string, number>();
  for (const row of rows) {
    const index = rowOfDay.get(row.date) ?? 0;
    rowOfDay.set(row.date, index + 1);
    slotOf.set(row, index);
  }
  const keptDividends: Array<() => void> = [];
  const internalCash = createInternalCash(options.internalCash, { currency: account.currency ?? "" });
  let handoff: SnowballParseResult["handoff"] = null;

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
   * Noon UTC is the same calendar day in every time zone the ledger is read in. A leg's time is
   * its row's slot (three seconds per row) plus the leg's place in it, so each cash leg sits next
   * to its trade and the day's fixed order holds.
   */
  const LEG_OFFSET: Record<string, number> = { deposit: 0, buy: 1, sell: 1, dividend: 1, split: 1, withdrawal: 2, fee: 2 };
  function nextTime(row: Row, leg: string): Date {
    const slot = slotOf.get(row);
    const offset = LEG_OFFSET[leg];
    if (slot === undefined || offset === undefined) throw new Error(`Line ${row.line}: no time slot for its ${leg} leg`);
    const seconds = slot * 3 + offset;
    if (seconds >= 12 * 60 * 60) throw new Error(`Line ${row.line}: too many rows on ${row.date}`);
    return new Date(Date.parse(`${row.date}T12:00:00Z`) + seconds * 1000);
  }

  /**
   * The row's identity: its account, its own facts (day, symbol, exchange, currency, event,
   * price, quantity, fee), and a counter that tells identical rows of one day apart.
   */
  function rowId(row: Row): string {
    const facts = rowFacts(row);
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
      tradeDate: nextTime(row, leg),
      currency: row.currency,
      fees: "0",
      taxes: "0",
      externalId: `${id}:${leg}`,
      metadata: { snowball: { line: row.line, row: row.record, rule } },
      ...fields
    });
  }

  function checkRow(row: Row) {
    if (row.currency === "GBX") {
      throw new Error(`Line ${row.line}: ${row.event} is priced in pence (GBp); this importer reads amounts in a currency's main unit and does not convert pence`);
    }
    if (row.feeCurrency && row.feeCurrency !== row.currency && !row.feeTax.isZero()) {
      throw new Error(`Line ${row.line}: fee currency ${row.feeCurrency} differs from ${row.currency}`);
    }
    if (row.feeTax.isNegative()) throw new Error(`Line ${row.line}: FeeTax is negative`);
    if ((row.event === "BUY" || row.event === "SELL") && (!row.quantity.gt(0) || !row.price.gt(0))) {
      throw new Error(`Line ${row.line}: ${row.event} needs a positive price and quantity`);
    }
    if (row.event === "SPLIT" && !row.price.gt(0)) throw new Error(`Line ${row.line}: SPLIT needs a positive ratio in Price`);
  }

  /** A row whose fee or tax enters the cash it writes must state it, if only as 0. */
  function requireFeeTax(row: Row) {
    if (row.feeTaxBlank) {
      throw new Error(`Line ${row.line}: ${row.event} has a blank FeeTax; Snowball's format requires it (0 when there is none), and a blank is not read as zero`);
    }
  }

  function move(row: Row, instrument: InstrumentIdentity, delta: Decimal) {
    const key = holdingKey(row);
    const quantity = (holdings.get(key)?.quantity ?? new Decimal(0)).plus(delta);
    const range = unstorableReason(quantity);
    if (range) throw new Error(`Line ${row.line}: the holding of ${row.symbol} after this row ${range}`);
    holdings.set(key, { symbol: row.symbol, instrument, quantity });
    if (quantity.isNegative()) oversold.push({ line: row.line, date: row.date, symbol: row.symbol, quantity });
  }

  /** The shares a split adds to the holding, checked against what the ledger can store. */
  function splitAdds(row: Row, held: Decimal): Decimal {
    const added = settled(exact(held).mul(exact(row.price).minus(1)));
    const reason = unstorableReason(added);
    if (reason) throw new Error(`Line ${row.line}: the split of ${row.symbol} adds ${added.toFixed()} shares, which ${reason}`);
    return added;
  }

  function snapshot(): SnowballPosition[] {
    return [...holdings.values()].map((position) => ({ ...position }));
  }

  for (const row of rows) {
    if (row.date !== today) {
      for (const key of acquiredToday) acquiredBefore.add(key);
      acquiredToday.clear();
      today = row.date;
    }
    if (options.supersededThrough && !handoff && row.date > options.supersededThrough) {
      handoff = { through: options.supersededThrough, positions: snapshot() };
    }
    // Row ids and times depend only on a row's own day, so the rows kept are unchanged.
    if (options.supersededFrom && row.date >= options.supersededFrom) {
      holdOut(row, "SUPERSEDED");
      continue;
    }
    if (options.supersededThrough && row.date <= options.supersededThrough) {
      // The statements supply these rows, but the file still has to know what it holds
      // afterwards: a later sale is not oversold, and a later dividend has its holding. Every
      // row that carries holdings across is read as strictly as a row that is imported, and an
      // event this reader does not know stops the file: it might move units it cannot follow.
      switch (row.event) {
        case "BUY":
          checkRow(row);
          acquiredToday.add(holdingKey(row));
          move(row, instrumentFor(row), row.quantity);
          break;
        case "SELL":
          checkRow(row);
          move(row, instrumentFor(row), row.quantity.negated());
          break;
        case "SPLIT": {
          checkRow(row);
          const held = holdings.get(holdingKey(row))?.quantity ?? new Decimal(0);
          if (held.gt(0)) move(row, instrumentFor(row), splitAdds(row, held));
          break;
        }
        case "DIVIDEND":
        case "CUSTOM_HOLDING_PRICE":
        case "CUSTOM_HOLDING_SETTINGS":
        case "CASH_IN":
        case "CASH_OUT":
          break;
        default:
          throw new Error(`Line ${row.line}: unsupported Snowball event "${row.event}" in the period supersededThrough covers; it may move units the file's later rows depend on`);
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
        holdOut(row, "CASH_ROW", settled(exact(row.price).mul(exact(row.quantity))));
        break;
      case "BUY": {
        checkRow(row);
        requireFeeTax(row);
        const cost = money(exact(row.price).mul(exact(row.quantity)).plus(exact(row.feeTax)));
        // A sale must leave positive proceeds; a purchase must likewise cost something once rounded
        // to the penny, or it would add a holding that carries no cost.
        if (!cost.gt(0)) {
          throw new Error(`Line ${row.line}: BUY costs ${cost.toFixed(2)} once rounded to the penny; a purchase that costs nothing would add a holding with no cost`);
        }
        const id = rowId(row);
        const instrument = instrumentFor(row);
        const label = instrument.symbol ?? instrument.name ?? row.symbol;
        const leg = internalCash.legFor({ date: row.date, fund: row.symbol, side: "BUY", value: cost, currency: row.currency });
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
        acquiredToday.add(holdingKey(row));
        move(row, instrument, row.quantity);
        break;
      }
      case "SELL": {
        checkRow(row);
        requireFeeTax(row);
        const gross = settled(exact(row.price).mul(exact(row.quantity)).minus(exact(row.feeTax)));
        const proceeds = money(gross);
        if (!gross.gt(0) || !proceeds.gt(0)) {
          throw new Error(`Line ${row.line}: SELL leaves no positive proceeds after its fee (${gross.toFixed()}); a sale cannot pay money in`);
        }
        const id = rowId(row);
        const instrument = instrumentFor(row);
        const label = instrument.symbol ?? instrument.name ?? row.symbol;
        const leg = internalCash.legFor({ date: row.date, fund: row.symbol, side: "SELL", value: proceeds, currency: row.currency });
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
        move(row, instrument, row.quantity.negated());
        break;
      }
      case "DIVIDEND": {
        checkRow(row);
        requireFeeTax(row);
        // Snowball puts the gross dividend in Quantity and the tax withheld in FeeTax.
        const net = money(row.quantity.minus(row.feeTax));
        if (!net.gt(0)) throw new Error(`Line ${row.line}: DIVIDEND is not positive after tax`);
        const unheld = !acquiredBefore.has(holdingKey(row));
        if (unheld && !options.keepDividendsWithoutHolding) {
          holdOut(row, "DIVIDEND_WITHOUT_HOLDING", net);
          break;
        }
        const instrument = instrumentFor(row);
        const label = instrument.symbol ?? instrument.name ?? row.symbol;
        const write = () => {
          const id = rowId(row);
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
        // Written after every other row, in slots after every row of its day.
        if (unheld) {
          const day = row.date;
          const later = rowsOnDate.get(day) as number;
          rowsOnDate.set(day, later + 1);
          slotOf.set(row, later);
          keptDividends.push(write);
        }
        else write();
        break;
      }
      case "SPLIT": {
        checkRow(row);
        // Snowball puts the ratio in Price. The ledger records a split as the shares it adds.
        const held = holdings.get(holdingKey(row))?.quantity ?? new Decimal(0);
        if (!held.gt(0)) {
          holdOut(row, "SPLIT_WITHOUT_HOLDING");
          break;
        }
        const id = rowId(row);
        const instrument = instrumentFor(row);
        const added = splitAdds(row, held);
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
        move(row, instrument, added);
        break;
      }
      default:
        throw new Error(`Line ${row.line}: unsupported Snowball event "${row.event}"`);
    }
  }
  if (options.supersededThrough && !handoff) handoff = { through: options.supersededThrough, positions: snapshot() };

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
  const unstorable = unstorableFields(transactions);
  if (unstorable.length) throw new Error(unstorable[0]);

  return { transactions, heldOut, positions: snapshot(), oversold, handoff };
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
    supersededFrom: zDay.optional(),
    supersededThrough: zDay.optional(),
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
  /** Cash in less cash out over the rows, per currency; a file without a cash record must leave none in any. */
  cashLeft: Array<{ currency: string; amount: Decimal }>;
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
  if (profile.internalCash && account.accountType !== AccountType.PENSION) {
    problems.push(`the profile has internalCash, which says the account pays nothing out, but its accountType is ${account.accountType}, not PENSION`);
  }
  if (profile.supersededFrom && profile.supersededThrough && profile.supersededFrom <= profile.supersededThrough) {
    problems.push(`supersededFrom (${profile.supersededFrom}) must come after supersededThrough (${profile.supersededThrough})`);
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
  const sums = new Map<string, Decimal>();
  for (const tx of parsed?.transactions ?? []) sums.set(tx.currency, (sums.get(tx.currency) ?? new Decimal(0)).plus(D(tx.amount ?? 0)));
  const cashLeft = [...sums.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([currency, amount]) => ({ currency, amount }));
  for (const { currency, amount } of cashLeft) {
    if (!amount.isZero()) problems.push(`the import would leave ${amount.toFixed(2)} ${currency} of cash in an account without a cash record`);
  }
  return { filename: file.filename, content: file.content, profile, account, accountKey: `${account.institutionSlug}:${account.durableKey}`, parsed, cashLeft, problems };
}
