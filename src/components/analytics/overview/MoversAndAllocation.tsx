import Link from "next/link";
import type { AllocationSlice, MoverRow, OverviewData, SectionError } from "@/lib/analytics/types";
import { Panel, PanelHeader } from "@/components/analytics/shared/Panel";
import { MixBar, MixList, RankedList, type MixItem, type RankedItem } from "@/components/analytics/shared/Bars";
import { InspectorButton } from "@/components/analytics/shared/Inspector";
import { EmptyState, SectionErrorState } from "@/components/analytics/shared/states";
import { instrumentTypeColor } from "@/components/analytics/shared/categories";
import { formatGbp, formatRate } from "@/lib/ui/format";

/** The Overview shows two gainers and two detractors (BUILD_NOTES ruling 6). */
export const MOVERS_SHOWN = 2;

function moverItem(row: MoverRow, linkQuery: string): RankedItem {
  return {
    key: row.instrumentId,
    name: row.name,
    symbol: row.symbol,
    href: `/holdings/${encodeURIComponent(row.instrumentToken)}${linkQuery ? `?${linkQuery}` : ""}`,
    amount: row.contribution,
    estimated: row.estimated,
    inspector: (
      <InspectorButton
        label={`How ${row.name}'s contribution is made up`}
        title={`${row.name}${row.isOpen ? "" : " · closed"}`}
        align="right"
        rows={[
          { key: "r", label: "Realised", value: formatGbp(row.realised, { decimals: 2, signed: true }) },
          { key: "u", label: "Change in unrealised", value: formatGbp(row.unrealisedChange, { decimals: 2, signed: true }) },
          { key: "i", label: "Income", value: formatGbp(row.income, { decimals: 2, signed: true }) },
          { key: "t", label: "Contribution", value: formatGbp(row.contribution, { decimals: 2, signed: true }), strong: true },
          { key: "irr", label: "Money-weighted return", value: formatRate(row.returnPct) }
        ]}
      >
        {row.estimated ? "Uses estimated prices for part of the period." : "Uses market prices throughout."}
      </InspectorButton>
    )
  };
}

/** Top movers (DESIGN_SPEC): two largest additions and two largest deductions in pounds. */
export function TopMovers({ movers, linkQuery, holdingsHref, error }: { movers: OverviewData["movers"]; linkQuery: string; holdingsHref: string; error: SectionError | null }) {
  const top = movers.top.slice(0, MOVERS_SHOWN);
  const bottom = movers.bottom.slice(0, MOVERS_SHOWN);
  return (
    <Panel>
      <PanelHeader
        title="Top movers"
        subtitle="Largest additions to and deductions from gain."
        actions={
          <Link href={holdingsHref} className="link-action">
            Holdings ↗
          </Link>
        }
      />
      {error ? (
        <SectionErrorState name="top movers" error={error} />
      ) : top.length + bottom.length === 0 ? (
        <EmptyState>No holding added to or took from your gain in this period.</EmptyState>
      ) : (
        <RankedList
          label="Largest additions to and deductions from gain"
          items={[...top, ...bottom].map((m) => moverItem(m, linkQuery))}
          notes={[...(top.length ? [] : ["No additions this period"]), ...(bottom.length ? [] : ["No deductions this period"])]}
        />
      )}
    </Panel>
  );
}

/** Mix items for the instrument-type bar; with an incomplete total, weights are unknown. */
export function instrumentTypeItems(slices: readonly AllocationSlice[], complete: boolean): MixItem[] {
  return slices
    .filter((s) => s.weight > 0 || s.value !== "0.00")
    .map((s) => ({ key: s.bucket, label: s.label, weight: complete ? s.weight : null, value: s.value, color: instrumentTypeColor(s.bucket) }));
}

/** Allocation at a glance (DESIGN_SPEC): one 100% bar by instrument type and its list. */
export function AllocationGlance({
  slices,
  complete,
  diversificationHref,
  error
}: {
  slices: readonly AllocationSlice[];
  complete: boolean;
  diversificationHref: string;
  error: SectionError | null;
}) {
  const items = instrumentTypeItems(slices, complete);
  return (
    <Panel>
      <PanelHeader
        title="Allocation at a glance"
        subtitle={complete ? "Share of closing portfolio value." : "Known values only: some holdings have no price, so weights are unknown."}
        actions={
          <Link href={diversificationHref} className="link-action">
            Diversification ↗
          </Link>
        }
      />
      {error ? (
        <SectionErrorState name="allocation" error={error} />
      ) : items.length === 0 ? (
        <EmptyState>No holdings or cash at the closing date.</EmptyState>
      ) : (
        <>
          <MixBar items={items} />
          <MixList items={items} showValues label="Allocation by instrument type" />
        </>
      )}
    </Panel>
  );
}
