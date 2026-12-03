import { parse } from "csv-parse/sync";
import { AccountType, TransactionSource, TransactionType } from "@prisma/client";
import { z } from "zod";
import { Decimal } from "@/lib/decimal";
import { STORED_DECIMAL_PLACES } from "@/lib/import/formats/values";
import { isInstrumentName, isIsin, isValidFigi } from "@/lib/ledger/identifiers";
import type { CanonicalAccount, CanonicalTransaction, InstrumentIdentity } from "@/lib/ledger/types";

/**
 * Hargreaves Lansdown's transaction history for one account ("Portfolio Summary", the CSV
 * its site downloads from an account's transaction history). A file lists every movement of
 * the account's cash between two dates, newest first:
 *
 *   Reference    Description                                   ledger row
 *   B<digits>    <fund name> <units> @  <pence>                BUY on the trade date
 *   S<digits>    <fund name> [Fee Sale - ]<units> @  <pence>   SELL on the trade date
 *   MANAGE FEE   HL Stocks & Shares ISA To A/C ...             FEE
 *   INTEREST     Interest From ... TO ...                      INTEREST
 *   URI<SEDOL>   Unit Rebate Re-Investment <fund> (            DIVIDEND on the fund (a rebate of
 *                                                              the fund's charge, paid in cash
 *                                                              and then used to buy units)
 *
 * It is a record with real cash, so purchases and sales move the account's cash and nothing
 * is deposited or withdrawn unless the file says so. A fund's price is in pence and the
 * value in pounds; a value that is worse than units times price by exactly a dealing charge
 * in force that day carries the charge as the row's fee.
 *
 * A file states neither its period nor an opening or closing balance. What the account held
 * before the first file is given as the opening: under the rule for shares that arrive
 * without a cash record it becomes one DEPOSIT and one BUY per fund on the opening date.
 * The closing (the units and cash the broker shows on a later date) is what proves the
 * files are complete: the opening plus every row must equal it, no fund may go below zero on
 * the way, and the cash may not end a day below zero. Anything this reader does not
 * recognise is reported as a problem, never skipped silently, and nothing is repaired to make
 * it importable.
 *
 * The value column must be headed in pounds ("Value (£)"), a figure's thousands must be grouped
 * in threes, and the opening's value is exact (no broker cash amount stands behind it to round
 * it to). A deal is named by its reference and a cash row by its facts and its place among
 * identical rows; a row two files share is loaded once, and only when both copies state the
 * same date, settlement, fund, units, price, value, and charge. A row's time is its trade date,
 * its kind's block of minutes, and its place among identical rows, never its place in the file.
 *
 * Pure: no database, network, or logging. `scripts/import-hargreaves.ts` and
 * `src/lib/import/hargreaves-loader.ts` do the rest.
 */
export const HARGREAVES_PROVIDER = "hargreaves-history";
/** The catalogue institution every profile must name (src/lib/ledger/institutions.ts). */
export const HARGREAVES_INSTITUTION = "hargreaves_lansdown";

export type HargreavesFund = {
  name: string;
  /** The fund's name exactly as the history's descriptions spell it. */
  statementNames: string[];
  figi?: string;
};

export type HargreavesOpening = {
  date: string;
  /** Where the units come from, for the rows' evidence. */
  evidence: string;
  holdings: Array<{ isin: string; units: string; pricePence: string; priceSource: string }>;
};

export type HargreavesClosing = {
  date: string;
  cash: string;
  evidence: string;
  holdings: Array<{ isin: string; units: string }>;
};

export type HargreavesOptions = {
  account: CanonicalAccount;
  clientNumber: string;
  /** Fund details keyed by ISIN. */
  funds: Record<string, HargreavesFund>;
  /** Charges per fund deal, each from the date it came into force. */
  dealingCharges?: Array<{ from: string; amount: string }>;
  opening?: HargreavesOpening;
  closing?: HargreavesClosing;
};

export type HargreavesRowKind = "BUY" | "SELL" | "FEE" | "INTEREST" | "REBATE";

export type HargreavesRow = {
  /** The record's position in the file, counted from the first row under the header. */
  record: number;
  line: string;
  kind: HargreavesRowKind;
  tradeDate: string;
  settleDate: string;
  reference: string;
  description: string;
  /** Signed cash movement in pounds. */
  value: Decimal;
  isin?: string;
  units?: Decimal;
  pricePence?: Decimal;
  feeSale?: boolean;
  /** The dealing charge inside a trade's value. */
  charge?: Decimal;
};

export type HargreavesFile = {
  clientNumber: string | null;
  /** "Valuation as at": when the file was made. */
  generated: string | null;
  from: string | null;
  to: string | null;
  /** Oldest first. */
  rows: HargreavesRow[];
  problems: string[];
};

export type HargreavesLedger = {
  /** The opening deposit and purchases; empty without an opening. */
  opening: CanonicalTransaction[];
  /** Each file's rows in the order the files were given, less rows an earlier file already had. */
  perFile: CanonicalTransaction[][];
  /** Rows left out because an earlier file had them. */
  repeated: number;
  openingValue: Decimal;
  /** Units and cash after the last row. */
  holdings: Array<{ isin: string; name: string; units: Decimal }>;
  cash: Decimal;
  lowestCash: { date: string; balance: Decimal } | null;
  from: string | null;
  to: string | null;
  problems: string[];
};

const ZERO = new Decimal(0);
const PENNY = new Decimal("0.01");
const COLUMNS = ["Trade date", "Settle date", "Reference", "Description", "Unit cost (p)", "Quantity"];
/**
 * A figure as the history writes it: thousands grouped by commas in threes ("1,100.000000") or
 * not at all, and a quantity below one without its zero (".562"). "1,2.00" is not a figure.
 */
const FIGURE = String.raw`(?:(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?|\.\d+)`;
const TRADE_DESCRIPTION = new RegExp(String.raw`^(.*?)\s+(Fee Sale - )?(${FIGURE}) @\s+(${FIGURE})$`);
const NUMBER = new RegExp(String.raw`^-?${FIGURE}$`);
/** The value column's heading: the account's currency is pounds (the file is read as Latin-1). */
const VALUE_HEADING = "Value (\u00a3)";
const DAY = /^\d{4}-\d\d-\d\d$/;

/* ------------------------------------------------------------------------------------------ */
/* The profile                                                                                 */
/* ------------------------------------------------------------------------------------------ */

const isinText = z.string().refine(isIsin, { error: "not a valid ISIN (12 characters ending in a check digit that agrees)" });
const day = z
  .string()
  .regex(DAY, { error: "not YYYY-MM-DD" })
  .refine((value) => {
    const time = Date.parse(`${value}T00:00:00Z`);
    return !Number.isNaN(time) && new Date(time).toISOString().slice(0, 10) === value;
  }, { error: "not a calendar date" });
/** A non-negative exact decimal the ledger can store (at most twelve places). */
const positive = z
  .string()
  .regex(/^\d+(\.\d+)?$/, { error: "not a non-negative decimal" })
  .refine((value) => new Decimal(value).decimalPlaces() <= STORED_DECIMAL_PLACES, {
    error: `more than ${STORED_DECIMAL_PLACES} decimal places, which the ledger cannot store exactly`
  });
const instrumentName = z.string().refine(isInstrumentName, { error: "not an instrument name (printable text of at most 120 characters)" });

/**
 * The profile `scripts/import-hargreaves.ts` reads, in the predecessor's format. The account's
 * institution must be the catalogue's Hargreaves Lansdown; `institutionName` is accepted for
 * the format's sake and not used (an import never adds to the catalogue).
 */
export const hargreavesProfileSchema = z
  .object({
    account: z
      .object({
        institutionSlug: z.literal(HARGREAVES_INSTITUTION, { error: `the institution must be "${HARGREAVES_INSTITUTION}"` }),
        institutionName: z.string().min(1),
        durableKey: z.string().min(1).max(200),
        name: z.string().min(1).max(200),
        accountType: z.nativeEnum(AccountType),
        currency: z.literal("GBP")
      })
      .strict(),
    clientNumber: z.string().regex(/^\d+$/),
    funds: z.record(
      isinText,
      z
        .object({
          name: instrumentName,
          statementNames: z.array(z.string().min(1)).min(1),
          figi: z.string().refine(isValidFigi, { error: "not a FIGI (twelve upper-case letters and digits whose check digit agrees)" }).optional()
        })
        .strict()
    ),
    dealingCharges: z.array(z.object({ from: day, amount: positive }).strict()).optional(),
    opening: z
      .object({
        date: day,
        evidence: z.string().min(1),
        holdings: z.array(z.object({ isin: isinText, units: positive, pricePence: positive, priceSource: z.string().min(1) }).strict()).min(1)
      })
      .strict()
      .optional(),
    closing: z
      .object({ date: day, cash: positive, evidence: z.string().min(1), holdings: z.array(z.object({ isin: isinText, units: positive }).strict()) })
      .strict()
  })
  .strict();

export type HargreavesProfile = z.infer<typeof hargreavesProfileSchema>;

/** Reads a profile's JSON text; the problems name the field and what is wrong with it. */
export function parseHargreavesProfile(text: string): { profile: HargreavesProfile; problems: [] } | { profile: null; problems: string[] } {
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    return { profile: null, problems: ["the profile is not valid JSON"] };
  }
  const parsed = hargreavesProfileSchema.safeParse(json);
  if (!parsed.success) {
    return {
      profile: null,
      problems: parsed.error.issues.map((issue) => {
        // A record's bad key is reported with its own check's message.
        const message = issue.code === "invalid_key" ? (issue.issues[0]?.message ?? issue.message) : issue.message;
        return `profile ${issue.path.length ? issue.path.join(".") : "(top level)"}: ${message}`;
      })
    };
  }
  return { profile: parsed.data, problems: [] };
}

/* ------------------------------------------------------------------------------------------ */
/* One file                                                                                    */
/* ------------------------------------------------------------------------------------------ */

function isoDate(value: string): string | null {
  const match = /^(\d\d)\/(\d\d)\/(\d{4})$/.exec(value.trim());
  if (!match) return null;
  const iso = `${match[3]}-${match[2]}-${match[1]}`;
  const time = Date.parse(`${iso}T00:00:00Z`);
  return Number.isNaN(time) || new Date(time).toISOString().slice(0, 10) !== iso ? null : iso;
}

function number(value: string): Decimal | null {
  const trimmed = value.trim();
  return NUMBER.test(trimmed) ? new Decimal(trimmed.replace(/,/g, "")) : null;
}

const squash = (value: string) => value.replace(/\s+/g, " ").trim();

/** Read one file. `text` is the file decoded as Latin-1 (it has a pound sign in its header). */
export function parseHargreavesHistory(text: string, options: Pick<HargreavesOptions, "funds" | "dealingCharges">): HargreavesFile {
  const problems: string[] = [];
  let records: string[][];
  try {
    records = parse(text, { relax_column_count: true, skip_empty_lines: true, bom: true }) as string[][];
  } catch (error) {
    return { clientNumber: null, generated: null, from: null, to: null, rows: [], problems: [`not readable as CSV: ${error instanceof Error ? error.message : String(error)}`] };
  }

  const headerIndex = records.findIndex((record) => COLUMNS.every((column, index) => record[index]?.trim() === column) && /^Value \(.*\)$/.test(record[6]?.trim() ?? ""));
  if (headerIndex === -1) {
    return { clientNumber: null, generated: null, from: null, to: null, rows: [], problems: ["no row of column names (Trade date, Settle date, Reference, Description, Unit cost (p), Quantity, Value)"] };
  }
  if (records[headerIndex][6].trim() !== VALUE_HEADING) {
    const heading = records[headerIndex][6].trim().slice(0, 40);
    return { clientNumber: null, generated: null, from: null, to: null, rows: [], problems: [`the value column is "${heading}", not "${VALUE_HEADING}": the account is in pounds`] };
  }
  const heading = (label: string) => records.slice(0, headerIndex).find((record) => record[0]?.trim() === label)?.[1]?.trim() || null;
  const clientNumber = heading("Client Number:");
  const generated = heading("Valuation as at");
  if (!clientNumber) problems.push("no client number above the rows");

  const fundByName = new Map<string, string>();
  for (const [isin, fund] of Object.entries(options.funds)) {
    for (const name of fund.statementNames) {
      const key = squash(name);
      if (fundByName.has(key) && fundByName.get(key) !== isin) problems.push(`the name "${key}" is given to two funds in the profile`);
      fundByName.set(key, isin);
    }
  }
  const fundBySedol = new Map(Object.keys(options.funds).map((isin) => [isin.slice(4, 11), isin]));
  const charges = (options.dealingCharges ?? []).map((charge) => ({ from: charge.from, amount: new Decimal(charge.amount) }));

  const rows: HargreavesRow[] = [];
  records.slice(headerIndex + 1).forEach((record, index) => {
    const position = index + 1;
    const line = record.join(" | ");
    const bad = (reason: string) => problems.push(`row ${position} (${line}): ${reason}`);
    if (record.length !== 7) return bad(`has ${record.length} columns, not 7`);
    const [tradeText, settleText, referenceText, descriptionText, priceText, quantityText, valueText] = record;
    const tradeDate = isoDate(tradeText);
    const settleDate = isoDate(settleText);
    const value = number(valueText);
    const reference = referenceText.trim();
    const description = squash(descriptionText);
    if (!tradeDate || !settleDate) return bad("a date is not dd/mm/yyyy");
    if (!value) return bad("the value is not a number");
    if (value.decimalPlaces() > 2) return bad("the value has fractions of a penny");
    const common = { record: position, line, tradeDate, settleDate, reference, description, value };
    const noUnits = priceText.trim() === "n/a" && quantityText.trim() === "n/a";

    if (/^[BS]\d+$/.test(reference)) {
      const buy = reference.startsWith("B");
      const match = TRADE_DESCRIPTION.exec(description);
      if (!match) return bad("the description is not <fund> <units> @ <price>");
      const isin = fundByName.get(squash(match[1]));
      if (!isin) return bad(`the fund "${squash(match[1])}" is not in the profile`);
      const units = number(quantityText);
      const pricePence = number(priceText);
      if (!units || !pricePence || !units.gt(0) || !pricePence.gt(0)) return bad("the units or the price is not a positive number");
      if (!units.eq(number(match[3]) ?? ZERO) || !pricePence.eq(number(match[4]) ?? ZERO)) return bad("the description's units or price differ from the columns'");
      // The ledger stores twelve places: the units as written, the price in pounds (two more).
      if (units.decimalPlaces() > STORED_DECIMAL_PLACES || pricePence.div(100).decimalPlaces() > STORED_DECIMAL_PLACES) {
        return bad(`the units or the price in pounds has more than ${STORED_DECIMAL_PLACES} decimal places, which the ledger cannot store exactly`);
      }
      if (buy ? !value.lt(0) : !value.gt(0)) return bad(buy ? "a purchase with money coming in" : "a sale with money going out");
      if (match[2] && buy) return bad("a fee sale that is a purchase");
      // What the deal cost beyond units times price: nothing, or a dealing charge in force.
      const gross = units.times(pricePence).div(100);
      const extra = buy ? value.negated().minus(gross) : gross.minus(value);
      let charge = ZERO;
      if (extra.abs().gt(PENNY)) {
        const inForce = charges.filter((candidate) => candidate.from <= tradeDate && candidate.amount.minus(extra).abs().lte(PENNY));
        if (!inForce.length) return bad(`the value differs from units times price by ${extra.toFixed(2)}, which is no dealing charge in the profile`);
        charge = inForce[0].amount;
      }
      rows.push({ ...common, kind: buy ? "BUY" : "SELL", isin, units, pricePence, feeSale: Boolean(match[2]), charge });
      return;
    }
    if (!noUnits) return bad("has a unit cost or a quantity but is not a purchase or a sale");
    if (reference === "MANAGE FEE") {
      if (!value.lt(0)) return bad("a management fee that is not money going out");
      rows.push({ ...common, kind: "FEE" });
      return;
    }
    if (reference === "INTEREST") {
      if (!value.gt(0)) return bad("interest that is not money coming in");
      rows.push({ ...common, kind: "INTEREST" });
      return;
    }
    const rebate = /^URI([0-9A-Z]{7})$/.exec(reference);
    if (rebate && /^Unit Rebate Re-Investment\b/.test(description)) {
      const isin = fundBySedol.get(rebate[1]);
      if (!isin) return bad(`the rebate's fund (SEDOL ${rebate[1]}) is not in the profile`);
      if (!value.gt(0)) return bad("a rebate that is not money coming in");
      rows.push({ ...common, kind: "REBATE", isin });
      return;
    }
    bad(`the reference "${reference}" is not one this reader knows`);
  });

  // The file is newest first; keep its order within a day, oldest first.
  rows.reverse();
  rows.sort((a, b) => (a.tradeDate < b.tradeDate ? -1 : a.tradeDate > b.tradeDate ? 1 : 0));
  return { clientNumber, generated, from: rows[0]?.tradeDate ?? null, to: rows[rows.length - 1]?.tradeDate ?? null, rows, problems };
}

/* ------------------------------------------------------------------------------------------ */
/* The ledger                                                                                  */
/* ------------------------------------------------------------------------------------------ */

/**
 * Where a row sits within its day. Money arrives before it is spent, and each kind has its
 * own block of minutes. Within its block a row's second is its place among rows identical to
 * it (a deal, named by its own reference, has none), never its place in the file, so a row
 * added to a day by a later export, or a file in another order, does not move the time of a
 * row already loaded.
 */
const SLOT: Record<"OPENING" | HargreavesRowKind, { hour: number; minute: number }> = {
  OPENING: { hour: 8, minute: 0 },
  REBATE: { hour: 12, minute: 0 },
  INTEREST: { hour: 12, minute: 5 },
  SELL: { hour: 12, minute: 10 },
  BUY: { hour: 12, minute: 20 },
  FEE: { hour: 12, minute: 30 }
};
/** Identical rows of one kind a day can hold before its block of seconds would run into the next. */
const SLOT_SECONDS = 5 * 60;

function at(date: string, slot: { hour: number; minute: number }, index: number): Date {
  return new Date(Date.parse(`${date}T00:00:00Z`) + ((slot.hour * 60 + slot.minute) * 60 + index) * 1000);
}

/** The prefix of every external id this importer writes for a client. */
export function hargreavesIdPrefix(clientNumber: string): string {
  return `hl:${clientNumber}:`;
}

/**
 * Whether a stored row (by external id and UTC day) is one a plan accounts for completely: a row
 * of the client dated within a file's period (a file lists every movement of its period), or the
 * opening (the profile states it whole). Such a row the plan no longer writes was written from a
 * file or an opening since corrected.
 */
export function hargreavesCovers(clientNumber: string, files: Array<Pick<HargreavesFile, "from" | "to">>): (externalId: string, day: string) => boolean {
  const own = hargreavesIdPrefix(clientNumber);
  const periods = files.flatMap((file) => (file.from && file.to ? [{ from: file.from, to: file.to }] : []));
  return (externalId, day) =>
    externalId.startsWith(own) && (externalId.startsWith(`${own}opening:`) || periods.some((period) => day >= period.from && day <= period.to));
}

/** Turn the opening and the files into ledger rows, and check them against the closing. */
export function buildHargreavesLedger(files: HargreavesFile[], options: HargreavesOptions): HargreavesLedger {
  const problems: string[] = [];
  const { account, clientNumber, funds, opening, closing } = options;
  const prefix = `hl:${clientNumber}`;
  const instrumentFor = (isin: string): InstrumentIdentity => ({ isin, name: funds[isin]?.name, figi: funds[isin]?.figi, currency: "GBP", assetType: "fund" });
  const base = { source: TransactionSource.CSV, account, currency: "GBP", fees: "0", taxes: "0" } as const;

  // Every movement, in ledger order, for the walk that checks units and cash.
  type Step = { when: Date; date: string; cash: Decimal; isin?: string; units?: Decimal };
  const steps: Step[] = [];
  const note = (tx: CanonicalTransaction, date: string, isin?: string, units?: Decimal) =>
    steps.push({ when: tx.tradeDate, date, cash: new Decimal(tx.amount as string), isin, units });

  const openingRows: CanonicalTransaction[] = [];
  let openingValue = ZERO;
  if (opening) {
    if (!DAY.test(opening.date)) problems.push(`the opening date ${opening.date} is not YYYY-MM-DD`);
    const seen = new Set<string>();
    const buys = [...opening.holdings]
      .sort((a, b) => a.isin.localeCompare(b.isin))
      .flatMap((holding) => {
        const units = new Decimal(holding.units);
        const pricePence = new Decimal(holding.pricePence);
        if (!funds[holding.isin]) problems.push(`opening fund ${holding.isin} is not in the profile's funds`);
        if (seen.has(holding.isin)) problems.push(`opening fund ${holding.isin} is listed twice`);
        seen.add(holding.isin);
        if (!units.gt(0) || !pricePence.gt(0)) {
          problems.push(`opening fund ${holding.isin} needs positive units and a positive price`);
          return [];
        }
        if (units.decimalPlaces() > STORED_DECIMAL_PLACES || pricePence.div(100).decimalPlaces() > STORED_DECIMAL_PLACES) {
          problems.push(`opening fund ${holding.isin}: the units or the price in pounds has more than ${STORED_DECIMAL_PLACES} decimal places`);
          return [];
        }
        // The purchase's value in pounds, exactly (the deposit is the sum of these). No broker
        // cash amount stands behind it, so nothing justifies rounding it to the penny.
        const value = units.times(pricePence).div(100);
        if (value.decimalPlaces() > STORED_DECIMAL_PLACES) {
          problems.push(`opening fund ${holding.isin}: its value in pounds has more than ${STORED_DECIMAL_PLACES} decimal places`);
          return [];
        }
        return [{ ...holding, units, pricePence, value }];
      });
    openingValue = buys.reduce((total, buy) => total.plus(buy.value), ZERO);
    if (buys.length) {
      const deposit: CanonicalTransaction = {
        ...base,
        type: TransactionType.DEPOSIT,
        tradeDate: at(opening.date, SLOT.OPENING, 0),
        amount: openingValue.toFixed(),
        description: `Opening holdings on ${opening.date}: value of ${buys.length} funds already held`,
        externalId: `${prefix}:opening:${opening.date}:deposit`,
        metadata: {
          hargreaves: {
            clientNumber,
            rule: "Holdings that arrive without a cash record: a deposit of their value, then a purchase of each at that day's price",
            evidence: opening.evidence
          }
        }
      };
      openingRows.push(deposit);
      note(deposit, opening.date);
      buys.forEach((buy, index) => {
        const row: CanonicalTransaction = {
          ...base,
          type: TransactionType.BUY,
          tradeDate: at(opening.date, SLOT.OPENING, index + 1),
          amount: buy.value.negated().toFixed(),
          quantity: buy.units.toFixed(),
          price: buy.pricePence.div(100).toFixed(),
          description: `Opening holding: ${funds[buy.isin]?.name ?? buy.isin}`,
          instrument: instrumentFor(buy.isin),
          externalId: `${prefix}:opening:${opening.date}:${buy.isin}`,
          metadata: {
            hargreaves: {
              clientNumber,
              rule: "Opening holding bought with the opening deposit, valued at the opening date's price",
              priceSource: buy.priceSource,
              evidence: opening.evidence
            }
          }
        };
        openingRows.push(row);
        note(row, opening.date, buy.isin, buy.units);
      });
    }
  }

  // Every economic fact a row states, to compare two files' copies of one row before one is
  // left out: a deal's reference, or a cash row's identity, on rows that differ is a fault.
  const statedFacts = (row: HargreavesRow) =>
    [row.tradeDate, row.settleDate, row.kind, row.isin ?? "", row.units?.toFixed() ?? "", row.pricePence?.toFixed() ?? "", row.value.toFixed(2), row.charge?.toFixed(2) ?? "", row.feeSale ? "fee sale" : ""].join(":");
  const emitted = new Map<string, string>();
  let repeated = 0;
  const perFile = files.map((file) => {
    if (file.clientNumber && file.clientNumber !== clientNumber) problems.push(`a file is of client ${file.clientNumber}, not of ${clientNumber}`);
    const occurrences = new Map<string, number>();
    const references = new Set<string>();
    const transactions: CanonicalTransaction[] = [];
    for (const row of file.rows) {
      const trade = row.kind === "BUY" || row.kind === "SELL";
      let externalId: string;
      let occurrence = 1;
      if (trade) {
        // A deal's reference is its own; the same reference twice in one file is a fault.
        if (references.has(row.reference)) problems.push(`reference ${row.reference} is on two deals in one file`);
        references.add(row.reference);
        externalId = `${prefix}:deal:${row.reference}`;
      } else {
        // Cash rows share their references; identical ones on a day are told apart by a counter.
        const facts = [row.tradeDate, row.kind, row.reference, row.value.toFixed(2)].join(":");
        occurrence = (occurrences.get(facts) ?? 0) + 1;
        occurrences.set(facts, occurrence);
        externalId = `${prefix}:${facts}:${occurrence}`;
      }
      if (occurrence > SLOT_SECONDS) problems.push(`more than ${SLOT_SECONDS} identical ${row.kind} rows on ${row.tradeDate}; this reader cannot place them within the day`);
      const tradeDate = at(row.tradeDate, SLOT[row.kind], occurrence - 1);
      const known = emitted.get(externalId);
      if (known !== undefined) {
        // An earlier file has this row: it must say exactly the same, or the files disagree.
        if (known !== statedFacts(row)) {
          problems.push(
            trade
              ? `reference ${row.reference} is on two different deals (the files differ in its date, settlement, fund, units, price, value, or charge)`
              : `the ${row.kind} row of ${row.tradeDate} (${row.reference}, ${row.value.toFixed(2)}) differs between two files in its settlement date`
          );
        }
        repeated += 1;
        continue;
      }
      emitted.set(externalId, statedFacts(row));
      const metadata = (rule: string) => ({ hargreaves: { clientNumber, reference: row.reference, line: row.line, rule } });
      const settleDate = row.settleDate === row.tradeDate ? undefined : new Date(Date.parse(`${row.settleDate}T12:00:00Z`));
      let tx: CanonicalTransaction;
      if (trade) {
        const name = funds[row.isin as string]?.name ?? row.isin;
        tx = {
          ...base,
          type: row.kind === "BUY" ? TransactionType.BUY : TransactionType.SELL,
          tradeDate,
          settleDate,
          amount: row.value.toFixed(2),
          quantity: (row.units as Decimal).toFixed(),
          price: (row.pricePence as Decimal).div(100).toFixed(),
          fees: (row.charge ?? ZERO).toFixed(2),
          description: `${row.kind === "BUY" ? "Buy" : row.feeSale ? "Sell to pay fees" : "Sell"} ${name}`,
          instrument: instrumentFor(row.isin as string),
          externalId,
          metadata: metadata(
            `Deal on its trade date at the history's price${row.charge?.gt(0) ? `; the value includes a dealing charge of ${row.charge.toFixed(2)}` : ""}`
          )
        };
      } else if (row.kind === "REBATE") {
        tx = {
          ...base,
          type: TransactionType.DIVIDEND,
          tradeDate,
          amount: row.value.toFixed(2),
          description: `Unit rebate on ${funds[row.isin as string]?.name ?? row.isin}`,
          instrument: instrumentFor(row.isin as string),
          externalId,
          metadata: metadata("A rebate of the fund's charge paid in cash, recorded as income from the fund; the purchase made with it is its own row")
        };
      } else {
        tx = {
          ...base,
          type: row.kind === "FEE" ? TransactionType.FEE : TransactionType.INTEREST,
          tradeDate,
          amount: row.value.toFixed(2),
          description: row.kind === "FEE" ? "Hargreaves Lansdown management fee" : row.description,
          externalId,
          metadata: metadata(row.kind === "FEE" ? "Fee taken from the account's cash" : "Interest on the account's cash")
        };
      }
      transactions.push(tx);
      note(tx, row.tradeDate, trade ? row.isin : undefined, trade ? (row.kind === "BUY" ? row.units : (row.units as Decimal).negated()) : undefined);
    }
    return transactions.sort((a, b) => a.tradeDate.getTime() - b.tradeDate.getTime());
  });

  const starts = files.flatMap((file) => (file.from ? [file.from] : [])).sort();
  const ends = files.flatMap((file) => (file.to ? [file.to] : [])).sort();
  const from = starts[0] ?? null;
  const to = ends[ends.length - 1] ?? null;
  if (opening && from && opening.date > from) problems.push(`the opening is dated ${opening.date}, after the first row on ${from}`);

  // Walk the rows: no fund below zero at any point, no day ending with cash below zero.
  steps.sort((a, b) => a.when.getTime() - b.when.getTime());
  const units = new Map<string, Decimal>();
  let cash = ZERO;
  let lowestCash: { date: string; balance: Decimal } | null = null;
  const short = new Set<string>();
  steps.forEach((step, index) => {
    cash = cash.plus(step.cash);
    if (step.isin && step.units) {
      const held = (units.get(step.isin) ?? ZERO).plus(step.units);
      units.set(step.isin, held);
      if (held.lt(0) && !short.has(step.isin)) {
        short.add(step.isin);
        problems.push(`${step.isin} (${funds[step.isin]?.name ?? "?"}) falls to ${held.toFixed()} units on ${step.date}; the opening lacks it or a file is missing`);
      }
    }
    if (steps[index + 1]?.date !== step.date && (!lowestCash || cash.lt(lowestCash.balance))) lowestCash = { date: step.date, balance: cash };
  });
  const lowest = lowestCash as { date: string; balance: Decimal } | null;
  if (lowest && lowest.balance.lt(0)) problems.push(`cash ends ${lowest.date} at ${lowest.balance.toFixed(2)}; the opening or a file is missing`);

  if (closing) {
    if (to && to > closing.date) problems.push(`the files run to ${to}, after the closing on ${closing.date}; give a closing read on or after the last row`);
    if (!cash.eq(new Decimal(closing.cash))) problems.push(`cash ends at ${cash.toFixed(2)}, the closing has ${new Decimal(closing.cash).toFixed(2)}`);
    const held = new Map(closing.holdings.map((holding) => [holding.isin, new Decimal(holding.units)]));
    for (const isin of [...new Set([...units.keys(), ...held.keys()])].sort()) {
      const ours = units.get(isin) ?? ZERO;
      const theirs = held.get(isin) ?? ZERO;
      if (!ours.eq(theirs)) problems.push(`${isin} (${funds[isin]?.name ?? "?"}) ends at ${ours.toFixed()} units, the closing has ${theirs.toFixed()}`);
    }
  }

  const holdings = [...units.entries()]
    .filter(([, held]) => !held.isZero())
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([isin, held]) => ({ isin, name: funds[isin]?.name ?? isin, units: held }));
  return { opening: openingRows, perFile, repeated, openingValue, holdings, cash, lowestCash: lowest, from, to, problems };
}

/* ------------------------------------------------------------------------------------------ */
/* The offline plan: a profile and its files, checked against each other                       */
/* ------------------------------------------------------------------------------------------ */

export type HargreavesInputFile = {
  /** The file's base name, used as the batch's filename and the raw payload's source. */
  name: string;
  /** The file decoded as Latin-1, exactly. */
  text: string;
};

export type HargreavesPlanFile = HargreavesInputFile & { parsed: HargreavesFile; transactions: CanonicalTransaction[] };

export type HargreavesPlan = {
  profileName: string;
  profileText: string;
  profile: HargreavesProfile;
  account: CanonicalAccount;
  /** `<institution slug>:<durable key>`, the ledger account key. */
  accountKey: string;
  /** The files, oldest first, each with the rows it adds. */
  files: HargreavesPlanFile[];
  ledger: HargreavesLedger;
  /** The opening's rows followed by every file's. */
  transactions: CanonicalTransaction[];
  problems: string[];
};

/**
 * Reads the profile and the files and checks them against each other and the closing; the
 * offline half of the importer. Problems in the profile stop before any file is read (null).
 */
export function planHargreavesImport(input: { profileName: string; profileText: string; files: HargreavesInputFile[] }): { plan: HargreavesPlan | null; problems: string[] } {
  const read = parseHargreavesProfile(input.profileText);
  if (!read.profile) return { plan: null, problems: read.problems };
  const profile = read.profile;
  const { institutionName: _institutionName, ...account } = profile.account;
  void _institutionName;

  const problems: string[] = [];
  if (!input.files.length) problems.push("no history file was given");
  const files = input.files.map((file) => {
    const parsed = parseHargreavesHistory(file.text, profile);
    for (const problem of parsed.problems) problems.push(`${file.name}: ${problem}`);
    return { ...file, parsed };
  });
  files.sort((a, b) => (a.parsed.from ?? "").localeCompare(b.parsed.from ?? ""));
  const ledger = buildHargreavesLedger(
    files.map((file) => file.parsed),
    { ...profile, account }
  );
  problems.push(...ledger.problems);
  const planFiles = files.map((file, index) => ({ ...file, transactions: ledger.perFile[index] }));
  return {
    plan: {
      profileName: input.profileName,
      profileText: input.profileText,
      profile,
      account,
      accountKey: `${account.institutionSlug}:${account.durableKey}`,
      files: planFiles,
      ledger,
      transactions: [...ledger.opening, ...ledger.perFile.flat()],
      problems
    },
    problems
  };
}
