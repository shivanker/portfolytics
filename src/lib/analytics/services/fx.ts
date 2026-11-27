/**
 * A small read-side FX helper over the shared ECB rows (`FxRate`, base EUR), for converting
 * cash balances by currency and benchmark closes in the local valuation seam. It follows the
 * valuation engine's rules (TECH_PLAN 3.4): EUR crosses, minor units divided first, carry
 * forward over non-ECB days, stale after 7 days, the first rate (stale) before the first row,
 * and null for a currency with no rows. WP2's `createFxResolver` can replace it one-for-one.
 */
import type { PrismaClient } from "@prisma/client";
import { daysBetween, fromDbDate, toDbDate } from "@/lib/analytics/dates";
import type { LocalDate } from "@/lib/analytics/types";
import { D, Decimal } from "@/lib/decimal";
import { minorUnit } from "@/lib/ledger/settlement";

export type FxRow = { date: LocalDate; quote: string; rate: Decimal }; // units of `quote` per 1 EUR

export const FX_SOURCE = "frankfurter-ecb";
const STALE_DAYS = 7;

export function majorUnit(currency: string): { major: string; divisor: number } {
  const minor = minorUnit(currency);
  return minor ?? { major: currency.trim().toUpperCase(), divisor: 1 };
}

export class SimpleFx {
  private readonly byQuote = new Map<string, FxRow[]>();

  constructor(rows: FxRow[]) {
    for (const row of rows) {
      const list = this.byQuote.get(row.quote) ?? [];
      list.push(row);
      this.byQuote.set(row.quote, list);
    }
    for (const list of this.byQuote.values()) list.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
  }

  /** Units of `quote` per 1 EUR on `date`. */
  private eurRate(quote: string, date: LocalDate): { rate: Decimal; rateDate: LocalDate; stale: boolean } | null {
    if (quote === "EUR") return { rate: new Decimal(1), rateDate: date, stale: false };
    const list = this.byQuote.get(quote);
    if (!list || list.length === 0) return null;
    let lo = 0;
    let hi = list.length - 1;
    let found = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (list[mid].date <= date) {
        found = mid;
        lo = mid + 1;
      } else hi = mid - 1;
    }
    if (found < 0) return { rate: list[0].rate, rateDate: list[0].date, stale: true };
    const row = list[found];
    return { rate: row.rate, rateDate: row.date, stale: daysBetween(row.date, date) > STALE_DAYS };
  }

  /** Units of `to` per 1 major unit of `from` on `date`. */
  rate(from: string, to: string, date: LocalDate): { rate: Decimal; rateDate: LocalDate; stale: boolean } | null {
    const a = majorUnit(from).major;
    const b = majorUnit(to).major;
    if (a === b) return { rate: new Decimal(1), rateDate: date, stale: false };
    const ra = this.eurRate(a, date);
    const rb = this.eurRate(b, date);
    if (!ra || !rb) return null;
    const rateDate = ra.rateDate < rb.rateDate ? ra.rateDate : rb.rateDate;
    return { rate: rb.rate.div(ra.rate), rateDate, stale: ra.stale || rb.stale };
  }

  /** Converts an amount in `currency` (minor units allowed) into `to`. */
  convert(amount: Decimal, currency: string, to: string, date: LocalDate): { value: Decimal; stale: boolean } | null {
    const { divisor } = majorUnit(currency);
    const r = this.rate(currency, to, date);
    if (!r) return null;
    return { value: amount.div(divisor).mul(r.rate), stale: r.stale };
  }
}

/** ECB rows for the given currencies (and the base), up to `upTo`. */
export async function loadFxRows(prisma: PrismaClient, currencies: Iterable<string>, upTo: LocalDate): Promise<FxRow[]> {
  const quotes = [...new Set([...currencies].map((c) => majorUnit(c).major))].filter((c) => c !== "EUR");
  if (quotes.length === 0) return [];
  const rows = await prisma.fxRate.findMany({
    where: { source: FX_SOURCE, base: "EUR", quote: { in: quotes }, date: { lte: toDbDate(upTo) } },
    select: { date: true, quote: true, rate: true },
    orderBy: [{ quote: "asc" }, { date: "asc" }]
  });
  return rows.map((r) => ({ date: fromDbDate(r.date), quote: r.quote, rate: D(r.rate.toString()) }));
}
