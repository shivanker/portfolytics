"use client";

import { Fragment, useId, useState } from "react";
import { D } from "@/lib/decimal";
import type { AllocationSlice, SectionError } from "@/lib/analytics/types";
import { formatGbp, formatReturn, formatWeight, returnBasis, returnReason } from "@/lib/ui/format";
import { Panel, PanelHeader } from "@/components/analytics/shared/Panel";
import { EmptyState, SectionErrorState } from "@/components/analytics/shared/states";
import { TableScroller } from "@/components/analytics/shared/table";
import { colourOf, OTHER_BUCKET } from "@/components/analytics/diversification/allocation";
import { breakdownSubtitle, dimensionLabel } from "@/components/analytics/diversification/dimensions";
import { MemberTable, memberSummary, Swatch } from "@/components/analytics/diversification/MemberTable";
import { useDiversificationState } from "@/components/analytics/diversification/DiversificationState";

/** The return cell in return-colour mode: rate and basis, or a dash with the reason. */
export function bucketReturnText(slice: AllocationSlice, currency: boolean): { value: string; note: string } {
  if (slice.isCash) return { value: "—", note: "Cash has no security return" };
  const ret = slice.periodReturn;
  if (!ret || ret.value === null) return { value: "—", note: returnReason(ret) || "Not enough coverage" };
  if (ret.multipleRoots) return { value: "—", note: "Several rates fit; none shown" };
  return { value: formatReturn(ret), note: `${returnBasis(ret)}${currency ? " · securities only" : ""}` };
}

/** Breakdowns longer than this are capped on desktop (about 520px of rows). */
export const LONG_BREAKDOWN_ROWS = 12;

/**
 * The breakdown (DESIGN_SPEC "Breakdown"): every bucket of the selected dimension in
 * descending end value, with its exact name (small categories folded into Other on the map
 * keep their own rows), weight, value, and in return-colour mode the bucket IRR with its
 * basis. Selecting a row reveals its members inline (and highlights the map); a total row
 * ties the values to the portfolio. Unclassified is a real bucket with a way to fix it.
 */
export function BreakdownTable({ error }: { error: SectionError | null }) {
  const { slices, map, selection, select, colour, dimension, total, complete, linkQuery, accountNames, editInstrument } = useDiversificationState();
  const titleId = useId();
  const name = dimensionLabel(dimension);
  const showReturn = colour === "return";
  const zeroTotal = D(total).isZero();
  const selectedKey = selection?.kind === "bucket" ? selection.key : null;
  const columns = showReturn ? 4 : 3;
  // Desktop caps a long breakdown at about 520px with a sticky header and total, beside a
  // visible "full table" toggle, so it stays in proportion with the history (review item 13).
  const long = slices.length > LONG_BREAKDOWN_ROWS;
  const [full, setFull] = useState(false);
  const capped = long && !full;
  const anyFolded = map.folded.length > 0;

  return (
    <Panel aria-labelledby={titleId}>
      <PanelHeader title={`${name} breakdown`} titleId={titleId} subtitle={breakdownSubtitle(dimension)} />
      {error ? (
        <SectionErrorState name={`the ${name.toLowerCase()} breakdown`} error={error} />
      ) : slices.length === 0 ? (
        <EmptyState>No holdings or cash at the closing date.</EmptyState>
      ) : (
        <>
        {anyFolded ? (
          <p className="text-meta mb-1.5 flex items-center gap-1.5">
            <Swatch color={colourOf(map, map.folded[0].bucket) ?? "other"} />
            Other on map: rows with this swatch share the map’s Other tile.
          </p>
        ) : null}
        <TableScroller label={`${name} breakdown table`} className={capped ? "laptop:max-h-[520px]" : ""}>
          <table className={`data-table pin-first has-sticky-head breakdown-table ${capped ? "is-capped" : ""}`}>
            <caption className="sr-only">
              {name} breakdown at the closing date. Total {formatGbp(total, { decimals: 2 })}.{complete ? "" : " Some holdings have no usable price, so weights are unknown."}
            </caption>
            <thead>
              <tr>
                <th scope="col">{name}</th>
                <th scope="col">Weight</th>
                <th scope="col">Value</th>
                {showReturn ? <th scope="col">Return (IRR)</th> : null}
              </tr>
            </thead>
            <tbody>
              {slices.map((slice) => {
                const expanded = selectedKey === slice.bucket;
                const rowId = `${titleId}-${slice.bucket}`;
                const folded = map.folded.some((f) => f.bucket === slice.bucket);
                const ret = showReturn ? bucketReturnText(slice, dimension === "currency") : null;
                const firstUnclassified = slice.isUnclassified ? slice.members.find((m) => m.instrumentToken)?.instrumentToken ?? undefined : undefined;
                return (
                  <Fragment key={slice.bucket}>
                    <tr className={expanded ? "bg-row-hover" : "is-hoverable"}>
                      <th scope="row" className="!whitespace-normal">
                        <span className="inline-flex items-center gap-2">
                          <Swatch color={colourOf(map, slice.bucket)} />
                          <button
                            type="button"
                            className="row-link min-h-[24px] text-left font-[650]"
                            aria-expanded={expanded}
                            aria-controls={expanded ? rowId : undefined}
                            onClick={() => select(expanded ? null : slice.bucket)}
                          >
                            {slice.label}
                          </button>
                        </span>
                        {folded ? <span className="sr-only">, in Other on the map</span> : null}
                        {slice.isUnclassified && firstUnclassified ? (
                          <small>
                            <button type="button" className="text-action text-gain-ink" onClick={() => editInstrument(firstUnclassified)}>
                              Classify these holdings
                            </button>
                          </small>
                        ) : null}
                      </th>
                      <td>{complete && !zeroTotal ? formatWeight(slice.weight, 2) : <span className="text-muted">—</span>}</td>
                      <td>{formatGbp(slice.value, { decimals: 2, approx: slice.estimated })}</td>
                      {ret ? (
                        <td>
                          <strong className="font-strong">{ret.value}</strong>
                          <small>{ret.note}</small>
                        </td>
                      ) : null}
                    </tr>
                    {expanded ? (
                      <tr id={rowId}>
                        <td colSpan={columns} className="!whitespace-normal bg-paper !px-3 !py-2 text-left">
                          <p className="text-meta mb-1">
                            {memberSummary(slice)}. Weights are shares of the whole portfolio.
                          </p>
                          <MemberTable slice={slice} dimension={dimension} linkQuery={linkQuery} accountNames={accountNames} complete={complete} label={`Holdings in ${slice.label}`} />
                        </td>
                      </tr>
                    ) : null}
                  </Fragment>
                );
              })}
            </tbody>
            <tfoot>
              <tr>
                <th scope="row" className="font-[650]">
                  Total
                </th>
                <td className="font-[650]">{zeroTotal ? "—" : complete ? formatWeight(1, 2) : <span className="font-normal text-muted">known values only</span>}</td>
                <td className="font-[650]">{formatGbp(total, { decimals: 2 })}</td>
                {showReturn ? <td /> : null}
              </tr>
            </tfoot>
          </table>
        </TableScroller>
        {long ? (
          <button type="button" className="text-action mt-2 text-compact font-[650] text-gain-ink max-laptop:hidden" aria-expanded={full} onClick={() => setFull((v) => !v)}>
            {full ? "Show the shorter table" : `Show the full table (${slices.length} rows)`}
          </button>
        ) : null}
        </>
      )}
    </Panel>
  );
}
