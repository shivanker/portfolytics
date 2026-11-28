import Link from "next/link";
import type { AllocationSlice, DiversificationData, SectionError } from "@/lib/analytics/types";
import { formatGbp, formatWeight } from "@/lib/ui/format";
import { Panel, PanelHeader } from "@/components/analytics/shared/Panel";
import { MixBar, MixList } from "@/components/analytics/shared/Bars";
import { EmptyState, SectionErrorState } from "@/components/analytics/shared/states";
import { TableScroller } from "@/components/analytics/shared/table";
import { instrumentTypeItems } from "@/components/analytics/overview/MoversAndAllocation";

/** Single stocks and funds (DESIGN_SPEC): the Overview's instrument-type bar and list. */
export function InstrumentTypesPanel({ slices, complete, error }: { slices: readonly AllocationSlice[]; complete: boolean; error: SectionError | null }) {
  const items = instrumentTypeItems(slices, complete);
  return (
    <Panel aria-labelledby="types-title">
      <PanelHeader
        title="Single stocks and funds"
        titleId="types-title"
        subtitle={complete ? "Position type, including cash and exchange-traded commodities." : "Known values only: some holdings have no price, so weights are unknown."}
      />
      {error ? (
        <SectionErrorState name="instrument types" error={error} />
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

export const LARGEST_SHOWN = 5;

/** Holding detail for a merged position, by the user's instrument token (no account filter: it spans the scope). */
function holdingHref(instrumentToken: string, linkQuery: string): string {
  return `/holdings/${encodeURIComponent(instrumentToken)}${linkQuery ? `?${linkQuery}` : ""}`;
}

/**
 * Largest positions (DESIGN_SPEC): the five largest instruments merged across the selected
 * accounts, with closing value and portfolio weight. The same ETF in two accounts is one
 * row. Fewer rows when fewer exist.
 */
export function LargestPositions({
  largest,
  complete,
  linkQuery,
  error
}: {
  largest: DiversificationData["concentration"]["largest"];
  complete: boolean;
  linkQuery: string;
  error: SectionError | null;
}) {
  const rows = largest.slice(0, LARGEST_SHOWN);
  return (
    <Panel aria-labelledby="largest-title">
      <PanelHeader title="Largest positions" titleId="largest-title" subtitle="Instruments across selected accounts." />
      {error ? (
        <SectionErrorState name="largest positions" error={error} />
      ) : rows.length === 0 ? (
        <EmptyState>No security positions at the closing date.</EmptyState>
      ) : (
        <TableScroller label="Largest positions">
          <table className="data-table">
            <thead>
              <tr>
                <th scope="col">Holding</th>
                <th scope="col">Weight</th>
                <th scope="col">Value</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((p) => (
                <tr key={p.instrumentId}>
                  <th scope="row" className="!whitespace-normal">
                    <Link href={holdingHref(p.instrumentToken, linkQuery)} className="row-link font-[650]">
                      {p.name}
                    </Link>
                    {p.accountIds.length > 1 ? <small>{`${p.symbol ? `${p.symbol} · ` : ""}${p.accountIds.length} accounts`}</small> : null}
                  </th>
                  <td>{complete ? formatWeight(p.weight, 1) : <span className="text-muted">unknown</span>}</td>
                  <td>{formatGbp(p.value)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </TableScroller>
      )}
    </Panel>
  );
}
