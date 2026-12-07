/**
 * Demo fixtures for every analytics page DTO (WP0; WP4 owns this file after merge).
 *
 * Synthetic data only: invented trades on seeded random price paths. Nothing here comes from
 * a real ledger. Every figure is derived from one small synthetic ledger, so the totals tie
 * out the way the real services must (weights sum to 1, value = reference + gain, the
 * waterfall and the attribution add up, months sum to years); see
 * `__tests__/demo-fixtures.test.ts`.
 *
 * Scope: all five demo accounts, period ALL (17 Aug 2020 to 20 Nov 2026), benchmark FTSE
 * All-World. The services stub serves these objects whatever query it receives.
 *
 * The XIRR and TWR code below is a compact fixture helper, not the production maths (WP3).
 */
import { D, Decimal } from "@/lib/decimal";
import { addDays, addMonths, daysBetween, endOfMonth, startOfMonth } from "@/lib/analytics/dates";
import { toStatFloat } from "@/lib/analytics/math/boundary";
import { isMarketPriced } from "@/lib/analytics/math/estimates";
import { dayFactor } from "@/lib/analytics/math/twr";
import type {
  AccountType,
  AllocationMember,
  AllocationSlice,
  AnalyticsFilters,
  BenchmarkCoverage,
  ClassificationEditorRow,
  ClassificationField,
  ClassificationSource,
  ContributionBucket,
  DecimalString,
  Dimension,
  DiversificationData,
  FlowMarker,
  HoldingDetail,
  HoldingPerformanceRow,
  HoldingRow,
  HoldingsData,
  InstrumentTypeBucket,
  LiveMark,
  LiveQuoteMark,
  LiveRateMark,
  LocalDate,
  MoverRow,
  OverviewData,
  PerformanceData,
  PeriodRow,
  PointQuality,
  PriceSource,
  ResolvedClassification,
  ResolvedQuery,
  ReturnFigure,
  ReturnStatus,
  Sparkline,
  TreemapNode,
  TrustSummary,
  ValuationIssueSummary
} from "@/lib/analytics/types";
import { DIMENSIONS, PRICE_SOURCES } from "@/lib/analytics/types";

// ---------------------------------------------------------------------------
// Calendar
// ---------------------------------------------------------------------------

export const DEMO_INCEPTION: LocalDate = "2020-08-17";
export const DEMO_VALUATION_DATE: LocalDate = "2026-11-20";
const LATEST_PRICE_DATE: LocalDate = "2026-11-19";
const BUILT_AT = "2026-11-20T06:42:10.000Z";
const RUN_ID = "demo-run-20261120";
const PATH_START: LocalDate = "2020-07-01";
const PATH_DAYS = daysBetween(PATH_START, DEMO_VALUATION_DATE) + 1;

function dayIndex(d: LocalDate): number {
  const i = daysBetween(PATH_START, d);
  if (i < 0 || i >= PATH_DAYS) throw new RangeError(`demo date out of range: ${d}`);
  return i;
}

function weekday(d: LocalDate): number {
  return new Date(`${d}T00:00:00Z`).getUTCDay();
}

/** Trading days: weekdays, except the valuation date (its prices are the previous close). */
const TRADING = Array.from({ length: PATH_DAYS }, (_, i) => {
  const d = addDays(PATH_START, i);
  const w = weekday(d);
  return w !== 0 && w !== 6 && d !== DEMO_VALUATION_DATE;
});

// ---------------------------------------------------------------------------
// Seeded randomness and price paths
// ---------------------------------------------------------------------------

function mulberry32(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function normals(seed: number): () => number {
  const next = mulberry32(seed);
  return () => {
    const u = Math.max(next(), 1e-12);
    const v = next();
    return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
  };
}

type Waypoint = readonly [LocalDate, number];

/**
 * A daily price path (today's share units) through hand-set waypoints: a Brownian bridge in
 * log space between consecutive waypoints, with annualised volatility sigma, flat on
 * non-trading days, before the first waypoint, and after the last one.
 */
function waypointPath(seed: number, waypoints: readonly Waypoint[], sigma: number): Float64Array {
  const z = normals(seed);
  const path = new Float64Array(PATH_DAYS);
  const vol = sigma / Math.sqrt(252);
  const points = [...waypoints].sort(([a], [b]) => (a < b ? -1 : 1));
  path.fill(points[0][1]);
  for (let w = 0; w + 1 < points.length; w++) {
    const [fromDate, fromPrice] = points[w];
    const [toDate, toPrice] = points[w + 1];
    const i0 = Math.max(0, daysBetween(PATH_START, fromDate));
    const i1 = Math.min(PATH_DAYS - 1, daysBetween(PATH_START, toDate));
    const walk: number[] = [];
    const steps: number[] = [];
    let level = 0;
    let k = 0;
    for (let i = i0; i <= i1; i++) {
      if (i > i0 && TRADING[i]) {
        level += z();
        k += 1;
      }
      walk.push(level);
      steps.push(k);
    }
    const total = k || 1;
    const drift = Math.log(toPrice / fromPrice);
    for (let i = i0; i <= i1; i++) {
      const j = i - i0;
      const frac = steps[j] / total;
      path[i] = fromPrice * Math.exp(drift * frac + vol * (walk[j] - level * frac));
    }
  }
  const last = points[points.length - 1];
  for (let i = Math.max(0, daysBetween(PATH_START, last[0])); i < PATH_DAYS; i++) path[i] = last[1];
  return path;
}

const USD_PER_GBP = waypointPath(71, [["2020-07-01", 1.25], ["2021-05-31", 1.42], ["2022-09-26", 1.07], ["2023-07-14", 1.31], ["2023-10-03", 1.21], ["2024-09-30", 1.34], ["2025-01-13", 1.22], ["2025-07-01", 1.37], ["2026-11-20", 1.31]], 0.06);
/** VWRP.L in GBP: the default benchmark proxy, also held in the demo pension account. */
const VWRP_WAYPOINTS: readonly Waypoint[] = [["2020-07-01", 72], ["2020-12-31", 80], ["2021-12-31", 98], ["2022-09-30", 86], ["2022-12-31", 90], ["2023-12-31", 100], ["2024-12-31", 120], ["2025-04-08", 105], ["2025-12-31", 128], ["2026-11-20", 136]];
const BENCHMARK_PATH = waypointPath(17, VWRP_WAYPOINTS, 0.12);

function usdPerGbp(d: LocalDate): Decimal {
  return D(USD_PER_GBP[dayIndex(d)].toFixed(6));
}

/** Base (GBP) per one major unit of `currency` on `d`. */
function fxBase(currency: Currency, d: LocalDate): Decimal {
  return currency === "USD" ? D(1).div(usdPerGbp(d)).toDecimalPlaces(10) : D(1);
}

function benchmarkClose(d: LocalDate): Decimal {
  return D(BENCHMARK_PATH[dayIndex(d)].toFixed(4));
}

// ---------------------------------------------------------------------------
// Synthetic accounts and instruments
// ---------------------------------------------------------------------------

type Currency = "USD" | "GBP" | "GBX";
type Funding = "roundup" | "cashless" | "explicit";

type DemoAccount = {
  id: string;
  name: string;
  wrapper: AccountType;
  broker: { slug: string; name: string };
  currency: string;
  archived: boolean;
  funding: Funding;
  /** USD sales and dividends stay in USD cash (multi-currency broker). */
  usdCash: boolean;
  fxFeeRate: number; // on USD trades, of the GBP value
  commissionUsd: number;
  /** The broker's statements carry ending positions and cash: broker evidence, external ids. */
  brokerEvidence: boolean;
};

const ACCOUNTS: DemoAccount[] = [
  { id: "demo-acc-t212-isa", name: "Trading 212 ISA", wrapper: "ISA", broker: { slug: "trading212", name: "Trading 212" }, currency: "GBP", archived: false, funding: "roundup", usdCash: false, fxFeeRate: 0.0015, commissionUsd: 0, brokerEvidence: true },
  { id: "demo-acc-ibkr-gia", name: "IBKR GIA", wrapper: "GIA", broker: { slug: "interactive-brokers", name: "Interactive Brokers" }, currency: "GBP", archived: false, funding: "roundup", usdCash: true, fxFeeRate: 0, commissionUsd: 1, brokerEvidence: true },
  { id: "demo-acc-pension", name: "Workplace pension", wrapper: "PENSION", broker: { slug: "workplace-pension", name: "Workplace pension" }, currency: "GBP", archived: false, funding: "cashless", usdCash: false, fxFeeRate: 0, commissionUsd: 0, brokerEvidence: false },
  { id: "demo-acc-schwab-rsu", name: "Schwab equity comp", wrapper: "EQUITY_COMP", broker: { slug: "schwab", name: "Charles Schwab" }, currency: "USD", archived: false, funding: "cashless", usdCash: true, fxFeeRate: 0, commissionUsd: 0, brokerEvidence: false },
  { id: "demo-acc-freetrade-gia", name: "Freetrade GIA", wrapper: "GIA", broker: { slug: "freetrade", name: "Freetrade" }, currency: "GBP", archived: true, funding: "explicit", usdCash: false, fxFeeRate: 0.0099, commissionUsd: 0, brokerEvidence: false }
];
const [T212, IBKR, PENSION, SCHWAB, FREETRADE] = ACCOUNTS.map((a) => a.id);
const accountById = new Map(ACCOUNTS.map((a) => [a.id, a]));

type Classified = { value: string; source: ClassificationSource };

type DemoInstrument = {
  id: string;
  name: string;
  symbol: string;
  isin: string | null;
  currency: Currency;
  classification: ResolvedClassification;
  supplied?: Partial<Record<ClassificationField, Classified>>; // the non-override values where a user override applies
  override?: Partial<Record<ClassificationField, string>>;
  path: Float64Array; // today's (post-split) units
  split?: { date: LocalDate; ratio: number };
  dividendYield?: number;
  dividendFrom?: LocalDate;
  /** Estimated pricing: carried from the last trade, or interpolated (delisted). */
  estimate?: "TRADE_CARRIED" | "TRADE_INTERPOLATED";
  delistedAfter?: LocalDate;
  market: HoldingDetail["instrument"]["market"];
};

function cls(
  assetClass: string,
  vehicle: string,
  sector: string,
  region: string,
  country = "",
  sources: Partial<Record<ClassificationField, ClassificationSource>> = {}
): ResolvedClassification {
  const stock = vehicle === "STOCK";
  return {
    assetClass: { value: assetClass, source: sources.assetClass ?? (stock ? "provider" : "seed") },
    vehicle: { value: vehicle, source: sources.vehicle ?? (stock ? "provider" : "seed") },
    sector: { value: sector, source: sources.sector ?? "seed" },
    region: { value: region, source: sources.region ?? (stock ? "heuristic" : "seed") },
    country: { value: country, source: country ? sources.country ?? "seed" : "none" }
  };
}

function listed(symbol: string, quoteCurrency: Currency, inferred = false): HoldingDetail["instrument"]["market"] {
  return { status: "RESOLVED", symbol, quoteCurrency, currencyInferred: inferred };
}

let seedCounter = 100;
function inst(spec: Omit<DemoInstrument, "path"> & { waypoints: readonly Waypoint[]; sigma: number }): DemoInstrument {
  seedCounter += 7;
  const { waypoints, sigma, ...rest } = spec;
  return { ...rest, path: rest.id === "demo-ins-vwrp" ? BENCHMARK_PATH : waypointPath(seedCounter, waypoints, sigma) };
}

const INSTRUMENTS: DemoInstrument[] = [
  inst({ id: "demo-ins-nvda", name: "NVIDIA", symbol: "NVDA", isin: "US67066G1040", currency: "USD", classification: cls("EQUITY", "STOCK", "INFORMATION_TECHNOLOGY", "US"), waypoints: [["2020-07-01", 10], ["2021-11-29", 33], ["2022-10-14", 11.5], ["2023-08-25", 47], ["2024-06-20", 135], ["2025-04-07", 95], ["2026-01-15", 185], ["2026-11-20", 150]], sigma: 0.5, split: { date: "2024-06-10", ratio: 10 }, dividendYield: 0.0003, market: listed("NVDA", "USD") }),
  inst({ id: "demo-ins-msft", name: "Microsoft", symbol: "MSFT", isin: "US5949181045", currency: "USD", classification: cls("EQUITY", "STOCK", "INFORMATION_TECHNOLOGY", "US"), waypoints: [["2020-07-01", 205], ["2021-11-19", 343], ["2022-11-03", 214], ["2023-07-18", 359], ["2024-07-05", 467], ["2025-04-08", 355], ["2025-10-28", 540], ["2026-11-20", 505]], sigma: 0.27, dividendYield: 0.008, market: listed("MSFT", "USD") }),
  inst({ id: "demo-ins-amzn", name: "Amazon", symbol: "AMZN", isin: "US0231351067", currency: "USD", classification: cls("EQUITY", "STOCK", "CONSUMER_DISCRETIONARY", "US"), waypoints: [["2020-07-01", 150], ["2021-07-08", 185], ["2022-03-01", 152], ["2022-12-28", 83], ["2024-07-08", 200], ["2025-04-08", 172], ["2026-02-03", 240], ["2026-11-20", 228]], sigma: 0.35, market: listed("AMZN", "USD") }),
  inst({ id: "demo-ins-aapl", name: "Apple", symbol: "AAPL", isin: "US0378331005", currency: "USD", classification: cls("EQUITY", "STOCK", "INFORMATION_TECHNOLOGY", "US"), waypoints: [["2020-07-01", 91], ["2021-12-28", 180], ["2022-03-01", 165], ["2023-01-03", 125], ["2024-01-02", 185], ["2024-12-26", 255], ["2025-04-08", 172], ["2026-11-20", 268]], sigma: 0.28, dividendYield: 0.005, market: listed("AAPL", "USD") }),
  inst({ id: "demo-ins-avgo", name: "Broadcom", symbol: "AVGO", isin: "US11135F1012", currency: "USD", classification: cls("EQUITY", "STOCK", "INFORMATION_TECHNOLOGY", "US"), waypoints: [["2020-07-01", 30], ["2021-12-28", 66], ["2022-06-01", 52], ["2022-10-13", 42], ["2023-10-02", 85], ["2024-12-16", 240], ["2025-04-07", 145], ["2026-11-20", 340]], sigma: 0.38, dividendYield: 0.012, market: listed("AVGO", "USD") }),
  inst({ id: "demo-ins-googl", name: "Alphabet", symbol: "GOOGL", isin: "US02079K3059", currency: "USD", classification: cls("EQUITY", "STOCK", "COMMUNICATION_SERVICES", "US"), waypoints: [["2020-07-01", 72], ["2021-11-18", 148], ["2022-11-03", 85], ["2023-12-28", 140], ["2024-07-10", 190], ["2025-04-08", 148], ["2026-11-20", 285]], sigma: 0.3, dividendYield: 0.004, dividendFrom: "2024-06-01", market: listed("GOOGL", "USD") }),
  inst({ id: "demo-ins-amd", name: "Advanced Micro Devices", symbol: "AMD", isin: "US0079031078", currency: "USD", classification: cls("EQUITY", "STOCK", "INFORMATION_TECHNOLOGY", "US"), waypoints: [["2020-07-01", 52], ["2021-11-29", 155], ["2022-10-13", 56], ["2024-03-07", 210], ["2025-04-08", 85], ["2025-10-29", 250], ["2026-11-20", 225]], sigma: 0.5, market: listed("AMD", "USD") }),
  inst({ id: "demo-ins-tsm", name: "Taiwan Semiconductor", symbol: "TSM", isin: "US8740391003", currency: "USD", classification: cls("EQUITY", "STOCK", "INFORMATION_TECHNOLOGY", "EMERGING", "TW", { region: "seed" }), waypoints: [["2020-07-01", 63], ["2021-02-16", 140], ["2022-10-24", 60], ["2024-07-10", 185], ["2025-04-07", 145], ["2026-11-20", 290]], sigma: 0.36, dividendYield: 0.014, market: listed("TSM", "USD") }),
  inst({ id: "demo-ins-crm", name: "Salesforce", symbol: "CRM", isin: "US79466L3024", currency: "USD", classification: cls("EQUITY", "STOCK", "INFORMATION_TECHNOLOGY", "US"), waypoints: [["2020-07-01", 190], ["2021-11-08", 305], ["2022-12-28", 128], ["2024-03-01", 315], ["2025-04-08", 240], ["2026-11-20", 245]], sigma: 0.34, dividendYield: 0.006, dividendFrom: "2024-04-01", market: listed("CRM", "USD") }),
  inst({ id: "demo-ins-vuag", name: "Vanguard S&P 500", symbol: "VUAG", isin: "IE00BFMXXD54", currency: "GBP", classification: cls("EQUITY", "ETF", "DIVERSIFIED", "US"), waypoints: [["2020-07-01", 47], ["2021-12-29", 70], ["2022-10-12", 62], ["2023-12-29", 75], ["2024-12-06", 98], ["2025-04-08", 82], ["2026-11-20", 106]], sigma: 0.16, market: listed("VUAG.L", "GBP") }),
  inst({ id: "demo-ins-iitu", name: "iShares S&P 500 IT", symbol: "IITU", isin: "IE00B3WJKG14", currency: "GBX", classification: cls("EQUITY", "ETF", "INFORMATION_TECHNOLOGY", "US"), waypoints: [["2020-07-01", 1050], ["2021-12-28", 1700], ["2022-10-13", 1300], ["2023-12-28", 1850], ["2024-12-16", 2600], ["2025-04-08", 2050], ["2026-11-20", 2900]], sigma: 0.24, market: listed("IITU.L", "GBX") }),
  inst({ id: "demo-ins-cndx", name: "iShares Nasdaq 100", symbol: "CNDX", isin: "IE00B53SZB19", currency: "USD", classification: cls("EQUITY", "ETF", "DIVERSIFIED", "US"), waypoints: [["2020-07-01", 640], ["2021-11-19", 1000], ["2022-10-13", 680], ["2023-12-28", 1000], ["2024-12-16", 1300], ["2025-04-08", 1100], ["2026-11-20", 1520]], sigma: 0.22, market: listed("CNDX.L", "USD") }),
  inst({ id: "demo-ins-sgln", name: "iShares Physical Gold", symbol: "SGLN", isin: "IE00B4ND3602", currency: "GBX", classification: cls("COMMODITY", "ETC", "PRECIOUS_METALS", "GLOBAL"), waypoints: [["2020-07-01", 2950], ["2021-03-08", 2600], ["2022-09-28", 2900], ["2023-10-06", 3100], ["2024-10-30", 3900], ["2025-04-22", 4600], ["2026-11-20", 5600]], sigma: 0.14, market: listed("SGLN.L", "GBX") }),
  inst({ id: "demo-ins-iind", name: "iShares MSCI India", symbol: "IIND", isin: "IE00BZCQB185", currency: "GBX", classification: cls("EQUITY", "ETF", "DIVERSIFIED", "EMERGING", "IN"), waypoints: [["2020-07-01", 420], ["2021-12-28", 600], ["2022-06-17", 540], ["2023-12-28", 640], ["2024-09-26", 800], ["2025-03-03", 690], ["2026-11-20", 760]], sigma: 0.2, market: listed("NDIA.L", "GBX") }),
  inst({ id: "demo-ins-cmop", name: "Invesco Commodity Composite", symbol: "CMOP", isin: "IE00BD6FTQ80", currency: "USD", classification: cls("COMMODITY", "ETF", "COMMODITIES", "GLOBAL"), waypoints: [["2020-07-01", 18], ["2022-06-08", 32], ["2023-06-01", 26], ["2024-06-03", 28], ["2025-06-02", 27], ["2026-11-20", 29]], sigma: 0.18, market: listed("CMOP.L", "USD") }),
  inst({ id: "demo-ins-vwrp", name: "Vanguard FTSE All-World", symbol: "VWRP", isin: "IE00BK5BQT80", currency: "GBP", classification: cls("EQUITY", "ETF", "DIVERSIFIED", "GLOBAL"), waypoints: VWRP_WAYPOINTS, sigma: 0.14, market: listed("VWRP.L", "GBP") }),
  inst({ id: "demo-ins-vukg", name: "Vanguard FTSE 100", symbol: "VUKG", isin: "IE00BFMXYP42", currency: "GBP", classification: cls("EQUITY", "ETF", "DIVERSIFIED", "UK"), waypoints: [["2020-07-01", 25], ["2021-12-31", 31], ["2022-12-30", 33], ["2023-12-29", 34], ["2024-12-31", 37], ["2025-12-31", 43], ["2026-11-20", 45]], sigma: 0.13, market: listed("VUKG.L", "GBP") }),
  inst({ id: "demo-ins-ihcu", name: "iShares World Health Care", symbol: "IHCU", isin: "IE00BJ5JNY98", currency: "GBP", classification: cls("EQUITY", "ETF", "HEALTH_CARE", "GLOBAL"), waypoints: [["2020-07-01", 5.8], ["2021-12-31", 7.6], ["2022-12-30", 7.3], ["2023-12-29", 7.4], ["2024-08-30", 8.3], ["2025-04-08", 7], ["2026-11-20", 7.6]], sigma: 0.15, market: listed("IHCU.L", "GBP") }),
  inst({ id: "demo-ins-isag", name: "iShares Agribusiness", symbol: "ISAG", isin: "IE00B6R52143", currency: "GBP", classification: cls("EQUITY", "ETF", "CONSUMER_STAPLES", "GLOBAL"), waypoints: [["2020-07-01", 25], ["2022-04-20", 40], ["2023-12-29", 33], ["2024-12-31", 31], ["2026-11-20", 34]], sigma: 0.17, market: listed("ISAG.L", "GBP") }),
  inst({ id: "demo-ins-inrg", name: "iShares Global Clean Energy", symbol: "INRG", isin: "IE00B1XNHC34", currency: "GBX", classification: cls("EQUITY", "ETF", "UTILITIES", "GLOBAL"), waypoints: [["2020-07-01", 900], ["2021-01-08", 1500], ["2022-12-30", 1000], ["2024-04-15", 720], ["2025-04-08", 560], ["2026-11-20", 640]], sigma: 0.3, market: listed("INRG.L", "GBX") }),
  inst({
    id: "demo-ins-wgef",
    name: "Workplace Global Equity Fund",
    symbol: "WGEF",
    isin: "GB00BDEMO001",
    currency: "GBP",
    classification: {
      assetClass: { value: "EQUITY", source: "user" },
      vehicle: { value: "FUND", source: "user" },
      sector: { value: "UNCLASSIFIED", source: "none" },
      region: { value: "UNCLASSIFIED", source: "none" },
      country: { value: "", source: "none" }
    },
    supplied: { assetClass: { value: "UNCLASSIFIED", source: "none" }, vehicle: { value: "UNCLASSIFIED", source: "none" } },
    override: { assetClass: "EQUITY", vehicle: "FUND" },
    waypoints: [["2020-07-01", 2.2], ["2026-06-15", 3.1], ["2026-11-20", 3.25]], sigma: 0.12,
    estimate: "TRADE_CARRIED",
    market: { status: "NO_MARKET_DATA", symbol: null, quoteCurrency: null, currencyInferred: false }
  }),
  // Closed positions.
  inst({ id: "demo-ins-tsla", name: "Tesla", symbol: "TSLA", isin: "US88160R1014", currency: "USD", classification: cls("EQUITY", "STOCK", "CONSUMER_DISCRETIONARY", "US"), waypoints: [["2020-07-01", 80], ["2020-09-08", 110], ["2021-01-26", 295], ["2021-11-04", 405], ["2022-12-27", 120], ["2024-12-17", 430], ["2025-04-08", 240], ["2026-11-20", 400]], sigma: 0.6, market: listed("TSLA", "USD") }),
  inst({ id: "demo-ins-pton", name: "Peloton Interactive", symbol: "PTON", isin: "US70614W1009", currency: "USD", classification: cls("EQUITY", "STOCK", "CONSUMER_DISCRETIONARY", "US"), waypoints: [["2020-07-01", 60], ["2021-01-13", 160], ["2021-09-01", 100], ["2022-05-12", 15], ["2023-12-29", 6], ["2026-11-20", 7]], sigma: 0.7, market: listed("PTON", "USD") }),
  inst({ id: "demo-ins-pltr", name: "Palantir", symbol: "PLTR", isin: "US69608A1088", currency: "USD", classification: cls("EQUITY", "STOCK", "INFORMATION_TECHNOLOGY", "US"), waypoints: [["2020-07-01", 9], ["2021-02-01", 30], ["2022-12-27", 6.5], ["2024-02-06", 24], ["2025-02-18", 120], ["2026-11-20", 170]], sigma: 0.65, market: listed("PLTR", "USD") }),
  inst({
    id: "demo-ins-qfbi",
    name: "Quillfeather Bio",
    symbol: "QFBI",
    isin: null,
    currency: "USD",
    classification: cls("EQUITY", "STOCK", "HEALTH_CARE", "US", "", { vehicle: "heuristic", assetClass: "heuristic", sector: "user" }),
    supplied: { sector: { value: "UNCLASSIFIED", source: "none" } },
    override: { sector: "HEALTH_CARE" },
    waypoints: [["2020-07-01", 12], ["2021-03-01", 16], ["2021-08-02", 11], ["2022-05-20", 2.8], ["2022-06-30", 2.1]], sigma: 0.8,
    estimate: "TRADE_INTERPOLATED",
    delistedAfter: "2022-06-30",
    market: { status: "UNRESOLVED", symbol: null, quoteCurrency: null, currencyInferred: false }
  }),
  inst({ id: "demo-ins-zm", name: "Zoom Communications", symbol: "ZM", isin: "US98980L1017", currency: "USD", classification: cls("EQUITY", "STOCK", "INFORMATION_TECHNOLOGY", "US"), waypoints: [["2020-07-01", 250], ["2020-10-19", 520], ["2022-03-01", 125], ["2023-05-15", 65], ["2026-11-20", 82]], sigma: 0.55, market: listed("ZM", "USD") }),
  inst({ id: "demo-ins-arkk", name: "ARK Innovation ETF", symbol: "ARKK", isin: "US00214Q1040", currency: "USD", classification: cls("EQUITY", "ETF", "DIVERSIFIED", "US"), waypoints: [["2020-07-01", 85], ["2021-02-12", 155], ["2022-06-15", 38], ["2026-11-20", 64]], sigma: 0.5, market: listed("ARKK", "USD") }),
  inst({ id: "demo-ins-vlsc", name: "Vanguard LifeStrategy 80% Equity", symbol: "VLS80", isin: "GB00B4PQW151", currency: "GBP", classification: cls("MULTI_ASSET", "FUND", "DIVERSIFIED", "GLOBAL"), waypoints: [["2020-07-01", 210], ["2021-12-31", 250], ["2022-10-12", 225], ["2023-12-29", 245], ["2024-04-15", 262], ["2026-11-20", 290]], sigma: 0.1, market: listed("0P0000TKZM.L", "GBP") })
];
const instrumentById = new Map(INSTRUMENTS.map((i) => [i.id, i]));

// ---------------------------------------------------------------------------
// Synthetic ledger events
// ---------------------------------------------------------------------------

type EventSpec =
  | { kind: "DEPOSIT"; date: LocalDate; accountId: string; amount: number }
  | { kind: "WITHDRAWAL"; date: LocalDate; accountId: string; amount: number | "ALL" }
  | { kind: "BUY"; date: LocalDate; accountId: string; instrumentId: string; amount: number }
  | { kind: "SELL"; date: LocalDate; accountId: string; instrumentId: string; fraction: number }
  | { kind: "SPLIT"; date: LocalDate; instrumentId: string }
  | { kind: "DIVIDEND"; date: LocalDate; accountId: string; instrumentId: string }
  | { kind: "INTEREST"; date: LocalDate; accountId: string }
  | { kind: "FEE"; date: LocalDate; accountId: string; amount: number };

const specs: EventSpec[] = [];
const buy = (accountId: string, instrumentId: string, date: LocalDate, amount: number) =>
  specs.push({ kind: "BUY", date, accountId, instrumentId, amount });
const sell = (accountId: string, instrumentId: string, date: LocalDate, fraction: number) =>
  specs.push({ kind: "SELL", date, accountId, instrumentId, fraction });

function monthly(from: LocalDate, to: LocalDate, everyMonths: number, fn: (d: LocalDate) => void) {
  for (let d = from; d <= to; d = addMonths(d, everyMonths)) fn(d);
}

// Trading 212 ISA: monthly ETF buys on the 5th, stock buys through the years.
monthly("2020-09-05", "2026-11-05", 1, (d) => buy(T212, "demo-ins-vuag", d, 500));
monthly("2021-02-05", "2026-11-05", 1, (d) => buy(T212, "demo-ins-iitu", d, 200));
monthly("2021-01-05", "2026-10-05", 3, (d) => buy(T212, "demo-ins-googl", d, 1000));
monthly("2020-10-05", "2026-10-05", 4, (d) => buy(T212, "demo-ins-amd", d, 900));
monthly("2021-06-05", "2026-06-05", 6, (d) => buy(T212, "demo-ins-cndx", d, 1500));
for (const [d, a] of [["2020-08-17", 1500], ["2020-12-14", 800], ["2021-04-09", 1200], ["2021-11-15", 1000], ["2022-09-30", 2500], ["2023-01-10", 2000], ["2023-11-27", 1500], ["2024-04-08", 3000], ["2025-04-07", 3000], ["2026-04-10", 3000]] as const) buy(T212, "demo-ins-nvda", d, a);
sell(T212, "demo-ins-nvda", "2023-08-25", 0.15);
sell(T212, "demo-ins-nvda", "2024-12-10", 0.12);
sell(T212, "demo-ins-nvda", "2026-06-03", 0.1);
specs.push({ kind: "SPLIT", date: "2024-06-10", instrumentId: "demo-ins-nvda" });
for (const [d, a] of [["2022-03-07", 3000], ["2024-10-07", 2500], ["2025-09-08", 2000]] as const) buy(T212, "demo-ins-sgln", d, a);
for (const [d, a] of [["2023-02-06", 2500], ["2024-02-05", 3000], ["2025-02-05", 2500]] as const) buy(T212, "demo-ins-iind", d, a);
for (const [d, a] of [["2022-01-10", 3000], ["2025-05-06", 1500]] as const) buy(T212, "demo-ins-cmop", d, a);
buy(T212, "demo-ins-tsla", "2020-09-08", 2000);
buy(T212, "demo-ins-tsla", "2021-01-11", 1500);
sell(T212, "demo-ins-tsla", "2021-11-04", 1);
buy(T212, "demo-ins-pton", "2021-02-10", 1500);
buy(T212, "demo-ins-pton", "2021-09-01", 800);
sell(T212, "demo-ins-pton", "2022-05-12", 1);
buy(T212, "demo-ins-pltr", "2021-02-01", 1200);
sell(T212, "demo-ins-pltr", "2025-02-18", 1);
buy(T212, "demo-ins-qfbi", "2021-03-01", 1000);
buy(T212, "demo-ins-qfbi", "2021-08-02", 500);
sell(T212, "demo-ins-qfbi", "2022-05-20", 1);

// IBKR GIA, from March 2022.
for (const [d, a] of [["2022-03-01", 8000], ["2022-11-01", 6000], ["2023-06-01", 5000], ["2024-08-05", 4000]] as const) buy(IBKR, "demo-ins-amzn", d, a);
for (const [d, a] of [["2022-03-01", 7000], ["2023-01-03", 5000], ["2024-05-01", 4000]] as const) buy(IBKR, "demo-ins-aapl", d, a);
for (const [d, a] of [["2022-06-01", 4000], ["2023-10-02", 3000], ["2025-04-07", 3000]] as const) buy(IBKR, "demo-ins-avgo", d, a);
for (const [d, a] of [["2022-10-03", 5000], ["2024-07-01", 3000]] as const) buy(IBKR, "demo-ins-tsm", d, a);
for (const [d, a] of [["2022-03-01", 4000], ["2024-04-01", 3000]] as const) buy(IBKR, "demo-ins-crm", d, a);
buy(IBKR, "demo-ins-vuag", "2023-03-01", 2500);
buy(IBKR, "demo-ins-zm", "2022-03-01", 3000);
sell(IBKR, "demo-ins-zm", "2023-05-15", 1);

// Schwab equity comp: monthly vests recorded as deposit + purchase at market value.
monthly("2021-03-15", "2026-11-15", 1, (d) => {
  if (d <= DEMO_VALUATION_DATE) buy(SCHWAB, "demo-ins-msft", d, 800);
});
sell(SCHWAB, "demo-ins-msft", "2025-03-14", 0.08);

// Workplace pension: a balanced fund, switched into ETFs in April 2024, then a new
// default fund from June 2026 (priced from contributions only).
monthly("2021-01-20", "2024-03-20", 1, (d) => buy(PENSION, "demo-ins-vlsc", d, 600));
sell(PENSION, "demo-ins-vlsc", "2024-04-15", 1);
for (const [id, a] of [["demo-ins-vwrp", 13500], ["demo-ins-vukg", 6800], ["demo-ins-ihcu", 2700], ["demo-ins-isag", 2000], ["demo-ins-inrg", 2600]] as const) buy(PENSION, id, "2024-04-15", a);
monthly("2024-05-20", "2026-05-20", 1, (d) => {
  buy(PENSION, "demo-ins-vwrp", d, 300);
  buy(PENSION, "demo-ins-vukg", d, 150);
  buy(PENSION, "demo-ins-ihcu", d, 50);
  buy(PENSION, "demo-ins-isag", d, 50);
  buy(PENSION, "demo-ins-inrg", d, 50);
});
monthly("2026-06-15", "2026-10-15", 1, (d) => buy(PENSION, "demo-ins-wgef", d, 600));

// Freetrade GIA (archived): one speculative fund, sold, and the cash withdrawn.
specs.push({ kind: "DEPOSIT", date: "2021-02-01", accountId: FREETRADE, amount: 5000 });
buy(FREETRADE, "demo-ins-arkk", "2021-02-02", 4900);
sell(FREETRADE, "demo-ins-arkk", "2022-06-15", 1);
specs.push({ kind: "WITHDRAWAL", date: "2022-07-01", accountId: FREETRADE, amount: "ALL" });

// Interest on Trading 212 cash, IBKR's monthly data fee.
monthly("2023-01-31", "2026-10-31", 1, (d) => specs.push({ kind: "INTEREST", date: endOfMonth(d), accountId: T212 }));
monthly("2023-01-28", "2026-10-28", 1, (d) => specs.push({ kind: "FEE", date: d, accountId: IBKR, amount: 3 }));

// Quarterly dividends for every payer held at the time.
for (const instrument of INSTRUMENTS) {
  if (!instrument.dividendYield) continue;
  monthly("2020-09-20", "2026-09-20", 3, (d) => {
    if (instrument.dividendFrom && d < instrument.dividendFrom) return;
    for (const account of ACCOUNTS) specs.push({ kind: "DIVIDEND", date: d, accountId: account.id, instrumentId: instrument.id });
  });
}

// Cash-less sources: every purchase arrives with a deposit of the same amount (owner rule).
// Broker accounts are funded on demand instead (see `cashFloor`).
for (const account of ACCOUNTS.filter((a) => a.funding === "cashless")) {
  const byDay = new Map<LocalDate, number>();
  for (const s of specs) if (s.kind === "BUY" && s.accountId === account.id) byDay.set(s.date, (byDay.get(s.date) ?? 0) + s.amount);
  for (const [date, total] of byDay) specs.push({ kind: "DEPOSIT", date, accountId: account.id, amount: total });
}

/** Broker accounts top up to cover the day's buys while keeping this much cash. */
function cashFloor(accountId: string, d: LocalDate): number {
  if (accountId === T212) return d >= "2025-01-01" ? 18000 : 1500;
  return 800;
}

const KIND_ORDER: Record<EventSpec["kind"], number> = { DEPOSIT: 0, SPLIT: 1, BUY: 2, SELL: 3, DIVIDEND: 4, INTEREST: 5, FEE: 6, WITHDRAWAL: 7 };
specs.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : KIND_ORDER[a.kind] - KIND_ORDER[b.kind]));

// ---------------------------------------------------------------------------
// Simulation
// ---------------------------------------------------------------------------

type TxRecord = HoldingDetail["transactions"][number] & { instrumentId: string | null };

type PositionState = {
  key: string;
  accountId: string;
  instrumentId: string;
  qty: Decimal;
  pool: Decimal; // base-currency average-cost pool
  realised: Decimal;
  income: Decimal;
  tradeCash: Decimal; // sells − buys, base
  purchaseOutlay: Decimal;
  proceeds: Decimal;
  firstDate: LocalDate;
  lastDisposal: LocalDate | null;
  lastTradePrice: Decimal | null; // raw, quote currency
  irrFlows: HoldingDetail["irrFlows"];
  trades: HoldingDetail["trades"];
  series: Map<LocalDate, { qty: Decimal; value: Decimal; pool: Decimal }>;
};

type DayAgg = {
  holdings: Decimal;
  cash: Decimal;
  deposits: Decimal;
  withdrawals: Decimal;
  flowCount: number;
  dividends: Decimal;
  interest: Decimal;
  fees: Decimal;
  embeddedFees: Decimal;
  positionFx: Decimal;
  cashFx: Decimal;
  marketValue: Decimal;
  estimatedValue: Decimal;
  flows: Array<{ accountId: string; kind: "DEPOSIT" | "WITHDRAWAL"; amount: Decimal }>;
  /** Per account only (not summed): base value of each cash currency at the close. */
  cashByCurrency?: { GBP: Decimal; USD: Decimal };
};

function emptyAgg(): DayAgg {
  const z = new Decimal(0);
  return { holdings: z, cash: z, deposits: z, withdrawals: z, flowCount: 0, dividends: z, interest: z, fees: z, embeddedFees: z, positionFx: z, cashFx: z, marketValue: z, estimatedValue: z, flows: [] };
}

function sumAgg(a: DayAgg, b: DayAgg): DayAgg {
  return {
    holdings: a.holdings.plus(b.holdings),
    cash: a.cash.plus(b.cash),
    deposits: a.deposits.plus(b.deposits),
    withdrawals: a.withdrawals.plus(b.withdrawals),
    flowCount: a.flowCount + b.flowCount,
    dividends: a.dividends.plus(b.dividends),
    interest: a.interest.plus(b.interest),
    fees: a.fees.plus(b.fees),
    embeddedFees: a.embeddedFees.plus(b.embeddedFees),
    positionFx: a.positionFx.plus(b.positionFx),
    cashFx: a.cashFx.plus(b.cashFx),
    marketValue: a.marketValue.plus(b.marketValue),
    estimatedValue: a.estimatedValue.plus(b.estimatedValue),
    flows: [...a.flows, ...b.flows]
  };
}

const r2 = (d: Decimal) => d.toDecimalPlaces(2);
const money = (d: Decimal): DecimalString => r2(d).toFixed(2);
const qtyString = (d: Decimal): DecimalString => d.toDecimalPlaces(6).toString();
const chart2 = (d: Decimal): number => toStatFloat(r2(d));
const round6 = (x: number): number => Math.round(x * 1e6) / 1e6;

function splitFactor(instrument: DemoInstrument, d: LocalDate): number {
  return instrument.split && d < instrument.split.date ? instrument.split.ratio : 1;
}

/** Raw quote (quote-currency units, pre-split before the ex-date) from the market path. */
function marketQuote(instrument: DemoInstrument, d: LocalDate): Decimal {
  const day = instrument.delistedAfter && d > instrument.delistedAfter ? instrument.delistedAfter : d;
  return D((instrument.path[dayIndex(day)] * splitFactor(instrument, d)).toFixed(4));
}

function majorPrice(instrument: DemoInstrument, quote: Decimal): Decimal {
  return instrument.currency === "GBX" ? quote.div(100) : quote;
}

function lastTradingDayOnOrBefore(d: LocalDate): LocalDate {
  let day = d;
  while (!TRADING[dayIndex(day)]) day = addDays(day, -1);
  return day;
}

const gridSet = new Set<LocalDate>([DEMO_INCEPTION, DEMO_VALUATION_DATE, addMonths(DEMO_VALUATION_DATE, -12)]);
for (let d = DEMO_INCEPTION; d <= DEMO_VALUATION_DATE; d = addDays(d, 7)) gridSet.add(d);
for (let d = startOfMonth(DEMO_INCEPTION); d <= DEMO_VALUATION_DATE; d = addMonths(d, 1)) {
  const end = endOfMonth(d);
  if (end <= DEMO_VALUATION_DATE) gridSet.add(end);
}
for (const s of specs) gridSet.add(s.date);
// Opening dates the figures read: a year before every month end, and the eve of each
// account's first activity.
for (const d of [...gridSet]) if (d === endOfMonth(d)) gridSet.add(addMonths(d, -12));
for (const account of ACCOUNTS) {
  const first = specs.find((s) => (s.kind === "DEPOSIT" || s.kind === "BUY") && s.accountId === account.id);
  if (first) gridSet.add(addDays(first.date, -1));
}
const GRID = [...gridSet].filter((d) => d >= DEMO_INCEPTION && d <= DEMO_VALUATION_DATE).sort();
const WEEKLY = new Set<LocalDate>();
for (let d = DEMO_INCEPTION; d <= DEMO_VALUATION_DATE; d = addDays(d, 7)) WEEKLY.add(d);

const positions = new Map<string, PositionState>();
const cash = new Map<string, { GBP: Decimal; USD: Decimal }>(ACCOUNTS.map((a) => [a.id, { GBP: new Decimal(0), USD: new Decimal(0) }]));
const transactions: TxRecord[] = [];
const accountDays = new Map<string, Map<LocalDate, DayAgg>>(ACCOUNTS.map((a) => [a.id, new Map()]));
const firstActivity = new Map<string, LocalDate>();
let txCounter = 0;

function nextTxId(): string {
  txCounter += 1;
  return `demo-tx-${String(txCounter).padStart(5, "0")}`;
}

function positionFor(accountId: string, instrumentId: string, date: LocalDate): PositionState {
  const key = `${accountId}:${instrumentId}`;
  let p = positions.get(key);
  if (!p) {
    const z = new Decimal(0);
    p = { key, accountId, instrumentId, qty: z, pool: z, realised: z, income: z, tradeCash: z, purchaseOutlay: z, proceeds: z, firstDate: date, lastDisposal: null, lastTradePrice: null, irrFlows: [], trades: [], series: new Map() };
    positions.set(key, p);
  }
  return p;
}

function valuationQuote(instrument: DemoInstrument, p: PositionState, d: LocalDate): { quote: Decimal; source: PriceSource; priceDate: LocalDate } {
  if (instrument.estimate === "TRADE_CARRIED" && p.lastTradePrice) {
    const lastTrade = [...p.trades].reverse().find((t) => t.date <= d);
    return { quote: p.lastTradePrice, source: "TRADE_CARRIED", priceDate: lastTrade?.date ?? d };
  }
  if (instrument.estimate === "TRADE_INTERPOLATED") return { quote: marketQuote(instrument, d), source: "TRADE_INTERPOLATED", priceDate: d };
  return { quote: marketQuote(instrument, d), source: "MARKET", priceDate: lastTradingDayOnOrBefore(d) };
}

function cashBase(accountId: string, d: LocalDate): Decimal {
  const c = cash.get(accountId)!;
  return c.GBP.plus(r2(c.USD.mul(fxBase("USD", d))));
}

function record(tx: Omit<TxRecord, "id" | "source" | "externalId">) {
  const account = accountById.get(tx.accountId)!;
  transactions.push({
    id: nextTxId(),
    source: "CSV",
    externalId: account.brokerEvidence ? `ext-${txCounter}` : null,
    ...tx
  });
  if (!firstActivity.has(tx.accountId)) firstActivity.set(tx.accountId, tx.date);
}

let specIndex = 0;
let previousDate: LocalDate | null = null;
const previousCashBase = new Map<string, Decimal>(ACCOUNTS.map((a) => [a.id, new Decimal(0)]));

for (const date of GRID) {
  const aggs = new Map<string, DayAgg>(ACCOUNTS.map((a) => [a.id, emptyAgg()]));
  const qtyBefore = new Map<string, Decimal>([...positions].map(([k, p]) => [k, p.qty]));
  const usdCashEventsBase = new Map<string, Decimal>(ACCOUNTS.map((a) => [a.id, new Decimal(0)]));
  const gbpCashEvents = new Map<string, Decimal>(ACCOUNTS.map((a) => [a.id, new Decimal(0)]));
  const X = fxBase("USD", date);

  const moveCash = (accountId: string, currency: "GBP" | "USD", native: Decimal, base: Decimal) => {
    const c = cash.get(accountId)!;
    c[currency] = c[currency].plus(native);
    if (currency === "USD") usdCashEventsBase.set(accountId, usdCashEventsBase.get(accountId)!.plus(base));
    else gbpCashEvents.set(accountId, gbpCashEvents.get(accountId)!.plus(base));
  };

  // On-demand funding: deposit (in whole £100s) whatever the day's buys need beyond the floor.
  for (const account of ACCOUNTS.filter((a) => a.funding === "roundup")) {
    let total = 0;
    for (let i = specIndex; i < specs.length && specs[i].date === date; i++) {
      const s = specs[i];
      if (s.kind === "BUY" && s.accountId === account.id) total += s.amount;
    }
    if (total === 0) continue;
    const need = total - (toStatFloat(r2(cash.get(account.id)!.GBP)) - cashFloor(account.id, date));
    if (need <= 0) continue;
    const amount = D(Math.ceil(need / 100) * 100);
    const agg = aggs.get(account.id)!;
    moveCash(account.id, "GBP", amount, amount);
    agg.deposits = agg.deposits.plus(amount);
    agg.flowCount += 1;
    agg.flows.push({ accountId: account.id, kind: "DEPOSIT", amount });
    record({ date, type: "DEPOSIT", accountId: account.id, instrumentId: null, quantity: null, price: null, amount: money(amount), currency: "GBP", fees: "0", amountBase: money(amount), feesBase: "0.00" });
  }

  while (specIndex < specs.length && specs[specIndex].date === date) {
    const s = specs[specIndex++];
    if (s.kind === "SPLIT") {
      const instrument = instrumentById.get(s.instrumentId)!;
      for (const p of positions.values()) {
        if (p.instrumentId !== s.instrumentId || p.qty.isZero()) continue;
        const delta = p.qty.mul(instrument.split!.ratio - 1);
        p.qty = p.qty.plus(delta);
        record({ date, type: "SPLIT", accountId: p.accountId, instrumentId: p.instrumentId, quantity: qtyString(delta), price: null, amount: "0", currency: instrument.currency, fees: "0", amountBase: "0.00", feesBase: "0.00" });
      }
      continue;
    }
    const agg = aggs.get(s.accountId)!;
    const account = accountById.get(s.accountId)!;
    if (s.kind === "DEPOSIT" || s.kind === "WITHDRAWAL") {
      const amount = s.kind === "WITHDRAWAL" && s.amount === "ALL" ? cash.get(s.accountId)!.GBP : D(s.amount as number);
      if (amount.isZero()) continue;
      const signed = s.kind === "DEPOSIT" ? amount : amount.neg();
      moveCash(s.accountId, "GBP", signed, signed);
      if (s.kind === "DEPOSIT") agg.deposits = agg.deposits.plus(amount);
      else agg.withdrawals = agg.withdrawals.plus(amount);
      agg.flowCount += 1;
      agg.flows.push({ accountId: s.accountId, kind: s.kind, amount });
      record({ date, type: s.kind, accountId: s.accountId, instrumentId: null, quantity: null, price: null, amount: money(signed), currency: "GBP", fees: "0", amountBase: money(signed), feesBase: "0.00" });
      continue;
    }
    if (s.kind === "INTEREST") {
      const balance = cash.get(s.accountId)!.GBP;
      if (balance.lte(0)) continue;
      const interest = r2(balance.mul(0.042).div(12));
      moveCash(s.accountId, "GBP", interest, interest);
      agg.interest = agg.interest.plus(interest);
      record({ date, type: "INTEREST", accountId: s.accountId, instrumentId: null, quantity: null, price: null, amount: money(interest), currency: "GBP", fees: "0", amountBase: money(interest), feesBase: "0.00" });
      continue;
    }
    if (s.kind === "FEE") {
      const fee = D(s.amount);
      moveCash(s.accountId, "GBP", fee.neg(), fee.neg());
      agg.fees = agg.fees.plus(fee);
      record({ date, type: "FEE", accountId: s.accountId, instrumentId: null, quantity: null, price: null, amount: money(fee.neg()), currency: "GBP", fees: money(fee), amountBase: money(fee.neg()), feesBase: money(fee) });
      continue;
    }

    const instrument = instrumentById.get(s.instrumentId)!;
    const quote = marketQuote(instrument, date);
    const major = majorPrice(instrument, quote);
    const fx = fxBase(instrument.currency === "USD" ? "USD" : "GBP", date);
    const usd = instrument.currency === "USD";
    const feeBase = usd ? r2(D(s.kind === "DIVIDEND" ? 0 : account.commissionUsd).mul(X)) : new Decimal(0);

    if (s.kind === "DIVIDEND") {
      const p = positions.get(`${s.accountId}:${s.instrumentId}`);
      if (!p || p.qty.lte(0)) continue;
      const native = p.qty.mul(major).mul(instrument.dividendYield! / 4).toDecimalPlaces(2);
      const base = r2(native.mul(fx));
      if (base.isZero()) continue;
      if (usd && account.usdCash) moveCash(s.accountId, "USD", native, base);
      else moveCash(s.accountId, "GBP", base, base);
      p.income = p.income.plus(base);
      p.irrFlows.push({ date, amount: money(base), kind: "DIVIDEND" });
      agg.dividends = agg.dividends.plus(base);
      record({ date, type: "DIVIDEND", accountId: s.accountId, instrumentId: s.instrumentId, quantity: null, price: null, amount: native.toFixed(2), currency: usd ? "USD" : "GBP", fees: "0", amountBase: money(base), feesBase: "0.00" });
      continue;
    }

    const p = positionFor(s.accountId, s.instrumentId, date);
    if (s.kind === "BUY") {
      const gross = D(s.amount);
      const fxFee = usd ? r2(gross.mul(account.fxFeeRate)) : new Decimal(0);
      const fee = fxFee.plus(feeBase);
      const quantity = gross.minus(fee).div(major.mul(fx)).toDecimalPlaces(6, Decimal.ROUND_DOWN);
      const consideration = r2(quantity.mul(major).mul(fx));
      const settled = consideration.plus(fee);
      moveCash(s.accountId, "GBP", settled.neg(), settled.neg());
      if (p.qty.isZero() && p.trades.length === 0) p.firstDate = date;
      p.qty = p.qty.plus(quantity);
      p.pool = p.pool.plus(settled);
      p.tradeCash = p.tradeCash.minus(settled);
      p.purchaseOutlay = p.purchaseOutlay.plus(settled);
      p.lastTradePrice = quote;
      p.irrFlows.push({ date, amount: money(settled.neg()), kind: "BUY" });
      agg.embeddedFees = agg.embeddedFees.plus(fee);
      const native = usd ? settled.mul(usdPerGbp(date)).toDecimalPlaces(2) : instrument.currency === "GBX" ? settled.mul(100) : settled;
      const feesNative = usd ? fee.mul(usdPerGbp(date)).toDecimalPlaces(2) : fee;
      p.trades.push({ id: `pending-${txCounter + 1}`, date, type: "BUY", accountId: s.accountId, quantity: qtyString(quantity), price: quote.toFixed(4), currency: instrument.currency, splitFactor: splitFactor(instrument, date), fees: feesNative.toFixed(2), feesBase: money(fee), amountBase: money(settled.neg()) });
      record({ date, type: "BUY", accountId: s.accountId, instrumentId: s.instrumentId, quantity: qtyString(quantity), price: quote.toFixed(4), amount: native.neg().toFixed(2), currency: instrument.currency, fees: feesNative.toFixed(2), amountBase: money(settled.neg()), feesBase: money(fee) });
      p.trades[p.trades.length - 1].id = transactions[transactions.length - 1].id;
    } else {
      const quantity = s.fraction >= 1 ? p.qty : p.qty.mul(s.fraction).toDecimalPlaces(6, Decimal.ROUND_DOWN);
      const grossBase = r2(quantity.mul(major).mul(fx));
      const fxFee = usd ? r2(grossBase.mul(account.fxFeeRate)) : new Decimal(0);
      const fee = fxFee.plus(feeBase);
      const proceeds = grossBase.minus(fee);
      const costRemoved = p.qty.isZero() ? new Decimal(0) : r2(p.pool.mul(quantity).div(p.qty));
      p.realised = p.realised.plus(proceeds.minus(costRemoved));
      p.pool = p.pool.minus(costRemoved);
      p.qty = p.qty.minus(quantity);
      p.tradeCash = p.tradeCash.plus(proceeds);
      p.proceeds = p.proceeds.plus(proceeds);
      p.lastTradePrice = quote;
      if (p.qty.isZero()) p.lastDisposal = date;
      p.irrFlows.push({ date, amount: money(proceeds), kind: "SELL" });
      agg.embeddedFees = agg.embeddedFees.plus(fee);
      const nativeProceeds = usd ? proceeds.mul(usdPerGbp(date)).toDecimalPlaces(2) : instrument.currency === "GBX" ? proceeds.mul(100) : proceeds;
      if (usd && account.usdCash) moveCash(s.accountId, "USD", nativeProceeds, proceeds);
      else moveCash(s.accountId, "GBP", proceeds, proceeds);
      const feesNative = usd ? fee.mul(usdPerGbp(date)).toDecimalPlaces(2) : fee;
      record({ date, type: "SELL", accountId: s.accountId, instrumentId: s.instrumentId, quantity: qtyString(quantity.neg()), price: quote.toFixed(4), amount: nativeProceeds.toFixed(2), currency: instrument.currency, fees: feesNative.toFixed(2), amountBase: money(proceeds), feesBase: money(fee) });
      p.trades.push({ id: transactions[transactions.length - 1].id, date, type: "SELL", accountId: s.accountId, quantity: qtyString(quantity.neg()), price: quote.toFixed(4), currency: instrument.currency, splitFactor: splitFactor(instrument, date), fees: feesNative.toFixed(2), feesBase: money(fee), amountBase: money(proceeds) });
      if (account.funding === "cashless") {
        // Owner rule for sources without cash: the sale is followed by a withdrawal.
        if (usd && account.usdCash) moveCash(s.accountId, "USD", nativeProceeds.neg(), proceeds.neg());
        else moveCash(s.accountId, "GBP", proceeds.neg(), proceeds.neg());
        agg.withdrawals = agg.withdrawals.plus(proceeds);
        agg.flowCount += 1;
        agg.flows.push({ accountId: s.accountId, kind: "WITHDRAWAL", amount: proceeds });
        record({ date, type: "WITHDRAWAL", accountId: s.accountId, instrumentId: null, quantity: null, price: null, amount: (usd && account.usdCash ? nativeProceeds : proceeds).neg().toFixed(2), currency: usd && account.usdCash ? "USD" : "GBP", fees: "0", amountBase: money(proceeds.neg()), feesBase: "0.00" });
      }
    }
  }

  // Value positions at the close and take the FX effect on what was held overnight.
  for (const p of positions.values()) {
    const instrument = instrumentById.get(p.instrumentId)!;
    const agg = aggs.get(p.accountId)!;
    const { quote, source } = valuationQuote(instrument, p, date);
    const major = majorPrice(instrument, quote);
    const fx = fxBase(instrument.currency === "USD" ? "USD" : "GBP", date);
    const value = r2(p.qty.mul(major).mul(fx));
    if (!p.qty.isZero() || p.series.size > 0) {
      const before = p.series.size > 0 ? [...p.series.values()][p.series.size - 1] : null;
      if (!p.qty.isZero() || (before && !before.qty.isZero())) p.series.set(date, { qty: p.qty, value, pool: p.pool });
    }
    agg.holdings = agg.holdings.plus(value);
    if (isMarketPriced(source)) agg.marketValue = agg.marketValue.plus(value);
    else agg.estimatedValue = agg.estimatedValue.plus(value);
    if (previousDate && instrument.currency === "USD") {
      const splitToday = instrument.split?.date === date ? instrument.split.ratio : 1;
      const held = (qtyBefore.get(p.key) ?? new Decimal(0)).mul(splitToday);
      if (!held.isZero()) agg.positionFx = agg.positionFx.plus(r2(held.mul(major).mul(fx.minus(fxBase("USD", previousDate)))));
    }
  }

  for (const account of ACCOUNTS) {
    const agg = aggs.get(account.id)!;
    const base = cashBase(account.id, date);
    agg.cash = base;
    const balances = cash.get(account.id)!;
    agg.cashByCurrency = { GBP: balances.GBP, USD: base.minus(balances.GBP) };
    agg.cashFx = base.minus(previousCashBase.get(account.id)!).minus(gbpCashEvents.get(account.id)!).minus(usdCashEventsBase.get(account.id)!);
    previousCashBase.set(account.id, base);
    if (firstActivity.has(account.id)) accountDays.get(account.id)!.set(date, agg);
  }
  previousDate = date;
}

// ---------------------------------------------------------------------------
// Aggregation helpers
// ---------------------------------------------------------------------------

function portfolioDay(d: LocalDate, accountIds = ACCOUNTS.map((a) => a.id)): DayAgg {
  let total = emptyAgg();
  for (const id of accountIds) {
    const agg = accountDays.get(id)!.get(d);
    if (agg) total = sumAgg(total, agg);
  }
  return total;
}

const PORTFOLIO = new Map<LocalDate, DayAgg>(GRID.map((d) => [d, portfolioDay(d)]));

function valueAt(d: LocalDate, accountIds?: string[]): Decimal {
  if (d < DEMO_INCEPTION) return new Decimal(0);
  if (!gridSet.has(d)) throw new Error(`demo fixture: ${d} is not on the valuation grid`);
  const agg = accountIds ? portfolioDay(d, accountIds) : PORTFOLIO.get(d)!;
  return agg.holdings.plus(agg.cash);
}

function netFlow(agg: DayAgg): Decimal {
  return agg.deposits.minus(agg.withdrawals);
}

function gridBetween(start: LocalDate, end: LocalDate): LocalDate[] {
  return GRID.filter((d) => d >= start && d <= end);
}

type WindowSums = { deposits: Decimal; withdrawals: Decimal; flowCount: number; dividends: Decimal; interest: Decimal; fees: Decimal; fx: Decimal; cashFx: Decimal; estimated: boolean };

function windowSums(start: LocalDate, end: LocalDate, accountIds?: string[]): WindowSums {
  const z = new Decimal(0);
  const out: WindowSums = { deposits: z, withdrawals: z, flowCount: 0, dividends: z, interest: z, fees: z, fx: z, cashFx: z, estimated: false };
  for (const d of gridBetween(start, end)) {
    const agg = accountIds ? portfolioDay(d, accountIds) : PORTFOLIO.get(d)!;
    out.deposits = out.deposits.plus(agg.deposits);
    out.withdrawals = out.withdrawals.plus(agg.withdrawals);
    out.flowCount += agg.flowCount;
    out.dividends = out.dividends.plus(agg.dividends);
    out.interest = out.interest.plus(agg.interest);
    out.fees = out.fees.plus(agg.fees).plus(agg.embeddedFees);
    out.fx = out.fx.plus(agg.positionFx).plus(agg.cashFx);
    out.cashFx = out.cashFx.plus(agg.cashFx);
    if (agg.estimatedValue.gt(0)) out.estimated = true;
  }
  return out;
}

// --- compact XIRR / TWR for fixture figures (not the production maths) ---

type Flow = { date: LocalDate; amount: number };

function xirr(flows: Flow[], basisDays = 365): { rate: number | null; status: ReturnStatus; multipleRoots: boolean } {
  const merged = new Map<LocalDate, number>();
  for (const f of flows) merged.set(f.date, (merged.get(f.date) ?? 0) + f.amount);
  const list = [...merged].filter(([, a]) => Math.abs(a) > 1e-9).sort(([a], [b]) => (a < b ? -1 : 1));
  if (list.length < 2) return { rate: null, status: "NO_FLOWS", multipleRoots: false };
  if (!list.some(([, a]) => a > 0) || !list.some(([, a]) => a < 0)) return { rate: null, status: "NO_SIGN_CHANGE", multipleRoots: false };
  const t0 = list[0][0];
  const ts = list.map(([d, a]) => [daysBetween(t0, d) / basisDays, a] as const);
  const f = (x: number) => ts.reduce((s, [t, a]) => s + a * Math.exp(-x * t), 0); // x = ln(1 + r)
  const xs = Array.from({ length: 160 }, (_, i) => Math.log(1e-4) + (i / 159) * (Math.log(1001) - Math.log(1e-4)));
  const roots: number[] = [];
  for (let i = 1; i < xs.length; i++) {
    let lo = xs[i - 1];
    let hi = xs[i];
    let flo = f(lo);
    if (flo === 0) roots.push(lo);
    if (Math.sign(flo) === Math.sign(f(hi))) continue;
    for (let k = 0; k < 90; k++) {
      const mid = (lo + hi) / 2;
      const fm = f(mid);
      if (Math.sign(fm) === Math.sign(flo)) {
        lo = mid;
        flo = fm;
      } else hi = mid;
    }
    roots.push((lo + hi) / 2);
  }
  if (roots.length === 0) return { rate: null, status: "NO_ROOT", multipleRoots: false };
  const rates = roots.map((x) => Math.exp(x) - 1).sort((a, b) => Math.abs(a - 0.1) - Math.abs(b - 0.1));
  return { rate: rates[0], status: "OK", multipleRoots: rates.length > 1 };
}

function returnFigure(
  result: { rate: number | null; status: ReturnStatus; multipleRoots?: boolean },
  basis: "MWR" | "TWR",
  window: { start: LocalDate; end: LocalDate } | null,
  estimated: boolean
): ReturnFigure {
  const days = window ? daysBetween(window.start, window.end) + 1 : 0;
  const figure: ReturnFigure = {
    value: result.rate === null ? null : round6(result.rate),
    annualised: days >= 365,
    basis,
    status: result.status,
    window: window ? { ...window, days } : null,
    estimated
  };
  if (result.multipleRoots) figure.multipleRoots = true;
  return figure;
}

/** Period money-weighted return: opening value on start − 1, flows, closing value on end. */
function periodMwr(start: LocalDate, end: LocalDate, accountIds?: string[]): ReturnFigure {
  const effectiveStart = start < DEMO_INCEPTION ? DEMO_INCEPTION : start;
  const days = daysBetween(effectiveStart, end) + 1;
  const opening = valueAt(addDays(effectiveStart, -1), accountIds);
  const flows: Flow[] = [{ date: addDays(effectiveStart, -1), amount: -toStatFloat(r2(opening)) }];
  for (const d of gridBetween(effectiveStart, end)) {
    const agg = accountIds ? portfolioDay(d, accountIds) : PORTFOLIO.get(d)!;
    const f = netFlow(agg);
    if (!f.isZero()) flows.push({ date: d, amount: -toStatFloat(r2(f)) });
  }
  flows.push({ date: end, amount: toStatFloat(r2(valueAt(end, accountIds))) });
  const sums = windowSums(effectiveStart, end, accountIds);
  return returnFigure(xirr(flows, days >= 365 ? 365 : days), "MWR", { start: effectiveStart, end }, sums.estimated);
}

/** Chain-linked TWR with the flow timing of `math/twr.ts`; returns the cumulative and index. */
function twrIndex(start: LocalDate, end: LocalDate, accountIds?: string[]): { cumulative: number; index: Map<LocalDate, number> } {
  let level = 1;
  let previous = toStatFloat(r2(valueAt(addDays(start, -1), accountIds)));
  const index = new Map<LocalDate, number>();
  for (const d of gridBetween(start, end)) {
    const agg = accountIds ? portfolioDay(d, accountIds) : PORTFOLIO.get(d)!;
    const v = toStatFloat(r2(agg.holdings.plus(agg.cash)));
    const factor = dayFactor(previous, v, toStatFloat(r2(netFlow(agg))));
    if (factor !== null) level *= factor;
    index.set(d, level);
    previous = v;
  }
  return { cumulative: level - 1, index };
}

function periodTwr(start: LocalDate, end: LocalDate, accountIds?: string[]): ReturnFigure {
  const effectiveStart = start < DEMO_INCEPTION ? DEMO_INCEPTION : start;
  const days = daysBetween(effectiveStart, end) + 1;
  const { cumulative } = twrIndex(effectiveStart, end, accountIds);
  const rate = days >= 365 ? Math.pow(1 + cumulative, 365 / days) - 1 : cumulative;
  return returnFigure({ rate, status: "OK" }, "TWR", { start: effectiveStart, end }, windowSums(effectiveStart, end, accountIds).estimated);
}

// ---------------------------------------------------------------------------
// Shared reference objects
// ---------------------------------------------------------------------------

const ALL_ACCOUNT_IDS = ACCOUNTS.map((a) => a.id).sort();
const END = DEMO_VALUATION_DATE;
const START = DEMO_INCEPTION;
const PERIOD_DAYS = daysBetween(START, END) + 1;

export const demoQuery: ResolvedQuery = {
  accountIds: ALL_ACCOUNT_IDS,
  scope: { kind: "all", value: null, empty: false },
  scopeLabel: "All accounts",
  period: {
    key: "ALL",
    start: START,
    end: END,
    days: PERIOD_DAYS,
    clampedToInception: false,
    requestedStart: START,
    openingDate: addDays(START, -1),
    annualised: true,
    beforeInception: false
  },
  benchmark: { code: "FTSE_ALL_WORLD", name: "FTSE All-World (VWRP)", symbol: "VWRP.L" },
  baseCurrency: "GBP",
  run: { id: RUN_ID, builtAt: BUILT_AT, valuationDate: END, latestPriceDate: LATEST_PRICE_DATE },
  live: null,
  timeZone: "Europe/London"
};

const LABELS: Record<string, Record<string, string>> = {
  assetClass: { EQUITY: "Equity", BOND: "Bonds", CASH: "Cash", COMMODITY: "Commodities", PROPERTY: "Property", MULTI_ASSET: "Multi-asset", CRYPTO: "Crypto", OTHER: "Other", UNCLASSIFIED: "Unclassified" },
  vehicle: { STOCK: "Single stock", ETF: "Exchange-traded fund", ETC: "Exchange-traded commodity", FUND: "Fund", INVESTMENT_TRUST: "Investment trust", OTHER: "Other", UNCLASSIFIED: "Unclassified", CASH: "Cash" },
  instrumentType: { STOCK: "Single stocks", FUND: "Funds and ETFs", ETC: "Exchange-traded commodities", CASH: "Cash", OTHER: "Other" },
  sector: {
    COMMUNICATION_SERVICES: "Communication services",
    CONSUMER_DISCRETIONARY: "Consumer discretionary",
    CONSUMER_STAPLES: "Consumer staples",
    ENERGY: "Energy",
    FINANCIALS: "Financials",
    HEALTH_CARE: "Health care",
    INDUSTRIALS: "Industrials",
    INFORMATION_TECHNOLOGY: "Information technology",
    MATERIALS: "Materials",
    REAL_ESTATE: "Real estate",
    UTILITIES: "Utilities",
    DIVERSIFIED: "Diversified",
    PRECIOUS_METALS: "Precious metals",
    COMMODITIES: "Commodities",
    FIXED_INCOME: "Fixed income",
    NOT_APPLICABLE: "Not applicable",
    UNCLASSIFIED: "Unclassified",
    CASH: "Cash"
  },
  region: { US: "United States", UK: "United Kingdom", EUROPE_EX_UK: "Europe ex UK", JAPAN: "Japan", ASIA_PACIFIC_EX_JAPAN: "Asia Pacific ex Japan", EMERGING: "Emerging markets", GLOBAL: "Global", GLOBAL_EX_US: "Global ex US", OTHER: "Other", UNCLASSIFIED: "Unclassified", CASH: "Cash" },
  wrapper: { ISA: "ISA", GIA: "General account", PENSION: "Pension", EQUITY_COMP: "Equity compensation", OTHER: "Other" }
};

function optionList(field: "assetClass" | "vehicle" | "sector" | "region") {
  return Object.entries(LABELS[field])
    .filter(([value]) => value !== "CASH")
    .map(([value, label]) => ({ value, label }));
}

function instrumentType(vehicle: string): InstrumentTypeBucket {
  if (vehicle === "STOCK") return "STOCK";
  if (vehicle === "ETF" || vehicle === "FUND" || vehicle === "INVESTMENT_TRUST") return "FUND";
  if (vehicle === "ETC") return "ETC";
  return "OTHER";
}

// ---------------------------------------------------------------------------
// Position results at the valuation date
// ---------------------------------------------------------------------------

type PositionResult = {
  p: PositionState;
  instrument: DemoInstrument;
  account: DemoAccount;
  isOpen: boolean;
  value: Decimal;
  quote: Decimal | null;
  source: PriceSource;
  priceDate: LocalDate | null;
  unrealised: Decimal;
  contribution: Decimal;
  irr: ReturnFigure;
  estimated: boolean;
};

function positionEstimated(instrument: DemoInstrument): boolean {
  return Boolean(instrument.estimate);
}

function holdingIrr(ps: PositionState[], terminal: Decimal, end: LocalDate, estimated: boolean): ReturnFigure {
  const flows: Flow[] = ps.flatMap((p) => p.irrFlows.map((f) => ({ date: f.date, amount: toStatFloat(D(f.amount)) })));
  const first = ps.map((p) => p.firstDate).sort()[0];
  const open = !terminal.isZero() || ps.some((p) => !p.qty.isZero());
  const last = open ? end : ps.map((p) => p.lastDisposal ?? end).sort().at(-1)!;
  if (open) flows.push({ date: end, amount: toStatFloat(r2(terminal)) });
  const days = daysBetween(first, last) + 1;
  return returnFigure(xirr(flows, days >= 365 ? 365 : days), "MWR", { start: first, end: last }, estimated);
}

const POSITION_RESULTS: PositionResult[] = [...positions.values()].map((p) => {
  const instrument = instrumentById.get(p.instrumentId)!;
  const account = accountById.get(p.accountId)!;
  const isOpen = !p.qty.isZero();
  const v = valuationQuote(instrument, p, END);
  const value = isOpen ? r2(p.qty.mul(majorPrice(instrument, v.quote)).mul(fxBase(instrument.currency === "USD" ? "USD" : "GBP", END))) : new Decimal(0);
  const estimated = positionEstimated(instrument);
  return {
    p,
    instrument,
    account,
    isOpen,
    value,
    quote: isOpen ? v.quote : p.lastTradePrice,
    source: isOpen ? v.source : instrument.estimate ?? "MARKET",
    priceDate: isOpen ? v.priceDate : p.lastDisposal,
    unrealised: isOpen ? value.minus(p.pool) : new Decimal(0),
    contribution: value.plus(p.tradeCash).plus(p.income),
    irr: holdingIrr([p], value, END, estimated),
    estimated
  };
});

const TOTAL = valueAt(END);
const END_AGG = PORTFOLIO.get(END)!;
const SECURITIES = END_AGG.holdings;
const CASH_VALUE = END_AGG.cash;
const weightOf = (d: Decimal): number => (TOTAL.isZero() ? 0 : round6(toStatFloat(d.div(TOTAL).toDecimalPlaces(10))));

type InstrumentAggregate = {
  instrument: DemoInstrument;
  results: PositionResult[];
  accountIds: string[];
  value: Decimal;
  isOpen: boolean;
  contribution: Decimal;
  realised: Decimal;
  income: Decimal;
  unrealised: Decimal;
  irr: ReturnFigure;
  estimated: boolean;
};

const INSTRUMENT_AGGS: InstrumentAggregate[] = INSTRUMENTS.map((instrument) => {
  const results = POSITION_RESULTS.filter((r) => r.instrument.id === instrument.id);
  const value = results.reduce((s, r) => s.plus(r.value), new Decimal(0));
  return {
    instrument,
    results,
    accountIds: results.map((r) => r.account.id).sort(),
    value,
    isOpen: results.some((r) => r.isOpen),
    contribution: results.reduce((s, r) => s.plus(r.contribution), new Decimal(0)),
    realised: results.reduce((s, r) => s.plus(r.p.realised), new Decimal(0)),
    income: results.reduce((s, r) => s.plus(r.p.income), new Decimal(0)),
    unrealised: results.reduce((s, r) => s.plus(r.unrealised), new Decimal(0)),
    irr: holdingIrr(results.map((r) => r.p), value, END, positionEstimated(instrument)),
    estimated: positionEstimated(instrument)
  };
}).filter((a) => a.results.length > 0);

const CASH_ROWS = ACCOUNTS.flatMap((account) => {
  const c = cash.get(account.id)!;
  return (["GBP", "USD"] as const)
    .filter((ccy) => !c[ccy].isZero())
    .map((ccy) => ({ account, currency: ccy, native: c[ccy], value: ccy === "USD" ? r2(c[ccy].mul(fxBase("USD", END))) : c[ccy] }));
});

// ---------------------------------------------------------------------------
// Trust summary
// ---------------------------------------------------------------------------

function coverageFor(results: PositionResult[]) {
  const bySource = Object.fromEntries(PRICE_SOURCES.map((s) => [s, new Decimal(0)])) as Record<PriceSource, Decimal>;
  for (const r of results.filter((x) => x.isOpen)) bySource[r.source] = bySource[r.source].plus(r.value);
  return bySource;
}

const BY_SOURCE = coverageFor(POSITION_RESULTS);
const ESTIMATED_VALUE = BY_SOURCE.MARKET_STALE.plus(BY_SOURCE.BROKER_SNAPSHOT).plus(BY_SOURCE.TRADE_INTERPOLATED).plus(BY_SOURCE.TRADE_CARRIED);
const WGEF_RESULT = POSITION_RESULTS.find((r) => r.instrument.id === "demo-ins-wgef")!;

const DEMO_ISSUES: ValuationIssueSummary[] = [
  {
    kind: "UNPRICED_POSITION",
    severity: "warn",
    count: 1,
    examples: [{ instrumentId: "demo-ins-wgef", name: "Workplace Global Equity Fund", date: WGEF_RESULT.priceDate ?? undefined, message: `Estimated from a trade ${daysBetween(WGEF_RESULT.priceDate ?? END, END)} days ago; no market listing.` }]
  },
  {
    kind: "UNRESOLVED_SYMBOL",
    severity: "info",
    count: 1,
    examples: [{ instrumentId: "demo-ins-qfbi", name: "Quillfeather Bio", message: "No market listing found (delisted); valued from ledger trade prices." }]
  }
];

const EVIDENCE_AT = "2026-11-20T05:10:04.000Z";

export const demoTrust: TrustSummary = {
  valuation: { state: "CURRENT", runId: RUN_ID, builtAt: BUILT_AT, valuationDate: END, latestPriceDate: LATEST_PRICE_DATE },
  coverage: {
    asOf: END,
    marketShare: round6(toStatFloat(BY_SOURCE.MARKET.div(BY_SOURCE.MARKET.plus(ESTIMATED_VALUE)).toDecimalPlaces(10))),
    bySource: Object.fromEntries(PRICE_SOURCES.map((s) => [s, money(BY_SOURCE[s])])) as Record<PriceSource, DecimalString>,
    securitiesValue: money(SECURITIES),
    marketValue: money(BY_SOURCE.MARKET),
    estimatedValue: money(ESTIMATED_VALUE),
    cashValue: money(CASH_VALUE),
    unpricedCount: 0,
    unpriced: [],
    estimated: POSITION_RESULTS.filter((r) => r.isOpen && !isMarketPriced(r.source)).map((r) => ({
      instrumentId: r.instrument.id,
      accountId: r.account.id,
      name: r.instrument.name,
      symbol: r.instrument.symbol,
      priceSource: r.source,
      priceDate: r.priceDate,
      value: money(r.value)
    })),
    missingFxCurrencies: [],
    complete: true,
    live: null
  },
  issues: DEMO_ISSUES,
  reconciliation: { status: "MATCHED", asOf: EVIDENCE_AT, mismatches: 0 },
  accounts: ACCOUNTS.map((a) => ({
    accountId: a.id,
    name: a.name,
    wrapper: a.wrapper,
    broker: a.broker,
    archived: a.archived,
    evidenceAt: a.brokerEvidence ? EVIDENCE_AT : null,
    reconciliation: a.brokerEvidence ? "MATCHED" : "NONE",
    mismatches: 0
  }))
};

// ---------------------------------------------------------------------------
// Filters
// ---------------------------------------------------------------------------

export const demoFilters: AnalyticsFilters = {
  accounts: ACCOUNTS.map((a) => ({ id: a.id, name: a.name, wrapper: a.wrapper, broker: a.broker, currency: a.currency, archived: a.archived, firstActivity: firstActivity.get(a.id) ?? null })),
  wrappers: [...new Set(ACCOUNTS.map((a) => a.wrapper))],
  brokers: ACCOUNTS.map((a) => a.broker),
  benchmarks: [
    { code: "FTSE_ALL_WORLD", name: "FTSE All-World (VWRP)", symbol: "VWRP.L", isDefault: true, firstQuoteDate: "2019-07-23" },
    { code: "SP500", name: "S&P 500 (VUAG)", symbol: "VUAG.L", isDefault: false, firstQuoteDate: "2019-05-14" },
    { code: "FTSE100", name: "FTSE 100 (VUKG)", symbol: "VUKG.L", isDefault: false, firstQuoteDate: "2019-07-23" },
    { code: "NASDAQ100", name: "Nasdaq 100 (CNX1)", symbol: "CNX1.L", isDefault: false, firstQuoteDate: "2010-01-26" }
  ],
  inception: START,
  valuationDate: END,
  baseCurrency: "GBP",
  settings: { defaultBenchmarkCode: "FTSE_ALL_WORLD", concentrationThreshold: 0.1, timeZone: "Europe/London" }
};

// ---------------------------------------------------------------------------
// Overview
// ---------------------------------------------------------------------------

const ALL_SUMS = windowSums(START, END);
const NET_FLOWS = ALL_SUMS.deposits.minus(ALL_SUMS.withdrawals);
const INCOME = ALL_SUMS.dividends.plus(ALL_SUMS.interest);
const PERIOD_GAIN = TOTAL.minus(NET_FLOWS); // opening is 0 at inception
const MARKET_GAIN = TOTAL.minus(0).minus(NET_FLOWS).minus(INCOME).plus(ALL_SUMS.fees).minus(ALL_SUMS.fx);
const IRR_ALL = periodMwr(START, END);
const TWR_ALL = periodTwr(START, END);
const TWR_INDEX = twrIndex(START, END).index;

// Shadow portfolio: the same flows replayed into the benchmark at each flow date's close.
const BENCH_OPEN = benchmarkClose(addDays(START, -1));
const shadowValues = new Map<LocalDate, Decimal>();
let shadowUnits = new Decimal(0);
let clampedWithdrawals = 0;
for (const d of GRID) {
  const close = benchmarkClose(d);
  const f = netFlow(PORTFOLIO.get(d)!);
  if (!f.isZero()) {
    shadowUnits = shadowUnits.plus(f.div(close));
    if (shadowUnits.lt(0)) {
      shadowUnits = new Decimal(0);
      clampedWithdrawals += 1;
    }
  }
  shadowValues.set(d, r2(shadowUnits.mul(close)));
}
const SHADOW_FINAL = shadowValues.get(END)!;
const SHADOW_IRR = (() => {
  const flows: Flow[] = GRID.map((d) => ({ date: d, amount: -toStatFloat(r2(netFlow(PORTFOLIO.get(d)!))) })).filter((f) => f.amount !== 0);
  flows.push({ date: END, amount: toStatFloat(r2(SHADOW_FINAL)) });
  return returnFigure(xirr(flows), "MWR", { start: START, end: END }, false);
})();
const BENCHMARK_COVERAGE: BenchmarkCoverage = { status: "FULL", reason: null, firstQuoteDate: "2019-07-23", coverageStart: START, clampedWithdrawals, live: null };
const IRR_GAP = IRR_ALL.value !== null && SHADOW_IRR.value !== null ? round6(IRR_ALL.value - SHADOW_IRR.value) : null;

const FLOW_DAYS = new Set(GRID.filter((d) => PORTFOLIO.get(d)!.flowCount > 0));
const SAMPLE_DATES = GRID.filter((d) => WEEKLY.has(d) || FLOW_DAYS.has(d) || d === END);

function quality(agg: DayAgg): PointQuality {
  return agg.estimatedValue.gt(0) ? "ESTIMATED" : "MARKET";
}

let cumulativeNet = new Decimal(0);
const cumulativeNetByDate = new Map<LocalDate, Decimal>();
for (const d of GRID) {
  cumulativeNet = cumulativeNet.plus(netFlow(PORTFOLIO.get(d)!));
  cumulativeNetByDate.set(d, cumulativeNet);
}

function withQuality<P extends { date: LocalDate; quality?: PointQuality }>(point: P, q: PointQuality): P {
  if (q !== "MARKET") point.quality = q;
  return point;
}

const GROWTH_POINTS: OverviewData["growth"]["points"] = SAMPLE_DATES.map((d) => {
  const agg = PORTFOLIO.get(d)!;
  const value = agg.holdings.plus(agg.cash);
  const net = cumulativeNetByDate.get(d)!;
  const reference = net; // opening 0 + cumulative period flows
  return withQuality(
    {
      date: d,
      value: chart2(value),
      netInvested: chart2(net),
      reference: chart2(reference),
      gain: chart2(value.minus(net)),
      periodGain: chart2(value.minus(reference)),
      shadow: chart2(shadowValues.get(d)!),
      twrIndex: round6(TWR_INDEX.get(d)!),
      benchmarkIndex: round6(toStatFloat(benchmarkClose(d).div(BENCH_OPEN).toDecimalPlaces(10)))
    },
    quality(agg)
  );
});

const FLOW_MARKERS: FlowMarker[] = GRID.flatMap((d) => {
  const byKey = new Map<string, FlowMarker>();
  for (const f of PORTFOLIO.get(d)!.flows) {
    const key = `${f.accountId}:${f.kind}`;
    const existing = byKey.get(key);
    if (existing) {
      const total = D(existing.amountBase).plus(f.amount);
      existing.amountBase = money(total);
      existing.amount = chart2(total);
      existing.count += 1;
    } else byKey.set(key, { date: d, accountId: f.accountId, kind: f.kind, amount: chart2(f.amount), amountBase: money(f.amount), count: 1 });
  }
  return [...byKey.values()];
});

// Demo instrument ids are synthetic and resolve to nothing, so each serves as its own instrument
// token (`instrumentToken`, the field links use; services put the user's blind index there).
function moverRow(a: InstrumentAggregate): MoverRow {
  return {
    instrumentId: a.instrument.id,
    instrumentToken: a.instrument.id,
    name: a.instrument.name,
    symbol: a.instrument.symbol,
    accountIds: a.accountIds,
    contribution: money(a.contribution),
    realised: money(a.realised),
    unrealisedChange: money(a.unrealised),
    income: money(a.income),
    returnPct: a.irr.value,
    isOpen: a.isOpen,
    estimated: a.estimated
  };
}

const RANKED = [...INSTRUMENT_AGGS].sort((a, b) => b.contribution.comparedTo(a.contribution));

// ---------------------------------------------------------------------------
// Allocation and diversification
// ---------------------------------------------------------------------------

function bucketOf(dimension: Dimension, instrument: DemoInstrument, accountId: string): string {
  const c = instrument.classification;
  switch (dimension) {
    case "assetClass":
      return c.assetClass.value;
    case "vehicle":
      return c.vehicle.value;
    case "instrumentType":
      return instrumentType(c.vehicle.value);
    case "sector":
      return c.sector.value;
    case "region":
      return c.region.value;
    case "currency":
      return instrument.currency === "GBX" ? "GBP" : instrument.currency;
    case "account":
      return accountId;
    case "wrapper":
      return accountById.get(accountId)!.wrapper;
    case "broker":
      return accountById.get(accountId)!.broker.slug;
    case "holding":
      return instrument.id;
  }
}

function cashBucket(dimension: Dimension, accountId: string, currency: string): string {
  switch (dimension) {
    case "currency":
      return currency;
    case "account":
      return accountId;
    case "wrapper":
      return accountById.get(accountId)!.wrapper;
    case "broker":
      return accountById.get(accountId)!.broker.slug;
    case "holding":
      return `CASH:${currency}`;
    default:
      return "CASH";
  }
}

function bucketLabel(dimension: Dimension, bucket: string): string {
  if (bucket.startsWith("CASH:")) return `Cash (${bucket.slice(5)})`;
  if (dimension === "account") return accountById.get(bucket)?.name ?? bucket;
  if (dimension === "broker") return ACCOUNTS.find((a) => a.broker.slug === bucket)?.broker.name ?? bucket;
  if (dimension === "holding") return instrumentById.get(bucket)?.name ?? bucket;
  if (dimension === "currency") return bucket;
  return LABELS[dimension]?.[bucket] ?? bucket;
}

const ACCOUNT_LIKE = new Set<Dimension>(["account", "wrapper", "broker"]);

function accountsIrr(accountIds: string[]): ReturnFigure {
  return periodMwr(START, END, accountIds);
}

function sliceReturn(dimension: Dimension, bucket: string, members: PositionResult[]): ReturnFigure | null {
  if (bucket === "CASH" || bucket.startsWith("CASH:")) return null;
  if (ACCOUNT_LIKE.has(dimension)) {
    const ids = ACCOUNTS.filter((a) => bucketOf(dimension, INSTRUMENTS[0], a.id) === bucket).map((a) => a.id);
    return accountsIrr(ids);
  }
  // Pooled XIRR over every position (open or closed) in the bucket; never an average.
  const pooled = POSITION_RESULTS.filter((r) => bucketOf(dimension, r.instrument, r.account.id) === bucket);
  if (pooled.length === 0) return null;
  const terminal = members.reduce((s, r) => s.plus(r.value), new Decimal(0));
  return holdingIrr(pooled.map((r) => r.p), terminal, END, pooled.some((r) => r.estimated));
}

function breakdown(dimension: Dimension): AllocationSlice[] {
  const buckets = new Map<string, { value: Decimal; members: Map<string, AllocationMember & { valueDec: Decimal }>; results: PositionResult[]; instruments: Set<string>; isCash: boolean; estimated: boolean }>();
  const slot = (bucket: string, isCash: boolean) => {
    let b = buckets.get(bucket);
    if (!b) {
      b = { value: new Decimal(0), members: new Map(), results: [], instruments: new Set(), isCash, estimated: false };
      buckets.set(bucket, b);
    }
    return b;
  };
  for (const r of POSITION_RESULTS.filter((x) => x.isOpen)) {
    const bucket = bucketOf(dimension, r.instrument, r.account.id);
    const b = slot(bucket, false);
    b.value = b.value.plus(r.value);
    b.results.push(r);
    b.instruments.add(r.instrument.id);
    if (r.estimated) b.estimated = true;
    const key = ACCOUNT_LIKE.has(dimension) ? `${r.account.id}:${r.instrument.id}` : r.instrument.id;
    const m = b.members.get(key);
    if (m) {
      m.valueDec = m.valueDec.plus(r.value);
      m.accountIds = [...new Set([...m.accountIds, r.account.id])].sort();
    } else b.members.set(key, { key: r.instrument.id, instrumentId: r.instrument.id, instrumentToken: r.instrument.id, accountIds: [r.account.id], name: r.instrument.name, symbol: r.instrument.symbol, currency: r.instrument.currency === "GBX" ? "GBP" : r.instrument.currency, value: "", weight: 0, valueDec: r.value });
  }
  for (const c of CASH_ROWS) {
    const bucket = cashBucket(dimension, c.account.id, c.currency);
    const b = slot(bucket, bucket === "CASH" || bucket.startsWith("CASH:"));
    b.value = b.value.plus(c.value);
    const key = `cash:${c.account.id}:${c.currency}`;
    b.members.set(key, { key, instrumentId: null, instrumentToken: null, accountIds: [c.account.id], name: `Cash (${c.currency}) · ${c.account.name}`, symbol: null, currency: c.currency, value: "", weight: 0, valueDec: c.value });
  }
  return [...buckets.entries()]
    .map(([bucket, b]) => ({
      dimension,
      bucket,
      label: bucketLabel(dimension, bucket),
      value: money(b.value),
      weight: weightOf(b.value),
      holdings: b.instruments.size,
      periodReturn: sliceReturn(dimension, bucket, b.results),
      isCash: b.isCash,
      isUnclassified: bucket === "UNCLASSIFIED",
      estimated: b.estimated,
      members: [...b.members.values()]
        .sort((x, y) => y.valueDec.comparedTo(x.valueDec))
        .map(({ valueDec, ...m }) => ({ ...m, value: money(valueDec), weight: weightOf(valueDec) }))
    }))
    .sort((x, y) => D(y.value).comparedTo(D(x.value)));
}

const BREAKDOWNS = Object.fromEntries(DIMENSIONS.map((d) => [d, breakdown(d)])) as Record<Dimension, AllocationSlice[]>;

const OPEN_INSTRUMENTS = INSTRUMENT_AGGS.filter((a) => a.isOpen).sort((a, b) => b.value.comparedTo(a.value));

function treemapBuckets(instrument: DemoInstrument, accountIds: string[]): Record<Dimension, string> {
  return Object.fromEntries(
    DIMENSIONS.map((d) => {
      if (!ACCOUNT_LIKE.has(d)) return [d, bucketOf(d, instrument, accountIds[0])];
      const values = new Set(accountIds.map((id) => bucketOf(d, instrument, id)));
      return [d, values.size === 1 ? [...values][0] : "MULTIPLE"];
    })
  ) as Record<Dimension, string>;
}

const TREEMAP: TreemapNode[] = [
  ...OPEN_INSTRUMENTS.map((a) => ({
    instrumentId: a.instrument.id,
    name: a.instrument.name,
    symbol: a.instrument.symbol,
    currency: a.instrument.currency === "GBX" ? "GBP" : a.instrument.currency,
    accountIds: a.results.filter((r) => r.isOpen).map((r) => r.account.id).sort(),
    value: money(a.value),
    weight: weightOf(a.value),
    periodReturn: a.irr,
    buckets: treemapBuckets(a.instrument, a.results.filter((r) => r.isOpen).map((r) => r.account.id)),
    lookThroughAvailable: false
  })),
  ...CASH_ROWS.map((c) => ({
    instrumentId: null,
    name: `Cash (${c.currency})`,
    symbol: null,
    currency: c.currency,
    accountIds: [c.account.id],
    value: money(c.value),
    weight: weightOf(c.value),
    periodReturn: null,
    buckets: Object.fromEntries(DIMENSIONS.map((d) => [d, cashBucket(d, c.account.id, c.currency)])) as Record<Dimension, string>,
    lookThroughAvailable: false
  }))
];

const securityWeightsSq = OPEN_INSTRUMENTS.reduce((s, a) => s + Math.pow(toStatFloat(a.value.div(SECURITIES).toDecimalPlaces(12)), 2), 0);
const topWeight = (n: number) => weightOf(OPEN_INSTRUMENTS.slice(0, n).reduce((s, a) => s.plus(a.value), new Decimal(0)));
const stockValue = OPEN_INSTRUMENTS.filter((a) => a.instrument.classification.vehicle.value === "STOCK").reduce((s, a) => s.plus(a.value), new Decimal(0));
const THRESHOLD = 0.1;

// Allocation over time by sector: month ends plus the valuation date.
const OVER_TIME_DATES = GRID.filter((d) => d === endOfMonth(d) || d === END);

/** Allocation over time for any dimension (month ends plus the valuation date). */
export function demoOverTime(dimension: Dimension): DiversificationData["overTime"] {
  return overTime(dimension);
}

function overTime(dimension: Dimension): DiversificationData["overTime"] {
  const points = OVER_TIME_DATES.map((d) => {
    const values = new Map<string, Decimal>();
    const add = (bucket: string, v: Decimal) => values.set(bucket, (values.get(bucket) ?? new Decimal(0)).plus(v));
    for (const p of positions.values()) {
      const entry = p.series.get(d);
      if (!entry || entry.qty.isZero()) continue;
      add(bucketOf(dimension, instrumentById.get(p.instrumentId)!, p.accountId), entry.value);
    }
    for (const account of ACCOUNTS) {
      const byCurrency = accountDays.get(account.id)!.get(d)?.cashByCurrency;
      if (!byCurrency) continue;
      for (const ccy of ["GBP", "USD"] as const) if (!byCurrency[ccy].isZero()) add(cashBucket(dimension, account.id, ccy), byCurrency[ccy]);
    }
    const total = [...values.values()].reduce((s, v) => s.plus(v), new Decimal(0));
    return {
      date: d,
      total: money(total),
      complete: total.gt(0),
      weights: Object.fromEntries([...values].map(([k, v]) => [k, total.gt(0) ? round6(toStatFloat(v.div(total).toDecimalPlaces(10))) : 0])),
      values: Object.fromEntries([...values].map(([k, v]) => [k, money(v)]))
    };
  });
  const endOrder = BREAKDOWNS[dimension].map((s) => s.bucket);
  const seen = new Set(points.flatMap((p) => Object.keys(p.values)));
  const historical = [...seen].filter((b) => !endOrder.includes(b)).sort();
  return { dimension, buckets: [...endOrder, ...historical].map((bucket) => ({ bucket, label: bucketLabel(dimension, bucket) })), points };
}

function editorRow(instrument: DemoInstrument): ClassificationEditorRow {
  const agg = INSTRUMENT_AGGS.find((a) => a.instrument.id === instrument.id);
  const supplied = { ...instrument.classification };
  for (const [field, v] of Object.entries(instrument.supplied ?? {})) supplied[field as ClassificationField] = v as Classified;
  return {
    instrumentId: instrument.id,
    instrumentToken: instrument.id,
    name: instrument.name,
    symbol: instrument.symbol,
    isOpen: agg?.isOpen ?? false,
    value: money(agg?.value ?? new Decimal(0)),
    resolved: instrument.classification,
    supplied,
    override: instrument.override ?? null,
    overrideUpdatedAt: instrument.override ? "2026-11-02T19:21:40.000Z" : null
  };
}

export const demoDiversification: DiversificationData = {
  query: demoQuery,
  asOf: END,
  total: money(TOTAL),
  securitiesValue: money(SECURITIES),
  cashValue: money(CASH_VALUE),
  dimension: "sector",
  breakdowns: BREAKDOWNS,
  unclassifiedWeight: Object.fromEntries(
    DIMENSIONS.map((d) => [d, BREAKDOWNS[d].find((s) => s.isUnclassified)?.weight ?? 0]).filter(([, w]) => (w as number) > 0)
  ),
  treemap: TREEMAP,
  concentration: {
    top1: topWeight(1),
    top5: topWeight(5),
    top10: topWeight(10),
    effectiveN: OPEN_INSTRUMENTS.length ? round6(1 / securityWeightsSq) : null,
    singleStockWeight: weightOf(stockValue),
    fundWeight: weightOf(SECURITIES.minus(stockValue)),
    cashWeight: weightOf(CASH_VALUE),
    threshold: THRESHOLD,
    overThreshold: OPEN_INSTRUMENTS.filter((a) => weightOf(a.value) > THRESHOLD).map((a) => ({ instrumentId: a.instrument.id, instrumentToken: a.instrument.id, name: a.instrument.name, symbol: a.instrument.symbol, weight: weightOf(a.value) })),
    instrumentCount: OPEN_INSTRUMENTS.length,
    investedSecuritiesValue: money(SECURITIES),
    portfolioValue: money(TOTAL),
    largest: OPEN_INSTRUMENTS.slice(0, 10).map((a) => ({
      instrumentId: a.instrument.id,
      instrumentToken: a.instrument.id,
      name: a.instrument.name,
      symbol: a.instrument.symbol,
      accountIds: a.results.filter((r) => r.isOpen).map((r) => r.account.id).sort(),
      value: money(a.value),
      weight: weightOf(a.value),
      securitiesWeight: round6(toStatFloat(a.value.div(SECURITIES).toDecimalPlaces(10)))
    }))
  },
  overTime: overTime("sector"),
  lookThrough: { available: false, plannedVersion: "v2" },
  classifications: INSTRUMENTS.filter((i) => INSTRUMENT_AGGS.some((a) => a.instrument.id === i.id)).map(editorRow),
  classificationOptions: { assetClass: optionList("assetClass"), vehicle: optionList("vehicle"), sector: optionList("sector"), region: optionList("region") },
  errors: []
};

// ---------------------------------------------------------------------------
// Overview object
// ---------------------------------------------------------------------------

const OPENING = new Decimal(0);
export const demoOverview: OverviewData = {
  query: demoQuery,
  headline: {
    value: money(TOTAL),
    opening: money(OPENING),
    securitiesValue: money(SECURITIES),
    cashValue: money(CASH_VALUE),
    netInvested: money(NET_FLOWS),
    lifetimeDeposits: money(ALL_SUMS.deposits),
    lifetimeWithdrawals: money(ALL_SUMS.withdrawals),
    gainAllTime: money(TOTAL.minus(NET_FLOWS)),
    gainAllTimePct: round6(toStatFloat(TOTAL.minus(NET_FLOWS).div(NET_FLOWS).toDecimalPlaces(10))),
    grossDeposits: money(ALL_SUMS.deposits),
    grossWithdrawals: money(ALL_SUMS.withdrawals),
    netFlows: money(NET_FLOWS),
    periodGain: money(PERIOD_GAIN),
    gainOnCapital: round6(toStatFloat(PERIOD_GAIN.div(OPENING.plus(ALL_SUMS.deposits)).toDecimalPlaces(10))),
    irr: IRR_ALL,
    twr: TWR_ALL,
    timing: { effect: IRR_ALL.value !== null && TWR_ALL.value !== null ? round6(IRR_ALL.value - TWR_ALL.value) : null, comparable: "ANNUALISED" },
    openInstruments: OPEN_INSTRUMENTS.length,
    benchmark: {
      code: "FTSE_ALL_WORLD",
      name: "FTSE All-World (VWRP)",
      symbol: "VWRP.L",
      coverage: BENCHMARK_COVERAGE,
      openingSeed: money(OPENING),
      shadowValue: money(SHADOW_FINAL),
      aheadBy: money(TOTAL.minus(SHADOW_FINAL)),
      irr: SHADOW_IRR,
      irrGap: IRR_GAP,
      matchedIrr: IRR_ALL,
      matchedNetFlows: money(NET_FLOWS)
    }
  },
  growth: { sampling: "WEEKLY", points: GROWTH_POINTS, flows: FLOW_MARKERS },
  waterfall: {
    opening: money(OPENING),
    netDeposits: money(NET_FLOWS),
    marketGain: money(MARKET_GAIN),
    fxEffect: money(ALL_SUMS.fx),
    income: money(INCOME),
    fees: money(ALL_SUMS.fees),
    closing: money(TOTAL),
    quality: ESTIMATED_VALUE.gt(0) ? "ESTIMATED" : "MARKET"
  },
  movers: {
    top: RANKED.filter((a) => a.contribution.gt(0)).slice(0, 5).map(moverRow),
    bottom: [...RANKED].reverse().filter((a) => a.contribution.lt(0)).slice(0, 5).map(moverRow)
  },
  allocation: BREAKDOWNS.assetClass,
  instrumentTypes: BREAKDOWNS.instrumentType,
  trust: demoTrust,
  errors: []
};

// ---------------------------------------------------------------------------
// Performance
// ---------------------------------------------------------------------------

const MONTH_NAMES = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

type Window = { start: LocalDate; end: LocalDate; partial: boolean };

function monthWindows(): Array<Window & { year: number; month: number }> {
  const out: Array<Window & { year: number; month: number }> = [];
  for (let m = startOfMonth(START); m <= END; m = addMonths(m, 1)) {
    const start = m < START ? START : m;
    const monthEnd = endOfMonth(m);
    const end = monthEnd > END ? END : monthEnd;
    out.push({ year: Number(m.slice(0, 4)), month: Number(m.slice(5, 7)), start, end, partial: start !== m || end !== monthEnd });
  }
  return out;
}

function yearWindows(): Array<Window & { year: number }> {
  const out: Array<Window & { year: number }> = [];
  for (let y = Number(START.slice(0, 4)); y <= Number(END.slice(0, 4)); y++) {
    const first = `${y}-01-01`;
    const last = `${y}-12-31`;
    const start = first < START ? START : first;
    const end = last > END ? END : last;
    out.push({ year: y, start, end, partial: start !== first || end !== last });
  }
  return out;
}

function periodRow(label: string, w: Window, children?: PeriodRow[]): PeriodRow {
  const sums = windowSums(w.start, w.end);
  const opening = valueAt(addDays(w.start, -1));
  const closing = valueAt(w.end);
  const row: PeriodRow = {
    label,
    start: w.start,
    end: w.end,
    partial: w.partial,
    opening: money(opening),
    deposits: money(sums.deposits),
    withdrawals: money(sums.withdrawals),
    flowCount: sums.flowCount,
    gain: money(closing.minus(opening).minus(sums.deposits).plus(sums.withdrawals)),
    income: money(sums.dividends.plus(sums.interest)),
    fees: money(sums.fees),
    closing: money(closing),
    irr: periodMwr(w.start, w.end),
    twr: periodTwr(w.start, w.end),
    estimated: sums.estimated
  };
  if (children) row.children = children;
  return row;
}

const MONTHS = monthWindows();
const YEARS = yearWindows();

const PERIOD_TABLE: PeriodRow[] = [...YEARS].reverse().map((y) => {
  const children = MONTHS.filter((m) => m.year === y.year)
    .reverse()
    .map((m) => periodRow(`${MONTH_NAMES[m.month - 1]} ${m.year}`, m));
  return periodRow(y.end === END && y.partial ? `${y.year} to date` : String(y.year), y, children);
});

function shadowWindowIrr(w: Window): ReturnFigure {
  const opening = valueAt(addDays(w.start, -1));
  let units = opening.div(benchmarkClose(addDays(w.start, -1)));
  const flows: Flow[] = [{ date: addDays(w.start, -1), amount: -toStatFloat(r2(opening)) }];
  for (const d of gridBetween(w.start, w.end)) {
    const f = netFlow(PORTFOLIO.get(d)!);
    if (f.isZero()) continue;
    units = Decimal.max(0, units.plus(f.div(benchmarkClose(d))));
    flows.push({ date: d, amount: -toStatFloat(r2(f)) });
  }
  flows.push({ date: w.end, amount: toStatFloat(r2(units.mul(benchmarkClose(w.end)))) });
  const days = daysBetween(w.start, w.end) + 1;
  return returnFigure(xirr(flows, days >= 365 ? 365 : days), "MWR", { start: w.start, end: w.end }, false);
}

function benchmarkReturn(w: Window): ReturnFigure {
  const days = daysBetween(w.start, w.end) + 1;
  const cumulative = toStatFloat(benchmarkClose(w.end).div(benchmarkClose(addDays(w.start, -1))).toDecimalPlaces(10)) - 1;
  const rate = days >= 365 ? Math.pow(1 + cumulative, 365 / days) - 1 : cumulative;
  return returnFigure({ rate, status: "OK" }, "TWR", { start: w.start, end: w.end }, false);
}

const MONTH_ENDS = GRID.filter((d) => d === endOfMonth(d));
const ROLLING_DATES = [...MONTH_ENDS, END];

function contributionBucket(period: string, w: Window): ContributionBucket {
  const sums = windowSums(w.start, w.end);
  return { period, start: w.start, end: w.end, partial: w.partial, deposits: money(sums.deposits), withdrawals: money(sums.withdrawals), net: money(sums.deposits.minus(sums.withdrawals)), flowCount: sums.flowCount };
}

// Drawdown on the TWR wealth index (full grid), reported on the growth sample dates.
const DRAWDOWN = (() => {
  let peak = 1;
  let peakDate = START;
  let max: PerformanceData["drawdown"]["max"] = null;
  let maxPeakLevel = 1;
  const byDate = new Map<LocalDate, { dd: number; level: number; peakDate: LocalDate }>();
  for (const d of GRID) {
    const level = TWR_INDEX.get(d)!;
    if (level >= peak) {
      peak = level;
      peakDate = d;
    }
    const dd = level / peak - 1;
    byDate.set(d, { dd, level, peakDate });
    if (!max || dd < max.depth) {
      max = { depth: round6(dd), peak: peakDate, trough: d, recovered: null, daysToRecover: null };
      maxPeakLevel = peak;
    }
  }
  if (max && max.depth < 0) {
    const recovery = GRID.find((d) => d > max!.trough && TWR_INDEX.get(d)! >= maxPeakLevel);
    if (recovery) {
      max.recovered = recovery;
      max.daysToRecover = daysBetween(max.peak, recovery);
    }
  }
  return { byDate, max: max && max.depth < 0 ? max : null };
})();

const HOLDING_PERF: HoldingPerformanceRow[] = INSTRUMENT_AGGS.map((a) => {
  const ps = a.results.map((r) => r.p);
  const first = ps.map((p) => p.firstDate).sort()[0];
  const last = a.isOpen ? END : ps.map((p) => p.lastDisposal ?? END).sort().at(-1)!;
  const outlay = ps.reduce((s, p) => s.plus(p.purchaseOutlay), new Decimal(0));
  const total = a.realised.plus(a.unrealised).plus(a.income);
  const latestSource = a.results.find((r) => r.isOpen)?.source ?? a.results[0].source;
  return {
    instrumentId: a.instrument.id,
    instrumentToken: a.instrument.id,
    accountIds: a.accountIds,
    name: a.instrument.name,
    symbol: a.instrument.symbol,
    vehicle: a.instrument.classification.vehicle.value,
    instrumentType: instrumentType(a.instrument.classification.vehicle.value),
    isOpen: a.isOpen,
    firstDate: first,
    lastDate: last,
    holdingDays: daysBetween(first, last),
    openingValue: "0.00",
    purchaseOutlay: money(outlay),
    capitalDeployed: money(outlay),
    realised: money(a.realised),
    unrealisedStart: "0.00",
    unrealised: money(a.unrealised),
    unrealisedChange: money(a.unrealised),
    income: money(a.income),
    total: money(total),
    contribution: money(a.contribution),
    irr: a.irr,
    priceSource: latestSource,
    estimated: a.estimated
  };
}).sort((x, y) => D(y.contribution).abs().comparedTo(D(x.contribution).abs()));

const HOLDINGS_CONTRIBUTION = INSTRUMENT_AGGS.reduce((s, a) => s.plus(a.contribution), new Decimal(0));
const ACCOUNT_FEES = GRID.reduce((s, d) => s.plus(PORTFOLIO.get(d)!.fees), new Decimal(0));
const ATTRIBUTION_OTHER = PERIOD_GAIN.minus(HOLDINGS_CONTRIBUTION).minus(ALL_SUMS.interest).minus(ALL_SUMS.cashFx).plus(ACCOUNT_FEES);

export const demoPerformance: PerformanceData = {
  query: demoQuery,
  calendarYears: YEARS.map((y) => ({
    year: y.year,
    start: y.start,
    end: y.end,
    partial: y.partial,
    irr: periodMwr(y.start, y.end),
    twr: periodTwr(y.start, y.end),
    benchmarkReturn: benchmarkReturn(y),
    benchmarkShadowIrr: shadowWindowIrr(y)
  })),
  rollingIrr: ROLLING_DATES.map((d) => {
    const windowOpen = addMonths(d, -12);
    const hasYear = windowOpen >= addDays(START, -1);
    const sinceDays = daysBetween(START, d) + 1;
    return {
      date: d,
      irr12m: hasYear ? periodMwr(addDays(windowOpen, 1), d).value : null,
      windowStart: hasYear ? addDays(windowOpen, 1) : null,
      sinceInception: sinceDays > 1 ? periodMwr(START, d).value : null,
      sinceInceptionAnnualised: sinceDays >= 365
    };
  }),
  rollingIrrMeta: { inception: START, basisTransitionDate: addDays(START, 364) },
  benchmarkDuel: {
    code: "FTSE_ALL_WORLD",
    name: "FTSE All-World (VWRP)",
    symbol: "VWRP.L",
    coverage: BENCHMARK_COVERAGE,
    openingSeed: money(OPENING),
    points: SAMPLE_DATES.map((d) => withQuality({ date: d, actual: chart2(valueAt(d)), shadow: chart2(shadowValues.get(d)!) }, quality(PORTFOLIO.get(d)!))),
    actualFinal: money(TOTAL),
    shadowFinal: money(SHADOW_FINAL),
    aheadBy: money(TOTAL.minus(SHADOW_FINAL)),
    actualIrr: IRR_ALL,
    shadowIrr: SHADOW_IRR,
    irrGap: IRR_GAP,
    matchedIrr: IRR_ALL,
    matchedNetFlows: money(NET_FLOWS)
  },
  flows: FLOW_MARKERS,
  timing: { irr: IRR_ALL, twr: TWR_ALL, effect: demoOverview.headline.timing.effect, comparable: "ANNUALISED" },
  monthly: MONTHS.map((m) => {
    const opening = valueAt(addDays(m.start, -1));
    const sums = windowSums(m.start, m.end);
    return {
      year: m.year,
      month: m.month,
      start: m.start,
      end: m.end,
      partial: m.partial,
      mwr: periodMwr(m.start, m.end).value,
      twr: periodTwr(m.start, m.end).value,
      opening: money(opening),
      closing: money(valueAt(m.end)),
      netFlows: money(sums.deposits.minus(sums.withdrawals)),
      estimated: sums.estimated
    };
  }),
  periodTable: PERIOD_TABLE,
  contributions: {
    monthly: MONTHS.map((m) => contributionBucket(`${m.year}-${String(m.month).padStart(2, "0")}`, m)),
    yearly: YEARS.map((y) => contributionBucket(String(y.year), y)),
    defaultGranularity: "YEAR"
  },
  drawdown: {
    series: SAMPLE_DATES.map((d) => {
      const x = DRAWDOWN.byDate.get(d)!;
      return { date: d, drawdown: round6(x.dd), wealthIndex: round6(x.level), peakDate: x.peakDate };
    }),
    max: DRAWDOWN.max,
    current: round6(DRAWDOWN.byDate.get(END)!.dd)
  },
  holdings: HOLDING_PERF,
  attribution: {
    holdings: money(HOLDINGS_CONTRIBUTION),
    cashInterest: money(ALL_SUMS.interest),
    cashFx: money(ALL_SUMS.cashFx),
    accountFees: money(ACCOUNT_FEES),
    other: money(ATTRIBUTION_OTHER),
    total: money(PERIOD_GAIN)
  },
  byAccount: ACCOUNTS.map((a) => {
    const value = valueAt(END, [a.id]);
    const sums = windowSums(START, END, [a.id]);
    const net = sums.deposits.minus(sums.withdrawals);
    const first = firstActivity.get(a.id) ?? null;
    return {
      accountId: a.id,
      name: a.name,
      wrapper: a.wrapper,
      broker: a.broker.name,
      archived: a.archived,
      firstActivity: first,
      value: money(value),
      netInvested: money(net),
      gain: money(value.minus(net)),
      irr: periodMwr(first ?? START, END, [a.id]),
      twr: periodTwr(first ?? START, END, [a.id])
    };
  }),
  errors: []
};

// ---------------------------------------------------------------------------
// Holdings
// ---------------------------------------------------------------------------

function sparkline(instrument: DemoInstrument): Sparkline {
  const from = addDays(END, -364);
  if (instrument.delistedAfter && instrument.delistedAfter < from) return null;
  const dates: LocalDate[] = [];
  for (let d = from; d <= END; d = addDays(d, 7)) dates.push(d);
  if (dates.at(-1) !== END) dates.push(END);
  const trades = POSITION_RESULTS.filter((r) => r.instrument.id === instrument.id).flatMap((r) => r.p.trades);
  const adjusted: Array<number | null> = dates.map((d) => {
    if (instrument.estimate === "TRADE_CARRIED") {
      // No market data: the path is the last trade price carried forward.
      const last = trades.filter((t) => t.date <= d).sort((a, b) => (a.date < b.date ? -1 : 1)).at(-1);
      return last ? toStatFloat(D(last.price)) : null;
    }
    return toStatFloat(marketQuote(instrument, d).toDecimalPlaces(4)) / splitFactor(instrument, d);
  });
  const points = adjusted.slice(-53).map((x) => (x === null ? null : round6(x)));
  const known = points.filter((x): x is number => x !== null);
  if (known.length === 0) return null;
  return {
    currency: instrument.currency,
    start: dates.slice(-53)[0],
    end: dates.at(-1)!,
    points,
    firstPrice: known[0].toFixed(4),
    lastPrice: known.at(-1)!.toFixed(4),
    estimated: Boolean(instrument.estimate)
  };
}

const HOLDING_ROWS_ALL: HoldingRow[] = POSITION_RESULTS.map((r) => {
  const { p, instrument, account } = r;
  const income = p.income;
  const totalReturn = p.realised.plus(r.unrealised).plus(income);
  const priceBase = r.quote ? majorPrice(instrument, r.quote).mul(fxBase(instrument.currency === "USD" ? "USD" : "GBP", r.priceDate ?? END)).toDecimalPlaces(6) : null;
  return {
    key: p.key,
    accountId: account.id,
    accountName: account.name,
    wrapper: account.wrapper,
    broker: account.broker,
    instrumentId: instrument.id,
    instrumentToken: instrument.id,
    name: instrument.name,
    symbol: instrument.symbol,
    vehicle: instrument.classification.vehicle.value,
    instrumentType: instrumentType(instrument.classification.vehicle.value),
    isOpen: r.isOpen,
    quantity: qtyString(p.qty),
    price: r.quote ? r.quote.toFixed(4) : null,
    priceCurrency: instrument.currency,
    priceDate: r.priceDate,
    priceSource: r.source,
    liveQuote: null,
    liveRate: null,
    priceBase: priceBase ? priceBase.toString() : null,
    value: money(r.value),
    weight: r.isOpen ? weightOf(r.value) : 0,
    averageCost: r.isOpen ? p.pool.div(p.qty).toDecimalPlaces(6).toString() : null,
    costBasis: money(p.pool),
    unrealised: money(r.unrealised),
    unrealisedPct: r.isOpen && p.pool.gt(0) ? round6(toStatFloat(r.unrealised.div(p.pool).toDecimalPlaces(10))) : null,
    realised: money(p.realised),
    income: money(income),
    totalReturn: money(totalReturn),
    periodTotalReturn: money(r.contribution),
    irr: r.irr,
    sparkline: sparkline(instrument),
    firstAcquired: p.firstDate,
    lastDisposed: p.lastDisposal
  };
}).sort((a, b) => D(b.value).comparedTo(D(a.value)) || a.name.localeCompare(b.name));

const HOLDINGS_SUMMARY: HoldingsData["summary"] = {
  irr: IRR_ALL,
  totalValue: money(TOTAL),
  securitiesValue: money(SECURITIES),
  cashValue: money(CASH_VALUE),
  cashWeight: weightOf(CASH_VALUE),
  openCount: HOLDING_ROWS_ALL.filter((r) => r.isOpen).length,
  closedCount: HOLDING_ROWS_ALL.filter((r) => !r.isOpen).length,
  cash: CASH_ROWS.map((c) => ({ accountId: c.account.id, accountName: c.account.name, currency: c.currency, balance: c.native.toFixed(2), value: money(c.value), fxMissing: false }))
};

export function demoHoldingsFor(status: "OPEN" | "CLOSED" | "ALL" = "OPEN"): HoldingsData {
  return {
    query: demoQuery,
    asOf: END,
    status,
    rows: HOLDING_ROWS_ALL.filter((r) => status === "ALL" || (status === "OPEN") === r.isOpen),
    summary: HOLDINGS_SUMMARY,
    errors: []
  };
}

export const demoHoldings: HoldingsData = demoHoldingsFor("OPEN");

// ---------------------------------------------------------------------------
// Holding detail
// ---------------------------------------------------------------------------

/** The demo detail for any instrument in the fixtures, optionally narrowed to one account. */
export function demoHoldingDetailFor(instrumentId: string, accountId?: string): HoldingDetail | null {
  const instrument = instrumentById.get(instrumentId);
  if (!instrument) return null;
  const results = POSITION_RESULTS.filter((r) => r.instrument.id === instrumentId && (!accountId || r.account.id === accountId));
  if (results.length === 0) return null;
  const ps = results.map((r) => r.p);
  const isOpen = results.some((r) => r.isOpen);
  const first = ps.map((p) => p.firstDate).sort()[0];
  const lastDisposal = isOpen ? null : ps.map((p) => p.lastDisposal ?? END).sort().at(-1)!;
  const qty = ps.reduce((s, p) => s.plus(p.qty), new Decimal(0));
  const value = results.reduce((s, r) => s.plus(r.value), new Decimal(0));
  const pool = ps.reduce((s, p) => s.plus(p.pool), new Decimal(0));
  const realised = ps.reduce((s, p) => s.plus(p.realised), new Decimal(0));
  const income = ps.reduce((s, p) => s.plus(p.income), new Decimal(0));
  const unrealised = value.minus(pool);
  const estimated = Boolean(instrument.estimate);
  const irr = holdingIrr(ps, value, END, estimated);
  const seriesEnd = instrument.delistedAfter ?? END;
  const priceDates = new Set<LocalDate>();
  for (let d = first < START ? START : addDays(first, -28); d <= seriesEnd; d = addDays(d, 7)) priceDates.add(d);
  for (const p of ps) for (const t of p.trades) priceDates.add(t.date);
  if (!instrument.delistedAfter) priceDates.add(END);
  const priceSource: PriceSource = instrument.estimate ?? "MARKET";
  const priceSeries = [...priceDates]
    .filter((d) => d >= START && d <= seriesEnd && (instrument.estimate !== "TRADE_CARRIED" || d >= first))
    .sort()
    .map((d) => {
      const carried = instrument.estimate === "TRADE_CARRIED" ? [...ps.flatMap((p) => p.trades)].filter((t) => t.date <= d).at(-1) : undefined;
      const price = carried ? toStatFloat(D(carried.price)) : toStatFloat(marketQuote(instrument, d).toDecimalPlaces(4));
      return { date: d, price, source: priceSource, splitFactor: splitFactor(instrument, d) };
    });
  const seriesDates = [...new Set(ps.flatMap((p) => [...p.series.keys()]))].sort().filter((d) => d >= first && (WEEKLY.has(d) || ps.some((p) => p.trades.some((t) => t.date === d)) || d === END || d === lastDisposal));
  const positionSeries = seriesDates.map((d) => {
    let q = new Decimal(0);
    let v = new Decimal(0);
    let c = new Decimal(0);
    for (const p of ps) {
      const entry = p.series.get(d) ?? [...p.series.entries()].filter(([k]) => k <= d).at(-1)?.[1];
      if (!entry) continue;
      q = q.plus(entry.qty);
      v = v.plus(entry.value);
      c = c.plus(entry.pool);
    }
    return withQuality({ date: d, quantity: round6(toStatFloat(q.toDecimalPlaces(6))), value: chart2(v), costBasis: chart2(c) }, estimated && !q.isZero() ? "ESTIMATED" : "MARKET");
  });
  const accountIds = new Set(results.map((r) => r.account.id));
  const txs = transactions.filter((t) => t.instrumentId === instrumentId && accountIds.has(t.accountId)).reverse();
  const irrFlows: HoldingDetail["irrFlows"] = [...ps.flatMap((p) => p.irrFlows)].sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
  if (isOpen) irrFlows.push({ date: END, amount: money(value), kind: "TERMINAL" });
  const lastResult = results.find((r) => r.isOpen) ?? results[0];
  return {
    query: { ...demoQuery, scopeLabel: accountId ? accountById.get(accountId)!.name : demoQuery.scopeLabel },
    accountFilter: accountId ?? null,
    instrument: {
      id: instrument.id,
      token: instrument.id,
      name: instrument.name,
      symbol: instrument.symbol,
      isin: instrument.isin,
      vehicle: instrument.classification.vehicle.value,
      instrumentType: instrumentType(instrument.classification.vehicle.value),
      classification: instrument.classification,
      market: instrument.market
    },
    accounts: results.map((r) => ({ id: r.account.id, name: r.account.name, wrapper: r.account.wrapper, isOpen: r.isOpen })),
    priceSeries,
    splits: instrument.split ? [{ date: instrument.split.date, ratio: instrument.split.ratio, source: "both" }] : [],
    trades: ps.flatMap((p) => p.trades).sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0)),
    positionSeries,
    transactions: txs.map(({ instrumentId: _ignored, ...t }) => {
      void _ignored;
      return t;
    }),
    irrFlows,
    summary: {
      status: isOpen ? "OPEN" : "CLOSED",
      quantity: qtyString(qty),
      openingValue: "0.00",
      value: money(value),
      costBasis: money(pool),
      averageCost: isOpen && !qty.isZero() ? pool.div(qty).toDecimalPlaces(6).toString() : null,
      realised: money(realised),
      unrealised: money(unrealised),
      unrealisedPct: isOpen && pool.gt(0) ? round6(toStatFloat(unrealised.div(pool).toDecimalPlaces(10))) : null,
      income: money(income),
      periodContribution: money(results.reduce((s, r) => s.plus(r.contribution), new Decimal(0))),
      capitalDeployed: money(ps.reduce((s, p) => s.plus(p.purchaseOutlay), new Decimal(0))),
      proceeds: money(ps.reduce((s, p) => s.plus(p.proceeds), new Decimal(0))),
      irr,
      lastPrice: lastResult.quote && lastResult.priceDate ? { price: lastResult.quote.toFixed(4), currency: instrument.currency, date: lastResult.priceDate, source: lastResult.source } : null,
      firstDate: first,
      lastDate: lastDisposal
    },
    issues: DEMO_ISSUES.filter((i) => i.examples.some((e) => e.instrumentId === instrumentId)),
    errors: []
  };
}

/** NVIDIA in Trading 212: open, market-priced, with a 10:1 split, sales, and dividends. */
export const demoHoldingDetail: HoldingDetail = demoHoldingDetailFor("demo-ins-nvda")!;

/** The pension fund priced from its contributions only (TRADE_CARRIED). */
export const demoEstimatedHoldingDetail: HoldingDetail = demoHoldingDetailFor("demo-ins-wgef")!;

/** A closed, delisted position valued by interpolating its trades. */
export const demoClosedHoldingDetail: HoldingDetail = demoHoldingDetailFor("demo-ins-qfbi")!;

// ---------------------------------------------------------------------------
// Page states (WP4a): not built and empty scope (BUILD_NOTES decision 13)
// ---------------------------------------------------------------------------

function emptyReturn(basis: "MWR" | "TWR"): ReturnFigure {
  return { value: null, annualised: false, basis, status: "INSUFFICIENT_DATA", window: null, estimated: false };
}

const ZERO_BY_SOURCE = Object.fromEntries(PRICE_SOURCES.map((s) => [s, "0.00"])) as Record<PriceSource, DecimalString>;

/** An Overview with every computed section empty, for a query that has nothing to compute. */
function emptyOverview(query: ResolvedQuery, trust: TrustSummary): OverviewData {
  return {
    query,
    headline: {
      value: "0.00",
      opening: "0.00",
      securitiesValue: "0.00",
      cashValue: "0.00",
      netInvested: "0.00",
      lifetimeDeposits: "0.00",
      lifetimeWithdrawals: "0.00",
      gainAllTime: "0.00",
      gainAllTimePct: null,
      grossDeposits: "0.00",
      grossWithdrawals: "0.00",
      netFlows: "0.00",
      periodGain: "0.00",
      gainOnCapital: null,
      irr: emptyReturn("MWR"),
      twr: emptyReturn("TWR"),
      timing: { effect: null, comparable: "PERIOD" },
      openInstruments: 0,
      benchmark: null
    },
    growth: { sampling: "DAILY", points: [], flows: [] },
    waterfall: { opening: "0.00", netDeposits: "0.00", marketGain: "0.00", fxEffect: "0.00", income: "0.00", fees: "0.00", closing: "0.00", quality: "MARKET" },
    movers: { top: [], bottom: [] },
    allocation: [],
    instrumentTypes: [],
    trust,
    errors: []
  };
}

/** No valuation run yet (`query.run === null`): the "Valuation is being built" state. */
export const demoOverviewNotBuilt: OverviewData = emptyOverview(
  { ...demoQuery, run: null },
  {
    ...demoTrust,
    valuation: { state: "NOT_BUILT", runId: null, builtAt: null, valuationDate: null, latestPriceDate: null },
    coverage: { ...demoTrust.coverage, asOf: null, marketShare: null, bySource: ZERO_BY_SOURCE, securitiesValue: "0.00", marketValue: "0.00", estimatedValue: "0.00", cashValue: "0.00", estimated: [] },
    issues: []
  }
);

/** An explicit account selection matching none of the user's accounts (`query.scope.empty`). */
export const demoOverviewEmptyScope: OverviewData = emptyOverview(
  { ...demoQuery, accountIds: [], scope: { kind: "accounts", value: null, empty: true }, scopeLabel: "No matching accounts" },
  {
    ...demoTrust,
    coverage: { ...demoTrust.coverage, marketShare: null, bySource: ZERO_BY_SOURCE, securitiesValue: "0.00", marketValue: "0.00", estimatedValue: "0.00", cashValue: "0.00", estimated: [] },
    issues: [],
    accounts: []
  }
);

// ---------------------------------------------------------------------------
// Live prices (WP31)
// ---------------------------------------------------------------------------

/**
 * The live fixtures' states, as the evidence strip names them: `live` (a session open, quotes
 * current), `delayed` (a session open, the London quotes 15 minutes late), `afterClose` (the
 * London session over, its closes not stored yet), and `ratesOnly` (closes, with today's USD rate
 * live). The figures are the closing fixtures' own: these fixtures mark which inputs are live and
 * when they traded, they do not reprice anything.
 */
export type DemoLiveState = "live" | "delayed" | "afterClose" | "ratesOnly";
/** The zone every live time below is written in (the user's valuation time zone). */
export const DEMO_LIVE_TIME_ZONE = "Europe/London";

const LIVE_QUOTED: Record<DemoLiveState, readonly string[]> = {
  live: ["demo-ins-nvda", "demo-ins-vuag", "demo-ins-iitu"],
  delayed: ["demo-ins-nvda", "demo-ins-vuag", "demo-ins-iitu"],
  afterClose: ["demo-ins-vuag", "demo-ins-iitu"],
  ratesOnly: []
};
/** London listings, whose quotes the `delayed` state marks 15 minutes late. */
const LONDON_LISTINGS = new Set(["demo-ins-vuag", "demo-ins-iitu"]);

function liveQuoteFor(state: DemoLiveState, instrumentId: string): LiveQuoteMark | null {
  if (!LIVE_QUOTED[state].includes(instrumentId)) return null;
  if (state === "afterClose") return { quotedAt: `${END}T16:35:00.000Z`, localDate: END, localTime: "16:35", sessionOpen: false, delayed: false };
  const delayed = state === "delayed" && LONDON_LISTINGS.has(instrumentId);
  return delayed
    ? { quotedAt: `${END}T15:27:00.000Z`, localDate: END, localTime: "15:27", sessionOpen: true, delayed: true }
    : { quotedAt: `${END}T15:42:00.000Z`, localDate: END, localTime: "15:42", sessionOpen: true, delayed: false };
}

/** Today's live USD rate: pounds per dollar, as `LiveRateMark` states it. */
function liveUsdRate(state: DemoLiveState): LiveRateMark {
  return state === "afterClose"
    ? { currency: "USD", rate: "0.7893", quotedAt: `${END}T16:35:20.000Z`, localTime: "16:35" }
    : { currency: "USD", rate: "0.7893", quotedAt: `${END}T15:41:30.000Z`, localTime: "15:41" };
}

/** The newest of several quotes, open and delayed when any is (the scope mark's rule). */
function scopeQuote(quotes: readonly LiveQuoteMark[]): LiveQuoteMark | null {
  if (!quotes.length) return null;
  const newest = [...quotes].sort((a, b) => (a.quotedAt < b.quotedAt ? 1 : a.quotedAt > b.quotedAt ? -1 : 0))[0];
  return { ...newest, sessionOpen: quotes.some((q) => q.sessionOpen), delayed: quotes.some((q) => q.delayed && q.sessionOpen) };
}

type LiveResult = { result: PositionResult; liveQuote: LiveQuoteMark | null; liveRate: LiveRateMark | null };

function liveResults(state: DemoLiveState): LiveResult[] {
  return POSITION_RESULTS.filter((r) => r.isOpen && isMarketPriced(r.source)).map((result) => ({
    result,
    liveQuote: liveQuoteFor(state, result.instrument.id),
    liveRate: result.instrument.currency === "USD" ? liveUsdRate(state) : null
  }));
}

/** The scope's live mark in a state: the newest quote and the live rates applied. */
export function demoLiveMark(state: DemoLiveState): LiveMark {
  const results = liveResults(state);
  const quote = scopeQuote(results.flatMap((r) => (r.liveQuote ? [r.liveQuote] : [])));
  const usd = results.some((r) => r.liveRate !== null);
  return { quote, rates: usd ? [liveUsdRate(state)] : [] };
}

export function demoLiveQuery(state: DemoLiveState): ResolvedQuery {
  return { ...demoQuery, live: demoLiveMark(state) };
}

/** The trust summary with live coverage: quoted positions move from MARKET to MARKET_LIVE (the market-priced value is unchanged). */
export function demoLiveTrust(state: DemoLiveState): TrustSummary {
  const results = liveResults(state).filter((r) => r.liveQuote || r.liveRate);
  const liveValue = results.filter((r) => r.liveQuote).reduce((sum, r) => sum.plus(r.result.value), new Decimal(0));
  const bySource = { ...demoTrust.coverage.bySource, MARKET: money(BY_SOURCE.MARKET.minus(liveValue)), MARKET_LIVE: money(liveValue) };
  const positions = results.map(({ result: r, liveQuote, liveRate }) => ({
    instrumentId: r.instrument.id,
    accountId: r.account.id,
    name: r.instrument.name,
    symbol: r.instrument.symbol,
    priceSource: liveQuote ? ("MARKET_LIVE" as const) : r.source,
    priceDate: liveQuote ? END : r.priceDate,
    value: money(r.value),
    ...(liveQuote ? { liveQuote } : {}),
    ...(liveRate ? { liveRate } : {})
  }));
  return { ...demoTrust, coverage: { ...demoTrust.coverage, bySource, live: { ...demoLiveMark(state), positions } } };
}

/** The register with live rows: price source, quote, and rate on the quoted and dollar positions. */
export function demoLiveHoldingsFor(state: DemoLiveState, status: "OPEN" | "CLOSED" | "ALL" = "OPEN"): HoldingsData {
  const base = demoHoldingsFor(status);
  return {
    ...base,
    query: demoLiveQuery(state),
    rows: base.rows.map((row) => {
      if (!row.isOpen || !isMarketPriced(row.priceSource)) return row;
      const liveQuote = liveQuoteFor(state, row.instrumentId);
      const liveRate = row.priceCurrency === "USD" ? liveUsdRate(state) : null;
      return liveQuote ? { ...row, priceSource: "MARKET_LIVE" as const, priceDate: END, liveQuote, liveRate } : { ...row, liveRate };
    })
  };
}

/**
 * The benchmark's own live mark in a state (`BenchmarkCoverage.live`): the London proxy's quote while
 * quotes are live (15 minutes late when `delayed`, the latest after the close), none with rates only
 * (a pound proxy needs no rate).
 */
export function demoBenchmarkLiveMark(state: DemoLiveState): LiveMark | null {
  if (state === "ratesOnly") return null;
  if (state === "afterClose") return { quote: { quotedAt: `${END}T16:35:00.000Z`, localDate: END, localTime: "16:35", sessionOpen: false, delayed: false }, rates: [] };
  return state === "delayed"
    ? { quote: { quotedAt: `${END}T15:25:00.000Z`, localDate: END, localTime: "15:25", sessionOpen: true, delayed: true }, rates: [] }
    : { quote: { quotedAt: `${END}T15:40:00.000Z`, localDate: END, localTime: "15:40", sessionOpen: true, delayed: false }, rates: [] };
}

/** Overview with the benchmark's live mark set to `benchmark` (the portfolio's own marks are the query's). */
export function withBenchmarkLive(data: OverviewData, benchmark: LiveMark | null): OverviewData {
  const headline = data.headline.benchmark;
  return headline ? { ...data, headline: { ...data.headline, benchmark: { ...headline, coverage: { ...headline.coverage, live: benchmark } } } } : data;
}

/** Performance with the shadow's benchmark live mark set to `benchmark`. */
export function withDuelLive(data: PerformanceData, benchmark: LiveMark | null): PerformanceData {
  const duel = data.benchmarkDuel;
  return duel ? { ...data, benchmarkDuel: { ...duel, coverage: { ...duel.coverage, live: benchmark } } } : data;
}

export function demoLiveOverview(state: DemoLiveState): OverviewData {
  return withBenchmarkLive({ ...demoOverview, query: demoLiveQuery(state), trust: demoLiveTrust(state) }, demoBenchmarkLiveMark(state));
}

export function demoLivePerformance(state: DemoLiveState): PerformanceData {
  return withDuelLive({ ...demoPerformance, query: demoLiveQuery(state) }, demoBenchmarkLiveMark(state));
}

/** NVIDIA's detail with its live quote (in the states that quote it) and the live USD rate; the price series ends with the live point. */
export function demoLiveHoldingDetail(state: DemoLiveState): HoldingDetail {
  const base = demoHoldingDetail;
  const liveQuote = liveQuoteFor(state, base.instrument.id);
  const liveRate = liveUsdRate(state);
  const last = base.summary.lastPrice!;
  const priceSeries = liveQuote
    ? base.priceSeries.map((p, i) => (i === base.priceSeries.length - 1 && p.date === END ? { ...p, source: "MARKET_LIVE" as const } : p))
    : base.priceSeries;
  return {
    ...base,
    query: demoLiveQuery(state),
    priceSeries,
    summary: {
      ...base.summary,
      lastPrice: liveQuote ? { ...last, date: END, source: "MARKET_LIVE", liveQuote, liveRate } : { ...last, liveRate }
    }
  };
}
