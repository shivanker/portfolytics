"use client";

import Link from "next/link";
import { useState } from "react";
import type { CoveragePosition, PriceSource, TrustSummary, ValuationIssueKind } from "@/lib/analytics/types";
import { UpdateNowButton, useAutomaticUpdatesEnabled, usePageUpdating } from "@/components/analytics/shared/UpdateNow";
import { RefreshPricesButton } from "@/components/analytics/shared/RefreshPricesButton";
import { usePageFacts } from "@/components/analytics/shared/PageFacts";
import {
  accountEvidenceText,
  evidenceSummary,
  issueExamples,
  liveQuotePositions,
  marketPricedSentence,
  priceHeading,
  type EvidenceItem
} from "@/components/analytics/shared/evidence";
import { exchangeRatesLine, LIVE_EXPLANATION, quoteText } from "@/components/analytics/shared/live";
import { formatGbp, formatInstant, formatLocalDate, plural, transfersToReviewText } from "@/lib/ui/format";

export const PRICE_SOURCE_LABELS: Record<PriceSource, string> = {
  MARKET: "Market close",
  MARKET_LIVE: "Live quote",
  MARKET_STALE: "Stale market close",
  BROKER_SNAPSHOT: "Broker snapshot",
  TRADE_INTERPOLATED: "Interpolated between trades",
  TRADE_CARRIED: "Last trade price",
  UNPRICED: "No usable price"
};

const ISSUE_LABELS: Record<ValuationIssueKind, string> = {
  UNRESOLVED_SYMBOL: "No market listing found",
  PRICE_CHECK_FAILED: "Price check failed",
  UNPRICED_POSITION: "Holding valued without a market price",
  STALE_MARKET_PRICE: "Stale market price",
  FX_MISSING: "Missing exchange rate",
  FX_STALE: "Stale exchange rate",
  SPLIT_MISSING_IN_LEDGER: "Split missing from the ledger",
  SPLIT_MISSING_IN_MARKET_DATA: "Split missing from market data",
  IN_KIND_TRANSFER: "In-kind transfer valued at market",
  NEGATIVE_QUANTITY: "Negative quantity in the ledger",
  UNKNOWN_TRANSACTION: "Unrecognised transaction",
  VALUE_JUMP: "Unusual change in value",
  SHADOW_CLAMPED: "Benchmark withdrawal limited to its value",
  PRICE_NOT_CHECKED: "Market price not checked against your trades",
  LIVE_DATA_SET_ASIDE: "Live price or rate set aside"
};

const TONE_CLASS: Record<EvidenceItem["tone"], string> = { gain: "text-gain-ink", loss: "text-loss-ink font-[600]", warn: "text-estimated", neutral: "" };

/** How a listed position was priced: its live quote's label (WP31), else its source and price date. */
function positionPriceText(p: CoveragePosition): string {
  if (p.liveQuote) return quoteText(p.liveQuote);
  return `${PRICE_SOURCE_LABELS[p.priceSource]}${p.priceDate ? ` · ${formatLocalDate(p.priceDate)}` : ""}`;
}

function PositionList({ positions, label }: { positions: readonly CoveragePosition[]; label: string }) {
  if (!positions.length) return null;
  return (
    <div className="mt-2">
      <p className="font-[600] text-ink">{label}</p>
      <ul className="m-0 mt-1 list-none p-0" aria-label={label}>
        {positions.map((p) => (
          <li key={`${p.accountId}:${p.instrumentId}`} className="flex flex-wrap justify-between gap-x-4 border-t border-list-rule py-1">
            <span>
              {p.name}
              {p.symbol ? <span className="text-muted"> {p.symbol}</span> : null}
            </span>
            <span className="text-muted">
              {positionPriceText(p)} · {p.priceSource === "UNPRICED" ? "value unknown" : formatGbp(p.value, { decimals: 2 })}
            </span>
          </li>
        ))}
      </ul>
    </div>
  );
}

/**
 * Valuation evidence (DESIGN_SPEC "Valuation evidence"): a compact strip with the price
 * coverage labelled with the closing date it describes ("Prices at <date> · 99.5%
 * market-priced"), the valuation state when it matters, and reconciliation; the latest build
 * and broker-evidence dates are labelled separately (UX review item 3). Expands to coverage
 * values, estimated and unpriced positions, broker evidence per account, and links to
 * Reconciliation and Settings. While the page refreshes its prices or rebuilds by itself (WP30),
 * the price date reads "Prices at <date> · updating"; the refreshed page brings the new date.
 *
 * Live prices (WP31): with live quotes the price date is the newest quote's date and time
 * ("Prices at 5 Dec 2026, 15:42 · live"), and the expanded strip lists the positions priced from
 * live quotes, the live exchange rates, and how live figures settle. When market data is on (and
 * not on demo data), "↻ Refresh" (`RefreshPricesButton`) sits at the end of the collapsed line,
 * outside the `<summary>`, and replaces the expanded strip's "Update now"; otherwise the strip
 * keeps "Update now" as before. The bed is a flex row: the native `<details>` takes the remaining
 * width and the control sits at its right; on phones the control wraps to its own line, aligned
 * left.
 */
export function EvidenceStrip({ trust, className = "" }: { trust: TrustSummary; className?: string }) {
  const [open, setOpen] = useState(false);
  const updating = usePageUpdating();
  const automatic = useAutomaticUpdatesEnabled();
  const facts = usePageFacts();
  const refresh = automatic && facts.marketData;
  const items = evidenceSummary(trust, { updating });
  const c = trust.coverage;
  const v = trust.valuation;
  const livePositions = liveQuotePositions(trust);
  const ratesLine = exchangeRatesLine(c.live?.rates ?? []);

  return (
    <div
      className={`my-3 flex flex-wrap items-start gap-x-4 gap-y-1 rounded-panel border border-line bg-evidence-bed px-4 py-2.5 text-legend text-muted max-sm:px-[11px] max-sm:py-[9px] ${className}`}
      data-evidence-strip=""
    >
      <details
        className="group min-w-0 flex-1 basis-[min(100%,420px)] max-sm:basis-full"
        onToggle={(event) => setOpen((event.currentTarget as HTMLDetailsElement).open)}
      >
        <summary className="flex min-h-[24px] cursor-pointer list-none flex-wrap items-center gap-x-[18px] gap-y-1 marker:hidden max-sm:gap-x-3 max-sm:text-[11px] [&::-webkit-details-marker]:hidden">
          <span className="font-[650] text-ink">
            <span aria-hidden="true" className="mr-1.5 inline-block text-[10px] text-teal transition-transform group-open:rotate-90">
              ▶
            </span>
            <span>Valuation evidence</span>
          </span>
          {items.map((item) => (
            <span key={item.key} className={TONE_CLASS[item.tone]} aria-busy={item.key === "coverage" && updating ? true : undefined}>
              {item.icon ? <span aria-hidden="true">{item.icon} </span> : null}
              {item.text}
            </span>
          ))}
        </summary>

        <div className="mt-2 grid gap-3 text-compact text-ink">
          <div>
            <p className="font-[600]">{priceHeading(trust, facts.timeZone)}</p>
            <p>
              Market prices {formatGbp(c.marketValue, { decimals: 2 })} · Estimated {formatGbp(c.estimatedValue, { decimals: 2 })} · Cash{" "}
              {formatGbp(c.cashValue, { decimals: 2 })}.
            </p>
            <p className="text-muted">{marketPricedSentence(trust)}</p>
            {c.unpricedCount > 0 ? (
              <p className="font-[600] text-loss-ink">{plural(c.unpricedCount, "holding has", "holdings have")} no usable price. Their weights are unknown.</p>
            ) : null}
            {c.missingFxCurrencies.length ? (
              <p className="font-[600] text-loss-ink">Missing exchange rates: {c.missingFxCurrencies.join(", ")}. Holdings in these currencies have no value on this date.</p>
            ) : null}
            <PositionList positions={c.unpriced} label="Without a usable price" />
            <PositionList positions={c.estimated} label="Valued from estimates" />
            <PositionList positions={livePositions} label="Priced from live quotes" />
            {ratesLine ? <p className="mt-2">{ratesLine}</p> : null}
            {c.live && (c.live.quote || c.live.rates.length) ? <p className="mt-1 text-muted">{LIVE_EXPLANATION}</p> : null}
          </div>

          <dl className="m-0 grid grid-cols-[max-content_minmax(0,1fr)] gap-x-4 gap-y-0.5 text-muted max-sm:grid-cols-1" aria-label="Operational dates">
            <dt className="font-[600] text-ink">Latest valuation</dt>
            <dd className="m-0 max-sm:mb-1">
              {v.builtAt ? <>Built {formatInstant(v.builtAt)}</> : "Not built yet"}
              {v.valuationDate ? <>, valued to {formatLocalDate(v.valuationDate)}</> : null}
              {v.latestPriceDate ? <>, market prices to {formatLocalDate(v.latestPriceDate)}</> : null}
            </dd>
            <dt className="font-[600] text-ink">Broker evidence</dt>
            <dd className="m-0">{trust.reconciliation.asOf ? `Latest reconciliation ${formatInstant(trust.reconciliation.asOf)}; by account below` : "By account below"}</dd>
          </dl>
          {/* Only when the valuation is missing, out of date or failed; nothing while current. With
              market data on, the collapsed line's Refresh rebuilds what is stale instead. */}
          {open && !refresh ? <UpdateNowButton valuation={v} /> : null}

          {trust.issues.length ? (
            <ul className="m-0 list-none p-0">
              {trust.issues.map((issue) => (
                <li key={issue.kind} className="border-t border-list-rule py-1">
                  <span className={issue.severity === "error" ? "font-[600] text-loss-ink" : issue.severity === "warn" ? "text-estimated" : ""}>
                    {ISSUE_LABELS[issue.kind] ?? issue.kind}
                  </span>{" "}
                  <span className="text-muted">· {issue.count}</span>
                  <ul className="m-0 mt-0.5 list-none p-0 text-muted" aria-label={`Examples: ${ISSUE_LABELS[issue.kind] ?? issue.kind}`}>
                    {issueExamples(issue).map((text, i) => (
                      <li key={i}>{text}</li>
                    ))}
                  </ul>
                </li>
              ))}
            </ul>
          ) : null}

          {trust.accounts.length ? (
            <div className="scroll-region rounded-md border border-line bg-panel" role="region" tabIndex={0} aria-label="Broker evidence by account">
              <table className="data-table">
                <thead>
                  <tr>
                    <th scope="col">Account</th>
                    <th scope="col" className="is-left">
                      Broker evidence
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {trust.accounts.map((account) => (
                    <tr key={account.accountId}>
                      <th scope="row">
                        {account.name}
                        <small>
                          {account.broker.name}
                          {account.archived ? " · closed" : ""}
                        </small>
                      </th>
                      <td className="is-left">{accountEvidenceText(account)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : null}

          {trust.transfers ? (
            <p>
              {trust.transfers.toReview > 0 ? (
                <Link href="/reconciliation#transfers" className="link-action">
                  {transfersToReviewText(trust.transfers.toReview)} ↗
                </Link>
              ) : null}
              {trust.transfers.notApplied > 0 ? (
                <span className="text-estimated">
                  {trust.transfers.toReview > 0 ? " · " : ""}
                  {plural(trust.transfers.notApplied, "recorded transfer is", "recorded transfers are")} not applied (see Reconciliation).
                </span>
              ) : null}
            </p>
          ) : null}

          <p className="flex flex-wrap gap-4">
            <Link href="/reconciliation" className="link-action">
              Reconciliation ↗
            </Link>
            <Link href="/settings" className="link-action">
              Settings ↗
            </Link>
          </p>
        </div>
      </details>
      {refresh ? <RefreshPricesButton valuation={v} className="ml-auto max-sm:ml-0 max-sm:basis-full" /> : null}
    </div>
  );
}
