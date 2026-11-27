/**
 * The Diversification page's grouping dimensions and page-local URL parameters
 * (DESIGN_SPEC "Diversification": Holding, Asset class, Sector, Region, Trading currency,
 * Account, Wrapper, Broker and Instrument type; default Sector). Pure and client-safe.
 *
 * `dimension` is read by the server (it selects the breakdown and the history); `slice`,
 * `colour` and `edit` are client-only state mirrored into the URL so a link reproduces the
 * view.
 */
import type { Dimension } from "@/lib/analytics/types";

export const DEFAULT_DIMENSION = "sector" satisfies Dimension;

/** Offered in the selector, in the design's order. (`vehicle` exists in the DTO but is not offered.) */
export const DIMENSION_OPTIONS: ReadonlyArray<{ value: Dimension; label: string }> = [
  { value: "holding", label: "Holding" },
  { value: "assetClass", label: "Asset class" },
  { value: "sector", label: "Sector" },
  { value: "region", label: "Region" },
  { value: "currency", label: "Trading currency" },
  { value: "account", label: "Account" },
  { value: "wrapper", label: "Wrapper" },
  { value: "broker", label: "Broker" },
  { value: "instrumentType", label: "Instrument type" }
];

const LABELS = new Map<Dimension, string>([...DIMENSION_OPTIONS.map((o) => [o.value, o.label] as const), ["vehicle", "Vehicle"]]);

export function dimensionLabel(dimension: Dimension): string {
  return LABELS.get(dimension) ?? dimension;
}

/** The `dimension` URL parameter: an offered dimension, else the default. */
export function parseDimension(raw: string | null | undefined): Dimension {
  return DIMENSION_OPTIONS.some((o) => o.value === raw) ? (raw as Dimension) : DEFAULT_DIMENSION;
}

/** Account, wrapper and broker buckets are accounts: their return is the account-scope IRR including cash. */
export const ACCOUNT_LIKE_DIMENSIONS: ReadonlySet<Dimension> = new Set<Dimension>(["account", "wrapper", "broker"]);

export type ColourMode = "category" | "return";
export const COLOUR_MODES: readonly ColourMode[] = ["category", "return"];

export function parseColourMode(raw: string | null | undefined): ColourMode {
  return raw === "return" ? "return" : "category";
}

/** What the return colour means for a dimension (DESIGN_SPEC "Bucket return"). */
export function returnBasisDescription(dimension: Dimension): string {
  if (ACCOUNT_LIKE_DIMENSIONS.has(dimension)) return "Colour shows each account group’s money-weighted return (IRR) for the period, including its cash.";
  if (dimension === "currency") return "Colour shows the money-weighted return (IRR) of each currency’s securities for the period, securities only. Cash has no return.";
  return "Colour shows the pooled money-weighted return (IRR) of each group’s positions for the period. Cash has no return.";
}

/** The breakdown card's subtitle. */
export function breakdownSubtitle(dimension: Dimension): string {
  if (dimension === "currency") return "Trading currency. A GBP-priced S&P 500 ETF still holds US shares. Includes cash in its own currency.";
  return "Includes cash. All weights use closing portfolio value.";
}
