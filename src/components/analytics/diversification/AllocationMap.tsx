"use client";

import { Fragment, useMemo, useRef, useState, type CSSProperties } from "react";
import type { AllocationSlice, Dimension, ReturnFigure, SectionError } from "@/lib/analytics/types";
import { cssVar, DARK_FILLS, type ColorToken } from "@/lib/ui/tokens";
import { formatGbp, formatReturn, formatWeight, heatToken, moneyTone, plural, returnBasis, returnReason, toChartNumber, toneClass } from "@/lib/ui/format";
import { FigureFrame } from "@/components/analytics/shared/FigureFrame";
import { useElementWidth } from "@/components/analytics/shared/useElementWidth";
import { InspectorRows, type InspectorRow } from "@/components/analytics/shared/Inspector";
import type { FigureTableData } from "@/components/analytics/shared/ViewFigures";
import { OTHER_BUCKET, hasNegativeValue, tileKeyForSelection, treemapCategories, type CategoryMap, type Selection } from "@/components/analytics/diversification/allocation";
import { canvasTextMeasure, fitTileLabel, layoutTreemap, TILE_GUTTER, type TextMeasure, type TreemapTile } from "@/components/analytics/diversification/treemap-layout";
import { dimensionLabel, returnBasisDescription, type ColourMode } from "@/components/analytics/diversification/dimensions";
import { ColourSelect, DimensionSelect } from "@/components/analytics/diversification/MapControls";
import { MemberTable, memberSummary, Swatch } from "@/components/analytics/diversification/MemberTable";
import { useDiversificationState } from "@/components/analytics/diversification/DiversificationState";

/** Tiles for one category: its slice (null for Other) and display facts. */
type TileFacts = {
  key: string;
  label: string;
  value: string;
  weight: number;
  color: ColorToken;
  slice: AllocationSlice | null;
  folded: AllocationSlice[];
  estimated: boolean;
};

const HATCH = `repeating-linear-gradient(135deg, var(--unavailable) 0 4px, color-mix(in srgb, var(--other) 70%, transparent) 4px 5.5px)`;

/**
 * The return a tile is coloured by. Cash, Other, a missing rate and a non-unique IRR have
 * none: they get the grey hatch and a dash (DESIGN_SPEC "Bucket return").
 */
export function tileReturn(facts: Pick<TileFacts, "slice">): ReturnFigure | null {
  if (!facts.slice || facts.slice.isCash) return null;
  const ret = facts.slice.periodReturn;
  if (!ret || ret.value === null || ret.multipleRoots) return null;
  return ret;
}

/** Which bases the returns in a breakdown use (UX review item 7): all annual, all period, mixed, or none. */
export type ReturnBasisMix = "ANNUAL" | "PERIOD" | "MIXED" | null;

/** The basis of every return the map and breakdown can show, not just the first slice's. */
export function returnBasisMix(slices: readonly AllocationSlice[]): ReturnBasisMix {
  let annual = false;
  let period = false;
  for (const s of slices) {
    const ret = tileReturn({ slice: s });
    if (!ret) continue;
    if (ret.annualised) annual = true;
    else period = true;
  }
  return annual && period ? "MIXED" : annual ? "ANNUAL" : period ? "PERIOD" : null;
}

/**
 * The figure printed on a tile: weight (or known value when incomplete), or in return colour
 * "IRR +54.2%", with "*" when the breakdown mixes bases and this return covers less than a
 * year (a period return among annual rates).
 */
export function tileFigure(facts: Pick<TileFacts, "slice" | "weight" | "value">, mode: ColourMode, complete: boolean, mix: ReturnBasisMix = null): string {
  if (mode === "return") {
    const ret = tileReturn(facts);
    if (!ret) return "IRR —";
    return `IRR ${formatReturn(ret, { decimals: 1 })}${mix === "MIXED" && !ret.annualised ? "*" : ""}`;
  }
  return complete ? formatWeight(facts.weight, 1) : formatGbp(facts.value);
}

/** Large tiles in return colour also print their area's meaning: "12.0% weight". */
export function tileExtra(facts: Pick<TileFacts, "weight">, mode: ColourMode, complete: boolean): string | null {
  return mode === "return" && complete ? `${formatWeight(facts.weight, 1)} weight` : null;
}

/** Fill and ink for a tile in either colour mode. */
export function tilePaint(facts: Pick<TileFacts, "color" | "slice">, mode: ColourMode): { background: string; ink: string; hatched: boolean } {
  if (mode === "category") return { background: cssVar(facts.color), ink: DARK_FILLS.has(facts.color) ? "#fff" : "var(--ink)", hatched: false };
  const ret = tileReturn(facts);
  if (!ret) return { background: HATCH, ink: "var(--ink)", hatched: true };
  const token = heatToken(ret.value, 1);
  return { background: cssVar(token), ink: token === "heat-neg-3" || token === "heat-pos-3" ? "#fff" : "var(--ink)", hatched: false };
}

function tileFacts(map: CategoryMap): TileFacts[] {
  return treemapCategories(map).map((c) => {
    const slice = c.bucket === OTHER_BUCKET ? null : c.members[0];
    return {
      key: c.bucket,
      label: c.label,
      value: c.value,
      weight: c.weight,
      color: c.color,
      slice,
      folded: c.bucket === OTHER_BUCKET ? c.members : [],
      estimated: c.members.some((m) => m.estimated)
    };
  });
}

function returnText(facts: TileFacts, dimension: Dimension): string {
  if (!facts.slice) return "— · Other combines several groups";
  if (facts.slice.isCash) return "— · Cash has no security return";
  const ret = facts.slice.periodReturn;
  if (!ret || ret.value === null) return `— · ${returnReason(ret) || "Not enough coverage to establish a rate."}`;
  if (ret.multipleRoots) return "— · Several rates fit these cash flows, so none is shown";
  return `${formatReturn(ret)} ${returnBasis(ret)}${dimension === "currency" ? " · securities only" : ""}`;
}

function readoutRows(facts: TileFacts, complete: boolean, dimension: Dimension): InspectorRow[] {
  const count = facts.slice ? memberSummary(facts.slice) : `${plural(facts.folded.length, "group")} · ${plural(facts.folded.reduce((s, f) => s + f.holdings, 0), "holding")}`;
  return [
    { key: "value", label: "Value", value: formatGbp(facts.value, { decimals: 2, approx: facts.estimated }) },
    { key: "weight", label: "Weight", value: complete ? formatWeight(facts.weight, 2) : "unknown" },
    { key: "count", label: "Holds", value: count },
    { key: "irr", label: "Return (IRR)", value: returnText(facts, dimension) },
    ...(facts.estimated ? [{ key: "q", label: "Quality", value: "≈ Includes estimated prices" }] : [])
  ];
}

function Tile({
  tile,
  facts,
  mode,
  selected,
  complete,
  dimension,
  mix,
  measure,
  onSelect,
  onInspect
}: {
  measure: TextMeasure;
  mix: ReturnBasisMix;
  tile: TreemapTile;
  facts: TileFacts;
  mode: ColourMode;
  selected: boolean;
  complete: boolean;
  dimension: Dimension;
  onSelect: () => void;
  onInspect: (key: string | null) => void;
}) {
  const half = TILE_GUTTER / 2;
  const w = Math.max(0, tile.w - TILE_GUTTER);
  const h = Math.max(0, tile.h - TILE_GUTTER);
  const figure = tileFigure(facts, mode, complete, mix);
  const extra = tileExtra(facts, mode, complete);
  const full = fitTileLabel(tile.w, tile.h, facts.label, figure, measure, extra);
  // A narrow tile keeps the signed rate without its "IRR" prefix (the subtitle names it).
  const label = full.figure || mode !== "return" ? full : fitTileLabel(tile.w, tile.h, facts.label, figure.replace(/^IRR /, ""), measure, extra);
  const paint = tilePaint(facts, mode);
  const style: CSSProperties = {
    left: tile.x + half,
    top: tile.y + half,
    width: w,
    height: h,
    background: paint.background,
    color: paint.ink,
    boxShadow: selected ? "inset 0 0 0 2px var(--ink), inset 0 0 0 3.5px var(--panel)" : undefined,
    border: facts.estimated ? "1.5px dashed var(--estimated)" : undefined
  };
  const ret = mode === "return" ? returnText(facts, dimension).split(" · ")[0] : null;
  return (
    <button
      type="button"
      data-tile-key={facts.key}
      aria-pressed={selected}
      aria-label={`${facts.label}, ${complete ? formatWeight(facts.weight, 1) : "weight unknown"}, ${formatGbp(facts.value, { approx: facts.estimated })}${
        ret ? `, return ${ret === "—" ? "unavailable" : ret}` : ""
      }. ${selected ? "Showing its holdings." : "Show its holdings."}`}
      className="absolute flex flex-col items-stretch justify-start overflow-hidden rounded text-left leading-[1.22] hover:brightness-[.94] focus-visible:z-10 focus-visible:outline-offset-[-1px]"
      style={style}
      onClick={onSelect}
      onPointerEnter={(event) => {
        if (event.pointerType !== "touch") onInspect(facts.key);
      }}
      onPointerLeave={() => onInspect(null)}
      onFocus={() => onInspect(facts.key)}
      onBlur={() => onInspect(null)}
      onKeyDown={(event) => {
        if (event.key === "Escape") onInspect(null);
      }}
    >
      {label.size !== "none" ? (
        <span aria-hidden="true" className={`block min-w-0 ${label.size === "large" ? "px-[9px] pt-[8px]" : "px-[9px] pt-[5px]"}`}>
          {label.nameLines.map((line, i) => (
            <Fragment key={i}>
              {i > 0 ? " " : null}
              <span className="block truncate font-[600]" style={{ fontSize: label.nameSize }}>
                {line}
              </span>
            </Fragment>
          ))}
          {label.figure ? (
            <span className="block truncate" style={{ fontSize: label.figureSize, letterSpacing: label.size === "large" ? "-0.01em" : undefined }}>
              {label.figure}
            </span>
          ) : null}
          {label.extra ? (
            <span className="block truncate" style={{ fontSize: 12 }}>
              {label.extra}
            </span>
          ) : null}
        </span>
      ) : null}
    </button>
  );
}

function Treemap({
  facts,
  mode,
  selectedTile,
  onSelect,
  complete,
  dimension,
  mix
}: {
  facts: TileFacts[];
  mode: ColourMode;
  selectedTile: string | null;
  onSelect: (key: string) => void;
  complete: boolean;
  dimension: Dimension;
  mix: ReturnBasisMix;
}) {
  const { ref, width } = useElementWidth<HTMLDivElement>();
  const height = width > 0 && width < 560 ? 219 : 244;
  const [inspected, setInspected] = useState<string | null>(null);
  const tiles = useMemo(() => layoutTreemap(facts.map((f) => ({ key: f.key, value: toChartNumber(f.value) ?? 0 })), width, height), [facts, width, height]);
  // Measure labels in the font the browser actually renders (created once the map is measured).
  const measured = width > 0;
  const measure = useMemo(
    // Tiles inherit the body font; read it only in the browser, after the map is measured.
    () => canvasTextMeasure(measured && typeof document !== "undefined" ? getComputedStyle(document.body).fontFamily : "sans-serif"),
    [measured]
  );
  const byKey = useMemo(() => new Map(facts.map((f) => [f.key, f])), [facts]);
  const active = inspected ? tiles.find((t) => t.key === inspected) : undefined;
  const activeFacts = inspected ? byKey.get(inspected) : undefined;
  return (
    <div ref={ref} className="relative min-w-0" style={{ height }} role="group" aria-label={`Allocation map by ${dimensionLabel(dimension).toLowerCase()}`}>
      {width > 0
        ? tiles.map((tile) => (
            <Tile
              key={tile.key}
              tile={tile}
              facts={byKey.get(tile.key)!}
              mode={mode}
              selected={selectedTile === tile.key}
              complete={complete}
              dimension={dimension}
              mix={mix}
              measure={measure}
              onSelect={() => onSelect(tile.key)}
              onInspect={setInspected}
            />
          ))
        : null}
      {active && activeFacts ? (
        <div
          className="pointer-events-none absolute z-20 w-max min-w-[200px] max-w-[min(300px,92%)] rounded-md border border-tooltip-line bg-tooltip-bed px-2.5 py-[7px] text-legend leading-[1.5] text-white shadow-readout"
          style={{
            top: Math.min(height - 24, active.y + Math.min(active.h, 48)),
            ...(active.x + active.w / 2 > width / 2 ? { right: Math.max(4, width - active.x - active.w + 8) } : { left: Math.max(4, active.x + 8) })
          }}
        >
          <p className="font-[650]">{activeFacts.label}</p>
          <InspectorRows rows={readoutRows(activeFacts, complete, dimension)} className="[&_dt]:text-pine-muted" />
        </div>
      ) : null}
    </div>
  );
}

/** Signed GBP rows in place of areas when a negative bucket would make area mislead. */
export function SignedRows({ slices, complete }: { slices: readonly AllocationSlice[]; complete: boolean }) {
  const numbers = slices.map((s) => toChartNumber(s.value) ?? 0);
  const max = Math.max(...numbers.map((n) => Math.abs(n)), 0);
  return (
    <ul className="m-0 list-none p-0" aria-label="Signed values by group">
      {slices.map((slice, i) => {
        const share = max > 0 ? Math.abs(numbers[i]) / max : 0;
        const negative = numbers[i] < 0;
        return (
          <li key={slice.bucket} className="grid grid-cols-[minmax(0,1fr)_minmax(80px,1.2fr)_auto] items-center gap-3 border-t border-list-rule py-2 text-compact first:border-t-0">
            <span className="min-w-0 truncate">{slice.label}</span>
            <span className="relative h-2 rounded-sm bg-rail" aria-hidden="true">
              <i className="absolute inset-y-0 left-1/2 w-px bg-muted" />
              <i
                className="absolute inset-y-0 block"
                style={negative ? { right: "50%", width: `${share * 50}%`, background: cssVar("loss-bar") } : { left: "50%", width: `${share * 50}%`, background: cssVar("gain-bar") }}
              />
            </span>
            <span className="whitespace-nowrap text-right">
              <strong className={`font-strong ${toneClass(moneyTone(slice.value))}`}>{formatGbp(slice.value, { signed: true })}</strong>
              <span className="ml-2 text-muted">{complete ? formatWeight(slice.weight, 1) : "weight unknown"}</span>
            </span>
          </li>
        );
      })}
    </ul>
  );
}

const SCALE: ReadonlyArray<{ token: ColorToken; label: string }> = [
  { token: "heat-neg-3", label: "≤ −8%" },
  { token: "heat-neg-2", label: "−8 to −3%" },
  { token: "heat-neg-1", label: "−3 to 0%" },
  { token: "heat-zero", label: "0%" },
  { token: "heat-pos-1", label: "0 to 3%" },
  { token: "heat-pos-2", label: "3 to 8%" },
  { token: "heat-pos-3", label: "≥ 8%" }
];

/** The legend's basis sentence for the returns shown. */
export function basisSentence(mix: ReturnBasisMix): string {
  if (mix === "ANNUAL") return "Shown as annual rates.";
  if (mix === "PERIOD") return "Shown for this period.";
  if (mix === "MIXED") return "Shown as annual rates, except groups held for under a year, which show their period return (marked *).";
  return "";
}

/** The fixed return scale and its basis, beside the map in return-colour mode. */
export function ReturnScale({ dimension, mix }: { dimension: Dimension; mix: ReturnBasisMix }) {
  return (
    <div className="mt-2.5">
      <ul className="m-0 flex list-none flex-wrap items-center gap-x-3 gap-y-1 p-0 text-legend text-muted" aria-label="Return colour scale">
        {SCALE.map((step) => (
          <li key={step.token} className="inline-flex items-center gap-1.5">
            <i aria-hidden="true" className="swatch" style={{ background: cssVar(step.token) }} />
            {step.label}
          </li>
        ))}
        <li className="inline-flex items-center gap-1.5">
          <i aria-hidden="true" className="swatch" style={{ backgroundImage: HATCH }} />— no return (cash, Other, too little coverage)
        </li>
      </ul>
      <p className="text-meta mt-1">
        {returnBasisDescription(dimension)} {basisSentence(mix)} Each group’s return and basis are printed in the breakdown.
      </p>
    </div>
  );
}

/** The selected group's constituents (or Other's groups), with the denominator fixed to the portfolio. */
function Constituents({ selection, onClear, onSelect }: { selection: Selection; onClear: () => void; onSelect: (key: string) => void }) {
  const { dimension, linkQuery, accountNames, complete, total } = useDiversificationState();
  const denominator = `Weights are shares of the whole portfolio (${formatGbp(total, { decimals: 2 })}).`;
  if (selection.kind === "other") {
    return (
      <section className="mt-3 border-t border-line pt-3" aria-label="Groups inside Other">
        <div className="flex flex-wrap items-baseline justify-between gap-2">
          <h3 className="text-[15px] font-heavy tracking-[-0.012em]">
            Other <span className="text-sub font-normal">· {complete ? `${formatWeight(selection.weight, 2)} of portfolio · ` : ""}{formatGbp(selection.value, { decimals: 2 })}</span>
          </h3>
          <button type="button" className="text-action text-compact font-[650] text-gain-ink" onClick={onClear}>
            Clear
          </button>
        </div>
        <p className="text-meta mt-0.5">
          {plural(selection.folded.length, "smaller group")} share this tile. Choose one to see its holdings. {denominator}
        </p>
        <table className="data-table mt-1.5">
          <thead>
            <tr>
              <th scope="col">Group</th>
              <th scope="col">Holds</th>
              <th scope="col">Value</th>
              <th scope="col">Portfolio weight</th>
            </tr>
          </thead>
          <tbody>
            {selection.folded.map((slice) => (
              <tr key={slice.bucket}>
                <th scope="row">
                  <button type="button" className="text-action text-left font-[580] text-pine" onClick={() => onSelect(slice.bucket)}>
                    {slice.label}
                  </button>
                </th>
                <td>{memberSummary(slice)}</td>
                <td>{formatGbp(slice.value, { decimals: 2, approx: slice.estimated })}</td>
                <td>{complete ? formatWeight(slice.weight, 2) : <span className="text-muted">weight unknown</span>}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </section>
    );
  }
  const { slice } = selection;
  return (
    <section className="mt-3 border-t border-line pt-3" aria-label={`Holdings in ${slice.label}`}>
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h3 className="inline-flex items-center gap-2 text-[15px] font-heavy tracking-[-0.012em]">
          <Swatch color={selection.color} />
          <span>
            {slice.label}{" "}
            <span className="text-sub font-normal">
              · {complete ? `${formatWeight(slice.weight, 2)} of portfolio · ` : ""}
              {formatGbp(slice.value, { decimals: 2, approx: slice.estimated })}
            </span>
          </span>
        </h3>
        <button type="button" className="text-action text-compact font-[650] text-gain-ink" onClick={onClear}>
          Clear
        </button>
      </div>
      <p className="text-meta mb-1.5 mt-0.5">
        {memberSummary(slice)}. {denominator}
        {selection.inOther ? " Shown inside Other on the map." : ""}
      </p>
      <MemberTable slice={slice} dimension={dimension} linkQuery={linkQuery} accountNames={accountNames} complete={complete} label={`Holdings in ${slice.label}`} />
    </section>
  );
}

/**
 * The allocation map (DESIGN_SPEC "Allocation map"): a treemap of the selected dimension
 * with area = closing value, category or return colour, fitted labels, a hover or focus
 * inspector, and a selection that reveals a group's constituents with the denominator fixed
 * to the portfolio. Other opens its smaller groups; Clear returns focus to the tile. With a
 * negative bucket the map becomes signed rows with the reason.
 */
export function AllocationMap({ error }: { error: SectionError | null }) {
  const { slices, map, selection, select, colour, dimension, complete, total, unpricedCount } = useDiversificationState();
  const facts = useMemo(() => tileFacts(map), [map]);
  const negative = hasNegativeValue(slices);
  const selectedTile = tileKeyForSelection(selection);
  const tileRefs = useRef<HTMLDivElement | null>(null);
  const empty = slices.length === 0 || (!negative && facts.length === 0);
  const largest = facts[0];
  const mix = returnBasisMix(slices);

  function clear() {
    const key = selectedTile;
    select(null);
    if (key && typeof window !== "undefined") {
      window.requestAnimationFrame?.(() => {
        const tiles = [...(tileRefs.current?.querySelectorAll<HTMLButtonElement>("[data-tile-key]") ?? [])];
        (tiles.find((t) => t.dataset.tileKey === key) ?? tiles[0])?.focus();
      });
    }
  }

  const figures: FigureTableData = {
    caption: "Allocation map figures",
    rowHeader: dimensionLabel(dimension),
    columns: [
      { key: "w", label: "Weight" },
      { key: "v", label: "Value" },
      { key: "n", label: "Holds", align: "left" },
      { key: "r", label: "Return (IRR)" }
    ],
    rows: facts.map((f) => ({
      key: f.key,
      header: f.label,
      cells: [
        complete ? formatWeight(f.weight, 2) : "unknown",
        formatGbp(f.value, { decimals: 2, approx: f.estimated }),
        f.slice ? memberSummary(f.slice) : plural(f.folded.length, "group"),
        returnText(f, dimension)
      ]
    }))
  };

  const subtitle = complete
    ? colour === "return"
      ? "Area shows portfolio weight. Colour and signed figures show IRR."
      : "Each tile is a share of closing value."
    : `Known values only: ${plural(unpricedCount, "holding")} ${unpricedCount === 1 ? "has" : "have"} no usable price, so weights are unknown.`;
  const otherNote = map.folded.length ? ` ${map.folded.length} smaller categories share the Other tile.` : "";

  return (
    <FigureFrame
      title="Allocation map"
      subtitle={subtitle}
      question="Where is the capital concentrated?"
      summary={
        largest
          ? `${facts.length} ${facts.length === 1 ? "group" : "groups"} by ${dimensionLabel(dimension).toLowerCase()}; the largest, ${largest.label}, holds ${complete ? formatWeight(largest.weight, 1) : formatGbp(largest.value)} of ${formatGbp(total)}.`
          : undefined
      }
      actions={
        <>
          <DimensionSelect value={dimension} />
          <ColourSelect />
        </>
      }
      status={empty ? "empty" : "ready"}
      error={error}
      errorName="the allocation map"
      empty="No holdings or cash at the closing date."
      figures={negative ? null : figures}
    >
      {negative ? (
        <>
          <p className="text-sub mb-2" role="note">
            Negative cash or liabilities would make tile areas misleading, so each group is listed with its signed value instead.
          </p>
          <SignedRows slices={slices} complete={complete} />
        </>
      ) : (
        <div ref={tileRefs}>
          <Treemap facts={facts} mode={colour} selectedTile={selectedTile} complete={complete} dimension={dimension} mix={mix} onSelect={(key) => select(selectedTile === key ? null : key)} />
          {colour === "return" ? <ReturnScale dimension={dimension} mix={mix} /> : null}
          <p className="text-sub mt-2.5">Select a tile for its holdings.{otherNote}</p>
        </div>
      )}
      <p className="sr-only" aria-live="polite">
        {selection ? (selection.kind === "other" ? `Showing the ${selection.folded.length} groups inside Other.` : `Showing ${memberSummary(selection.slice)} in ${selection.slice.label}.`) : ""}
      </p>
      {selection ? <Constituents selection={selection} onClear={clear} onSelect={(key) => select(key)} /> : null}
    </FigureFrame>
  );
}
