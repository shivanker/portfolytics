import type { LocalDate } from "@/lib/analytics/types";
import { addDays, daysBetween } from "@/lib/analytics/dates";
import { Decimal } from "@/lib/decimal";
import type { LedgerSplitRow } from "@/lib/valuation/fallback";
import { isMarketLink, type ValuationLink } from "@/lib/valuation/inputs";

/** A ledger SPLIT row within this many calendar days of a provider ex-date can pair with it. */
export const SPLIT_MATCH_WINDOW_DAYS = 5;
/** The ledger's implied ratio must be within this fraction of the provider's ratio. */
export const SPLIT_RATIO_TOLERANCE = new Decimal("0.001");

export type SplitCheckResult = {
  /** `ledgerDate` and `transactionId` are those of the first ledger row; `ledgerRatio` is the net of them all. */
  matched: Array<{ accountId: string; instrumentId: string; exDate: LocalDate; ratio: Decimal; ledgerDate: LocalDate; ledgerRatio: Decimal; transactionId: string }>;
  /** Provider split while the position was open that the ledger's SPLIT rows near it do not add up to. */
  missingInLedger: Array<{
    accountId: string;
    instrumentId: string;
    marketSymbolId: string;
    exDate: LocalDate;
    ratio: Decimal;
    quantityBefore: Decimal;
    /** The ledger SPLIT rows near it, if any: the first row's date and id, their net ratio, and how many. */
    nearbyLedger: { date: LocalDate; ratio: Decimal | null; transactionId: string; rows: number } | null;
  }>;
  /** Ledger SPLIT row on a market-priced instrument with no provider split within the window. */
  missingInMarketData: Array<{ accountId: string; instrumentId: string; marketSymbolId: string; date: LocalDate; ratio: Decimal | null; transactionId: string }>;
};

function ratioMatches(ledgerRatio: Decimal | null, providerRatio: Decimal): boolean {
  if (!ledgerRatio || !providerRatio.gt(0)) return false;
  return ledgerRatio.div(providerRatio).minus(1).abs().lte(SPLIT_RATIO_TOLERANCE);
}

/**
 * The combined ratio of several SPLIT rows: the product of each row's own ratio. Null when a
 * row has none (nothing was held before it).
 */
function netRatio(rows: LedgerSplitRow[]): Decimal | null {
  let net = new Decimal(1);
  for (const row of rows) {
    if (!row.ratio) return null;
    net = net.times(row.ratio);
  }
  return net;
}

/**
 * Reconciles ledger SPLIT rows with provider split events (TECH_PLAN 3.2) for every account ×
 * instrument priced from a market listing. A provider event is compared with the net ratio of
 * every ledger SPLIT row nearest to it within the window, not with one row: a broker may
 * report one split as several rows (an aggregator feed sent one broker's as the old quantity out
 * and the new quantity in), and a split entered twice must not pass because one copy matches. Fallback-priced instruments are not checked: their
 * anchors are ledger prices in units that already match the ledger quantity. Provider splits
 * outside holding periods are ignored (un-adjustment handled them at fetch time). Nothing is
 * corrected: the result only reports.
 *
 * `quantityAtClose` returns the ledger quantity held at the close of a day.
 */
export function checkSplits(params: {
  positions: Iterable<{ accountId: string; instrumentId: string }>;
  ledgerSplits: LedgerSplitRow[];
  providerSplits: Map<string, Array<{ exDate: LocalDate; ratio: Decimal }>>;
  links: Map<string, ValuationLink>;
  quantityAtClose: (accountId: string, instrumentId: string, date: LocalDate) => Decimal;
  valuationDate: LocalDate;
}): SplitCheckResult {
  const result: SplitCheckResult = { matched: [], missingInLedger: [], missingInMarketData: [] };
  const ledgerByPosition = new Map<string, LedgerSplitRow[]>();
  for (const row of params.ledgerSplits) {
    const key = `${row.accountId}:${row.instrumentId}`;
    const list = ledgerByPosition.get(key) ?? [];
    list.push(row);
    ledgerByPosition.set(key, list);
  }

  const seen = new Set<string>();
  for (const { accountId, instrumentId } of params.positions) {
    const key = `${accountId}:${instrumentId}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const link = params.links.get(instrumentId);
    if (!isMarketLink(link)) continue;
    const marketSymbolId = link.marketSymbolId;
    const providerEvents = (params.providerSplits.get(marketSymbolId) ?? []).filter((e) => e.exDate <= params.valuationDate);
    const ledgerRows = ledgerByPosition.get(key) ?? [];

    // Each ledger row belongs to the provider event nearest to it within the window (the
    // earlier one on a tie), so two real splits close together do not share rows.
    const rowsByEvent = new Map<number, LedgerSplitRow[]>();
    for (const row of ledgerRows) {
      let nearest = -1;
      let nearestDistance = SPLIT_MATCH_WINDOW_DAYS + 1;
      providerEvents.forEach((event, index) => {
        const distance = Math.abs(daysBetween(event.exDate, row.date));
        if (distance < nearestDistance) {
          nearest = index;
          nearestDistance = distance;
        }
      });
      if (nearest === -1) {
        result.missingInMarketData.push({
          accountId,
          instrumentId,
          marketSymbolId,
          date: row.date,
          ratio: row.ratio,
          transactionId: row.transactionId
        });
        continue;
      }
      const list = rowsByEvent.get(nearest) ?? [];
      list.push(row);
      rowsByEvent.set(nearest, list);
    }

    providerEvents.forEach((event, index) => {
      const quantityBefore = params.quantityAtClose(accountId, instrumentId, addDays(event.exDate, -1));
      if (quantityBefore.isZero()) return;
      const rows = rowsByEvent.get(index) ?? [];
      const ledgerRatio = netRatio(rows);
      if (rows.length && ratioMatches(ledgerRatio, event.ratio)) {
        result.matched.push({
          accountId,
          instrumentId,
          exDate: event.exDate,
          ratio: event.ratio,
          ledgerDate: rows[0].date,
          ledgerRatio: ledgerRatio as Decimal,
          transactionId: rows[0].transactionId
        });
      } else {
        result.missingInLedger.push({
          accountId,
          instrumentId,
          marketSymbolId,
          exDate: event.exDate,
          ratio: event.ratio,
          quantityBefore,
          nearbyLedger: rows.length
            ? { date: rows[0].date, ratio: ledgerRatio, transactionId: rows[0].transactionId, rows: rows.length }
            : null
        });
      }
    });
  }
  return result;
}
