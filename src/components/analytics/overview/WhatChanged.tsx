import { D } from "@/lib/decimal";
import type { DecimalString, OverviewData, SectionError } from "@/lib/analytics/types";
import { FigureFrame } from "@/components/analytics/shared/FigureFrame";
import { Waterfall, type WaterfallStep } from "@/components/analytics/shared/Waterfall";
import { formatGbp, moneyTone, toneClass } from "@/lib/ui/format";

type Bridge = OverviewData["waterfall"];

/**
 * Bridge steps from the DTO. Running subtotals are exact Decimal sums of the server's
 * components (presentation only; the server guarantees they close on `closing`).
 */
export function bridgeSteps(w: Bridge): WaterfallStep[] {
  const negFees: DecimalString = D(w.fees).negated().toFixed(2);
  const parts: Array<Omit<WaterfallStep, "before" | "after">> = [
    { key: "opening", label: "Open", name: "Opening value", value: w.opening, kind: "anchor", basis: "Value at the close before the first day." },
    { key: "flows", label: "Flows", name: "Net deposits", value: w.netDeposits, kind: "flow", basis: "Deposits less withdrawals, including transfers in kind at market value." },
    { key: "market", label: "Market", name: "Market gain", value: w.marketGain, kind: "change", basis: "Price moves in each holding’s own currency, and any other cash effects." },
    { key: "fx", label: "FX", name: "FX effect", value: w.fxEffect, kind: "change", basis: "The part of your gain or loss from translating foreign holdings and cash into pounds as exchange rates changed." },
    { key: "income", label: "Income", name: "Income", value: w.income, kind: "change", basis: "Dividends and interest." },
    { key: "fees", label: "Fees", name: "Fees", value: negFees, kind: "change", basis: "Every fee once, including charges inside trade amounts." },
    { key: "closing", label: "Close", name: "Closing value", value: w.closing, kind: "anchor", basis: "Value at the last day’s close." }
  ];
  let running = D(0);
  return parts.map((part) => {
    const before = running.toFixed(2);
    if (part.kind === "anchor") running = D(part.value);
    else if (part.value !== null) running = running.plus(D(part.value));
    return { ...part, before, after: running.toFixed(2) };
  });
}

/** "What changed" (DESIGN_SPEC): the waterfall from opening to closing value. */
export function WhatChanged({ data, error }: { data: OverviewData; error: SectionError | null }) {
  const w = data.waterfall;
  const steps = bridgeSteps(w);
  const gain = data.headline.periodGain;
  return (
    <FigureFrame
      title="What changed"
      subtitle="From opening value to closing value."
      question="Which components explain the move from opening to closing value?"
      summary={`Opening ${formatGbp(w.opening)}, net deposits ${formatGbp(w.netDeposits, { signed: true })}, market ${formatGbp(w.marketGain, { signed: true })}, FX ${formatGbp(w.fxEffect, { signed: true })}, income ${formatGbp(w.income, { signed: true })}, fees ${formatGbp(D(w.fees).negated().toFixed(2), { signed: true })}, closing ${formatGbp(w.closing)}.`}
      error={error}
      errorName="what changed"
      quality={w.quality}
      figures={{
        caption: "Bridge from opening to closing value",
        rowHeader: "Item",
        columns: [
          { key: "amount", label: "Amount" },
          { key: "subtotal", label: "Subtotal" }
        ],
        rows: steps.map((s) => ({
          key: s.key,
          header: s.name,
          cells: [s.value === null ? "Unresolved" : formatGbp(s.value, { decimals: 2, signed: s.kind !== "anchor" }), formatGbp(s.after, { decimals: 2 })]
        }))
      }}
      footer={
        <>
          Investment gain <strong className={`font-strong ${toneClass(moneyTone(gain))}`}>{formatGbp(gain, { signed: true })}</strong> after income, fees and
          currency moves.
        </>
      }
    >
      <Waterfall steps={steps} label="Bridge from opening to closing value" />
    </FigureFrame>
  );
}
