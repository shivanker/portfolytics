/**
 * Design tokens from docs/analytics/design/DESIGN_SPEC.md "Visual language".
 *
 * One source for three consumers:
 * - `tailwind.config.ts` turns every colour into a utility (`bg-pine`, `text-gain-ink`,
 *   `fill-cat-3`, …) and emits each one as a CSS custom property on `:root`
 *   (`var(--pine)`, `var(--cat-3)`), so inline SVG and Recharts can paint with
 *   `fill="var(--actual)"`.
 * - Client components that need a literal colour (rare; prefer `var(--token)`).
 * - Tests that check the palette.
 *
 * Client-safe: no imports.
 */
export const colors = {
  // Existing app colours. Charcoal text and the teal keyboard focus ring.
  paper: "#F7F6F2",
  panel: "#FFFFFF",
  ink: "#17202A",
  line: "#D8D6CF",
  teal: "#0F766E",
  berry: "#9F1239",
  gold: "#A16207",

  // Secondary type, control beds, plot grid, contextual (wash) panels.
  muted: "#50605E",
  rail: "#EEEEE7",
  grid: "#DFDFD7",
  wash: "#EDF3EB",
  "wash-line": "#CEDDCE",

  // The pine chart surface: hero background, its text, grid, actual path, fill, comparison.
  pine: "#123C35",
  "pine-ink": "#F5FAF5",
  "pine-muted": "#C2D6CB",
  "pine-grid": "#416157",
  mint: "#A6F1CE",
  "pine-fill": "#25584A",
  "pine-benchmark": "#E0B77F",

  // White-surface lines and signed values. Never rely on colour alone: add +/−, words,
  // marker shape or dash.
  actual: "#126E60",
  "actual-fill": "#DEEEE4",
  comparison: "#9D713D",
  "gain-ink": "#086454",
  "loss-ink": "#9F1239",
  "gain-bar": "#287767",
  "loss-bar": "#A54F67",

  // Eight allocation fills: white text on cat-1, dark ink on the rest.
  "cat-1": "#23685C",
  "cat-2": "#9DB7C8",
  "cat-3": "#DDC197",
  "cat-4": "#B7A9BE",
  "cat-5": "#A9C3B0",
  "cat-6": "#D6B0A5",
  "cat-7": "#9BB2C1",
  "cat-8": "#C5C9BA",

  // Stable semantic fills for instrument-type summaries.
  "type-stock": "#176D61",
  "type-fund": "#6385A0",
  "type-etc": "#BE9254",
  "type-cash": "#929477",
  other: "#A6ACA4",

  // Signed return tiles (fixed thresholds, see `heatToken` in src/lib/ui/format.ts).
  "heat-neg-3": "#893D57",
  "heat-neg-2": "#CD8D9F",
  "heat-neg-1": "#F2DBDF",
  "heat-zero": "#EEEEE7",
  "heat-pos-1": "#D8EBE0",
  "heat-pos-2": "#86BDA5",
  "heat-pos-3": "#246B58",

  // Missing cell (with an em dash) and estimate outline/hatch.
  unavailable: "#F1F1EB",
  estimated: "#A16207",

  // Details the mock uses that the token table leaves implicit.
  "table-head": "#F5F5EF", // table header bed
  "table-rule": "#E4E4DD", // table row rule
  "list-rule": "#E7E7DF", // list row rule
  "evidence-bed": "#F0F2EB", // valuation evidence strip
  "seg-bed": "#EAEAE3", // segmented control / period pills bed
  "seg-ink": "#52615E", // inactive segmented control text
  "pine-seg": "#214B42", // segmented control bed on pine
  "pine-seg-active": "#D6F5E4", // active segment on pine
  "anchor-bar": "#364D46", // waterfall opening/closing bars
  "flow-bar": "#8DA5B3", // waterfall funding bar
  connector: "#8D9B92", // waterfall dashed connectors
  "tooltip-bed": "#132E29", // chart readout background
  "tooltip-line": "#59786C", // chart readout border
  "row-hover": "#F5F8F2", // table row hover
  "link-underline": "#A3BCB1", // row link underline
  "brand-bed": "#174C40", // logo tile
  "brand-mark": "#C9EFDA" // logo strokes
} as const;

export type ColorToken = keyof typeof colors;

/** `var(--token)` for SVG paints and inline styles. */
export function cssVar(token: ColorToken): string {
  return `var(--${token})`;
}

/** Allocation category fills in assignment order (largest bucket first). */
export const CATEGORY_TOKENS = ["cat-1", "cat-2", "cat-3", "cat-4", "cat-5", "cat-6", "cat-7", "cat-8"] as const satisfies readonly ColorToken[];

/** Instrument-type bucket → semantic fill. */
export const INSTRUMENT_TYPE_TOKENS = {
  STOCK: "type-stock",
  FUND: "type-fund",
  ETC: "type-etc",
  CASH: "type-cash",
  OTHER: "other"
} as const satisfies Record<string, ColorToken>;

/** Fill tokens whose text must be white for contrast. */
export const DARK_FILLS: ReadonlySet<ColorToken> = new Set<ColorToken>([
  "cat-1",
  "type-stock",
  "heat-neg-3",
  "heat-pos-3",
  "pine",
  "anchor-bar",
  "actual",
  "gain-bar"
]);
