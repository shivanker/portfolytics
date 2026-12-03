import { TransactionSource, TransactionType } from "@prisma/client";
import { z } from "zod";
import { Decimal } from "@/lib/decimal";
import { AVIVA_INSTITUTION_SLUG, avivaProfileSchema } from "@/lib/import/aviva-statement";
import { STORED_DECIMAL_PLACES } from "@/lib/import/formats/values";
import { createInternalCash, internalCashSchema, type InternalCashOptions } from "@/lib/import/internal-cash";
import { isFigi, isInstrumentName, isIsin, MAX_INSTRUMENT_NAME_LENGTH } from "@/lib/ledger/identifiers";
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
 * Nothing is repaired: a figure with more than twelve decimal places, an ISIN whose check digit
 * does not agree, or a fund name that cannot be an instrument's is a problem, not a row.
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
  price: Decimal;
  value: Decimal;
  /** Only funds bought on an exchange carry one; Aviva's own funds have a name only. */
  sedol: string | null;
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

function decimal(text: string): Decimal {
  return new Decimal(text.replace(/[£,]/g, ""));
}

function squash(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]/g, "");
}

/** "14 Mar 2025 23:59:00.000" -> 2025-03-14 */
function executionDate(text: string): string | null {
  const match = /^(\d{1,2}) ([A-Za-z]{3}) (\d{4})\b/.exec(text);
  const month = match ? MONTHS.indexOf(match[2].toLowerCase()) : -1;
  return match && month >= 0 ? `${match[3]}-${String(month + 1).padStart(2, "0")}-${match[1].padStart(2, "0")}` : null;
}

function slashDate(text: string): string | null {
  const match = /^(\d\d)\/(\d\d)\/(\d{4})$/.exec(text);
  return match ? `${match[3]}-${match[2]}-${match[1]}` : null;
}

export function parseAvivaContractNote(text: string): AvivaNoteResult {
  const problems: string[] = [];
  const trades: AvivaNoteTrade[] = [];
  const lines = text.split(/\r?\n/).map((line) => line.trim());

  let index = 0;
  let headings = 0;
  while (index < lines.length) {
    const heading = HEADING.exec(lines[index]);
    index += 1;
    if (!heading) continue;
    headings += 1;
    const fields = new Map<string, string>();
    let last = "";
    // A block runs from its heading to its consideration; a long name wraps onto the next line.
    for (; index < lines.length && !HEADING.test(lines[index]); index += 1) {
      const line = lines[index];
      if (!line) continue;
      const field = FIELD.exec(line);
      if (field) {
        last = field[1].replace(/^Total /, "").replace(/\/time$/, "");
        if (fields.has(last)) problems.push(`"${last}" appears twice in one trade`);
        fields.set(last, field[2].trim());
        if (last === "Consideration") {
          index += 1;
          break;
        }
      } else if (last === "Investment Name") {
        fields.set(last, `${fields.get(last)} ${line}`.trim());
      } else {
        problems.push(`unreadable line in a trade: ${line}`);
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
    const executedAt = fields.get("Execution date") as string;
    const executedOn = executionDate(executedAt);
    const planNumber = /^([A-Z]{2}\d{6,})/.exec(fields.get("Account number") as string)?.[1];
    if (!executedOn || !planNumber) {
      problems.push(`${label}: unreadable ${executedOn ? "account number" : "execution date"}`);
      continue;
    }
    let units: Decimal;
    let price: Decimal;
    let value: Decimal;
    try {
      units = decimal(fields.get("Number of units") as string);
      price = decimal(fields.get("Price") as string);
      value = decimal(fields.get("Consideration") as string);
    } catch {
      problems.push(`${label}: unreadable units, price, or consideration`);
      continue;
    }
    if ([units, price, value].some((figure) => figure.decimalPlaces() > STORED_DECIMAL_PLACES)) {
      problems.push(`${label}: units, price, or consideration has more than ${STORED_DECIMAL_PLACES} decimal places`);
      continue;
    }
    if (!units.gt(0) || !price.gt(0) || !value.gt(0)) problems.push(`${label}: units, price, and consideration must be positive`);
    // The consideration is what moved; units and price are rounded, so allow a few pence.
    if (units.mul(price).minus(value).abs().gt(Decimal.max("0.02", value.abs().mul("0.0001")))) {
      problems.push(`${label}: ${units.toFixed()} units at ${price.toFixed()} is not ${value.toFixed(2)}`);
    }
    const settlement = fields.get("Settlement date");
    trades.push({
      side: heading[1] === "SOLD" ? "SELL" : "BUY",
      name: fields.get("Investment Name") as string,
      planNumber,
      orderReference: fields.get("Order reference") as string,
      executedOn,
      executedAt,
      settlesOn: settlement ? slashDate(settlement) : null,
      orderType: fields.get("Order type") || null,
      units,
      price,
      value,
      sedol: fields.get("SEDOL") || null
    });
  }

  if (!headings) problems.push("no trades found: this is not an Aviva trade confirmation");
  return { trades, problems };
}

const isoDate = z.string().regex(/^\d{4}-\d\d-\d\d$/);
const historySchema = z
  .object({
    source: z.string().min(1),
    planNumber: z.string().min(1),
    from: isoDate,
    to: isoDate,
    readOn: isoDate,
    /** The page's fund codes. `shownWorkingDaysAfterExecution` is how many working days after a trade was priced the page dates it. */
    funds: z.record(
      z.string().min(1),
      z.object({ isin: z.string().regex(/^[A-Z]{2}[0-9A-Z]{9}\d$/), shownWorkingDaysAfterExecution: z.number().int().min(0).max(5).optional() }).strict()
    ),
    rows: z.array(
      z
        .object({
          date: isoDate,
          name: z.string().min(1),
          code: z.string().min(1),
          type: z.enum(["Buy", "Sell"]),
          units: z.string().regex(/^\d+\.\d+$/),
          order: z.string().regex(/^\d+$/),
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
};

/**
 * Trades from a transcription of the plan's online transaction history. The page gives no
 * price, so it is the value over the units to four places, as a confirmation prints it. The
 * page dates a trade in one of Aviva's own funds a working day after it was priced; the file
 * says so per fund, and `executedOn` is the page's date less that many working days.
 * Saturdays and Sundays are skipped; bank holidays are not known here.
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
  for (const row of file.rows) {
    const label = `${row.date} ${row.type} ${row.units} ${row.name} (order ${row.order})`;
    const details = JSON.stringify(row);
    if (seen.has(row.order)) {
      if (seen.get(row.order) !== details) problems.push(`order ${row.order} appears twice with different details`);
      continue;
    }
    seen.set(row.order, details);
    const fund = file.funds[row.code];
    if (!fund) {
      problems.push(`${label}: fund code ${row.code} is not in the file's funds`);
      continue;
    }
    if (row.date < file.from || row.date > file.to) problems.push(`${label}: outside ${file.from} to ${file.to}`);
    if (!isIsin(fund.isin)) {
      problems.push(`${label}: fund code ${row.code} has ISIN ${fund.isin}, whose check digit does not agree`);
      continue;
    }
    const units = new Decimal(row.units);
    const value = new Decimal(row.value);
    if (units.decimalPlaces() > STORED_DECIMAL_PLACES) {
      problems.push(`${label}: the units have more than ${STORED_DECIMAL_PLACES} decimal places`);
      continue;
    }
    if (!units.gt(0) || !value.gt(0)) {
      problems.push(`${label}: units and value must be positive`);
      continue;
    }
    const offset = fund.shownWorkingDaysAfterExecution;
    const executed = new Date(`${row.date}T00:00:00Z`);
    for (let back = offset ?? 0; back > 0; back -= 1) {
      do executed.setUTCDate(executed.getUTCDate() - 1);
      while (executed.getUTCDay() === 0 || executed.getUTCDay() === 6);
    }
    const executedOn = executed.toISOString().slice(0, 10);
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
      price: value.div(units).toDecimalPlaces(4),
      value,
      sedol: null,
      isin: fund.isin,
      history: { shownOn: row.date, code: row.code },
      executionDateKnown: offset !== undefined
    });
  }
  if (!file.rows.length) problems.push("the file has no rows");
  return { planNumber: file.planNumber, trades, problems };
}

/**
 * The ISIN of a confirmed trade's fund, from the profile's funds. A UK SEDOL is characters
 * five to eleven of its ISIN; a fund without a SEDOL is matched on how its name starts.
 */
export function avivaNoteFundIsin(trade: Pick<AvivaNoteTrade, "name" | "sedol">, funds: Record<string, AvivaNoteFundHint>): string | null {
  const isins = Object.keys(funds);
  if (trade.sedol) {
    const bySedol = isins.filter((isin) => isin.slice(4, 11) === trade.sedol);
    return bySedol.length === 1 ? bySedol[0] : null;
  }
  const target = squash(trade.name);
  const byName = isins.filter((isin) =>
    [funds[isin].name, ...(funds[isin].statementNames ?? [])].some((name) => name && squash(name) && target.startsWith(squash(name)))
  );
  return byName.length === 1 ? byName[0] : null;
}

export type LedgerTradeForMatching = { id: string; isin: string | null; side: "BUY" | "SELL"; units: Decimal; date: string };

/**
 * Pair each confirmed trade with a trade the ledger already has: the same fund and
 * direction, the same units to three places (other sources round to three), and a date
 * within five days (other sources date a trade by its posting or settlement). Each ledger
 * trade answers for one confirmation at most.
 */
export function matchAvivaNoteTrades<T extends { isin: string; side: "BUY" | "SELL"; units: Decimal; executedOn: string }>(
  trades: T[],
  ledger: LedgerTradeForMatching[]
): { fresh: T[]; matched: Array<{ trade: T; ledger: LedgerTradeForMatching }> } {
  const day = (date: string) => Date.parse(`${date}T00:00:00Z`) / 86_400_000;
  const used = new Set<string>();
  const fresh: T[] = [];
  const matched: Array<{ trade: T; ledger: LedgerTradeForMatching }> = [];
  for (const trade of trades) {
    let best: { row: LedgerTradeForMatching; gap: number } | null = null;
    for (const row of ledger) {
      if (used.has(row.id) || row.isin !== trade.isin || row.side !== trade.side) continue;
      if (row.units.minus(trade.units).abs().gt("0.0006")) continue;
      const gap = Math.abs(day(row.date) - day(trade.executedOn));
      if (gap <= 5 && (!best || gap < best.gap)) best = { row, gap };
    }
    if (best) {
      used.add(best.row.id);
      matched.push({ trade, ledger: best.row });
    } else {
      fresh.push(trade);
    }
  }
  return { fresh, matched };
}

/**
 * Ledger rows for confirmed trades under the rule for a source without a cash record. Noon
 * UTC is the same calendar day in every zone the ledger is read in; one second per row
 * keeps each cash leg next to its trade.
 *
 * With `internalCash` the plan is treated as paying nothing out (`internal-cash.ts`): the
 * trades of a switch the profile names get no cash row, and every other sale pays a charge,
 * so it is followed by a fee in place of a withdrawal.
 */
export function avivaNoteTransactions(
  trades: Array<AvivaNoteTrade & { isin: string }>,
  options: { account: CanonicalAccount; funds: Record<string, AvivaNoteFundHint>; internalCash?: InternalCashOptions }
): CanonicalTransaction[] {
  const internalCash = createInternalCash(options.internalCash, { currency: "GBP" });
  const ordered = [...trades].sort((a, b) => a.executedOn.localeCompare(b.executedOn) || a.orderReference.localeCompare(b.orderReference));
  const emittedOnDate = new Map<string, number>();
  const transactions: CanonicalTransaction[] = [];
  for (const trade of ordered) {
    const name = options.funds[trade.isin]?.name ?? trade.name;
    const instrument: InstrumentIdentity = { isin: trade.isin, name, figi: options.funds[trade.isin]?.figi, currency: "GBP", assetType: "fund" };
    // A history row keeps its own prefix, so a confirmation for the same order that turns up
    // later is matched to it as a trade the ledger already has.
    const id = `${trade.history ? "aviva-history" : "aviva-note"}:${trade.planNumber}:${trade.orderReference}`;
    const evidence = trade.history ? "Transaction history" : "Confirmation";
    const priced = trade.history ? "the history's value over its units" : "the confirmed price";
    const emit = (leg: string, fields: Pick<CanonicalTransaction, "type" | "amount" | "description"> & Partial<CanonicalTransaction>, rule: string) => {
      const index = emittedOnDate.get(trade.executedOn) ?? 0;
      emittedOnDate.set(trade.executedOn, index + 1);
      transactions.push({
        source: TransactionSource.CSV,
        account: options.account,
        tradeDate: new Date(Date.parse(`${trade.executedOn}T12:00:00Z`) + index * 1000),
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
  return transactions;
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
    if (!isInstrumentName(fund.name)) problems.push(`the profile's name for fund ${isin} is longer than ${MAX_INSTRUMENT_NAME_LENGTH} characters or contains control characters`);
    if (fund.figi !== undefined && !isFigi(fund.figi)) problems.push(`the profile's FIGI for fund ${isin} is not twelve upper-case letters and digits`);
  }
  try {
    if (profile.internalCash) createInternalCash(profile.internalCash, { currency: "GBP" });
  } catch (error) {
    problems.push(`the profile's internalCash: ${error instanceof Error ? error.message : "unreadable"}`);
  }
  return { account, problems };
}

function byExecution(a: CheckedAvivaTrade, b: CheckedAvivaTrade): number {
  return a.executedOn.localeCompare(b.executedOn) || a.orderReference.localeCompare(b.orderReference);
}

/**
 * The offline check of trade confirmations: each file read, each trade's plan and fund matched
 * to the profile, and an order that appears in two files must agree. Reads nothing but its
 * arguments.
 */
export function checkAvivaContractNotes(files: AvivaTradeFile[], profile: AvivaContractNoteProfile): CheckedAvivaTrades {
  const { account, problems } = checkProfile(profile);
  if (!files.length) problems.push("no confirmations");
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
        problems.push(`${filename}: order ${trade.orderReference}: "${trade.name}"${trade.sedol ? ` (SEDOL ${trade.sedol})` : ""} matches no one fund in the profile`);
        continue;
      }
      const seen = byReference.get(trade.orderReference);
      if (seen) {
        const same = seen.isin === isin && seen.side === trade.side && seen.units.eq(trade.units) && seen.value.eq(trade.value) && seen.executedOn === trade.executedOn;
        if (!same) problems.push(`order ${trade.orderReference} is in ${seen.file} and ${filename} with different details`);
        continue;
      }
      byReference.set(trade.orderReference, { ...trade, isin, file: filename });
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
    problems
  };
}

/**
 * The offline check of a transcribed transaction history: the file read and validated, its plan
 * and every fund matched to the profile. Reads nothing but its arguments.
 */
export function checkAvivaTransactionHistory(file: AvivaTradeFile, profile: AvivaContractNoteProfile): CheckedAvivaTrades {
  const { account, problems } = checkProfile(profile);
  const trades: CheckedAvivaTrade[] = [];
  const undatedOrders = new Set<string>();
  let input: unknown = null;
  try {
    input = JSON.parse(file.text);
  } catch {
    problems.push(`${file.filename}: not JSON`);
  }
  if (input !== null) {
    const parsed = parseAvivaTransactionHistory(input);
    for (const problem of parsed.problems) problems.push(`${file.filename}: ${problem}`);
    if (parsed.planNumber && parsed.planNumber !== profile.planNumber) problems.push(`${file.filename}: is for plan ${parsed.planNumber}, not ${profile.planNumber}`);
    for (const trade of parsed.trades) {
      if (!profile.funds[trade.isin]) {
        problems.push(`${file.filename}: order ${trade.orderReference}: fund ${trade.isin} (${trade.history.code}) is not in the profile`);
        continue;
      }
      if (!trade.executionDateKnown) undatedOrders.add(trade.orderReference);
      const { executionDateKnown: _known, ...rest } = trade;
      void _known;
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
    problems
  };
}
