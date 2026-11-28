/**
 * Holdings register logic (DESIGN_SPEC "Holdings and holding detail", "Positions"): the
 * page-local URL state, search, grouping, tab counts, sorting on the underlying numbers and
 * the presentation rules for closed, unpriced and estimated rows. Pure and client-safe.
 *
 * Money and quantities stay decimal strings: sort keys wrap them with `decimalKey`, so no
 * float arithmetic ever touches money.
 */
import type { HoldingRow, HoldingsData, InstrumentTypeBucket, PriceSource, ReturnFigure } from "@/lib/analytics/types";
import { ESTIMATED_PRICE_SOURCES, INSTRUMENT_TYPE_BUCKETS } from "@/lib/analytics/types";
import { decimalKey, sortRows, type SortAccessor, type SortDirection } from "@/components/analytics/shared/sorting";
import { hrefWith, pickGlobalParams, withLocalParam } from "@/components/analytics/shell/url-state";
import { INSTRUMENT_TYPE_LABELS } from "@/components/analytics/shared/categories";

// ---------------------------------------------------------------------------
// Page-local URL state
// ---------------------------------------------------------------------------

export type StatusTab = "open" | "closed" | "all";
export type GroupBy = "none" | "account" | "type";
export type ColumnSet = "returns" | "valuation";

export const STATUS_TABS: readonly StatusTab[] = ["open", "closed", "all"];
export const GROUP_OPTIONS: readonly GroupBy[] = ["none", "account", "type"];
export const COLUMN_SETS: readonly ColumnSet[] = ["returns", "valuation"];

/** Every sortable column across both column sets. */
export type SortKey =
  | "name"
  | "account"
  | "irr"
  | "value"
  | "weight"
  | "unrealised"
  | "unrealisedPct"
  | "periodReturn"
  | "quantity"
  | "price"
  | "priceDate"
  | "averageCost";

export const SORT_KEYS: readonly SortKey[] = [
  "name",
  "account",
  "irr",
  "value",
  "weight",
  "unrealised",
  "unrealisedPct",
  "periodReturn",
  "quantity",
  "price",
  "priceDate",
  "averageCost"
];

/** Columns that start ascending when first chosen (text); numbers and dates start descending. */
export const ASCENDING_FIRST: readonly SortKey[] = ["name", "account"];

export const DEFAULT_SORT: SortKey = "value";

/** Page-local parameter names (BUILD_NOTES ruling 1: extra query parameters owned by the page). */
export const PARAM = {
  status: "status",
  group: "group",
  columns: "cols",
  sort: "sort",
  direction: "dir",
  account: "account"
} as const;

export type RegisterState = {
  status: StatusTab;
  search: string;
  group: GroupBy;
  columns: ColumnSet;
  sort: SortKey;
  direction: SortDirection;
};

export const DEFAULT_STATE: RegisterState = { status: "open", search: "", group: "none", columns: "returns", sort: DEFAULT_SORT, direction: "desc" };

/**
 * The query parameter older builds kept the search text in. The search is never written to a URL
 * (review 2, finding 7: what a user types is usually a holding's name, and a query string reaches
 * the hosting platform's access log with the next navigation); this name is only removed.
 */
export const LEGACY_SEARCH_PARAM = "q";

type ParamsLike = { get(name: string): string | null; forEach(callback: (value: string, key: string) => void): void };

function pick<V extends string>(raw: string | null, allowed: readonly V[], fallback: V): V {
  const value = raw?.toLowerCase() ?? null;
  return value !== null && (allowed as readonly string[]).includes(value) ? (value as V) : fallback;
}

/** Search text is capped and trimmed of control characters; it only ever filters rows. */
export function cleanSearch(raw: string | null | undefined): string {
  return (raw ?? "").replace(/[\u0000-\u001f\u007f]/g, "").slice(0, 80);
}

/**
 * Reads the register state from the URL. Unknown values fall back to the defaults. The search is
 * never in the URL, so it is always empty here; the page keeps it in component state and session
 * storage (`useRegisterState`).
 */
export function readRegisterState(params: ParamsLike): RegisterState {
  const sortRaw = params.get(PARAM.sort);
  const sort = sortRaw !== null && (SORT_KEYS as readonly string[]).includes(sortRaw) ? (sortRaw as SortKey) : DEFAULT_SORT;
  const dirRaw = params.get(PARAM.direction);
  const direction: SortDirection = dirRaw === "asc" || dirRaw === "desc" ? dirRaw : sortRaw === null ? DEFAULT_STATE.direction : ASCENDING_FIRST.includes(sort) ? "asc" : "desc";
  return {
    status: pick(params.get(PARAM.status), STATUS_TABS, DEFAULT_STATE.status),
    search: "",
    group: pick(params.get(PARAM.group), GROUP_OPTIONS, DEFAULT_STATE.group),
    columns: pick(params.get(PARAM.columns), COLUMN_SETS, DEFAULT_STATE.columns),
    sort,
    direction
  };
}

/**
 * Writes the register state onto the current parameters, keeping global and other page
 * parameters. Defaults are omitted, so the plain page stays `/holdings`. The search is never
 * written, and a search parameter an older link carries is removed.
 */
export function writeRegisterState(current: ParamsLike, state: Omit<RegisterState, "search"> & { search?: string }): URLSearchParams {
  let next = withLocalParam(current, PARAM.status, state.status === DEFAULT_STATE.status ? null : state.status);
  next = withLocalParam(next, LEGACY_SEARCH_PARAM, null);
  next = withLocalParam(next, PARAM.group, state.group === DEFAULT_STATE.group ? null : state.group);
  next = withLocalParam(next, PARAM.columns, state.columns === DEFAULT_STATE.columns ? null : state.columns);
  const defaultSort = state.sort === DEFAULT_SORT && state.direction === DEFAULT_STATE.direction;
  next = withLocalParam(next, PARAM.sort, defaultSort ? null : state.sort);
  next = withLocalParam(next, PARAM.direction, defaultSort ? null : state.direction);
  return next;
}

/** The server's status filter for a tab. */
export function statusForService(tab: StatusTab): HoldingsData["status"] {
  return tab === "closed" ? "CLOSED" : tab === "all" ? "ALL" : "OPEN";
}

export function tabForStatus(status: HoldingsData["status"]): StatusTab {
  return status === "CLOSED" ? "closed" : status === "ALL" ? "all" : "open";
}

/** Clicking a header: the active column flips; a new column starts in its natural direction. */
export function nextSort(state: Pick<RegisterState, "sort" | "direction">, key: SortKey): Pick<RegisterState, "sort" | "direction"> {
  if (key === state.sort) return { sort: key, direction: state.direction === "asc" ? "desc" : "asc" };
  return { sort: key, direction: ASCENDING_FIRST.includes(key) ? "asc" : "desc" };
}

/** The register's local parameters only (to restore them from the detail page's breadcrumb). */
export function localRegisterParams(params: ParamsLike): URLSearchParams {
  const out = new URLSearchParams();
  for (const key of [PARAM.status, PARAM.group, PARAM.columns, PARAM.sort, PARAM.direction]) {
    const value = params.get(key);
    if (value !== null && value !== "") out.set(key, value);
  }
  return out;
}

/** Holdings with the current global parameters and a saved register state. */
export function holdingsReturnHref(globalQuery: string, savedLocal: string | null): string {
  const params = new URLSearchParams(globalQuery);
  if (savedLocal) localRegisterParams(new URLSearchParams(savedLocal)).forEach((value, key) => params.set(key, value));
  return hrefWith("/holdings", params);
}

/** Link to a position's detail (by the user's instrument token): global parameters plus the row's account. */
export function holdingDetailHref(row: Pick<HoldingRow, "instrumentToken" | "accountId">, globalQuery: string): string {
  const params = new URLSearchParams(globalQuery);
  params.set(PARAM.account, row.accountId);
  return hrefWith(`/holdings/${encodeURIComponent(row.instrumentToken)}`, params);
}

/** Global parameters of a URL as a query string (for links that keep scope, period and benchmark). */
export function globalQueryOf(params: ParamsLike): string {
  return pickGlobalParams(params).toString();
}

// ---------------------------------------------------------------------------
// Row presentation rules
// ---------------------------------------------------------------------------

const ESTIMATED = new Set<PriceSource>(ESTIMATED_PRICE_SOURCES);

/** An open row whose price is an estimate (stale close, broker snapshot, trade-derived). */
export function isEstimatedPrice(row: Pick<HoldingRow, "priceSource">): boolean {
  return ESTIMATED.has(row.priceSource);
}

/** An open row with no usable price: value, weight and unrealised are unknown, not £0. */
export function isUnpriced(row: Pick<HoldingRow, "isOpen" | "priceSource">): boolean {
  return row.isOpen && row.priceSource === "UNPRICED";
}

/** Plain vehicle labels for the identity line ("MSFT · Stock"). Unknown codes are title-cased. */
const VEHICLE_LABELS: Record<string, string> = {
  STOCK: "Stock",
  ETF: "ETF",
  ETC: "ETC",
  FUND: "Fund",
  INVESTMENT_TRUST: "Investment trust",
  BOND: "Bond",
  OTHER: "Other",
  UNCLASSIFIED: "Unclassified"
};

export function vehicleLabel(code: string | null | undefined): string {
  if (!code) return "Unclassified";
  const known = VEHICLE_LABELS[code.toUpperCase()];
  if (known) return known;
  const words = code.toLowerCase().replace(/_/g, " ");
  return words.charAt(0).toUpperCase() + words.slice(1);
}

/** "MSFT · Stock", "QFBI · Stock · Closed". */
export function identityLine(row: Pick<HoldingRow, "symbol" | "vehicle" | "isOpen">): string {
  return [row.symbol, vehicleLabel(row.vehicle), row.isOpen ? null : "Closed"].filter(Boolean).join(" · ");
}

const SHORT_REASONS: Record<ReturnFigure["status"], string> = {
  OK: "",
  NO_FLOWS: "No flows",
  NO_SIGN_CHANGE: "No sign change",
  NO_ROOT: "No solution",
  TOTAL_LOSS: "Total loss",
  INSUFFICIENT_DATA: "Too short",
  SAME_DAY: "Same day",
  NO_BENCHMARK: "No benchmark"
};

/** A two-or-three word reason for a table cell; the full sentence goes in its title. */
export function shortReturnReason(figure: ReturnFigure | null | undefined): string {
  if (!figure) return "Unavailable";
  if (figure.value !== null) return "";
  return SHORT_REASONS[figure.status] || "Unavailable";
}

// ---------------------------------------------------------------------------
// Search, grouping, counts
// ---------------------------------------------------------------------------

function normalise(text: string): string {
  return text.normalize("NFKD").replace(/[̀-ͯ]/g, "").toLowerCase().trim();
}

/** Rows whose name or symbol contains the search text (accent- and case-insensitive). */
export function filterRows<T extends Pick<HoldingRow, "name" | "symbol">>(rows: readonly T[], search: string): T[] {
  const needle = normalise(search);
  if (!needle) return rows.slice();
  return rows.filter((row) => normalise(row.name).includes(needle) || (row.symbol !== null && normalise(row.symbol).includes(needle)));
}

/** Tab counts (as at period end, whole scope), from the summary, not the filtered rows. */
export function tabCounts(summary: Pick<HoldingsData["summary"], "openCount" | "closedCount">): Record<StatusTab, number> {
  return { open: summary.openCount, closed: summary.closedCount, all: summary.openCount + summary.closedCount };
}

export type RowGroup<T> = { key: string; label: string; rows: T[] };

/**
 * Groups already-sorted rows, keeping their order inside each group. Accounts are ordered by
 * name; instrument types in their fixed order (stocks, funds, commodities, cash, other).
 */
export function groupRows<T extends Pick<HoldingRow, "accountId" | "accountName" | "instrumentType">>(rows: readonly T[], group: GroupBy): RowGroup<T>[] {
  if (group === "none") return [{ key: "all", label: "Positions", rows: rows.slice() }];
  const groups = new Map<string, RowGroup<T>>();
  for (const row of rows) {
    const key = group === "account" ? row.accountId : row.instrumentType;
    const label = group === "account" ? row.accountName : INSTRUMENT_TYPE_LABELS[row.instrumentType as InstrumentTypeBucket] ?? "Other";
    const existing = groups.get(key);
    if (existing) existing.rows.push(row);
    else groups.set(key, { key, label, rows: [row] });
  }
  const list = [...groups.values()];
  if (group === "account") return list.sort((a, b) => a.label.localeCompare(b.label, "en-GB", { sensitivity: "base", numeric: true }) || a.key.localeCompare(b.key));
  const order = (key: string) => {
    const index = (INSTRUMENT_TYPE_BUCKETS as readonly string[]).indexOf(key);
    return index < 0 ? INSTRUMENT_TYPE_BUCKETS.length : index;
  };
  return list.sort((a, b) => order(a.key) - order(b.key));
}

// ---------------------------------------------------------------------------
// Sorting
// ---------------------------------------------------------------------------

/**
 * Sort keys on the underlying numbers. Decimal strings compare exactly; unknowns (null) sort
 * last in both directions. An unpriced open row's value, weight and unrealised are unknown
 * (the DTO carries 0 for them, which is not a genuine zero). A closed row's 0 is a known zero.
 */
export const SORT_ACCESSORS: Record<SortKey, SortAccessor<HoldingRow>> = {
  name: (r) => r.name,
  account: (r) => r.accountName,
  irr: (r) => r.irr.value,
  value: (r) => (isUnpriced(r) ? null : decimalKey(r.value)),
  weight: (r) => (isUnpriced(r) ? null : r.weight),
  unrealised: (r) => (isUnpriced(r) ? null : decimalKey(r.unrealised)),
  unrealisedPct: (r) => r.unrealisedPct,
  periodReturn: (r) => decimalKey(r.periodTotalReturn),
  quantity: (r) => decimalKey(r.quantity),
  // Cross-currency prices compare on one unit's base-currency equivalent.
  price: (r) => decimalKey(r.priceBase),
  priceDate: (r) => r.priceDate,
  averageCost: (r) => decimalKey(r.averageCost)
};

/** Identity then account: the stable tie-break for every column. */
export function rowTieBreak(row: Pick<HoldingRow, "name" | "symbol" | "accountName" | "key">): string {
  return `${row.name}\u0001${row.symbol ?? ""}\u0001${row.accountName}\u0001${row.key}`;
}

export function sortHoldingRows(rows: readonly HoldingRow[], key: SortKey, direction: SortDirection): HoldingRow[] {
  return sortRows(rows, SORT_ACCESSORS[key], direction, rowTieBreak);
}

// ---------------------------------------------------------------------------
// Column sets
// ---------------------------------------------------------------------------

export type ColumnKey = SortKey | "sparkline";

export type ColumnSpec = {
  key: ColumnKey;
  label: string;
  sortable: boolean;
  align: "left" | "right";
  /** Explains the sort basis in the header's title. */
  title?: string;
};

const IDENTITY: ColumnSpec[] = [
  { key: "name", label: "Holding", sortable: true, align: "left" },
  { key: "account", label: "Account", sortable: true, align: "right" }
];

/** Returns set: identity, account, holding IRR first among the returns, then values. */
export const RETURN_COLUMNS: readonly ColumnSpec[] = [
  ...IDENTITY,
  { key: "irr", label: "Holding IRR", sortable: true, align: "right", title: "Money-weighted return for the selected period, in pounds" },
  { key: "value", label: "Value", sortable: true, align: "right" },
  { key: "weight", label: "Weight", sortable: true, align: "right", title: "Share of total portfolio value, cash included" },
  { key: "unrealised", label: "Unrealised", sortable: true, align: "right", title: "Closing value less remaining book cost" },
  { key: "unrealisedPct", label: "Unrealised %", sortable: true, align: "right", title: "Unrealised gain divided by remaining book cost" },
  { key: "periodReturn", label: "Total return", sortable: true, align: "right", title: "Selected period: realised, change in unrealised and income, in pounds" },
  { key: "sparkline", label: "1Y price", sortable: false, align: "right", title: "Trailing-year quote path, price only, on its own scale" }
];

/** Valuation set: identity, account, quantity, native price and date, value, weight, average cost, IRR. */
export const VALUATION_COLUMNS: readonly ColumnSpec[] = [
  ...IDENTITY,
  { key: "quantity", label: "Quantity", sortable: true, align: "right" },
  {
    key: "price",
    label: "Last price",
    sortable: true,
    align: "right",
    title: "Shown in the quotation currency; sorted by the GBP equivalent of one unit"
  },
  { key: "priceDate", label: "Quote date", sortable: true, align: "right" },
  { key: "value", label: "Value", sortable: true, align: "right" },
  { key: "weight", label: "Weight", sortable: true, align: "right", title: "Share of total portfolio value, cash included" },
  { key: "averageCost", label: "Average cost", sortable: true, align: "right", title: "Remaining book cost per unit, in pounds" },
  { key: "irr", label: "Holding IRR", sortable: true, align: "right", title: "Money-weighted return for the selected period, in pounds" }
];

export function columnsFor(set: ColumnSet): readonly ColumnSpec[] {
  return set === "valuation" ? VALUATION_COLUMNS : RETURN_COLUMNS;
}

/** The sort in effect: a key the visible column set lacks falls back to value, descending. */
export function effectiveSort(state: Pick<RegisterState, "sort" | "direction" | "columns">): { key: SortKey; direction: SortDirection } {
  const visible = columnsFor(state.columns).some((c) => c.sortable && c.key === state.sort);
  return visible ? { key: state.sort, direction: state.direction } : { key: DEFAULT_SORT, direction: "desc" };
}
