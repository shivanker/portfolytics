import type { ReturnFigure } from "@/lib/analytics/types";
import { Panel, PanelHeader } from "@/components/analytics/shared/Panel";
import { formatPp, formatReturn, rateSign, rateTone, toneClass } from "@/lib/ui/format";

/** The sentence under the timing effect (DESIGN_SPEC "Timing effect"). */
export function timingSentence(effect: number | null): string {
  const sign = rateSign(effect);
  if (sign === null) return "The timing effect needs both returns on the same dates.";
  if (sign === 0) return "The two returns were level to the precision shown.";
  return sign > 0 ? "More of your money was invested during stronger stretches." : "More of your money was invested during weaker stretches.";
}

/**
 * The timing call-out (Performance): a single signed IRR − TWR in pp, a sentence, and both
 * rates on the same basis. Suppressed (shows "—" and why) when the IRR is undefined.
 */
export function TimingCallout({
  effect,
  irr,
  twr,
  comparable,
  className = ""
}: {
  effect: number | null;
  irr: ReturnFigure;
  twr: ReturnFigure;
  comparable: "ANNUALISED" | "PERIOD";
  className?: string;
}) {
  return (
    <Panel variant="wash" className={className}>
      <PanelHeader title="Timing effect" subtitle="Money-weighted minus time-weighted return." />
      <p className={`text-callout max-sm:text-[26px] ${toneClass(rateTone(effect))}`}>{formatPp(effect)}</p>
      <p className="mt-1 text-body">{timingSentence(effect)}</p>
      <p className="text-meta mt-2">
        IRR {formatReturn(irr)} · TWR {formatReturn(twr)} · {comparable === "ANNUALISED" ? "annualised" : "period returns"}
      </p>
      <details className="disclosure mt-2">
        <summary>Why the two returns differ</summary>
        <p className="mt-1.5 text-legend text-muted">
          Your money-weighted return minus your time-weighted return, in percentage points. The difference shows how the timing and
          size of your cash flows affected your result. Uneven deposits widen the gap: a large deposit just before a strong stretch
          lifts the money-weighted return without changing the time-weighted one. It does not by itself prove skill.
        </p>
      </details>
    </Panel>
  );
}
