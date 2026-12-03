/**
 * Display formatting for the whole app (en-GB). Client-safe.
 *
 * Rules (DESIGN_SPEC "Number formatting"; BUILD_NOTES rulings 4 and 14):
 * - Money, quantities and prices arrive as exact decimal strings. Format them here; never
 *   parse them into JS numbers for arithmetic. Rounding uses Decimal (half up).
 * - `toChartNumber` is the one place a decimal string becomes a `number`, and only to map
 *   a value onto a chart scale (bar lengths, axis extents). Never sum or compare its output
 *   to produce a figure someone reads.
 * - Rates, weights and returns are fractions (0.1771 = 17.71%).
 * - Negative values use the true minus sign (U+2212). −0 displays as 0. Unknowns are "—".
 * - Signs travel with the number ("+£1,234", "−1.28 pp"); colour is never the only cue.
 * - Calendar days ("YYYY-MM-DD") are formatted from their parts, never through local time.
 */
import { D, Decimal } from "@/lib/decimal";
import type { ColorToken } from "@/lib/ui/tokens";
import type { DecimalString, LocalDate, ReturnFigure } from "@/lib/analytics/types";

export const MINUS = "−";
export const DASH = "—";
export const THIN_SPACE = " ";

// ---------------------------------------------------------------------------
// Original helpers (used by the ledger pages; behaviour unchanged)
// ---------------------------------------------------------------------------

export function formatDecimal(value: unknown, places = 2) {
  return D(value as never).toDecimalPlaces(places).toString();
}

export function formatMoney(value: unknown, currency?: string | null) {
  const amount = D(value as never).toDecimalPlaces(2).toNumber();
  return new Intl.NumberFormat("en-GB", {
    style: currency ? "currency" : "decimal",
    currency: currency ?? "GBP",
    maximumFractionDigits: 2
  }).format(amount);
}

export function formatDate(value: Date | string | null | undefined) {
  if (!value) return "-";
  return new Intl.DateTimeFormat("en-GB", { dateStyle: "medium" }).format(new Date(value));
}

// ---------------------------------------------------------------------------
// Decimal strings
// ---------------------------------------------------------------------------

type DecimalInput = DecimalString | number | Decimal | null | undefined;

function toDecimal(value: DecimalInput): Decimal | null {
  if (value === null || value === undefined || value === "") return null;
  if (typeof value === "number" && !Number.isFinite(value)) return null;
  try {
    return new Decimal(value);
  } catch {
    return null;
  }
}

/**
 * Converts a decimal string to a JS number for scale mapping only (bar lengths, axis
 * extents, marker positions). Returns null for null or invalid input. Do not use the result
 * in any calculation whose output is displayed as a figure.
 */
export function toChartNumber(value: DecimalString | null | undefined): number | null {
  const d = toDecimal(value);
  if (!d) return null;
  const n = d.toNumber();
  return Number.isFinite(n) ? n : null;
}

/** −1, 0 or 1 for the value as displayed at `decimals` places; null when unknown. */
export function displaySign(value: DecimalInput, decimals = 0): -1 | 0 | 1 | null {
  const d = toDecimal(value);
  if (!d) return null;
  const rounded = d.toDecimalPlaces(decimals);
  return rounded.isZero() ? 0 : rounded.isNegative() ? -1 : 1;
}

/** Inserts thousands separators into a string of digits. */
export function groupThousands(digits: string): string {
  return digits.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
}

/** Fixed-point string of |d| at `decimals` places, grouped. */
function groupedAbs(d: Decimal, decimals: number): string {
  const fixed = d.abs().toFixed(decimals);
  const [int, frac] = fixed.split(".");
  return frac !== undefined ? `${groupThousands(int)}.${frac}` : groupThousands(int);
}

function signPrefix(sign: -1 | 0 | 1, signed: boolean): string {
  if (sign < 0) return MINUS;
  if (sign > 0 && signed) return "+";
  return "";
}

const CURRENCY_SYMBOLS: Record<string, string> = { GBP: "£", USD: "US$", EUR: "€", JPY: "¥", CHF: "CHF ", CAD: "C$", AUD: "A$" };

function currencyAffix(currency: string): { prefix: string; suffix: string } {
  const code = currency.toUpperCase();
  if (currency === "GBp" || code === "GBX") return { prefix: "", suffix: "p" };
  return { prefix: CURRENCY_SYMBOLS[code] ?? `${code} `, suffix: "" };
}

export type MoneyOptions = {
  /** Show "+" on positive values (differences, gains, contributions). Default false. */
  signed?: boolean;
  /** 0 for headlines (whole pounds), 2 for tooltips and accounting tables. Default 0. */
  decimals?: number;
  /** ISO currency of the amount. Default GBP (the base currency). */
  currency?: string;
  /** Prefix "≈" for figures that rely on estimated prices. */
  approx?: boolean;
};

/**
 * Money in its currency: "£552,106", "+£244,407", "−£1,324", "£0.00" at 2 dp.
 * Absolute values (value, net invested) are unsigned; differences pass `signed: true`.
 */
export function formatGbp(value: DecimalInput, options: MoneyOptions = {}): string {
  const d = toDecimal(value);
  if (!d) return DASH;
  const decimals = options.decimals ?? 0;
  const rounded = d.toDecimalPlaces(decimals);
  const sign = rounded.isZero() ? 0 : rounded.isNegative() ? -1 : 1;
  const { prefix, suffix } = currencyAffix(options.currency ?? "GBP");
  const body = `${signPrefix(sign, options.signed ?? false)}${prefix}${groupedAbs(rounded, decimals)}${suffix}`;
  return options.approx ? `≈${body}` : body;
}

/**
 * An amount exactly as recorded, in its currency: every decimal place of the text (at least
 * two), never rounded, so two different amounts never look the same. For amounts the user is
 * asked to approve.
 */
export function formatExactAmount(value: DecimalInput, currency: string): string {
  const d = toDecimal(value);
  if (!d) return DASH;
  return formatGbp(d, { currency, decimals: Math.max(2, d.decimalPlaces()) });
}

/** Alias that reads better for non-GBP amounts. */
export function formatAmount(value: DecimalInput, currency: string, options: Omit<MoneyOptions, "currency"> = {}): string {
  return formatGbp(value, { ...options, currency });
}

/**
 * A native quote: "US$45.63", "£43.12", "2,200.00p". Keeps up to `maxDecimals` meaningful
 * places for small prices (min 2).
 */
export function formatPrice(value: DecimalInput, currency: string | null | undefined, maxDecimals = 4): string {
  const d = toDecimal(value);
  if (!d) return DASH;
  const places = d.abs().lt(1) ? maxDecimals : 2;
  const trimmed = d.toDecimalPlaces(places);
  const decimals = Math.max(2, Math.min(places, trimmed.decimalPlaces()));
  return formatGbp(trimmed, { decimals, currency: currency ?? "GBP" });
}

/** Axis labels: "£0", "£500", "£200k", "£2.5k", "£1.2m", "−£20k". For chart numbers. */
export function formatAxisMoney(value: number, currency = "GBP"): string {
  if (!Number.isFinite(value)) return "";
  const { prefix, suffix } = currencyAffix(currency);
  const abs = Math.abs(value);
  const sign = value < 0 && abs >= 0.5 ? MINUS : "";
  let body: string;
  if (abs >= 1e6) body = `${trimZeros((abs / 1e6).toFixed(abs >= 1e7 ? 0 : 1))}m`;
  else if (abs >= 1e3) body = `${trimZeros((abs / 1e3).toFixed(abs >= 1e4 ? 0 : 1))}k`;
  else body = String(Math.round(abs));
  return `${sign}${prefix}${body}${suffix}`;
}

function trimZeros(fixed: string): string {
  return fixed.includes(".") ? fixed.replace(/\.?0+$/, "") : fixed;
}

/** Quantities: up to 6 meaningful decimals, grouped. "2,008.811", "−223.201". */
export function formatQuantity(value: DecimalInput, options: { maxDecimals?: number; signed?: boolean } = {}): string {
  const d = toDecimal(value);
  if (!d) return DASH;
  const rounded = d.toDecimalPlaces(options.maxDecimals ?? 6);
  const sign = rounded.isZero() ? 0 : rounded.isNegative() ? -1 : 1;
  const fixed = rounded.abs().toFixed();
  const [int, frac] = fixed.split(".");
  const body = frac ? `${groupThousands(int)}.${frac}` : groupThousands(int);
  return `${signPrefix(sign, options.signed ?? false)}${body}`;
}

/** Plain counts: "1,234". */
export function formatCount(value: number): string {
  if (!Number.isFinite(value)) return DASH;
  const rounded = Math.round(value);
  return `${rounded < 0 ? MINUS : ""}${groupThousands(String(Math.abs(rounded)))}`;
}

// ---------------------------------------------------------------------------
// Rates, percentage points, weights (fractions)
// ---------------------------------------------------------------------------

function roundedFraction(value: number, decimals: number): number {
  const factor = 10 ** decimals;
  const r = Math.round(value * 100 * factor) / factor;
  return Object.is(r, -0) ? 0 : r;
}

function formatScaled(value: number | null | undefined, decimals: number, signed: boolean, unit: string): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return DASH;
  const r = roundedFraction(value, decimals);
  const sign = r === 0 ? 0 : r < 0 ? -1 : 1;
  const [int, frac] = Math.abs(r).toFixed(decimals).split(".");
  return `${signPrefix(sign, signed)}${groupThousands(int)}${frac ? `.${frac}` : ""}${unit}`;
}

/** A rate as a signed percentage: 0.177102 → "+17.71%". Zero shows no sign. */
export function formatRate(value: number | null | undefined, options: { signed?: boolean; decimals?: number; approx?: boolean } = {}): string {
  const body = formatScaled(value, options.decimals ?? 2, options.signed ?? true, "%");
  return options.approx && body !== DASH ? `≈${body}` : body;
}

/** A difference of two rates in percentage points: −0.0128 → "−1.28 pp". */
export function formatPp(value: number | null | undefined, options: { decimals?: number; signed?: boolean } = {}): string {
  return formatScaled(value, options.decimals ?? 2, options.signed ?? true, " pp");
}

/** A rate difference spelled out for assistive technology: −0.0574 → "−5.74 percentage points". */
export function formatPpWords(value: number | null | undefined, options: { decimals?: number } = {}): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return "not available";
  return formatScaled(value, options.decimals ?? 2, true, " percentage points");
}

/** A weight or share, unsigned: 0.605 → "60.5%". */
export function formatWeight(value: number | null | undefined, decimals = 1): string {
  return formatScaled(value, decimals, false, "%");
}

/** −1, 0 or 1 for a fraction as displayed in percent at `decimals` places. */
export function rateSign(value: number | null | undefined, decimals = 2): -1 | 0 | 1 | null {
  if (value === null || value === undefined || !Number.isFinite(value)) return null;
  const r = roundedFraction(value, decimals);
  return r === 0 ? 0 : r < 0 ? -1 : 1;
}

// ---------------------------------------------------------------------------
// Return figures
// ---------------------------------------------------------------------------

/** "+17.71%" for a usable figure, "—" otherwise. Estimated figures get "≈" unless disabled. */
export function formatReturn(figure: ReturnFigure | null | undefined, options: { decimals?: number; approx?: boolean } = {}): string {
  if (!figure || figure.value === null) return DASH;
  return formatRate(figure.value, { decimals: options.decimals ?? 2, approx: (options.approx ?? true) && figure.estimated });
}

/** "annualised" or "period return", from the figure's own basis. */
export function returnBasis(figure: Pick<ReturnFigure, "annualised"> | null | undefined): string {
  return figure?.annualised ? "annualised" : "period return";
}

const RETURN_REASONS: Record<ReturnFigure["status"], string> = {
  OK: "",
  NO_FLOWS: "No value or cash flows in this window, so there is no return to measure.",
  NO_SIGN_CHANGE: "The cash flows never change sign, so no rate solves them.",
  NO_ROOT: "No rate solves these cash flows.",
  TOTAL_LOSS: "The whole amount invested was lost.",
  INSUFFICIENT_DATA: "Not enough history in this window to establish a rate.",
  SAME_DAY: "Bought and sold on the same day, so there is no holding period to measure a rate over.",
  NO_BENCHMARK: "The benchmark has no usable history for this window."
};

/** Why a return is missing (or a caveat for a shown one); "" when there is nothing to say. */
export function returnReason(figure: ReturnFigure | null | undefined): string {
  if (!figure) return "No figure is available.";
  if (figure.status === "OK" && figure.multipleRoots) return "Several rates fit these cash flows; the one nearest a simple estimate is shown.";
  return RETURN_REASONS[figure.status] ?? "";
}

// ---------------------------------------------------------------------------
// Tone (colour is a secondary cue; the sign is always printed)
// ---------------------------------------------------------------------------

export type Tone = "gain" | "loss" | "neutral";

export function toneOf(sign: -1 | 0 | 1 | null): Tone {
  return sign === 1 ? "gain" : sign === -1 ? "loss" : "neutral";
}

/** Tailwind text colour for a tone on a white surface. */
export function toneClass(tone: Tone): string {
  return tone === "gain" ? "text-gain-ink" : tone === "loss" ? "text-loss-ink" : "";
}

/** Tone of a money decimal string as displayed at `decimals` places. */
export function moneyTone(value: DecimalInput, decimals = 0): Tone {
  return toneOf(displaySign(value, decimals));
}

/** Tone of a rate as displayed at `decimals` places. */
export function rateTone(value: number | null | undefined, decimals = 2): Tone {
  return toneOf(rateSign(value, decimals));
}

/**
 * Heatmap fill for a signed return (DESIGN_SPEC thresholds, percentage units):
 * ≤−8, (−8,−3], (−3,0), displayed zero, (0,+3), [+3,+8), ≥+8. Rounds to the displayed
 * precision first, so a reading shown as "0.0" lands in the zero cell. null → unavailable.
 */
export function heatToken(value: number | null | undefined, decimals = 1): ColorToken {
  if (value === null || value === undefined || !Number.isFinite(value)) return "unavailable";
  const pct = roundedFraction(value, decimals);
  if (pct === 0) return "heat-zero";
  if (pct <= -8) return "heat-neg-3";
  if (pct <= -3) return "heat-neg-2";
  if (pct < 0) return "heat-neg-1";
  if (pct < 3) return "heat-pos-1";
  if (pct < 8) return "heat-pos-2";
  return "heat-pos-3";
}

// ---------------------------------------------------------------------------
// Dates and instants
// ---------------------------------------------------------------------------

/** en-GB short month names, fixed so server and browser agree ("Sept", as en-GB Intl). */
export const MONTH_SHORT = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sept", "Oct", "Nov", "Dec"] as const;
export const MONTH_LONG = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"] as const;

export function parseLocalDate(value: LocalDate | null | undefined): { year: number; month: number; day: number } | null {
  if (!value) return null;
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;
  return { year, month, day };
}

export type DateStyle = "medium" | "long" | "month" | "monthLong" | "tick" | "day" | "year";

/**
 * "17 Aug 2020" (medium), "17 August 2020" (long), "Aug 2020" (month), "August 2020"
 * (monthLong), "Aug ’20" (tick), "17 Aug" (day), "2020" (year). "—" for invalid input.
 */
export function formatLocalDate(value: LocalDate | null | undefined, style: DateStyle = "medium"): string {
  const p = parseLocalDate(value);
  if (!p) return DASH;
  const mon = MONTH_SHORT[p.month - 1];
  switch (style) {
    case "long":
      return `${p.day} ${MONTH_LONG[p.month - 1]} ${p.year}`;
    case "month":
      return `${mon} ${p.year}`;
    case "monthLong":
      return `${MONTH_LONG[p.month - 1]} ${p.year}`;
    case "tick":
      return `${mon} ’${String(p.year).slice(-2)}`;
    case "day":
      return `${p.day} ${mon}`;
    case "year":
      return String(p.year);
    default:
      return `${p.day} ${mon} ${p.year}`;
  }
}

/** "17 Aug 2020 – 20 Nov 2026"; a single date when start equals end. */
export function formatDateRange(start: LocalDate | null | undefined, end: LocalDate | null | undefined): string {
  if (!start || !end) return DASH;
  if (start === end) return formatLocalDate(start);
  return `${formatLocalDate(start)} – ${formatLocalDate(end)}`;
}

/** An ISO instant in UTC: "20 Nov 2026, 05:10 UTC". Deterministic on server and client. */
export function formatInstant(value: string | null | undefined, options: { withTime?: boolean } = {}): string {
  if (!value) return DASH;
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return DASH;
  const day = `${date.getUTCDate()} ${MONTH_SHORT[date.getUTCMonth()]} ${date.getUTCFullYear()}`;
  if (options.withTime === false) return day;
  const hh = String(date.getUTCHours()).padStart(2, "0");
  const mm = String(date.getUTCMinutes()).padStart(2, "0");
  return `${day}, ${hh}:${mm} UTC`;
}

/** Milliseconds since the epoch for a calendar day at 00:00 UTC (chart x positions). */
export function localDateToTime(value: LocalDate): number {
  const p = parseLocalDate(value);
  return p ? Date.UTC(p.year, p.month - 1, p.day) : Number.NaN;
}

/** Calendar day for a UTC epoch time produced by `localDateToTime`. */
export function timeToLocalDate(time: number): LocalDate {
  const d = new Date(time);
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}-${String(d.getUTCDate()).padStart(2, "0")}`;
}

// ---------------------------------------------------------------------------
// Names
// ---------------------------------------------------------------------------

/** "FTSE All-World (VWRP)" → "FTSE All-World". The proxy ticker is shown separately. */
export function benchmarkShortName(name: string): string {
  return name.replace(/\s*\([^)]*\)\s*$/, "").trim() || name;
}

/**
 * A sentence, with a leading space, for money moved between two of the selected accounts,
 * which the pages count as neither a deposit nor a withdrawal: the total of the transfers with
 * a leg in the period (`windowOwnTransfers`), in the user's base currency. Empty when there is
 * none (tested as a decimal, never a float).
 */
export function ownTransfersNote(amount: DecimalString | null | undefined, baseCurrency: string): string {
  const d = toDecimal(amount);
  if (!d || !d.gt(0)) return "";
  return ` ${formatAmount(d, baseCurrency, { decimals: 2 })} moved between these accounts is not counted as a deposit or a withdrawal.`;
}

/** "3 possible transfers between your accounts to review" (the notice that links to Reconciliation). */
export function transfersToReviewText(count: number): string {
  return `${plural(count, "possible transfer", "possible transfers")} between your accounts to review`;
}

/** "1 position" / "3 positions". */
export function plural(count: number, singular: string, pluralForm = `${singular}s`): string {
  return `${formatCount(count)} ${count === 1 ? singular : pluralForm}`;
}
