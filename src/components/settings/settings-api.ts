/**
 * Client calls behind the Settings additions. Pure helpers plus thin fetch wrappers that
 * never throw: every failure comes back as a message the panel can show.
 *
 * Routes (TECH_PLAN 7.4):
 * - `PATCH /api/accounts/[accountId]` `{ accountType }` (this package).
 * - `PUT /api/analytics/settings` `{ defaultBenchmark?, concentrationThreshold?, timeZone? }`
 *   (WP3): `defaultBenchmark` is a `Benchmark.code`, `concentrationThreshold` a fraction
 *   (0.1 = 10%), `timeZone` an IANA zone. Only changed fields are sent.
 * - `GET /api/market-data/links` and `PUT /api/market-data/links` (instrument in the body) with
 *   `{ symbol }` or `{ noMarketData: true }` (WP1/WP3, ADMIN only).
 */
import { D } from "@/lib/decimal";
import type { AccountType, MarketLinkStatus } from "@/lib/analytics/types";

export type Result = { ok: true; body: unknown } | { ok: false; status: number | null; message: string };

async function errorText(response: Response): Promise<string | null> {
  try {
    const body = (await response.json()) as { error?: unknown };
    return typeof body.error === "string" && body.error.trim() ? body.error : null;
  } catch {
    return null;
  }
}

/** Sends a JSON request; maps 401, 403, 404, 4xx and 5xx to plain messages. */
export async function sendJson(
  url: string,
  init: { method: string; body?: unknown },
  messages: { notFound: string; failed: string },
  fetchImpl: typeof fetch = fetch
): Promise<Result> {
  let response: Response;
  try {
    response = await fetchImpl(url, {
      method: init.method,
      headers: init.body === undefined ? undefined : { "Content-Type": "application/json" },
      body: init.body === undefined ? undefined : JSON.stringify(init.body)
    });
  } catch {
    return { ok: false, status: null, message: "Couldn’t reach Portfolytics. Check your connection and try again." };
  }
  if (response.ok) {
    let body: unknown = null;
    try {
      body = await response.json();
    } catch {
      body = null;
    }
    return { ok: true, body };
  }
  if (response.status === 401) return { ok: false, status: 401, message: "Your session has ended. Sign in again, then retry." };
  if (response.status === 403) return { ok: false, status: 403, message: "Only an administrator can change this." };
  if (response.status === 404) return { ok: false, status: 404, message: messages.notFound };
  const text = await errorText(response);
  if (response.status < 500 && text) return { ok: false, status: response.status, message: text };
  return { ok: false, status: response.status, message: messages.failed };
}

// ---------------------------------------------------------------------------
// Account wrappers
// ---------------------------------------------------------------------------

export const WRAPPER_OPTIONS: ReadonlyArray<{ value: AccountType; label: string }> = [
  { value: "ISA", label: "ISA" },
  { value: "GIA", label: "GIA (general investment account)" },
  { value: "PENSION", label: "Pension" },
  { value: "EQUITY_COMP", label: "Equity compensation" },
  { value: "OTHER", label: "Other" }
];

export function patchAccountWrapper(accountId: string, accountType: AccountType, fetchImpl?: typeof fetch): Promise<Result> {
  return sendJson(
    `/api/accounts/${encodeURIComponent(accountId)}`,
    { method: "PATCH", body: { accountType } },
    { notFound: "This account no longer exists or isn’t yours. Reload the page.", failed: "Couldn’t save the wrapper. Try again." },
    fetchImpl
  );
}

// ---------------------------------------------------------------------------
// Analytics settings
// ---------------------------------------------------------------------------

export type AnalyticsSettingsValues = { defaultBenchmark: string; thresholdPercent: string; timeZone: string };
export type AnalyticsSettingsBody = { defaultBenchmark?: string; concentrationThreshold?: number; timeZone?: string };

/** A threshold typed in percent: a number above 0 and at most 100, up to two decimals. */
export function parseThresholdPercent(input: string): { ok: true; fraction: number } | { ok: false; message: string } {
  const text = input.trim();
  if (!/^\d+(\.\d{1,2})?$/.test(text)) return { ok: false, message: "Enter a percentage such as 10 or 12.5." };
  const pct = D(text);
  if (pct.lte(0) || pct.gt(100)) return { ok: false, message: "Choose a threshold above 0% and at most 100%." };
  return { ok: true, fraction: pct.div(100).toNumber() };
}

/** "0.1" or 0.1 → "10"; "0.125" → "12.5". */
export function thresholdToPercent(fraction: string | number): string {
  return D(fraction).mul(100).toDecimalPlaces(2).toString();
}

export function isValidTimeZone(zone: string): boolean {
  try {
    new Intl.DateTimeFormat("en-GB", { timeZone: zone });
    return zone.trim().length > 0;
  } catch {
    return false;
  }
}

/** The PUT body: only fields that changed, validated. */
export function settingsBody(
  saved: AnalyticsSettingsValues,
  draft: AnalyticsSettingsValues
): { ok: true; body: AnalyticsSettingsBody } | { ok: false; field: keyof AnalyticsSettingsValues; message: string } {
  const body: AnalyticsSettingsBody = {};
  if (draft.defaultBenchmark !== saved.defaultBenchmark) body.defaultBenchmark = draft.defaultBenchmark;
  if (draft.thresholdPercent.trim() !== saved.thresholdPercent) {
    const parsed = parseThresholdPercent(draft.thresholdPercent);
    if (!parsed.ok) return { ok: false, field: "thresholdPercent", message: parsed.message };
    if (!D(draft.thresholdPercent.trim()).eq(D(saved.thresholdPercent))) body.concentrationThreshold = parsed.fraction;
  }
  if (draft.timeZone !== saved.timeZone) {
    if (!isValidTimeZone(draft.timeZone)) return { ok: false, field: "timeZone", message: "Choose a time zone from the list." };
    body.timeZone = draft.timeZone;
  }
  return { ok: true, body };
}

export function putAnalyticsSettings(body: AnalyticsSettingsBody, fetchImpl?: typeof fetch): Promise<Result> {
  return sendJson(
    "/api/analytics/settings",
    { method: "PUT", body },
    { notFound: "Analytics settings can’t be saved on this server yet. Your choices are kept on this page.", failed: "Couldn’t save the analytics settings. Try again." },
    fetchImpl
  );
}

// ---------------------------------------------------------------------------
// Market data links (ADMIN)
// ---------------------------------------------------------------------------

export type MarketLinkRow = {
  instrumentId: string;
  name: string;
  ledgerSymbol: string | null;
  status: MarketLinkStatus | "NONE" | string;
  listing: string | null;
  method: string | null;
  checkedAt: string | null;
  note: string | null;
};

export const LINK_STATUS_LABELS: Record<string, string> = {
  RESOLVED: "Resolved",
  RESOLVED_UNVERIFIED: "Resolved, unverified",
  MANUAL: "Manual link",
  NO_MARKET_DATA: "No market data",
  UNRESOLVED: "Unresolved",
  PRICE_CHECK_FAILED: "Price check failed",
  NONE: "Not checked yet"
};

function str(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value : null;
}

/**
 * Accepts `{ links: [...] }` or a bare array. Each item needs `instrumentId`. The route
 * (`listMarketLinks`) nests the link fields under `link` and the listing under
 * `listing: { symbol }`; flat fields and `marketSymbol` are accepted too.
 */
export function normaliseLinks(json: unknown): MarketLinkRow[] {
  const list = Array.isArray(json) ? json : json && typeof json === "object" && Array.isArray((json as { links?: unknown }).links) ? (json as { links: unknown[] }).links : [];
  const rows: MarketLinkRow[] = [];
  for (const raw of list) {
    if (!raw || typeof raw !== "object") continue;
    const item = raw as Record<string, unknown>;
    const instrument = (item.instrument && typeof item.instrument === "object" ? item.instrument : {}) as Record<string, unknown>;
    const instrumentId = str(item.instrumentId) ?? str(instrument.id);
    if (!instrumentId) continue;
    const market = item.marketSymbol;
    const link = (item.link && typeof item.link === "object" ? item.link : {}) as Record<string, unknown>;
    const nested = (item.listing && typeof item.listing === "object" ? item.listing : {}) as Record<string, unknown>;
    const flatListing = typeof market === "string" ? str(market) : market && typeof market === "object" ? str((market as Record<string, unknown>).symbol) : str(item.listingSymbol);
    const listing = flatListing ?? str(nested.symbol);
    rows.push({
      instrumentId,
      name: str(item.name) ?? str(item.instrumentName) ?? str(instrument.name) ?? instrumentId,
      ledgerSymbol: str(item.symbol) ?? str(item.ledgerSymbol) ?? str(instrument.symbol),
      status: str(item.status) ?? str(link.status) ?? "NONE",
      listing,
      method: str(item.method) ?? str(link.method),
      checkedAt: str(item.checkedAt) ?? str(link.checkedAt),
      note: str(item.note) ?? str(link.note)
    });
  }
  return rows.sort((a, b) => a.name.localeCompare(b.name, "en-GB", { sensitivity: "base" }));
}

export async function fetchMarketLinks(fetchImpl: typeof fetch = fetch): Promise<{ ok: true; links: MarketLinkRow[] } | { ok: false; status: number | null; message: string }> {
  const result = await sendJson(
    "/api/market-data/links",
    { method: "GET" },
    { notFound: "The market-data service isn’t available on this server yet.", failed: "Couldn’t load market-data links. Try again." },
    fetchImpl
  );
  return result.ok ? { ok: true, links: normaliseLinks(result.body) } : result;
}

/** Yahoo-style listing symbols: VWRP.L, ^FTSE, GBPUSD=X, BRK-B. */
export function validateListingSymbol(input: string): { ok: true; symbol: string } | { ok: false; message: string } {
  const symbol = input.trim();
  if (!symbol) return { ok: false, message: "Enter the listing symbol, for example VWRP.L." };
  if (symbol.length > 32 || !/^[A-Za-z0-9.^=\-]+$/.test(symbol)) return { ok: false, message: "Use letters, digits and . ^ = - only, as the market-data provider spells it." };
  return { ok: true, symbol };
}

/** The instrument goes in the body, never the URL (review finding 12). */
export function putMarketLink(instrumentId: string, body: { symbol: string } | { noMarketData: true }, fetchImpl?: typeof fetch): Promise<Result> {
  return sendJson(
    "/api/market-data/links",
    { method: "PUT", body: { instrumentId, ...body } },
    { notFound: "Manual links can’t be saved on this server yet, or the instrument no longer exists.", failed: "Couldn’t save the link. Try again." },
    fetchImpl
  );
}
