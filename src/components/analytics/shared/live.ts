/**
 * Wording for live quotes and live exchange rates (WP31, DESIGN_SPEC "Valuation evidence"). Pure
 * and safe in server and client components. The services give every time already in the user's
 * valuation time zone (`localDate`, `localTime`), so nothing here converts a zone.
 *
 * A quote's session may be open ("Live · 15:42") or over with its close not stored yet
 * ("Latest · 16:35"); either way the figure is provisional until the close replaces it.
 */
import type { BenchmarkCoverage, LiveMark, LiveQuoteMark, LiveRateMark, LocalDate, ResolvedQuery } from "@/lib/analytics/types";
import { D } from "@/lib/decimal";
import { formatLocalDate } from "@/lib/ui/format";

/**
 * What a scope's live inputs amount to: `live` (a session open), `delayed` (a session open and a
 * quote delayed), `closed` (quotes whose sessions are over, closes not yet stored), `rates` (closes
 * with live exchange rates only), or `none`.
 */
export type LiveState = "none" | "live" | "delayed" | "closed" | "rates";

export function liveState(live: LiveMark | null | undefined): LiveState {
  if (!live) return "none";
  const quote = live.quote;
  if (quote) {
    if (!quote.sessionOpen) return "closed";
    return quote.delayed ? "delayed" : "live";
  }
  return live.rates.length > 0 ? "rates" : "none";
}

/** The word the strip adds after the price date: "live", "live, some delayed", "live exchange rates", or nothing. */
export function liveWord(state: LiveState): string | null {
  if (state === "live") return "live";
  if (state === "delayed") return "live, some delayed";
  if (state === "rates") return "live exchange rates";
  return null;
}

/** "5 Dec 2026, 15:42": a quote's date and time in the valuation time zone. */
export function quoteDateTime(quote: Pick<LiveQuoteMark, "localDate" | "localTime">): string {
  return `${formatLocalDate(quote.localDate)}, ${quote.localTime}`;
}

/** A position's short quote label (holdings table): "Live · 15:42", or "Latest · 16:35" once its session is over. */
export function quoteShortText(quote: LiveQuoteMark): string {
  return `${quote.sessionOpen ? "Live" : "Latest"} · ${quote.localTime}`;
}

/** A position's quote label: "Live quote · 15:42", "Latest quote · 16:35", with " · delayed" when delayed. */
export function quoteText(quote: LiveQuoteMark): string {
  return `${quote.sessionOpen ? "Live quote" : "Latest quote"} · ${quote.localTime}${quote.delayed ? " · delayed" : ""}`;
}

/**
 * A live rate for display: four decimal places from 1 up, five significant digits below 1 (a
 * pound per yen is about 0.0052), trailing zeros kept to four places. A rate is a display number,
 * never money.
 */
export function formatLiveRate(rate: string): string {
  let d;
  try {
    d = D(rate);
  } catch {
    return rate;
  }
  if (!d.isFinite() || d.lte(0)) return rate;
  if (d.gte(1)) return d.toFixed(4);
  const significant = d.toSignificantDigits(5);
  return significant.decimalPlaces() < 4 ? significant.toFixed(4) : significant.toFixed();
}

/** "USD at live rate 1.3007 (08:10)", or "USD at live rate 08:10" without the value. */
export function rateText(rate: LiveRateMark, options: { withValue?: boolean } = {}): string {
  return options.withValue === false ? `${rate.currency} at live rate ${rate.localTime}` : `${rate.currency} at live rate ${formatLiveRate(rate.rate)} (${rate.localTime})`;
}

/** "USD (1.3007 at 08:10)", for the strip's exchange-rate line. */
function rateListItem(rate: LiveRateMark): string {
  return `${rate.currency} (${formatLiveRate(rate.rate)} at ${rate.localTime})`;
}

/** "A", "A and B", "A, B and C". */
export function joinWords(items: readonly string[]): string {
  if (items.length <= 1) return items.join("");
  return `${items.slice(0, -1).join(", ")} and ${items[items.length - 1]}`;
}

/**
 * "Exchange rates: live for USD (1.3007 at 08:10) and CHF (1.1081 at 08:10); the European Central
 * Bank's daily rate for the rest." null when no live rate was applied.
 */
export function exchangeRatesLine(rates: readonly LiveRateMark[]): string | null {
  if (!rates.length) return null;
  return `Exchange rates: live for ${joinWords(rates.map(rateListItem))}; the European Central Bank's daily rate for the rest.`;
}

/** The expanded strip's paragraph on what live figures are and how they settle. */
export const LIVE_EXPLANATION =
  "Today's figures move with live quotes and exchange rates until you next refresh, and the next day each is replaced by its closing price and that day's daily rate, so a past day's value can differ slightly from what was shown live. Some exchanges delay quotes by 15 to 20 minutes, and a quote is marked delayed when it was fetched 10 minutes or more after its last trade (a delayed feed, or no trade since). Funds price once a day and have no live quote.";

/**
 * The live inputs behind a view's figures: the query's `live` when the view ends on the
 * valuation date, else null (a view that ends earlier is made of closes and daily rates only).
 */
export function liveOfView(query: Pick<ResolvedQuery, "live" | "run" | "period">): LiveMark | null {
  const live = query.live;
  if (!live || (!live.quote && live.rates.length === 0)) return null;
  if (!query.run || query.run.valuationDate !== query.period.end) return null;
  return live;
}

/**
 * The live inputs behind a benchmark's valuation-date point (`BenchmarkCoverage.live`) when the view
 * ends on the valuation date, else null. A benchmark's point is marked by its own inputs, never by
 * the portfolio's: a portfolio valued from closes alone can sit beside a benchmark at its live quote.
 */
export function benchmarkLiveOfView(coverage: Pick<BenchmarkCoverage, "live"> | null | undefined, query: Pick<ResolvedQuery, "run" | "period">): LiveMark | null {
  const live = coverage?.live;
  if (!live || (!live.quote && live.rates.length === 0)) return null;
  if (!query.run || query.run.valuationDate !== query.period.end) return null;
  return live;
}

/** The newest live rate's time, for a scope with live rates only. */
function newestRateTime(rates: readonly LiveRateMark[]): string | null {
  if (!rates.length) return null;
  return [...rates].sort((a, b) => (a.quotedAt < b.quotedAt ? 1 : a.quotedAt > b.quotedAt ? -1 : 0))[0].localTime;
}

/** The "Live" tag's title: "Includes live quotes at 15:42." (or the latest quotes, or live exchange rates). */
export function liveTagTitle(live: LiveMark): string {
  if (live.quote) return live.quote.sessionOpen ? `Includes live quotes at ${live.quote.localTime}.` : `Includes the latest quotes at ${live.quote.localTime}.`;
  const at = newestRateTime(live.rates);
  return at ? `Includes live exchange rates at ${at}.` : "Includes live exchange rates.";
}

/**
 * The readout line for a chart's provisional last point. `subject` "portfolio" for a scope's
 * figures, "holding" for one holding's own quote and rate.
 */
export function provisionalLabel(live: LiveMark, subject: "portfolio" | "holding" = "portfolio"): string {
  const quote = live.quote;
  if (quote) {
    const noun = subject === "holding" ? "quote" : "quotes";
    return quote.sessionOpen
      ? `Live ${noun} at ${quote.localTime}; this point moves until the close.`
      : `Latest ${noun} at ${quote.localTime}; this point moves until the close is stored.`;
  }
  return subject === "holding" && live.rates.length === 1
    ? "Live exchange rate; this point can move until tomorrow."
    : "Live exchange rates; this point can move until tomorrow.";
}

/**
 * The readout line for a benchmark's provisional point, named: "S&P 500: live quote at 15:40; its
 * point moves until the close."
 */
export function benchmarkProvisionalLabel(live: LiveMark, name: string): string {
  const quote = live.quote;
  if (quote) {
    return quote.sessionOpen
      ? `${name}: live quote at ${quote.localTime}; its point moves until the close.`
      : `${name}: latest quote at ${quote.localTime}; its point moves until the close is stored.`;
  }
  return `${name}: live exchange rate; its point can move until tomorrow.`;
}

/**
 * A chart's provisional entries for its last point, each series group ringed and labelled by its own
 * live inputs: the portfolio's series (`portfolioKeys`) by the view's mark, the benchmark's
 * (`benchmarkKeys`) by the benchmark's. Empty when neither is live.
 */
export function provisionalEntries(p: {
  date: LocalDate | null | undefined;
  portfolio: LiveMark | null;
  portfolioKeys: readonly string[];
  benchmark: LiveMark | null;
  benchmarkKeys: readonly string[];
  benchmarkName: string;
}): Array<{ date: LocalDate; label: string; keys: readonly string[] }> {
  if (!p.date) return [];
  const entries: Array<{ date: LocalDate; label: string; keys: readonly string[] }> = [];
  if (p.portfolio) entries.push({ date: p.date, label: provisionalLabel(p.portfolio), keys: p.portfolioKeys });
  if (p.benchmark) entries.push({ date: p.date, label: benchmarkProvisionalLabel(p.benchmark, p.benchmarkName), keys: p.benchmarkKeys });
  return entries;
}

/** The chart's `provisional` prop for a view's last point, or undefined when nothing on it is live. */
export function provisionalPoint(live: LiveMark | null, date: LocalDate | null | undefined, subject: "portfolio" | "holding" = "portfolio"): { date: LocalDate; label: string } | undefined {
  if (!live || !date) return undefined;
  return { date, label: provisionalLabel(live, subject) };
}

/** One holding's live inputs as a `LiveMark` (its quote and its rate), or null when it has neither. */
export function holdingLive(mark: { liveQuote?: LiveQuoteMark | null; liveRate?: LiveRateMark | null } | null | undefined): LiveMark | null {
  if (!mark || (!mark.liveQuote && !mark.liveRate)) return null;
  return { quote: mark.liveQuote ?? null, rates: mark.liveRate ? [mark.liveRate] : [] };
}
