/**
 * The valuation snapshot's byte format (docs/ARCHITECTURE.md "Valuation Snapshot"): the engine's
 * result as three blobs, each made of payloads encoded with `definePayloadCodec`
 * (`src/lib/vault/codec.ts`) and compressed with raw DEFLATE. Pure: no I/O.
 *
 * - **summary**: stats, issues, and transfers between the user's own accounts (the applied
 *   links' legs, the links not applied, and the pairs suggested for review), one compressed
 *   payload.
 * - **accountDays**: one series per account (ascending dates), one compressed payload.
 * - **positionDays**: a small index followed by one compressed payload per position
 *   (account × instrument), so a page that needs one instrument or a few dates inflates and
 *   parses only those positions.
 *
 * Inside a series every field is a column. Money, quantities, prices, and rates are stored
 * as exact decimal text joined by commas, so decoding a series is a string split and a
 * Decimal is made only for a value a reader asks for. Values are rounded on encode exactly as
 * the predecessor's `numeric` columns rounded them (money and quantities to 12 places, prices
 * and FX rates to 10), so every figure read back equals what the valuation tables returned.
 * Zero is written "0", so equal values have equal text and "no activity" is a string test.
 *
 * Encoding is deterministic: the same `ValuationResult` gives the same bytes. Nothing here
 * encrypts; WP5 seals these bytes.
 */
import { deflateRawSync, inflateRawSync } from "node:zlib";
import { z } from "zod";
import { zInteger, zIsoDateTime } from "@/lib/zod-compat";
import type { LocalDate, PriceSource, ValuationIssueKind, ValuationIssueSeverity } from "@/lib/analytics/types";
import { PRICE_SOURCES, VALUATION_ISSUE_KINDS } from "@/lib/analytics/types";
import { D, Decimal } from "@/lib/decimal";
import type { PortfolioDayRow, PositionDayRow, ValuationResult, ValuationStats, ValuationTransferRow } from "@/lib/valuation/engine";
import type { TransferProblem, TransferReview } from "@/lib/ledger/transfer-links";
import { PRICE_DECIMALS } from "@/lib/valuation/fallback";
import type { ValuationIssueRow } from "@/lib/valuation/issues";
import { definePayloadCodec } from "@/lib/vault/codec";

/** Scale of the money and quantity columns (the predecessor's `Decimal(36, 12)`). */
export const SNAPSHOT_MONEY_DECIMALS = 12;
/** Scale of the price and FX-rate columns (the predecessor's `Decimal(24, 10)`). */
export const PRICE_ROUNDING = PRICE_DECIMALS;
/**
 * Format version written into the summary blob's payload. 2 (WP14): the summary carries
 * transfers between the user's own accounts. 3: each applied transfer also carries `legs`, the
 * exact digest of the two rows it was applied to (`transferLegsDigest`), which the review
 * compares with the ledger. A reader still accepts 1, whose summary has no transfer data (read as
 * no applied links and no review), and 2, whose transfers have no digest (their links read as not
 * yet applied as shown); such builds are from engine version 9 or earlier, so their fingerprint
 * never matches and they are rebuilt.
 *
 * 4 (WP31): the summary may carry `liveQuotes` and `liveFx` (the live quotes and rates the build
 * used on its valuation date, each left out when empty) and its stats may count `MARKET_LIVE`
 * position-days. Its reader shipped one deploy before this writer (WP31's step 0), so code rolled
 * back past the writer still reads every build it stored.
 */
export const SNAPSHOT_FORMAT = 4;
/**
 * Format version written into the account and position blobs. Their content has not changed
 * since format 2, so they stay at 2: code of an earlier release still reads them after an
 * application rollback.
 */
export const SERIES_FORMAT = 2;
const zFormat = z.union([z.literal(1), z.literal(2), z.literal(3)]);
/** Formats a summary may have: the series' and 4 (WP31: live quotes and rates). */
const zSummaryFormat = z.union([zFormat, z.literal(4)]);
/** At most this many suggested transfer pairs are kept in a build (the count is kept whole). */
export const SNAPSHOT_MAX_TRANSFER_SUGGESTIONS = 500;

const SEPARATOR = ",";
const ZERO = new Decimal(0);

export class SnapshotFormatError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SnapshotFormatError";
  }
}

// ---------------------------------------------------------------------------
// Columns
// ---------------------------------------------------------------------------

/** Canonical exact text: "0" for zero (never "-0"), otherwise `toFixed()` (no exponent). */
export function decimalText(value: Decimal, places: number): string {
  if (!value.isFinite()) throw new SnapshotFormatError("A snapshot value is not finite");
  const rounded = value.toDecimalPlaces(places);
  return rounded.isZero() ? "0" : rounded.toFixed();
}

function packDecimals(values: Decimal[], places: number): string {
  return values.map((value) => decimalText(value, places)).join(SEPARATOR);
}

function packNullableDecimals(values: Array<Decimal | null>, places: number): string {
  return values.map((value) => (value === null ? "" : decimalText(value, places))).join(SEPARATOR);
}

const TOKEN = /^[A-Za-z0-9_.:-]+$/;

function packTokens(values: Array<string | null>): string {
  return values
    .map((value) => {
      if (value === null) return "";
      if (!TOKEN.test(value)) throw new SnapshotFormatError("A snapshot text value cannot be packed");
      return value;
    })
    .join(SEPARATOR);
}

function packInts(values: number[]): string {
  return values
    .map((value) => {
      if (!Number.isSafeInteger(value)) throw new SnapshotFormatError("A snapshot count is not an integer");
      return String(value);
    })
    .join(SEPARATOR);
}

function unpack(column: string, rows: number): string[] {
  if (rows === 0) {
    if (column !== "") throw new SnapshotFormatError("A snapshot column does not match its row count");
    return [];
  }
  const values = column.split(SEPARATOR);
  if (values.length !== rows) throw new SnapshotFormatError("A snapshot column does not match its row count");
  return values;
}

// ---------------------------------------------------------------------------
// Schemas and codecs
// ---------------------------------------------------------------------------

export type JsonValue = string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue };

// zod 3's `z.number()` accepted +/-Infinity (not NaN) and zod 4's does not; this keeps what the
// schema accepted when the snapshot format was written.
const zNumberOrInfinity = z.union([z.number(), z.literal(Infinity), z.literal(-Infinity)]);

const zJson: z.ZodType<JsonValue, JsonValue> = z.lazy(() =>
  z.union([z.string(), zNumberOrInfinity, z.boolean(), z.null(), z.array(zJson), z.record(z.string(), zJson)])
);

/** What the predecessor's `Json` columns did to a value: a JSON round trip. */
function toJsonValue(value: unknown): JsonValue {
  return JSON.parse(JSON.stringify(value)) as JsonValue;
}

const zLocalDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);

const zIssue = z
  .object({
    kind: z.string(),
    severity: z.string(),
    accountId: z.string().nullable(),
    instrumentId: z.string().nullable(),
    date: zLocalDate.nullable(),
    detail: zJson
  })
  .strict();

export type SnapshotIssue = z.infer<typeof zIssue>;

const zTransfer = z
  .object({
    linkId: z.string(),
    outAccountId: z.string(),
    outDate: zLocalDate,
    outValue: z.string(),
    inAccountId: z.string(),
    inDate: zLocalDate,
    inValue: z.string(),
    // Engine version 7: the money's currency and amount, and foreign money's value on each day
    // between the legs (absent otherwise).
    currency: z.string().optional(),
    amount: z.string().optional(),
    transit: z.array(z.string()).optional(),
    // Format 3: the digest of the legs as the ledger held them (`transferLegsDigest`).
    legs: z.string().optional()
  })
  .strict();

const zSuggestion = z
  .object({
    outTransactionId: z.string(),
    inTransactionId: z.string(),
    outAccountId: z.string(),
    inAccountId: z.string(),
    outDate: zLocalDate,
    inDate: zLocalDate,
    currency: z.string(),
    amount: z.string(),
    preferred: z.boolean()
  })
  .strict();

const zTransferSummary = z
  .object({
    recorded: zInteger().nonnegative(),
    applied: zInteger().nonnegative(),
    notApplied: z.array(z.object({ linkId: z.string(), problem: z.string() }).strict()),
    toReview: zInteger().nonnegative(),
    suggestions: z.array(zSuggestion)
  })
  .strict();

/**
 * What a build keeps about transfers between the user's own accounts besides the applied legs:
 * the links it could not apply (and why), and the pairs suggested for review with their count
 * (`toReview`, which the notices read without recomputing). Derived data: never evidence and
 * never a decision.
 */
export type SnapshotTransferSummary = z.infer<typeof zTransferSummary>;

/**
 * One instrument held on the valuation date and priced from a live quote (`MARKET_LIVE`), once
 * per instrument across accounts: when the quote traded, when its session ends, and whether it
 * was delayed. Instants are ISO text.
 */
export type LiveQuoteUse = { instrumentId: string; quotedAt: string; sessionEnd: string | null; delayed: boolean };
/** One currency whose live rate the build used on its valuation date: units of it per euro (exact decimal text). */
export type LiveFxUse = { currency: string; perEuro: string; quotedAt: string; sessionEnd: string };

const zLiveQuoteUse = z
  .object({ instrumentId: z.string().min(1), quotedAt: zIsoDateTime(), sessionEnd: zIsoDateTime().nullable(), delayed: z.boolean() })
  .strict() satisfies z.ZodType<LiveQuoteUse>;

const zLiveFxUse = z
  .object({
    currency: z.string().regex(/^[A-Z]{3}$/),
    perEuro: z.string().regex(/^\d+(?:\.\d+)?$/),
    quotedAt: zIsoDateTime(),
    sessionEnd: zIsoDateTime()
  })
  .strict() satisfies z.ZodType<LiveFxUse>;

const zSummary = z
  .object({
    format: zSummaryFormat,
    fromDate: zLocalDate.nullable(),
    toDate: zLocalDate,
    latestPriceDate: zLocalDate.nullable(),
    stats: zJson,
    issues: z.array(zIssue),
    // Format 2 and later (a format 1 summary has neither).
    transfers: z.array(zTransfer).optional(),
    transferSummary: zTransferSummary.nullable().optional(),
    // Format 4 (WP31), each left out when empty.
    liveQuotes: z.array(zLiveQuoteUse).optional(),
    liveFx: z.array(zLiveFxUse).optional()
  })
  .strict();

export type SnapshotSummary = z.infer<typeof zSummary>;

const ACCOUNT_DECIMAL_FIELDS = [
  "holdingsValue",
  "cashValue",
  "totalValue",
  "deposits",
  "withdrawals",
  "externalFlow",
  "dividends",
  "interest",
  "fees",
  "fxEffect",
  "realisedGain",
  "costBasis",
  "marketPricedValue"
] as const;
export type AccountDecimalField = (typeof ACCOUNT_DECIMAL_FIELDS)[number];

const zAccountColumns = z
  .object({
    date: z.string(),
    unpricedPositions: z.string(),
    ...Object.fromEntries(ACCOUNT_DECIMAL_FIELDS.map((field) => [field, z.string()]))
  } as { date: z.ZodString; unpricedPositions: z.ZodString } & Record<AccountDecimalField, z.ZodString>)
  .strict();

const zAccountSeries = z.object({ accountId: z.string(), rows: zInteger().nonnegative(), columns: zAccountColumns }).strict();

const zAccountDays = z.object({ format: zFormat, accounts: z.array(zAccountSeries) }).strict();

const POSITION_MONEY_FIELDS = ["quantity", "value", "tradeCash", "income", "fees", "fxEffect", "realisedGain", "costBasis", "inKindFlow"] as const;
export type PositionMoneyField = (typeof POSITION_MONEY_FIELDS)[number];

const zPositionColumns = z
  .object({
    date: z.string(),
    price: z.string(),
    priceCurrency: z.string(),
    priceDate: z.string(),
    priceSource: z.string(),
    fxRate: z.string(),
    ...Object.fromEntries(POSITION_MONEY_FIELDS.map((field) => [field, z.string()]))
  } as {
    date: z.ZodString;
    price: z.ZodString;
    priceCurrency: z.ZodString;
    priceDate: z.ZodString;
    priceSource: z.ZodString;
    fxRate: z.ZodString;
  } & Record<PositionMoneyField, z.ZodString>)
  .strict();

const zPositionSeries = z
  .object({ accountId: z.string(), instrumentId: z.string(), rows: zInteger().nonnegative(), columns: zPositionColumns })
  .strict();

const zPositionIndexEntry = z
  .object({
    accountId: z.string(),
    instrumentId: z.string(),
    firstDate: zLocalDate,
    lastDate: zLocalDate,
    rows: zInteger().positive(),
    offset: zInteger().nonnegative(),
    length: zInteger().positive()
  })
  .strict();

export type PositionIndexEntry = z.infer<typeof zPositionIndexEntry>;

const zPositionIndex = z.object({ format: zFormat, positions: z.array(zPositionIndexEntry) }).strict();

const summaryCodec = definePayloadCodec("valuation.summary", zSummary);
const accountDaysCodec = definePayloadCodec("valuation.accountDays", zAccountDays);
const positionIndexCodec = definePayloadCodec("valuation.positionIndex", zPositionIndex);
const positionSeriesCodec = definePayloadCodec("valuation.positionSeries", zPositionSeries);

function compress(bytes: Buffer): Buffer {
  return deflateRawSync(bytes);
}

/** Inflated payloads are capped, as `open` caps them, so a corrupt blob cannot exhaust memory. */
const MAX_INFLATED_BYTES = 256 * 1024 * 1024;

function inflate(bytes: Uint8Array): Buffer {
  try {
    return inflateRawSync(bytes, { maxOutputLength: MAX_INFLATED_BYTES });
  } catch {
    throw new SnapshotFormatError("A snapshot payload does not inflate");
  }
}

// ---------------------------------------------------------------------------
// Encode
// ---------------------------------------------------------------------------

export type EncodedSnapshot = { summary: Buffer; accountDays: Buffer; positionDays: Buffer };

const compareText = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

function groupSorted<T extends { date: LocalDate }>(rows: T[], key: (row: T) => string): Array<[string, T[]]> {
  const groups = new Map<string, T[]>();
  for (const row of rows) {
    const k = key(row);
    let list = groups.get(k);
    if (!list) {
      list = [];
      groups.set(k, list);
    }
    list.push(row);
  }
  const out = [...groups.entries()].sort(([a], [b]) => compareText(a, b));
  for (const [, list] of out) {
    list.sort((a, b) => compareText(a.date, b.date));
    for (let i = 1; i < list.length; i++) {
      if (list[i].date === list[i - 1].date) throw new SnapshotFormatError("A snapshot series has two rows for one day");
    }
  }
  return out;
}

function encodeAccountSeries(accountId: string, rows: PortfolioDayRow[]): z.infer<typeof zAccountSeries> {
  const columns = {
    date: packTokens(rows.map((row) => row.date)),
    unpricedPositions: packInts(rows.map((row) => row.unpricedPositions))
  } as z.infer<typeof zAccountColumns>;
  for (const field of ACCOUNT_DECIMAL_FIELDS) columns[field] = packDecimals(rows.map((row) => row[field]), SNAPSHOT_MONEY_DECIMALS);
  return { accountId, rows: rows.length, columns };
}

function encodePositionSeries(accountId: string, instrumentId: string, rows: PositionDayRow[]): z.infer<typeof zPositionSeries> {
  const columns = {
    date: packTokens(rows.map((row) => row.date)),
    price: packNullableDecimals(rows.map((row) => row.price), PRICE_DECIMALS),
    priceCurrency: packTokens(rows.map((row) => row.priceCurrency)),
    priceDate: packTokens(rows.map((row) => row.priceDate)),
    priceSource: packTokens(rows.map((row) => row.priceSource)),
    fxRate: packNullableDecimals(rows.map((row) => row.fxRate), PRICE_DECIMALS)
  } as z.infer<typeof zPositionColumns>;
  for (const field of POSITION_MONEY_FIELDS) columns[field] = packDecimals(rows.map((row) => row[field]), SNAPSHOT_MONEY_DECIMALS);
  return { accountId, instrumentId, rows: rows.length, columns };
}

function issueOf(issue: ValuationIssueRow): SnapshotIssue {
  return {
    kind: issue.kind,
    severity: issue.severity,
    accountId: issue.accountId,
    instrumentId: issue.instrumentId,
    date: issue.date,
    detail: toJsonValue(issue.detail)
  };
}

/**
 * What a build stores about transfers besides the legs: the review the inputs carried (null when
 * none was made) and the links the engine could not apply although their rows matched.
 */
export function transferSummaryOf(review: TransferReview | undefined, result: Pick<ValuationResult, "transfers">): SnapshotTransferSummary | null {
  if (!review) return null;
  const applied = new Set(result.transfers.map((t) => t.linkId));
  const notApplied: Array<{ linkId: string; problem: TransferProblem }> = [];
  for (const link of review.links) {
    if (applied.has(link.decision.id)) continue;
    notApplied.push({ linkId: link.decision.id, problem: link.problem ?? "NOT_VALUED" });
  }
  return {
    recorded: review.links.length,
    applied: applied.size,
    notApplied,
    toReview: review.toReview,
    suggestions: review.suggestions.slice(0, SNAPSHOT_MAX_TRANSFER_SUGGESTIONS).map((s) => ({
      outTransactionId: s.out.id,
      inTransactionId: s.in.id,
      outAccountId: s.out.accountId,
      inAccountId: s.in.accountId,
      outDate: s.out.date,
      inDate: s.in.date,
      // The money moved, as both rows settled it.
      currency: s.in.settled.currency,
      amount: decimalText(s.in.settled.amount, SNAPSHOT_MONEY_DECIMALS),
      preferred: s.preferred
    }))
  };
}

function transferOf(t: ValuationTransferRow): z.infer<typeof zTransfer> {
  return {
    linkId: t.linkId,
    outAccountId: t.outAccountId,
    outDate: t.outDate,
    outValue: decimalText(t.outValue, SNAPSHOT_MONEY_DECIMALS),
    inAccountId: t.inAccountId,
    inDate: t.inDate,
    inValue: decimalText(t.inValue, SNAPSHOT_MONEY_DECIMALS),
    currency: t.currency,
    amount: decimalText(t.amount, SNAPSHOT_MONEY_DECIMALS),
    ...(t.transit ? { transit: t.transit.map((v) => decimalText(v, SNAPSHOT_MONEY_DECIMALS)) } : {}),
    legs: t.legs
  };
}

/** Encodes one build. The same result always encodes to the same bytes. */
export function encodeValuationSnapshot(
  result: Pick<ValuationResult, "fromDate" | "toDate" | "latestPriceDate" | "portfolioDays" | "positionDays" | "issues" | "stats"> & {
    transfers?: ValuationTransferRow[];
    liveQuotes?: LiveQuoteUse[];
    liveFx?: LiveFxUse[];
  },
  transferSummary: SnapshotTransferSummary | null = null
): EncodedSnapshot {
  const summary = summaryCodec.encode({
    format: SNAPSHOT_FORMAT,
    fromDate: result.fromDate,
    toDate: result.toDate,
    latestPriceDate: result.latestPriceDate,
    stats: toJsonValue(result.stats),
    issues: result.issues.map(issueOf),
    transfers: (result.transfers ?? []).map(transferOf),
    transferSummary,
    // Format 4 (WP31): each list only when the build used one.
    ...(result.liveQuotes?.length ? { liveQuotes: result.liveQuotes } : {}),
    ...(result.liveFx?.length ? { liveFx: result.liveFx } : {})
  });

  const accountDays = accountDaysCodec.encode({
    format: SERIES_FORMAT,
    accounts: groupSorted(result.portfolioDays, (row) => row.accountId).map(([accountId, rows]) => encodeAccountSeries(accountId, rows))
  });

  const segments: Buffer[] = [];
  const positions: PositionIndexEntry[] = [];
  let offset = 0;
  for (const [key, rows] of groupSorted(result.positionDays, (row) => `${row.accountId}\u0000${row.instrumentId}`)) {
    const [accountId, instrumentId] = key.split("\u0000");
    const segment = compress(positionSeriesCodec.encode(encodePositionSeries(accountId, instrumentId, rows)));
    positions.push({ accountId, instrumentId, firstDate: rows[0].date, lastDate: rows[rows.length - 1].date, rows: rows.length, offset, length: segment.length });
    segments.push(segment);
    offset += segment.length;
  }
  const index = compress(positionIndexCodec.encode({ format: SERIES_FORMAT, positions }));
  const header = Buffer.alloc(4);
  header.writeUInt32BE(index.length, 0);

  return {
    summary: compress(summary),
    accountDays: compress(accountDays),
    positionDays: Buffer.concat([header, index, ...segments])
  };
}

// ---------------------------------------------------------------------------
// Decode
// ---------------------------------------------------------------------------

const PRICE_SOURCE_SET = new Set<string>(PRICE_SOURCES);
const ISSUE_KIND_SET = new Set<string>(VALUATION_ISSUE_KINDS);

/**
 * A stored money value as an integer count of 10⁻¹² units (money columns have at most 12
 * places), for exact sums without building a Decimal per term.
 */
export function scaledOf(text: string): bigint {
  if (text === "0") return BigInt(0);
  if (!STORED_MONEY_PATTERN.test(text)) {
    throw new SnapshotFormatError(/^-?\d+\.\d{13,}$/.test(text) ? "A money value has more than 12 places" : "A money value is not decimal text");
  }
  const point = text.indexOf(".");
  if (point < 0) return BigInt(text + "000000000000");
  const fraction = text.slice(point + 1);
  return BigInt(text.slice(0, point) + fraction.padEnd(SNAPSHOT_MONEY_DECIMALS, "0"));
}

/**
 * The only stored money text either mode of `ExactSum` accepts (the encoder writes `toFixed()`
 * text). `BigInt` alone would also take "", "-", "+1", " 1", and "0x10".
 */
const STORED_MONEY_PATTERN = /^-?\d+(?:\.\d{1,12})?$/;

/** The Decimal for a `scaledOf` integer. */
export function decimalOfScaled(value: bigint): Decimal {
  if (value === BigInt(0)) return ZERO;
  const negative = value < BigInt(0);
  const digits = (negative ? -value : value).toString().padStart(SNAPSHOT_MONEY_DECIMALS + 1, "0");
  const whole = digits.slice(0, -SNAPSHOT_MONEY_DECIMALS);
  const fraction = digits.slice(-SNAPSHOT_MONEY_DECIMALS).replace(/0+$/, "");
  return D(`${negative ? "-" : ""}${whole}${fraction ? `.${fraction}` : ""}`);
}

/**
 * An exact running sum of stored money values (at most 12 places): whole units and 10⁻¹²
 * units are kept as two JavaScript integers, which stay exact while every term's whole part
 * is below 10¹⁴ (any larger term switches the sum to BigInt). Several times faster than a
 * Decimal or BigInt per term, and the result is the same exact value.
 */
export class ExactSum {
  private whole = 0;
  private fraction = 0;
  private big: bigint | null = null;

  add(text: string): void {
    this.addRange(text, 0, text.length);
  }

  /**
   * Adds the stored value `text.slice(start, end)`, parsed in place: the digits are read with
   * `charCodeAt`, so no substring is made.
   */
  addRange(text: string, start: number, end: number): void {
    if (end - start === 1 && text.charCodeAt(start) === 48) return;
    if (this.big !== null) {
      this.big += scaledOf(text.slice(start, end));
      return;
    }
    let i = start;
    const negative = text.charCodeAt(i) === 45;
    if (negative) i += 1;
    let whole = 0;
    let wholeDigits = 0;
    for (; i < end; i++) {
      const code = text.charCodeAt(i);
      if (code === 46) break;
      if (code < 48 || code > 57) throw new SnapshotFormatError("A money value is not decimal text");
      whole = whole * 10 + (code - 48);
      wholeDigits += 1;
    }
    if (wholeDigits === 0) throw new SnapshotFormatError("A money value is not decimal text");
    if (wholeDigits > 14) {
      this.big = this.scaled() + scaledOf(text.slice(start, end));
      return;
    }
    let fraction = 0;
    let fractionDigits = 0;
    if (i < end) {
      for (i += 1; i < end; i++) {
        const code = text.charCodeAt(i);
        if (code < 48 || code > 57) throw new SnapshotFormatError("A money value is not decimal text");
        fraction = fraction * 10 + (code - 48);
        fractionDigits += 1;
      }
      if (fractionDigits === 0 || fractionDigits > SNAPSHOT_MONEY_DECIMALS) throw new SnapshotFormatError("A money value has more than 12 places");
      fraction *= 10 ** (SNAPSHOT_MONEY_DECIMALS - fractionDigits);
    }
    if (negative) {
      whole = -whole;
      fraction = -fraction;
    }
    this.whole += whole;
    this.fraction += fraction;
    if (Math.abs(this.whole) > 1e14 || Math.abs(this.fraction) > 1e15) this.big = this.scaled();
  }

  /** Adds another sum's value. */
  addSum(other: ExactSum): void {
    if (this.big === null && other.big === null) {
      this.whole += other.whole;
      this.fraction += other.fraction;
      if (Math.abs(this.whole) <= 1e14 && Math.abs(this.fraction) <= 1e15) return;
      this.big = this.scaled();
      return;
    }
    this.big = this.scaled() + other.scaled();
  }

  /** Adds a `scaledOf` integer. */
  addScaled(value: bigint): void {
    this.big = this.scaled() + value;
  }

  scaled(): bigint {
    if (this.big !== null) return this.big;
    return BigInt(this.whole) * BigInt(1_000_000_000_000) + BigInt(this.fraction);
  }

  value(): Decimal {
    if (this.big === null && this.whole === 0 && this.fraction === 0) return ZERO;
    return decimalOfScaled(this.scaled());
  }
}

/**
 * A decimal column read lazily. The packed text is kept whole; value boundaries are found once
 * (an Int32Array, no substrings), zero and equality tests compare characters, and a Decimal or
 * substring is made only for a value a reader asks for. A page scans tens of thousands of
 * values per column, so not allocating a string per value matters.
 */
export class DecimalColumn {
  private readonly ends: Int32Array;

  constructor(
    private readonly text: string,
    rows: number
  ) {
    if (rows === 0) {
      if (text !== "") throw new SnapshotFormatError("A snapshot column does not match its row count");
      this.ends = new Int32Array(0);
      return;
    }
    const ends = new Int32Array(rows);
    let position = 0;
    for (let i = 0; i < rows - 1; i++) {
      const comma = text.indexOf(SEPARATOR, position);
      if (comma < 0) throw new SnapshotFormatError("A snapshot column does not match its row count");
      ends[i] = comma;
      position = comma + 1;
    }
    if (text.indexOf(SEPARATOR, position) >= 0) throw new SnapshotFormatError("A snapshot column does not match its row count");
    ends[rows - 1] = text.length;
    this.ends = ends;
  }

  get length(): number {
    return this.ends.length;
  }

  private start(index: number): number {
    return index === 0 ? 0 : this.ends[index - 1] + 1;
  }

  /** The stored canonical text ("0" for zero, "" for null). */
  textAt(index: number): string {
    return this.text.slice(this.start(index), this.ends[index]);
  }

  /** Adds the value at `index` to an exact sum without making a substring. */
  addTo(sum: ExactSum, index: number): void {
    sum.addRange(this.text, this.start(index), this.ends[index]);
  }

  /** The value as `scaledOf` units (money and quantity columns only). */
  scaledAt(index: number): bigint {
    return scaledOf(this.textAt(index));
  }

  at(index: number): Decimal {
    return this.isZero(index) ? ZERO : D(this.textAt(index));
  }

  /** "" is null (nullable columns only). */
  nullableAt(index: number): Decimal | null {
    const start = this.start(index);
    if (this.ends[index] === start) return null;
    return this.isZero(index) ? ZERO : D(this.text.slice(start, this.ends[index]));
  }

  isZero(index: number): boolean {
    const start = this.start(index);
    return this.ends[index] - start === 1 && this.text.charCodeAt(start) === 48;
  }

  /** Exact equality of two stored values (canonical text). */
  sameAs(index: number, other: number): boolean {
    const a = this.start(index);
    const b = this.start(other);
    const length = this.ends[index] - a;
    if (length !== this.ends[other] - b) return false;
    for (let k = 0; k < length; k++) if (this.text.charCodeAt(a + k) !== this.text.charCodeAt(b + k)) return false;
    return true;
  }
}

/** One account's daily series. Dates ascend; every field is in the base currency. */
export class AccountSeries {
  readonly dates: LocalDate[];
  private readonly columns: z.infer<typeof zAccountColumns>;
  private readonly cache = new Map<string, DecimalColumn>();
  private unpriced: number[] | null = null;

  constructor(
    readonly accountId: string,
    readonly length: number,
    columns: z.infer<typeof zAccountColumns>
  ) {
    this.columns = columns;
    this.dates = unpack(columns.date, length);
  }

  column(field: AccountDecimalField): DecimalColumn {
    let column = this.cache.get(field);
    if (!column) {
      column = new DecimalColumn(this.columns[field], this.length);
      this.cache.set(field, column);
    }
    return column;
  }

  unpricedPositions(): number[] {
    if (!this.unpriced) this.unpriced = unpack(this.columns.unpricedPositions, this.length).map((value) => Number(value));
    return this.unpriced;
  }

  /** Index of `date`, or −1. */
  indexOf(date: LocalDate): number {
    return binarySearch(this.dates, date);
  }

  row(index: number): PortfolioDayRow {
    const out = { accountId: this.accountId, date: this.dates[index], unpricedPositions: this.unpricedPositions()[index], otherCash: ZERO } as PortfolioDayRow;
    for (const field of ACCOUNT_DECIMAL_FIELDS) out[field] = this.column(field).at(index);
    return out;
  }
}

/** One position's position-days. Dates ascend; the series has gaps while nothing is held. */
export class PositionSeries {
  readonly dates: LocalDate[];
  private readonly columns: z.infer<typeof zPositionColumns>;
  private readonly cache = new Map<string, DecimalColumn>();
  private texts = new Map<string, string[]>();

  constructor(
    readonly accountId: string,
    readonly instrumentId: string,
    readonly length: number,
    columns: z.infer<typeof zPositionColumns>
  ) {
    this.columns = columns;
    this.dates = unpack(columns.date, length);
  }

  get key(): string {
    return `${this.accountId}:${this.instrumentId}`;
  }

  column(field: PositionMoneyField | "price" | "fxRate"): DecimalColumn {
    let column = this.cache.get(field);
    if (!column) {
      column = new DecimalColumn(this.columns[field], this.length);
      this.cache.set(field, column);
    }
    return column;
  }

  private text(field: "priceCurrency" | "priceDate" | "priceSource"): string[] {
    let values = this.texts.get(field);
    if (!values) {
      values = unpack(this.columns[field], this.length);
      if (field === "priceSource" && values.some((value) => !PRICE_SOURCE_SET.has(value))) throw new SnapshotFormatError("Unknown price source in a snapshot");
      this.texts.set(field, values);
    }
    return values;
  }

  priceSource(index: number): PriceSource {
    return this.text("priceSource")[index] as PriceSource;
  }

  priceCurrency(index: number): string | null {
    return this.text("priceCurrency")[index] || null;
  }

  priceDate(index: number): LocalDate | null {
    return this.text("priceDate")[index] || null;
  }

  /** Index of `date`, or −1. */
  indexOf(date: LocalDate): number {
    return binarySearch(this.dates, date);
  }

  /** First index with a date ≥ `date` (the length when none). */
  lowerBound(date: LocalDate): number {
    let lo = 0;
    let hi = this.dates.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (this.dates[mid] < date) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  }

  row(index: number): PositionDayRow {
    const out = {
      accountId: this.accountId,
      instrumentId: this.instrumentId,
      date: this.dates[index],
      price: this.column("price").nullableAt(index),
      priceCurrency: this.priceCurrency(index),
      priceDate: this.priceDate(index),
      priceSource: this.priceSource(index),
      fxRate: this.column("fxRate").nullableAt(index)
    } as PositionDayRow;
    for (const field of POSITION_MONEY_FIELDS) out[field] = this.column(field).at(index);
    return out;
  }
}

function binarySearch(dates: LocalDate[], date: LocalDate): number {
  let lo = 0;
  let hi = dates.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (dates[mid] === date) return mid;
    if (dates[mid] < date) lo = mid + 1;
    else hi = mid - 1;
  }
  return -1;
}

export type DecodedIssue = ValuationIssueRow & { detail: JsonValue };

/**
 * An applied transfer between two of the user's accounts as a build stored it. Builds of engine
 * version 6 have no currency or amount, and builds of format 2 no `legs` (they are stale and
 * rebuilt).
 */
export type SnapshotTransfer = Omit<ValuationTransferRow, "currency" | "amount" | "legs"> & { currency?: string; amount?: Decimal; legs?: string };

export function decodeSummary(bytes: Uint8Array): {
  fromDate: LocalDate | null;
  toDate: LocalDate;
  latestPriceDate: LocalDate | null;
  stats: ValuationStats;
  issues: DecodedIssue[];
  transfers: SnapshotTransfer[];
  /** Null for a build made without a transfer review (format 1, or a build seeded without one). */
  transferSummary: SnapshotTransferSummary | null;
  /** The live quotes the build used on its valuation date; empty before format 4 or when none. */
  liveQuotes: LiveQuoteUse[];
  /** The live rates the build used on its valuation date; empty before format 4 or when none. */
  liveFx: LiveFxUse[];
} {
  const summary = summaryCodec.decode(inflate(bytes));
  if (summary.format >= 2 && (summary.transfers === undefined || summary.transferSummary === undefined)) {
    throw new SnapshotFormatError("A snapshot summary lacks its transfers");
  }
  if (summary.format >= 3 && summary.transfers!.some((t) => t.legs === undefined)) {
    throw new SnapshotFormatError("A snapshot transfer lacks its legs");
  }
  if (summary.format < 4 && (summary.liveQuotes !== undefined || summary.liveFx !== undefined)) {
    throw new SnapshotFormatError("A snapshot summary of an earlier format carries live data");
  }
  return {
    transfers: (summary.transfers ?? []).map(({ transit, amount, ...t }): SnapshotTransfer => ({
      ...t,
      outValue: D(t.outValue),
      inValue: D(t.inValue),
      ...(amount !== undefined ? { amount: D(amount) } : {}),
      ...(transit ? { transit: transit.map((v) => D(v)) } : {})
    })),
    transferSummary: summary.transferSummary ?? null,
    liveQuotes: summary.liveQuotes ?? [],
    liveFx: summary.liveFx ?? [],
    fromDate: summary.fromDate,
    toDate: summary.toDate,
    latestPriceDate: summary.latestPriceDate,
    stats: summary.stats as unknown as ValuationStats,
    issues: summary.issues
      .filter((issue) => ISSUE_KIND_SET.has(issue.kind))
      .map((issue) => ({
        kind: issue.kind as ValuationIssueKind,
        severity: issue.severity as ValuationIssueSeverity,
        accountId: issue.accountId,
        instrumentId: issue.instrumentId,
        date: issue.date,
        detail: issue.detail as DecodedIssue["detail"]
      }))
  };
}

/** Every account's series, keyed by account id (ascending). */
export function decodeAccountDays(bytes: Uint8Array): Map<string, AccountSeries> {
  const decoded = accountDaysCodec.decode(inflate(bytes));
  return new Map(decoded.accounts.map((account) => [account.accountId, new AccountSeries(account.accountId, account.rows, account.columns)]));
}

/** The position-days blob: the index is decoded at once, each series on first use. */
export class PositionDaysBlob {
  readonly index: PositionIndexEntry[];
  private readonly body: Uint8Array;
  private readonly decoded = new Map<number, PositionSeries>();

  constructor(bytes: Uint8Array) {
    if (bytes.length < 4) throw new SnapshotFormatError("A position-days blob is truncated");
    const view = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const indexLength = view.readUInt32BE(0);
    if (4 + indexLength > view.length) throw new SnapshotFormatError("A position-days blob is truncated");
    this.index = positionIndexCodec.decode(inflate(view.subarray(4, 4 + indexLength))).positions;
    this.body = view.subarray(4 + indexLength);
    for (const entry of this.index) {
      if (entry.offset + entry.length > this.body.length) throw new SnapshotFormatError("A position-days blob is truncated");
    }
  }

  /** The series at `index[i]`, inflated and parsed on first use. */
  series(i: number): PositionSeries {
    let series = this.decoded.get(i);
    if (!series) {
      const entry = this.index[i];
      const decoded = positionSeriesCodec.decode(inflate(this.body.subarray(entry.offset, entry.offset + entry.length)));
      if (decoded.accountId !== entry.accountId || decoded.instrumentId !== entry.instrumentId || decoded.rows !== entry.rows) {
        throw new SnapshotFormatError("A position series does not match its index entry");
      }
      series = new PositionSeries(decoded.accountId, decoded.instrumentId, decoded.rows, decoded.columns);
      this.decoded.set(i, series);
    }
    return series;
  }

  /** Index positions (ascending account, then instrument) matching a filter. */
  select(filter: (entry: PositionIndexEntry) => boolean): number[] {
    const out: number[] = [];
    for (let i = 0; i < this.index.length; i++) if (filter(this.index[i])) out.push(i);
    return out;
  }
}

/** Every row of a decoded snapshot, as the engine produced them (rounded as stored). */
export function decodeAllRows(blobs: EncodedSnapshot): { portfolioDays: PortfolioDayRow[]; positionDays: PositionDayRow[]; summary: ReturnType<typeof decodeSummary> } {
  const portfolioDays: PortfolioDayRow[] = [];
  for (const series of decodeAccountDays(blobs.accountDays).values()) {
    for (let i = 0; i < series.length; i++) portfolioDays.push(series.row(i));
  }
  const positionDays: PositionDayRow[] = [];
  const blob = new PositionDaysBlob(blobs.positionDays);
  for (let i = 0; i < blob.index.length; i++) {
    const series = blob.series(i);
    for (let j = 0; j < series.length; j++) positionDays.push(series.row(j));
  }
  return { portfolioDays, positionDays, summary: decodeSummary(blobs.summary) };
}
