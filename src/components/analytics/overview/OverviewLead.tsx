import type { OverviewData, SectionError } from "@/lib/analytics/types";
import { IrrLead, PineLead } from "@/components/analytics/shared/IrrLead";
import { InspectorButton } from "@/components/analytics/shared/Inspector";
import { GrowthPanel } from "@/components/analytics/overview/GrowthPanel";
import { timingSentence } from "@/components/analytics/shared/TimingCallout";
import { LiveTag } from "@/components/analytics/shared/LiveTag";
import { benchmarkLiveOfView, benchmarkProvisionalLabel, liveOfView, provisionalPoint } from "@/components/analytics/shared/live";
import { benchmarkShortName, displaySign, formatDateRange, formatGbp, formatLocalDate, formatPp, formatPpWords, formatReturn, returnBasis, returnReason } from "@/lib/ui/format";

type Headline = OverviewData["headline"];

/** Rows for the IRR definition inspector: dates, values and flows on the same basis. */
function IrrDefinition({ headline, flows, accountNames }: { headline: Headline; flows: OverviewData["growth"]["flows"]; accountNames: Record<string, string> }) {
  const window = headline.irr.window;
  const recent = [...flows].sort((a, b) => (a.date < b.date ? 1 : -1)).slice(0, 6);
  return (
    <InspectorButton
      label="How the portfolio IRR is measured"
      surface="pine"
      title="Money-weighted return (IRR)"
      rows={[
        { key: "dates", label: "Dates", value: window ? formatDateRange(window.start, window.end) : "—" },
        { key: "opening", label: "Opening value", value: formatGbp(headline.opening, { decimals: 2 }) },
        { key: "deposits", label: "Deposits", value: formatGbp(headline.grossDeposits, { decimals: 2 }) },
        { key: "withdrawals", label: "Withdrawals", value: formatGbp(headline.grossWithdrawals, { decimals: 2 }) },
        { key: "closing", label: "Closing value", value: formatGbp(headline.value, { decimals: 2 }) },
        { key: "irr", label: `IRR · ${returnBasis(headline.irr)}`, value: formatReturn(headline.irr), strong: true },
        { key: "twr", label: `TWR · ${returnBasis(headline.twr)}`, value: formatReturn(headline.twr) }
      ]}
    >
      <p>
        The return earned by your invested pounds. It takes account of how much you paid in or took out and when.{" "}
        {headline.irr.annualised ? "Shown as an annual rate." : "Shown for this period."}
      </p>
      {recent.length ? (
        <>
          <p className="mt-2 font-[600] text-ink">Latest external flows</p>
          <ul className="m-0 list-none p-0">
            {recent.map((f) => (
              <li key={`${f.date}-${f.accountId}-${f.kind}`} className="flex justify-between gap-3">
                <span>
                  {formatLocalDate(f.date)} · {accountNames[f.accountId] ?? "Account"}
                </span>
                <span className="tabular-nums">{formatGbp(f.kind === "DEPOSIT" ? f.amountBase : `-${f.amountBase}`, { decimals: 2, signed: true })}</span>
              </li>
            ))}
          </ul>
          <p className="mt-1">{flows.length} flow markers in this window; every one is listed in the growth chart’s figures.</p>
        </>
      ) : null}
      {returnReason(headline.irr) ? <p className="mt-2">{returnReason(headline.irr)}</p> : null}
    </InspectorButton>
  );
}

/**
 * The Overview's pine lead (DESIGN_SPEC "Return lead" and "Growth"): portfolio IRR in mint
 * with TWR and timing beneath, beside the growth chart. An undefined IRR suppresses the
 * timing effect while a calculable TWR remains.
 */
export function OverviewLead({
  data,
  accountNames,
  growthError
}: {
  data: OverviewData;
  accountNames: Record<string, string>;
  growthError: SectionError | null;
}) {
  const h = data.headline;
  const timing = h.irr.value === null ? null : h.timing.effect;
  const basis = h.timing.comparable === "ANNUALISED" ? "annualised" : "period";
  const benchmark = data.query.benchmark ? { name: data.query.benchmark.name, symbol: data.query.benchmark.symbol } : null;
  // While the view ends today, the return and the growth chart's last point include live prices (WP31).
  const live = liveOfView(data.query);
  const lastPoint = data.growth.points.at(-1);
  const lastDate = lastPoint?.date === data.query.period.end ? lastPoint.date : null;
  // The benchmark's line is marked by the benchmark's own live inputs, whatever the portfolio's.
  const benchmarkLive = benchmarkLiveOfView(h.benchmark?.coverage, data.query);
  const benchmarkProvisional =
    benchmarkLive && lastDate && data.query.benchmark ? { date: lastDate, label: benchmarkProvisionalLabel(benchmarkLive, benchmarkShortName(data.query.benchmark.name)) } : undefined;
  return (
    <PineLead
      label="Return and growth"
      lead={
        <IrrLead
          figure={h.irr}
          tag={live ? <LiveTag live={live} /> : undefined}
          rows={[
            { key: "twr", label: "Time-weighted return", value: formatReturn(h.twr) },
            {
              key: "timing",
              label: "Timing effect (IRR − TWR)",
              value: (
                <>
                  <span aria-hidden="true">{formatPp(timing)}</span>
                  <span className="sr-only">{`${formatPpWords(timing)}, IRR minus TWR, ${basis === "annualised" ? "both annualised" : "both period returns"}`}</span>
                </>
              ),
              note: timingSentence(timing)
            }
          ]}
          inspector={<IrrDefinition headline={h} flows={data.growth.flows} accountNames={accountNames} />}
        />
      }
    >
      <GrowthPanel
        growth={data.growth}
        midHistory={displaySign(h.opening, 2) !== 0}
        benchmark={benchmark}
        accountNames={accountNames}
        error={growthError}
        provisional={provisionalPoint(live, lastDate)}
        benchmarkProvisional={benchmarkProvisional}
      />
    </PineLead>
  );
}
