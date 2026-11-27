/**
 * Treemap geometry and label fitting for the allocation map (DESIGN_SPEC "Allocation map":
 * area = closing value, 3 px paper gutters, full name and % in large tiles, one label in
 * medium tiles, no text where it cannot fit). Pure: inputs are display numbers.
 *
 * Layout is a balanced binary split (as in the design mock): the items, in descending
 * order, are cut where the running total is closest to half, and the longer side of the
 * rectangle is divided in that ratio, recursively. Every tile's area is exactly its share
 * of the rectangle, and order is preserved left-to-right, top-to-bottom.
 */

export type TreemapItem = { key: string; value: number };
export type TreemapTile = { key: string; value: number; x: number; y: number; w: number; h: number };

/** Gutter between tiles (each tile is inset by half of it). */
export const TILE_GUTTER = 3;

export function layoutTreemap(items: readonly TreemapItem[], width: number, height: number): TreemapTile[] {
  const usable = items.filter((i) => Number.isFinite(i.value) && i.value > 0);
  if (!usable.length || !(width > 0) || !(height > 0)) return [];
  const out: TreemapTile[] = [];
  const split = (xs: readonly TreemapItem[], x: number, y: number, w: number, h: number) => {
    if (xs.length === 1) {
      out.push({ key: xs[0].key, value: xs[0].value, x, y, w, h });
      return;
    }
    const total = xs.reduce((s, i) => s + i.value, 0);
    let head = xs[0].value;
    let j = 1;
    while (j < xs.length - 1 && Math.abs(head + xs[j].value - total / 2) < Math.abs(head - total / 2)) {
      head += xs[j].value;
      j += 1;
    }
    const ratio = head / total;
    if (w >= h) {
      split(xs.slice(0, j), x, y, w * ratio, h);
      split(xs.slice(j), x + w * ratio, y, w * (1 - ratio), h);
    } else {
      split(xs.slice(0, j), x, y, w, h * ratio);
      split(xs.slice(j), x, y + h * ratio, w, h * (1 - ratio));
    }
  };
  split(usable, 0, 0, width, height);
  return out;
}

// ---------------------------------------------------------------------------
// Labels
// ---------------------------------------------------------------------------

/** Average glyph width as a share of the font size for the app's Inter/system stack (semibold). */
const GLYPH = 0.6;
/** Text insets (9 px each side) plus the gutter. */
const H_PADDING = 9 + 9 + TILE_GUTTER;

/** Width of `text` in px at `fontSize`; `bold` for the semibold tile names. */
export type TextMeasure = (text: string, fontSize: number, bold: boolean) => number;

/** The estimate used where no canvas is available (tests, the server). */
export function textWidth(text: string, fontSize: number): number {
  return text.length * fontSize * GLYPH;
}

const estimate: TextMeasure = (text, fontSize) => textWidth(text, fontSize);

/**
 * A canvas-backed measure for the page's actual font (the browser may substitute any of
 * the stack), with a small safety margin. Falls back to the estimate without a canvas.
 */
export function canvasTextMeasure(fontFamily: string): TextMeasure {
  let context: CanvasRenderingContext2D | null = null;
  try {
    if (typeof document !== "undefined" && !/jsdom/i.test(typeof navigator === "undefined" ? "" : navigator.userAgent)) {
      context = document.createElement("canvas").getContext("2d");
    }
  } catch {
    context = null;
  }
  if (!context) return estimate;
  const ctx = context;
  return (text, fontSize, bold) => {
    ctx.font = `${bold ? 600 : 400} ${fontSize}px ${fontFamily}`;
    return ctx.measureText(text).width * 1.04;
  };
}

/** The longest "Name…" that fits `width` with at least four letters, else null. */
export function truncateToFit(text: string, width: number, fontSize: number, measure: TextMeasure = estimate, bold = true): string | null {
  if (measure(text, fontSize, bold) <= width) return text;
  for (let n = text.length - 1; n >= 4; n -= 1) {
    const candidate = `${text.slice(0, n).trimEnd()}…`;
    if (measure(candidate, fontSize, bold) <= width) return candidate;
  }
  return null;
}

/**
 * Word-wraps `text` into at most `maxLines` lines no wider than `width`; when words remain,
 * the last line ends in an ellipsis (`truncateToFit`). A first word too long for a line falls
 * back to a single truncated line. Null when nothing readable fits.
 */
export function wrapToFit(text: string, width: number, fontSize: number, measure: TextMeasure = estimate, maxLines = 2, bold = true): string[] | null {
  if (measure(text, fontSize, bold) <= width) return [text];
  const words = text.split(/\s+/).filter(Boolean);
  const lines: string[] = [];
  let i = 0;
  while (lines.length < maxLines - 1 && i < words.length && measure(words[i], fontSize, bold) <= width) {
    let line = words[i++];
    while (i < words.length && measure(`${line} ${words[i]}`, fontSize, bold) <= width) line = `${line} ${words[i++]}`;
    lines.push(line);
  }
  if (lines.length === 0) {
    const single = truncateToFit(text, width, fontSize, measure, bold);
    return single ? [single] : null;
  }
  const rest = words.slice(i).join(" ");
  if (!rest) return lines;
  const last = truncateToFit(rest, width, fontSize, measure, bold);
  return last ? [...lines, last] : lines;
}

/** The tile's line height (`leading-[1.22]`) and the label's top padding by size. */
const LINE_HEIGHT = 1.22;
const TOP_PADDING = { large: 8, medium: 5 } as const;
const BOTTOM_SLACK = 4;

export type TileLabelSize = "large" | "medium" | "small" | "none";

export type TileLabel = {
  size: TileLabelSize;
  /** The (possibly shortened) name, or null when only the figure fits. */
  name: string | null;
  /** The name as drawn: one line, or two when the tile has the height and one line would truncate. */
  nameLines: string[];
  /** The figure (weight, or "IRR +x%" in return colour), or null when it does not fit or was not shown. */
  figure: string | null;
  /** A second, smaller figure for large tiles (the weight in return colour), when it fits. */
  extra: string | null;
  nameSize: number;
  figureSize: number;
};

const NONE: TileLabel = { size: "none", name: null, nameLines: [], figure: null, extra: null, nameSize: 0, figureSize: 0 };
const EXTRA_SIZE = 12;

/**
 * The name lines for a large or medium tile: the whole name on one line; else two wrapped lines
 * when the tile is tall enough for them (and the figure, if shown); else one line ending in an
 * ellipsis. Null when no readable name fits.
 */
function nameLinesFor(size: "large" | "medium", h: number, room: number, name: string, nameSize: number, figureSize: number | null, measure: TextMeasure): string[] | null {
  const single = truncateToFit(name, room, nameSize, measure);
  if (single === name) return [name];
  const twoLineHeight = TOP_PADDING[size] + 2 * nameSize * LINE_HEIGHT + (figureSize ? figureSize * LINE_HEIGHT : 0) + BOTTOM_SLACK + TILE_GUTTER;
  if (h >= twoLineHeight) {
    const wrapped = wrapToFit(name, room, nameSize, measure, 2);
    if (wrapped && wrapped.length === 2) return wrapped;
  }
  return single ? [single] : null;
}

/**
 * Fits a tile's label. Large tiles (≥150 × 96) keep the full name and the figure in large
 * type (17px when 23px would not fit), plus an optional smaller `extra` line when the tile
 * has the height; medium tiles (≥80 × 42) take a 12 px name and the figure. A name too long for one
 * line wraps to two when the tile has the height, and only then ends in an ellipsis. Small
 * tiles take one label (the whole name, or else the figure) when it fits; anything smaller
 * stays blank. The breakdown table always carries every name.
 */
export function fitTileLabel(w: number, h: number, name: string, figure: string, measure: TextMeasure = estimate, extra: string | null = null): TileLabel {
  const room = w - H_PADDING;
  if (w >= 150 && h >= 96) {
    // The figure in large type, or a smaller one when a longer figure ("IRR +54.2%") would not fit.
    const figureSize = measure(figure, 23, false) <= room ? 23 : measure(figure, 17, false) <= room ? 17 : null;
    const lines = nameLinesFor("large", h, room, name, 19, figureSize, measure);
    if (lines) {
      const used = TOP_PADDING.large + lines.length * 19 * LINE_HEIGHT + (figureSize ? figureSize * LINE_HEIGHT : 0) + BOTTOM_SLACK + TILE_GUTTER;
      const extraFits = extra !== null && figureSize !== null && measure(extra, EXTRA_SIZE, false) <= room && h >= used + EXTRA_SIZE * LINE_HEIGHT;
      return { size: "large", name: lines.join(" "), nameLines: lines, figure: figureSize ? figure : null, extra: extraFits ? extra : null, nameSize: 19, figureSize: figureSize ?? 23 };
    }
  }
  if (w >= 80 && h >= 42) {
    const figureFits = measure(figure, 12, false) <= room;
    const lines = nameLinesFor("medium", h, room, name, 12, figureFits ? 12 : null, measure);
    if (lines) return { size: "medium", name: lines.join(" "), nameLines: lines, figure: figureFits ? figure : null, extra: null, nameSize: 12, figureSize: 12 };
    if (figureFits) return { size: "medium", name: null, nameLines: [], figure, extra: null, nameSize: 12, figureSize: 12 };
  }
  if (h >= 24 && room > 0) {
    if (measure(name, 12, true) <= room) return { size: "small", name, nameLines: [name], figure: null, extra: null, nameSize: 12, figureSize: 12 };
    if (measure(figure, 11, false) <= room) return { size: "small", name: null, nameLines: [], figure, extra: null, nameSize: 11, figureSize: 11 };
  }
  return NONE;
}
