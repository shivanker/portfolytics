import type { HoldingDetail, TrustSummary, ValuationIssueKind } from "@/lib/analytics/types";
import { ESTIMATED_PRICE_SOURCES } from "@/lib/analytics/types";
import { FigureFrame, sectionError } from "@/components/analytics/shared/FigureFrame";
import { EvidenceStrip } from "@/components/analytics/shared/EvidenceStrip";
import { InspectorButton } from "@/components/analytics/shared/Inspector";
import { IrrLead, PineLead, type LeadRow } from "@/components/analytics/shared/IrrLead";
import { MetricStrip, type Metric } from "@/components/analytics/shared/MetricStrip";
import { Panel, PanelHeader } from "@/components/analytics/shared/Panel";
import { EmptyState, SectionErrorState } from "@/components/analytics/shared/states";
import { UpdatingNotice } from "@/components/analytics/shared/ValuationStates";
import type { FigureTableData } from "@/components/analytics/shared/ViewFigures";
import { CostValueChart, PositionSizeChart, PriceTradesChart } from "@/components/analytics/holdings/DetailCharts";
import { TransactionsTable } from "@/components/analytics/holdings/TransactionsTable";
import { transactionsHref } from "@/lib/ledger/transaction-filter";
import {
  IRR_FLOW_LABELS,
  TRADE_LABELS,
  accountsText,
  detailLive,
  filterAccount,
  lastPriceLiveText,
  lastQuoteGap,
  pricePointSourceText,
  priceChartData,
  priceUnitText,
  splitBasisText,
  splitText,
  tradeMarkers
} from "@/components/analytics/holdings/detail";
import { PRICE_SOURCE_LABELS } from "@/components/analytics/holdings/labels";
import { provisionalPoint, rateText } from "@/components/analytics/shared/live";
import {
  formatDateRange,
  formatGbp,
  formatLocalDate,
  formatPrice,
  formatQuantity,
  formatRate,
  formatReturn,
  moneyTone,
  plural,
  returnBasis,
  returnReason
} from "@/lib/ui/format";

const ESTIMATED = new Set<string>(ESTIMATED_PRICE_SOURCES);

const ISSUE_LABELS: Record<ValuationIssueKind, string> = {
  UNRESOLVED_SYMBOL: "No market listing found",
  PRICE_CHECK_FAILED: "Price check failed",
  UNPRICED_POSITION: "Valued without a market price",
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

function capitalise(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1);
}

/** Units for the snapshot ("2,008.811 shares"); open-ended funds hold units, ETFs and trusts shares. */
function unitWord(detail: HoldingDetail, quantity: string): string {
  const fund = detail.instrument.vehicle === "FUND";
  const one = /^-?1(\.0+)?$/.test(quantity);
  return fund ? (one ? "unit" : "units") : one ? "share" : "shares";
}

/** The IRR inspector (DESIGN_SPEC "Holding IRR and snapshot"): window, totals and every dated cash flow behind the rate. */
function IrrFlowsInspector({ detail }: { detail: HoldingDetail }) {
  const s = detail.summary;
  const window = s.irr.window;
  return (
    <InspectorButton
      label="Cash flows behind the holding IRR"
      surface="pine"
      title="Holding IRR"
      rows={[
        { key: "dates", label: "Dates", value: window ? formatDateRange(window.start, window.end) : "—" },
        { key: "open", label: "Opening value", value: formatGbp(s.openingValue, { decimals: 2 }) },
        { key: "deployed", label: "Capital deployed", value: formatGbp(s.capitalDeployed, { decimals: 2 }) },
        { key: "proceeds", label: "Sale proceeds", value: formatGbp(s.proceeds, { decimals: 2 }) },
        { key: "close", label: s.status === "OPEN" ? "Closing value" : "Value after exit", value: formatGbp(s.value, { decimals: 2 }) },
        { key: "irr", label: `IRR · ${returnBasis(s.irr)}`, value: formatReturn(s.irr), strong: true }
      ]}
    >
      <p>
        The return on the pounds you put into this position. Buys and the opening value are paid in; sales, dividends and the closing value
        come back. {s.irr.annualised ? "Shown as an annual rate." : "Shown for this period."}
      </p>
      {returnReason(s.irr) ? <p className="mt-1">{returnReason(s.irr)}</p> : null}
      {detail.irrFlows.length ? (
        <>
          <p className="mt-2 font-[600] text-ink">{plural(detail.irrFlows.length, "cash flow")}</p>
          <ul className="m-0 max-h-[220px] list-none overflow-auto p-0 pr-1" aria-label="Cash flows behind the holding IRR">
            {detail.irrFlows.map((f, i) => (
              <li key={`${f.date}-${f.kind}-${i}`} className="flex justify-between gap-3 border-t border-list-rule py-0.5">
                <span>
                  {formatLocalDate(f.date)} · {IRR_FLOW_LABELS[f.kind]}
                </span>
                <span className="tabular-nums">{formatGbp(f.amount, { signed: true, decimals: 2 })}</span>
              </li>
            ))}
          </ul>
        </>
      ) : (
        <p className="mt-2">No cash flows in this window.</p>
      )}
    </InspectorButton>
  );
}

/** The pine lead: holding IRR, status and period contribution beside the price-and-trades chart. */
function DetailLead({ detail, accountNames }: { detail: HoldingDetail; accountNames: Record<string, string> }) {
  const s = detail.summary;
  const currency = detail.instrument.market.quoteCurrency ?? s.lastPrice?.currency ?? detail.trades[0]?.currency ?? "GBP";
  const priceError = sectionError(detail.errors, "priceSeries");
  const splitBasis = splitBasisText(detail);
  const lastQuote = lastQuoteGap(detail.priceSeries, detail.query.period.end);
  const estimated = detail.priceSeries.some((p) => ESTIMATED.has(p.source));
  const live = detailLive(detail);
  const lastPoint = detail.priceSeries.at(-1);
  // The price chart's live point is its provisional end: only a quote prices it, not a rate.
  const provisional = live?.quote && lastPoint?.source === "MARKET_LIVE" ? provisionalPoint({ quote: live.quote, rates: [] }, lastPoint.date, "holding") : undefined;
  const rows: LeadRow[] = [{ key: "status", label: "Position", value: s.status === "OPEN" ? "Open" : "Closed" }];
  if (s.status === "CLOSED") {
    rows.push({ key: "exit", label: "Exited", value: formatLocalDate(s.lastDate) });
    rows.push({ key: "proceeds", label: "Sale proceeds", value: formatGbp(s.proceeds) });
  }
  rows.push({ key: "contribution", label: "Period contribution", value: formatGbp(s.periodContribution, { signed: true }) });

  const data = priceChartData(detail.priceSeries);
  const markers = tradeMarkers(detail.trades, detail.priceSeries);
  const seriesLabel = detail.instrument.symbol ?? detail.instrument.name;
  // The full split conversion moves to the accessible description and the figures caption (review item 15).
  const subtitle = [
    `${priceUnitText(currency, detail.instrument.vehicle, splitBasis !== null)}.`,
    lastQuote ? `Last price ${formatLocalDate(lastQuote)}; no quotes after that date.` : null,
    estimated ? "Dashed sections use estimated prices." : null
  ]
    .filter(Boolean)
    .join(" ");
  const first = data.find((d) => d.price !== null);
  const last = [...data].reverse().find((d) => d.price !== null);
  const summary =
    first && last
      ? `${seriesLabel} from ${formatPrice(String(first.price), currency)} on ${formatLocalDate(first.date)} to ${formatPrice(String(last.price), currency)} on ${formatLocalDate(
          last.date
        )}, with ${plural(detail.trades.length, "trade")}.${splitBasis ? ` ${splitBasis}` : ""}`
      : splitBasis ?? undefined;
  const adjustedOn = new Map(data.filter((d) => d.source !== null).map((d) => [d.date, d.price]));
  const tradesOn = new Map<string, HoldingDetail["trades"]>();
  for (const m of markers) tradesOn.set(m.date, [...(tradesOn.get(m.date) ?? []), ...m.trades]);
  const figures: FigureTableData = {
    caption: `${seriesLabel} price and trades by date${splitBasis ? `. ${splitBasis}` : ""}`,
    rowHeader: "Date",
    columns: [
      { key: "price", label: `Close (${currency})` },
      { key: "source", label: "Source", align: "left" },
      { key: "trades", label: "Trades", align: "left" }
    ],
    rows: detail.priceSeries.map((p, i) => {
      const trades = tradesOn.get(p.date) ?? [];
      const adjusted = adjustedOn.get(p.date);
      return {
        key: `${p.date}-${i}`,
        header: formatLocalDate(p.date),
        cells: [
          p.source === "UNPRICED" || adjusted === null || adjusted === undefined ? "—" : formatPrice(String(adjusted), currency),
          pricePointSourceText(p.source, p.date, s.lastPrice),
          trades.length
            ? trades
                .map((t) => `${TRADE_LABELS[t.type].one} ${formatQuantity(t.quantity, { signed: true })}${t.price ? ` at ${formatPrice(t.price, t.currency)}` : ""}`)
                .join("; ")
            : ""
        ]
      };
    })
  };

  return (
    <PineLead
      label="Holding return and price"
      lead={
        <IrrLead
          eyebrow="Holding IRR"
          figure={s.irr}
          subject={capitalise(returnBasis(s.irr))}
          basisSuffix="GBP"
          rows={rows}
          inspector={<IrrFlowsInspector detail={detail} />}
        />
      }
    >
      <FigureFrame
        bare
        variant="pine"
        title="Price and trades"
        subtitle={subtitle}
        question="Where did I buy and sell?"
        summary={summary}
        error={priceError}
        errorName="price history"
        status={detail.priceSeries.length ? "ready" : "empty"}
        empty={
          <EmptyState surface="pine">
            No quotes for this instrument in the selected period.
            {detail.trades.length ? ` ${plural(detail.trades.length, "trade")} are listed under Transactions.` : ""}
          </EmptyState>
        }
        figures={figures}
      >
        <PriceTradesChart
          priceSeries={detail.priceSeries}
          trades={detail.trades}
          currency={currency}
          seriesLabel={seriesLabel}
          accountNames={accountNames}
          label="Where did I buy and sell? Quoted price with buys and sells"
          lastPrice={s.lastPrice}
          provisional={provisional}
        />
      </FigureFrame>
    </PineLead>
  );
}

/** The four snapshot figures: closing value with quantity, remaining book cost, unrealised £ and %, last price with date and unit. */
function Snapshot({ detail }: { detail: HoldingDetail }) {
  const s = detail.summary;
  const last = s.lastPrice;
  const lastEstimated = last ? ESTIMATED.has(last.source) : false;
  const lastLive = lastPriceLiveText(last);
  const unpriced = last === null || last.source === "UNPRICED";
  const valueUnknown = s.status === "OPEN" && unpriced;
  const metrics: Metric[] = [
    {
      key: "value",
      label: "Closing value",
      value: valueUnknown ? "—" : formatGbp(s.value, { approx: lastEstimated && s.status === "OPEN" }),
      sub:
        s.status === "CLOSED"
          ? `Closed ${formatLocalDate(s.lastDate)}`
          : `${formatQuantity(s.quantity)} ${unitWord(detail, s.quantity)}${valueUnknown ? " · no usable price" : ""}`
    },
    {
      key: "cost",
      label: "Book cost",
      value: formatGbp(s.costBasis),
      sub: s.status === "CLOSED" ? "Nothing left invested" : "Remaining position"
    },
    {
      key: "unrealised",
      label: "Unrealised gain",
      value: valueUnknown ? "—" : formatGbp(s.unrealised, { signed: true, approx: lastEstimated && s.status === "OPEN" }),
      tone: valueUnknown ? "neutral" : moneyTone(s.unrealised),
      sub: valueUnknown ? "Unknown without a price" : s.unrealisedPct === null ? (s.status === "CLOSED" ? "Realised on exit" : "—") : formatRate(s.unrealisedPct, { decimals: 1 })
    },
    {
      key: "price",
      label: s.status === "CLOSED" ? "Exit price" : "Last price",
      value: unpriced || !last ? "—" : `${lastEstimated ? "≈" : ""}${formatPrice(last.price, last.currency)}`,
      sub:
        unpriced || !last
          ? "No usable price"
          : lastEstimated
            ? `${PRICE_SOURCE_LABELS[last.source]} · ${formatLocalDate(last.date)}${last.liveRate ? ` · ${rateText(last.liveRate, { withValue: false })}` : ""}`
            : lastLive ?? `As at ${formatLocalDate(last.date)}`
    }
  ];
  return <MetricStrip label="Position snapshot" metrics={metrics} />;
}

function IssuesPanel({ issues }: { issues: HoldingDetail["issues"] }) {
  if (!issues.length) return null;
  return (
    <Panel variant="wash" className="my-4 max-sm:my-3" aria-label="Valuation issues for this holding">
      <PanelHeader level={3} title="Valuation notes" className="!mb-2" />
      <ul className="m-0 list-none p-0 text-compact">
        {issues.map((issue) => (
          <li key={issue.kind} className="border-t border-wash-line py-1.5 first:border-t-0">
            <span className={`font-[620] ${issue.severity === "error" ? "text-loss-ink" : issue.severity === "warn" ? "text-estimated" : ""}`}>
              {ISSUE_LABELS[issue.kind]}
            </span>
            {issue.examples.map((e, i) => (
              <span key={i} className="text-muted">
                {" "}
                · {e.message}
                {e.date && !e.message.includes(formatLocalDate(e.date)) ? ` (${formatLocalDate(e.date)})` : ""}
              </span>
            ))}
          </li>
        ))}
      </ul>
    </Panel>
  );
}

/**
 * The holding detail page body in design order (DESIGN_SPEC "Layout by available width"):
 * pine lead with IRR and price/trades, four snapshot figures, position size beside cost
 * and value, transactions, then the evidence strip.
 */
export function HoldingDetailView({
  detail,
  trust,
  accountNames,
  outsideScopeAccount
}: {
  detail: HoldingDetail;
  trust: TrustSummary | null;
  accountNames: Record<string, string>;
  /** An `account` filter that is outside the selected scope (the page shows every account instead). */
  outsideScopeAccount?: string | null;
}) {
  const filtered = filterAccount(detail.accounts, detail.accountFilter);
  const positionError = sectionError(detail.errors, "positionSeries");
  const transactionsError = sectionError(detail.errors, "transactions");
  const summaryError = sectionError(detail.errors, "summary");
  const splits = detail.splits.map(splitText);
  const quantityFigures: FigureTableData = {
    caption: "Shares held by date",
    rowHeader: "Date",
    columns: [{ key: "q", label: "Shares" }],
    rows: detail.positionSeries.map((p, i) => ({ key: `${p.date}-${i}`, header: formatLocalDate(p.date), cells: [p.quantity === null ? "—" : formatQuantity(String(p.quantity))] }))
  };
  const costFigures: FigureTableData = {
    caption: "Market value and book cost by date",
    rowHeader: "Date",
    columns: [
      { key: "v", label: "Market value" },
      { key: "c", label: "Book cost" }
    ],
    rows: detail.positionSeries.map((p, i) => ({
      key: `${p.date}-${i}`,
      header: formatLocalDate(p.date),
      cells: [
        p.quality === "INCOMPLETE" || p.value === null ? "—" : formatGbp(String(p.value), { decimals: 2, approx: p.quality === "ESTIMATED" }),
        p.costBasis === null ? "—" : formatGbp(String(p.costBasis), { decimals: 2 })
      ]
    }))
  };
  const lastPosition = detail.positionSeries.at(-1);
  const closedNote = detail.summary.status === "CLOSED" ? ` Ends at zero after the exit on ${formatLocalDate(detail.summary.lastDate)}.` : "";
  const quality = detail.positionSeries.some((p) => p.quality === "INCOMPLETE") ? "INCOMPLETE" : detail.positionSeries.some((p) => p.quality === "ESTIMATED") ? "ESTIMATED" : null;
  const valueProvisional = provisionalPoint(detailLive(detail), lastPosition?.date === detail.query.period.end ? lastPosition.date : null, "holding");

  return (
    <>
      {trust ? <UpdatingNotice valuation={trust.valuation} /> : null}
      {outsideScopeAccount ? (
        <p role="status" className="mb-3 rounded-md border border-line bg-panel px-3 py-2 text-compact text-muted">
          {outsideScopeAccount} is outside the selected accounts, so this shows every account in scope that held {detail.instrument.name}.
        </p>
      ) : null}
      {summaryError ? (
        <SectionErrorState name="this holding’s return" error={summaryError} />
      ) : (
        <>
          <DetailLead detail={detail} accountNames={accountNames} />
          <Snapshot detail={detail} />
        </>
      )}
      <IssuesPanel issues={detail.issues} />
      <div className="my-4 grid grid-cols-2 gap-4 max-laptop:grid-cols-1 max-sm:my-3 max-sm:gap-3">
        <FigureFrame
          title="Position size"
          subtitle={`${detail.instrument.vehicle === "FUND" ? "Units" : "Shares"} held after each transaction.${splits.length ? ` Includes the ${splits.join("; ")}.` : ""}${closedNote}`}
          question="When did I increase or reduce exposure?"
          summary={lastPosition && lastPosition.quantity !== null ? `${formatQuantity(String(lastPosition.quantity))} held on ${formatLocalDate(lastPosition.date)}.` : undefined}
          error={positionError}
          errorName="position size"
          status={detail.positionSeries.length ? "ready" : "empty"}
          empty="No position in the selected period."
          figures={quantityFigures}
        >
          <PositionSizeChart
            positionSeries={detail.positionSeries}
            transactions={detail.transactions}
            splits={detail.splits}
            label="When did I increase or reduce exposure? Shares held by date"
          />
        </FigureFrame>
        <FigureFrame
          title="Cost and value"
          subtitle={`Remaining book cost against the value of the position.${closedNote}`}
          question="How much of the position's value is above book cost?"
          summary={
            detail.summary.status === "OPEN"
              ? `Value ${formatGbp(detail.summary.value)} against book cost ${formatGbp(detail.summary.costBasis)} at ${formatLocalDate(detail.query.period.end)}.`
              : `Both end at zero after the exit on ${formatLocalDate(detail.summary.lastDate)}.`
          }
          error={positionError}
          errorName="cost and value"
          status={detail.positionSeries.length ? "ready" : "empty"}
          empty="No position in the selected period."
          quality={quality}
          figures={costFigures}
        >
          <CostValueChart
            positionSeries={detail.positionSeries}
            label="How much of the position's value is above book cost? Market value and book cost by date"
            provisional={valueProvisional}
          />
        </FigureFrame>
      </div>
      <section className="panel-flush my-4 max-sm:my-3" aria-labelledby="holding-transactions">
        <div className="px-5 py-4 max-sm:px-[13px] max-sm:py-[13px]">
          <PanelHeader
            titleId="holding-transactions"
            title="Transactions"
            className="!mb-0"
            subtitle={`${accountsText(detail.accounts, filtered)} · newest first · ${plural(detail.transactions.length, "event")} in ${formatDateRange(
              detail.query.period.start,
              detail.query.period.end
            )}`}
          />
        </div>
        {transactionsError ? (
          <div className="px-5 pb-5 max-sm:px-[13px]">
            <SectionErrorState name="transactions" error={transactionsError} />
          </div>
        ) : detail.transactions.length === 0 ? (
          <div className="px-5 pb-5 max-sm:px-[13px]">
            <EmptyState>
              No transactions for this holding in the selected period.
              {detail.summary.status === "OPEN" ? ` The ${formatQuantity(detail.summary.quantity)} ${unitWord(detail, detail.summary.quantity)} held at the period end are shown above.` : ""}
            </EmptyState>
          </div>
        ) : (
          <TransactionsTable
            transactions={detail.transactions}
            accountNames={accountNames}
            showAccount={!filtered && detail.accounts.length > 1}
            transactionsHref={transactionsHref(detail.instrument.token, filtered?.id ?? (detail.accounts.length === 1 ? detail.accounts[0].id : null))}
          />
        )}
      </section>
      {trust ? (
        <EvidenceStrip trust={trust} />
      ) : (
        <div className="my-3">
          <SectionErrorState name="valuation evidence" error={null} />
        </div>
      )}
    </>
  );
}
