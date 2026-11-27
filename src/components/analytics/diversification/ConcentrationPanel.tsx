import type { DiversificationData, SectionError } from "@/lib/analytics/types";
import { formatGbp, formatWeight, plural } from "@/lib/ui/format";
import { cssVar } from "@/lib/ui/tokens";
import { Panel, PanelHeader } from "@/components/analytics/shared/Panel";
import { InspectorButton } from "@/components/analytics/shared/Inspector";
import { SectionErrorState } from "@/components/analytics/shared/states";
import { concentrationRows, formatThreshold, thresholdFlag } from "@/components/analytics/diversification/concentration";

function effectiveText(value: number | null): string {
  return value === null || !Number.isFinite(value) ? "—" : value.toFixed(1);
}

/**
 * Concentration (DESIGN_SPEC "Concentration", BUILD_NOTES ruling 9): effective holdings to
 * one decimal (security values only, cash excluded, one instrument counted once), then the
 * largest 1, 5 and 10 positions as shares of total portfolio value including cash. Each bar
 * opens to name its positions. Positions strictly above the threshold are flagged by name.
 * With fewer holdings the rows use all available; cash only shows a dash and no flag; an
 * incomplete valuation shows unknown weights rather than renormalised ones.
 */
export function ConcentrationPanel({
  concentration: c,
  complete,
  unpricedCount,
  error
}: {
  concentration: DiversificationData["concentration"];
  complete: boolean;
  unpricedCount: number;
  error: SectionError | null;
}) {
  const rows = concentrationRows(c);
  const flag = thresholdFlag(c);
  const cashOnly = c.instrumentCount === 0;
  return (
    <Panel aria-labelledby="concentration-title">
      <PanelHeader title="Concentration" titleId="concentration-title" subtitle="Position size and spread." />
      {error ? (
        <SectionErrorState name="concentration" error={error} />
      ) : (
        <>
          <div className="flex items-baseline gap-2">
            <p className="text-callout max-sm:text-[26px]">{complete ? effectiveText(c.effectiveN) : "—"}</p>
            <InspectorButton
              label="How effective holdings and the top shares are measured"
              title="Effective holdings"
              rows={[
                { key: "inv", label: "Invested securities", value: formatGbp(c.investedSecuritiesValue, { decimals: 2 }) },
                { key: "pf", label: "Total portfolio (with cash)", value: formatGbp(c.portfolioValue, { decimals: 2 }) },
                { key: "th", label: "Flag above", value: formatThreshold(c.threshold) }
              ]}
            >
              How many equal-sized holdings would have the same concentration as yours. Larger positions count more. Cash is excluded: effective holdings
              use invested securities only, and an instrument held in several accounts counts once. The top 1, 5 and 10 bars are shares of the total
              portfolio value including cash.
            </InspectorButton>
          </div>
          <p className="text-sub !text-[14px]">
            {cashOnly
              ? "No security positions at the closing date: the portfolio is all cash."
              : complete
                ? `Effective holdings across ${plural(c.instrumentCount, "open position")}.`
                : `${plural(unpricedCount, "holding")} ${unpricedCount === 1 ? "has" : "have"} no usable price. ${unpricedCount === 1 ? "Its weight is" : "Their weights are"} unknown.`}
          </p>
          {rows.length && complete ? (
            <div className="mt-3 border-t border-line pt-[11px]">
              {rows.map((row) => (
                <details key={row.key} className="group my-3">
                  <summary className="block cursor-pointer list-none [&::-webkit-details-marker]:hidden">
                    <span className="mb-1 flex items-center justify-between gap-3 text-compact">
                      <span>
                        {row.label}
                        <span aria-hidden="true" className="ml-1.5 inline-block text-[9px] text-muted transition-transform group-open:rotate-90">
                          ▶
                        </span>
                        <span className="sr-only">, show names</span>
                      </span>
                      <strong className="font-strong">{formatWeight(row.weight, 1)}</strong>
                    </span>
                    <span aria-hidden="true" className="block h-2 overflow-hidden rounded-sm bg-rail">
                      <i className="block h-full" style={{ width: `${Math.max(0, Math.min(1, row.weight)) * 100}%`, background: cssVar("gain-bar") }} />
                    </span>
                  </summary>
                  <ul className="m-0 mt-1.5 list-none p-0 text-legend text-muted">
                    {row.positions.map((p) => (
                      <li key={p.instrumentId} className="flex justify-between gap-3 py-0.5">
                        <span className="min-w-0 truncate">
                          {p.name}
                          {p.symbol ? ` · ${p.symbol}` : ""}
                          {p.accountIds.length > 1 ? ` · ${p.accountIds.length} accounts` : ""}
                        </span>
                        <span className="whitespace-nowrap tabular-nums">{formatWeight(p.weight, 1)}</span>
                      </li>
                    ))}
                  </ul>
                </details>
              ))}
            </div>
          ) : null}
          {!cashOnly && complete ? (
            <p className="text-sub mt-2.5">
              {flag ? (
                <>
                  <b className="font-[650]">{flag.label}</b> · {flag.names}
                </>
              ) : (
                `No position is over ${formatThreshold(c.threshold)} of portfolio.`
              )}
            </p>
          ) : null}
        </>
      )}
    </Panel>
  );
}
