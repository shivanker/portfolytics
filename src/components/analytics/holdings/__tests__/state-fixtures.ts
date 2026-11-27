/**
 * Page and row states the demo ledger does not contain, derived from the demo fixtures for
 * the holdings tests: an open position with no usable price, an undefined holding IRR, the
 * not-built and empty-scope queries. Test-only; nothing here reaches the services.
 */
import { demoHoldingDetail, demoHoldingsFor, demoQuery } from "@/lib/analytics/fixtures/demo";
import type { HoldingDetail, HoldingRow, HoldingsData } from "@/lib/analytics/types";

const all = demoHoldingsFor("ALL");

export function rowBySymbol(symbol: string, data: HoldingsData = all): HoldingRow {
  const row = data.rows.find((r) => r.symbol === symbol);
  if (!row) throw new Error(`no demo row ${symbol}`);
  return row;
}

/** An open position the valuation could not price: value carried as 0 and flagged UNPRICED. */
export const unpricedRow: HoldingRow = {
  ...rowBySymbol("CRM"),
  key: "demo-acc-ibkr-gia:demo-ins-unpriced",
  instrumentId: "demo-ins-unpriced",
  name: "Unlisted Holdings plc",
  symbol: "UNLH",
  priceSource: "UNPRICED",
  price: null,
  priceBase: null,
  priceDate: null,
  value: "0.00",
  weight: null,
  unrealised: "0.00",
  unrealisedPct: null,
  sparkline: null,
  irr: { value: null, annualised: true, basis: "MWR", status: "NO_SIGN_CHANGE", window: null, estimated: false }
};

/** An open, priced position whose IRR is undefined (too short a window). */
export const undefinedIrrRow: HoldingRow = {
  ...rowBySymbol("ISAG"),
  key: "demo-acc-pension:demo-ins-short",
  instrumentId: "demo-ins-short",
  name: "Brand New Fund",
  symbol: "BNEW",
  irr: { value: null, annualised: false, basis: "MWR", status: "INSUFFICIENT_DATA", window: null, estimated: false }
};

export const holdingsWithGaps: HoldingsData = { ...demoHoldingsFor("OPEN"), rows: [...demoHoldingsFor("OPEN").rows, unpricedRow, undefinedIrrRow] };

export const holdingsNotBuilt: HoldingsData = { ...demoHoldingsFor("OPEN"), query: { ...demoQuery, run: null }, rows: [] };

export const holdingsEmptyScope: HoldingsData = {
  ...demoHoldingsFor("OPEN"),
  query: { ...demoQuery, accountIds: [], scope: { kind: "accounts", value: null, empty: true }, scopeLabel: "No matching accounts" },
  rows: []
};

/** NVIDIA with no usable price at the end and an undefined IRR. */
export const unpricedDetail: HoldingDetail = {
  ...demoHoldingDetail,
  summary: {
    ...demoHoldingDetail.summary,
    lastPrice: null,
    irr: { value: null, annualised: true, basis: "MWR", status: "NO_ROOT", window: null, estimated: false }
  }
};
