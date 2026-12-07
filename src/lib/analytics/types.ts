/**
 * Analytics v1 server contracts (docs/analytics/TECH_PLAN.md section 7, extended with the
 * design's page fields; see docs/analytics/BUILD_NOTES.md section 3 for every addition).
 *
 * Conventions, shared by every DTO:
 * - Money, quantities, prices, and FX rates are exact decimal strings (`DecimalString`).
 *   Money is in the run's base currency (GBP in v1) unless a field says otherwise.
 * - Rates, weights, and returns are fractions as `number` (0.1234 = 12.34%), produced only at
 *   the Decimal-to-float boundary (`toStatFloat`, WP3).
 * - Chart series (`ChartPoint`) carry display numbers: money rounded to 2 dp, index levels and
 *   rates rounded to 6 dp. They are never fed back into a calculation.
 * - Calendar days are `LocalDate` strings ("YYYY-MM-DD"); instants are ISO UTC strings.
 * - Signs: positive = into the portfolio / a gain. Withdrawals and fees are reported as
 *   non-negative magnitudes and subtracted where a formula says so.
 *
 * This file is type-only apart from a few constants, so client components can import it.
 * Prisma enums are imported as types only and erased at build time.
 */
import type { AccountType, MarketLinkStatus, TransactionSource, TransactionType } from "@prisma/client";

export type { AccountType, MarketLinkStatus };

/** Account wrappers (mirrors the Prisma enum `AccountType`), usable in client code. */
export const ACCOUNT_TYPES = ["ISA", "GIA", "PENSION", "EQUITY_COMP", "OTHER"] as const satisfies readonly AccountType[];

// ---------------------------------------------------------------------------
// Primitives
// ---------------------------------------------------------------------------

/** Calendar day, "YYYY-MM-DD". Never construct with local-time `Date` methods. */
export type LocalDate = string;
/** Exact decimal, base currency unless stated. Format with `src/lib/ui/format.ts`. */
export type DecimalString = string;
/** ISO-8601 UTC instant, e.g. "2026-11-20T06:42:10.000Z". */
export type Instant = string;

/**
 * How a valuation price was obtained; every position-day in the valuation snapshot keeps one.
 *
 * - MARKET: a provider close no more than 5 calendar days old on the day.
 * - MARKET_LIVE: the listing's live quote, on the valuation date only (WP31). Market-priced, not
 *   an estimate; its price date is the quote's session date.
 * - MARKET_STALE: a provider close carried more than 5 days (suspension, data gap).
 * - BROKER_SNAPSHOT: market value / quantity from a broker position snapshot.
 * - TRADE_INTERPOLATED: log-linear between two ledger trade prices.
 * - TRADE_CARRIED: the last ledger trade price carried forward.
 * - UNPRICED: no price at all; valued at zero and flagged.
 */
export const PRICE_SOURCES = [
  "MARKET",
  "MARKET_LIVE",
  "MARKET_STALE",
  "BROKER_SNAPSHOT",
  "TRADE_INTERPOLATED",
  "TRADE_CARRIED",
  "UNPRICED"
] as const;
export type PriceSource = (typeof PRICE_SOURCES)[number];
/** Sources that count as market-priced (the market-priced share, `PointQuality` "MARKET"). */
export const MARKET_PRICE_SOURCES = ["MARKET", "MARKET_LIVE"] as const satisfies readonly PriceSource[];
/** Sources the design labels "estimated" (everything that is not a fresh market close or a live quote, and not UNPRICED). */
export const ESTIMATED_PRICE_SOURCES = [
  "MARKET_STALE",
  "BROKER_SNAPSHOT",
  "TRADE_INTERPOLATED",
  "TRADE_CARRIED"
] as const satisfies readonly PriceSource[];

/** Data quality of one chart point or aggregate. */
export type PointQuality =
  | "MARKET" // every security valued from a fresh market close or a live quote (cash needs no price)
  | "ESTIMATED" // at least one security used an estimated price (see ESTIMATED_PRICE_SOURCES)
  | "INCOMPLETE"; // at least one security is UNPRICED or missing FX (valued at 0 and flagged)

/** One live security quote as a page shows it. */
export type LiveQuoteMark = {
  quotedAt: Instant;
  /** `quotedAt` in the valuation time zone: its date and "15:42". */
  localDate: LocalDate;
  localTime: string;
  /** Its session is still open at the time of the request. */
  sessionOpen: boolean;
  /** Fetched 10 minutes or more after its trade while its session was open. */
  delayed: boolean;
};
/** One live exchange rate applied on the valuation date: base currency per 1 unit of `currency`. */
export type LiveRateMark = { currency: string; rate: DecimalString; quotedAt: Instant; localTime: string };
/** Live inputs behind figures on the valuation date, for a scope. */
export type LiveMark = {
  /** The newest of the scope's live quotes (with `sessionOpen` and `delayed` true when any is); null when none. */
  quote: LiveQuoteMark | null;
  /** The live rates applied to the scope's holdings and cash; empty when none. */
  rates: LiveRateMark[];
};

/** A per-section failure, so one broken section never blanks a page. */
export type SectionError = {
  section: string; // DTO key of the failed section, e.g. "growth", "benchmarkDuel"
  message: string; // safe to show; no internals
  lastSuccessfulAt: Instant | null;
};

// ---------------------------------------------------------------------------
// 7.1 Query, scope, period
// ---------------------------------------------------------------------------

export type PeriodKey = "1M" | "3M" | "6M" | "YTD" | "1Y" | "3Y" | "5Y" | "ALL" | "CUSTOM";
export const PERIOD_KEYS = ["1M", "3M", "6M", "YTD", "1Y", "3Y", "5Y", "ALL", "CUSTOM"] as const satisfies readonly PeriodKey[];
export const DEFAULT_PERIOD: PeriodKey = "ALL";

export type AccountScopeInput =
  | "all"
  | { accountIds: string[] }
  | { wrapper: AccountType }
  | { broker: string /* institution slug */ };

export type AnalyticsQueryInput = {
  accounts?: AccountScopeInput;
  period?: PeriodKey;
  from?: LocalDate;
  to?: LocalDate;
  benchmark?: string; // Benchmark.code
};

export type ResolvedPeriod = {
  key: PeriodKey;
  /** First included day (inclusive), after clamping to inception. */
  start: LocalDate;
  /** Last included day (inclusive): the valuation date unless CUSTOM. */
  end: LocalDate;
  /** Inclusive day count, end − start + 1. */
  days: number;
  clampedToInception: boolean;
  /** The start the preset or custom range asked for, before clamping to inception. */
  requestedStart: LocalDate;
  /** start − 1: the close the opening value is read at (0 before inception). */
  openingDate: LocalDate;
  /** True when days >= 365, so money- and time-weighted rates are annual rates. */
  annualised: boolean;
  /** The requested window ends before inception: render the dated empty view. */
  beforeInception: boolean;
};

export type ResolvedQuery = {
  /**
   * The user's own accounts in scope, sorted. Empty only when `scope.empty` is true (an
   * explicit selection that matched none of the user's accounts, BUILD_NOTES ruling 1) or the
   * user has no accounts. Never widened to all accounts.
   */
  accountIds: string[];
  scope: {
    kind: "all" | "accounts" | "wrapper" | "broker";
    /** Wrapper (AccountType) or broker slug for those kinds, else null. */
    value: string | null;
    empty: boolean;
  };
  scopeLabel: string; // "All accounts", "Trading 212 ISA", "3 accounts", "ISA accounts"
  period: ResolvedPeriod;
  benchmark: { code: string; name: string; symbol: string } | null;
  baseCurrency: string;
  /** null → the "Valuation is being built" state; every computed section is then empty. */
  run: { id: string; builtAt: Instant; valuationDate: LocalDate; latestPriceDate: LocalDate | null } | null;
  /** Live quotes and rates behind the scope's figures on the valuation date; null when it has none (WP31). */
  live: LiveMark | null;
  /**
   * The IANA time zone the query's local dates and every live quote and rate time on the page were
   * computed in: the displayed build's own zone, else (no build) the user's setting. A page names
   * this zone beside those times, never the current setting, which may have changed since the
   * build was made.
   */
  timeZone: string;
};

export type ReturnStatus =
  | "OK"
  | "NO_FLOWS"
  | "NO_SIGN_CHANGE"
  | "NO_ROOT"
  | "TOTAL_LOSS" // value is -1
  | "INSUFFICIENT_DATA" // e.g. a one-day window at inception, or no exposure in the window
  | "SAME_DAY" // a holding bought and sold on the same day: a zero-day span has no rate
  | "NO_BENCHMARK"; // the benchmark has no usable history for this window

export type ReturnFigure = {
  value: number | null; // fraction: 0.1234 = 12.34%; null unless status is OK or TOTAL_LOSS
  /** True: an annual rate (window >= 365 days). False: the un-annualised period return. */
  annualised: boolean;
  basis: "MWR" | "TWR";
  status: ReturnStatus;
  multipleRoots?: boolean; // XIRR had several roots; the one nearest Modified Dietz is shown
  /** The dated window actually measured (a holding spell or a later-starting account can be
   *  shorter than the query period). null when nothing could be measured. */
  window: { start: LocalDate; end: LocalDate; days: number } | null;
  /** Some valuation input in the window used an estimated or missing price. */
  estimated: boolean;
};

/** Display floats for charts. `quality` is optional per point; absent means "MARKET". */
export type ChartPoint<T extends string> = { date: LocalDate; quality?: PointQuality } & Record<T, number | null>;

// ---------------------------------------------------------------------------
// Classification (TECH_PLAN 6.1–6.3). Taxonomy constants live in WP3's
// src/lib/analytics/classification/taxonomy.ts; DTOs carry the option lists.
// ---------------------------------------------------------------------------

export type ClassificationField = "assetClass" | "vehicle" | "sector" | "region" | "country";
export type ClassificationSource = "user" | "seed" | "provider" | "heuristic" | "none";
export type ResolvedClassification = Record<ClassificationField, { value: string; source: ClassificationSource }>;

/** `InstrumentMarketLink.providerHints` JSON, written by WP1 and read by WP3. */
export type ProviderHints = {
  yahooInstrumentType?: string | null;
  figiSecurityType?: string | null;
  figiMarketSector?: string | null;
  figiExchCode?: string | null;
  figiName?: string | null;
};

/**
 * Coarse instrument type for the "Single stocks and funds" bar and the Overview glance:
 * vehicle STOCK → STOCK; ETF, FUND, INVESTMENT_TRUST → FUND; ETC → ETC; cash → CASH;
 * OTHER and UNCLASSIFIED → OTHER.
 */
export type InstrumentTypeBucket = "STOCK" | "FUND" | "ETC" | "CASH" | "OTHER";
export const INSTRUMENT_TYPE_BUCKETS = ["STOCK", "FUND", "ETC", "CASH", "OTHER"] as const satisfies readonly InstrumentTypeBucket[];

export type Dimension =
  | "assetClass"
  | "vehicle"
  | "instrumentType"
  | "sector"
  | "region"
  | "currency" // trading currency; GBX reported as GBP; cash uses its own currency
  | "account" // bucket = account id
  | "wrapper" // bucket = AccountType
  | "broker" // bucket = institution slug
  | "holding"; // bucket = instrument id (merged across accounts); cash = "CASH:<currency>"
export const DIMENSIONS = [
  "assetClass",
  "vehicle",
  "instrumentType",
  "sector",
  "region",
  "currency",
  "account",
  "wrapper",
  "broker",
  "holding"
] as const satisfies readonly Dimension[];

/** Bucket keys with fixed meaning in every dimension that classifies instruments. */
export const CASH_BUCKET = "CASH";
export const UNCLASSIFIED_BUCKET = "UNCLASSIFIED";
/** Treemap node bucket for account-like dimensions when one instrument spans several accounts. */
export const MULTIPLE_BUCKET = "MULTIPLE";

export type AllocationMember = {
  /** instrumentId, or "cash:<accountId>:<currency>" for a cash balance. */
  key: string;
  instrumentId: string | null;
  /** The user's instrument token for links (never the catalogue id in a URL); null for cash. */
  instrumentToken: string | null;
  accountIds: string[];
  name: string;
  symbol: string | null;
  currency: string | null; // trading currency for securities, cash currency for cash
  value: DecimalString;
  weight: number; // of total portfolio value in scope (the denominator stays fixed)
};

export type AllocationSlice = {
  dimension: Dimension;
  bucket: string;
  label: string;
  value: DecimalString;
  weight: number; // of total portfolio value in scope, cash included; slices sum to 1
  holdings: number; // distinct instruments in the bucket (cash not counted)
  /** Pooled XIRR of the bucket's positions for the period (BUILD_NOTES ruling 10); for
   *  account/wrapper/broker the account-scope IRR including cash. null for cash. */
  periodReturn: ReturnFigure | null;
  isCash: boolean;
  isUnclassified: boolean;
  estimated: boolean; // some member valued at an estimated or missing price
  members: AllocationMember[]; // descending value
};

// ---------------------------------------------------------------------------
// Shared building blocks
// ---------------------------------------------------------------------------

export type ValuationIssueKind =
  | "UNRESOLVED_SYMBOL"
  | "PRICE_CHECK_FAILED"
  | "UNPRICED_POSITION"
  | "STALE_MARKET_PRICE"
  | "FX_MISSING"
  | "FX_STALE"
  | "SPLIT_MISSING_IN_LEDGER"
  | "SPLIT_MISSING_IN_MARKET_DATA"
  | "IN_KIND_TRANSFER"
  | "NEGATIVE_QUANTITY"
  | "UNKNOWN_TRANSACTION"
  | "VALUE_JUMP"
  | "SHADOW_CLAMPED"
  | "PRICE_NOT_CHECKED"
  | "LIVE_DATA_SET_ASIDE";
export const VALUATION_ISSUE_KINDS = [
  "UNRESOLVED_SYMBOL",
  "PRICE_CHECK_FAILED",
  "UNPRICED_POSITION",
  "STALE_MARKET_PRICE",
  "FX_MISSING",
  "FX_STALE",
  "SPLIT_MISSING_IN_LEDGER",
  "SPLIT_MISSING_IN_MARKET_DATA",
  "IN_KIND_TRANSFER",
  "NEGATIVE_QUANTITY",
  "UNKNOWN_TRANSACTION",
  "VALUE_JUMP",
  "SHADOW_CLAMPED",
  "PRICE_NOT_CHECKED",
  "LIVE_DATA_SET_ASIDE"
] as const satisfies readonly ValuationIssueKind[];
export type ValuationIssueSeverity = "info" | "warn" | "error";

export type ValuationIssueSummary = {
  kind: ValuationIssueKind;
  severity: ValuationIssueSeverity;
  count: number;
  examples: Array<{ instrumentId?: string; name?: string; date?: LocalDate; message: string }>;
};

export type ReconciliationState = "MATCHED" | "MISMATCHED" | "STALE" | "NONE";

export type CoveragePosition = {
  instrumentId: string;
  accountId: string;
  name: string;
  symbol: string | null;
  priceSource: PriceSource;
  priceDate: LocalDate | null;
  value: DecimalString; // 0 for UNPRICED
  /** Present when the position is priced from a live quote (`MARKET_LIVE`). */
  liveQuote?: LiveQuoteMark;
  /** Present when the position's currency was converted at a live rate. */
  liveRate?: LiveRateMark;
};

export type TrustAccountRow = {
  accountId: string;
  name: string;
  wrapper: AccountType;
  broker: { slug: string; name: string };
  archived: boolean; // Account.isActive === false
  evidenceAt: Instant | null; // asOf of the latest complete broker snapshot set
  reconciliation: ReconciliationState; // NONE: no broker evidence
  mismatches: number;
};

export type TrustSummary = {
  valuation: {
    state: "CURRENT" | "UPDATING" | "STALE" | "NOT_BUILT" | "FAILED";
    runId: string | null;
    builtAt: Instant | null;
    valuationDate: LocalDate | null;
    latestPriceDate: LocalDate | null;
  };
  coverage: {
    asOf: LocalDate | null; // the closing date this coverage describes
    /** market-priced security value / (market + estimated security value); cash excluded.
     *  null when there are no securities or when `complete` is false. */
    marketShare: number | null;
    bySource: Record<PriceSource, DecimalString>; // sums to securitiesValue
    securitiesValue: DecimalString;
    marketValue: DecimalString; // bySource.MARKET + bySource.MARKET_LIVE (MARKET_PRICE_SOURCES)
    estimatedValue: DecimalString; // sum over ESTIMATED_PRICE_SOURCES
    cashValue: DecimalString;
    unpricedCount: number;
    unpriced: CoveragePosition[];
    estimated: CoveragePosition[];
    missingFxCurrencies: string[];
    complete: boolean; // no UNPRICED position and no missing FX on this date
    /** Live quotes and rates behind this coverage; only when `asOf` is the valuation date, else null. */
    live: (LiveMark & { positions: CoveragePosition[] }) | null;
  };
  issues: ValuationIssueSummary[];
  reconciliation: { status: ReconciliationState; asOf: Instant | null; mismatches: number };
  accounts: TrustAccountRow[]; // accounts in scope
  /**
   * Transfers between the user's own accounts, from the stored build (user-wide, not scoped):
   * possible transfers to review on the Reconciliation page, and recorded links the build could
   * not apply. Present only when either is positive.
   */
  transfers?: { toReview: number; notApplied: number };
};

/** One deposit or withdrawal marker: per account per day per direction. */
export type FlowMarker = {
  date: LocalDate;
  accountId: string;
  kind: "DEPOSIT" | "WITHDRAWAL"; // in-kind transfers count by direction at market value
  amount: number; // display float, positive magnitude
  amountBase: DecimalString; // exact, positive magnitude
  count: number; // ledger rows aggregated into this marker
};

export type BenchmarkCoverage = {
  status: "FULL" | "PARTIAL" | "UNAVAILABLE";
  reason: null | "NO_HISTORY" | "STARTS_AFTER_PERIOD_START" | "MISSING_FX";
  firstQuoteDate: LocalDate | null;
  /** The date the comparison starts: the period start, or the proxy's first quote when later. */
  coverageStart: LocalDate | null;
  /** Withdrawals larger than the shadow's value, clamped to a full sale (SHADOW_CLAMPED). */
  clampedWithdrawals: number;
  /**
   * The live inputs behind the benchmark's valuation-date point (WP31): its own quote and the live
   * rates it was converted at; null when none, when the window does not end on the valuation date,
   * or when the comparison is unavailable. The portfolio's own are `ResolvedQuery.live`.
   */
  live: LiveMark | null;
};

// ---------------------------------------------------------------------------
// 7.2 Filters
// ---------------------------------------------------------------------------

export type AnalyticsFilters = {
  accounts: Array<{
    id: string;
    name: string;
    wrapper: AccountType;
    broker: { slug: string; name: string };
    currency: string | null;
    archived: boolean;
    firstActivity: LocalDate | null; // first transaction day; null for an empty account
  }>;
  wrappers: AccountType[];
  brokers: Array<{ slug: string; name: string }>;
  benchmarks: Array<{ code: string; name: string; symbol: string; isDefault: boolean; firstQuoteDate: LocalDate | null }>;
  inception: LocalDate | null;
  valuationDate: LocalDate | null;
  baseCurrency: string;
  settings: {
    defaultBenchmarkCode: string | null; // the user's setting, else the seeded default
    concentrationThreshold: number; // fraction, flagged when a weight is strictly greater
    timeZone: string;
  };
};

// ---------------------------------------------------------------------------
// 7.3 Overview (/)
// ---------------------------------------------------------------------------

export type BenchmarkHeadline = {
  code: string;
  name: string;
  symbol: string;
  coverage: BenchmarkCoverage;
  openingSeed: DecimalString; // opening value invested in the proxy at the close of start − 1
  shadowValue: DecimalString | null; // null when coverage is UNAVAILABLE
  aheadBy: DecimalString | null; // value − shadowValue (negative = behind)
  irr: ReturnFigure; // the shadow's money-weighted return on the same flows
  irrGap: number | null; // matchedIrr − shadow IRR, as a fraction (0.1216 = 12.16 pp)
  /**
   * The portfolio's IRR on the comparison window, `coverage.coverageStart` to the period end:
   * the period IRR at FULL coverage, the matched-window IRR at PARTIAL; null when UNAVAILABLE.
   * `irrGap` is computed from this rate, never from the full-period `headline.irr`.
   */
  matchedIrr: ReturnFigure | null;
  /** Net external flows (+ in) replayed into the shadow, coverageStart to period end; equals
   *  `headline.netFlows` at FULL coverage; null when UNAVAILABLE. */
  matchedNetFlows: DecimalString | null;
};

export type MoverRow = {
  instrumentId: string;
  /** The user's instrument token, for links (docs/PRIVACY_MODEL.md "Rules for code" 3). */
  instrumentToken: string;
  name: string;
  symbol: string | null;
  accountIds: string[];
  contribution: DecimalString; // realised + unrealisedChange + income, in the period
  realised: DecimalString;
  unrealisedChange: DecimalString;
  income: DecimalString;
  /** The holding's period money-weighted return (same as HoldingPerformanceRow.irr.value). */
  returnPct: number | null;
  isOpen: boolean;
  estimated: boolean;
};

export type OverviewData = {
  query: ResolvedQuery;
  headline: {
    value: DecimalString; // closing value at period end (securities + cash)
    opening: DecimalString; // value at the close of period.openingDate (0 at inception)
    securitiesValue: DecimalString;
    cashValue: DecimalString;
    netInvested: DecimalString; // Σ externalFlow from inception to period end
    lifetimeDeposits: DecimalString; // inception to period end, incl. in-kind receipts
    lifetimeWithdrawals: DecimalString; // inception to period end, magnitude; deposits − withdrawals = netInvested
    gainAllTime: DecimalString; // value − netInvested
    gainAllTimePct: number | null; // gainAllTime / netInvested
    grossDeposits: DecimalString; // in the period: deposits + in-kind receipts at market value
    grossWithdrawals: DecimalString; // in the period: withdrawals + in-kind transfers out (magnitude)
    netFlows: DecimalString; // grossDeposits − grossWithdrawals = Σ externalFlow in the period
    /**
     * Money moved between two accounts of the scope (applied transfer links) that is in neither
     * deposits nor withdrawals: in the period, and from inception to the period end. It is the
     * larger of what left and what arrived in the window, so a transfer that straddles an end of
     * it is still named. Present only when positive (never for a single account).
     */
    ownTransfers?: DecimalString;
    lifetimeOwnTransfers?: DecimalString;
    periodGain: DecimalString; // value − opening − netFlows
    gainOnCapital: number | null; // periodGain / (opening + grossDeposits); null when that is 0
    irr: ReturnFigure;
    twr: ReturnFigure;
    timing: { effect: number | null; comparable: "ANNUALISED" | "PERIOD" }; // irr − twr, fraction
    openInstruments: number; // distinct open instruments in scope
    benchmark: BenchmarkHeadline | null; // null only when no benchmark is selected or seeded
  };
  growth: {
    /** DAILY when the period is <= 1000 days, else WEEKLY plus every flow day and the end. */
    sampling: "DAILY" | "WEEKLY";
    /**
     * value: portfolio value. netInvested: lifetime net invested (inception to date).
     * reference: opening value + cumulative net flows inside the period (equals netInvested
     * when the period starts at inception). gain: value − netInvested. periodGain:
     * value − reference. shadow: shadow portfolio value (null outside benchmark coverage).
     * twrIndex / benchmarkIndex: wealth index levels, 1.0 at the opening date.
     */
    points: Array<ChartPoint<"value" | "netInvested" | "reference" | "gain" | "periodGain" | "shadow" | "twrIndex" | "benchmarkIndex">>;
    flows: FlowMarker[];
  };
  /** opening + netDeposits + marketGain + fxEffect + income − fees = closing, exactly. */
  waterfall: {
    opening: DecimalString;
    netDeposits: DecimalString;
    marketGain: DecimalString; // residual, includes ADJUSTMENT and FX-conversion cash effects
    fxEffect: DecimalString;
    income: DecimalString; // dividends + interest
    fees: DecimalString; // magnitude; subtracted
    closing: DecimalString;
    quality: PointQuality;
  };
  movers: { top: MoverRow[]; bottom: MoverRow[] }; // up to 5 each by contribution; the page shows 2
  allocation: AllocationSlice[]; // by assetClass, cash included
  instrumentTypes: AllocationSlice[]; // dimension "instrumentType": STOCK, FUND, ETC, CASH, OTHER
  trust: TrustSummary;
  errors: SectionError[];
};

// ---------------------------------------------------------------------------
// 7.3 Performance (/performance)
// ---------------------------------------------------------------------------

export type PeriodRow = {
  label: string; // "2026", "2026 to date", "Mar 2026"
  start: LocalDate;
  end: LocalDate;
  partial: boolean;
  opening: DecimalString;
  deposits: DecimalString; // gross, incl. in-kind receipts
  withdrawals: DecimalString; // gross magnitude, incl. in-kind transfers out
  flowCount: number;
  gain: DecimalString; // closing − opening − deposits + withdrawals
  income: DecimalString;
  fees: DecimalString; // magnitude
  closing: DecimalString;
  irr: ReturnFigure;
  twr: ReturnFigure;
  estimated: boolean;
  children?: PeriodRow[]; // months, most recent first
};

export type ContributionBucket = {
  period: string; // "YYYY-MM" (monthly) or "YYYY" (yearly)
  start: LocalDate;
  end: LocalDate;
  partial: boolean;
  deposits: DecimalString;
  withdrawals: DecimalString; // magnitude
  net: DecimalString;
  flowCount: number;
};

export type HoldingPerformanceRow = {
  instrumentId: string;
  /** The user's instrument token, for links. */
  instrumentToken: string;
  accountIds: string[];
  name: string;
  symbol: string | null;
  vehicle: string;
  instrumentType: InstrumentTypeBucket;
  isOpen: boolean; // at period end
  /** The holding spell inside the period: from the later of the period start and the first
   *  acquisition, to the last disposal (closed) or the period end (open). */
  firstDate: LocalDate;
  lastDate: LocalDate;
  holdingDays: number;
  openingValue: DecimalString; // marked value at the close of period.openingDate
  purchaseOutlay: DecimalString; // gross purchases in the period, incl. in-kind receipts
  capitalDeployed: DecimalString; // openingValue + purchaseOutlay (BUILD_NOTES ruling 5)
  realised: DecimalString; // in the period
  unrealisedStart: DecimalString; // value − costBasis at the opening date
  unrealised: DecimalString; // value − costBasis at the period end (the level)
  unrealisedChange: DecimalString; // unrealised − unrealisedStart
  income: DecimalString; // in the period
  /** realised + unrealisedChange + income; equals `contribution` by construction. */
  total: DecimalString;
  contribution: DecimalString; // V_end − V_open + Σ tradeCash + Σ income, in the period
  irr: ReturnFigure; // period-scoped holding XIRR (= lifetime for ALL)
  priceSource: PriceSource; // of the latest valuation point in the spell
  estimated: boolean;
};

export type PerformanceData = {
  query: ResolvedQuery;
  calendarYears: Array<{
    year: number;
    start: LocalDate;
    end: LocalDate;
    partial: boolean;
    irr: ReturnFigure;
    twr: ReturnFigure;
    benchmarkReturn: ReturnFigure | null; // the proxy's own price return (TWR basis)
    benchmarkShadowIrr: ReturnFigure | null; // shadow seeded with the year's opening value
  }>;
  /** Month ends plus the valuation date. */
  rollingIrr: Array<{
    date: LocalDate;
    irr12m: number | null; // null until a full preceding year exists
    windowStart: LocalDate | null; // first day of the rolling window
    sinceInception: number | null;
    sinceInceptionAnnualised: boolean; // false before the first anniversary (period return)
  }>;
  rollingIrrMeta: { inception: LocalDate | null; basisTransitionDate: LocalDate | null /* first anniversary */ };
  benchmarkDuel: null | {
    code: string;
    name: string;
    symbol: string;
    coverage: BenchmarkCoverage;
    openingSeed: DecimalString;
    points: Array<ChartPoint<"actual" | "shadow">>;
    actualFinal: DecimalString;
    shadowFinal: DecimalString | null;
    aheadBy: DecimalString | null;
    actualIrr: ReturnFigure;
    shadowIrr: ReturnFigure;
    irrGap: number | null; // matchedIrr − shadowIrr
    /** As BenchmarkHeadline.matchedIrr: the portfolio IRR on [coverageStart, end]. */
    matchedIrr: ReturnFigure | null;
    /** As BenchmarkHeadline.matchedNetFlows. */
    matchedNetFlows: DecimalString | null;
  };
  flows: FlowMarker[];
  timing: { irr: ReturnFigure; twr: ReturnFigure; effect: number | null; comparable: "ANNUALISED" | "PERIOD" };
  monthly: Array<{
    year: number;
    month: number; // 1–12
    start: LocalDate;
    end: LocalDate;
    partial: boolean;
    mwr: number | null; // un-annualised period money-weighted return
    twr: number | null;
    opening: DecimalString;
    closing: DecimalString;
    netFlows: DecimalString;
    estimated: boolean;
  }>;
  periodTable: PeriodRow[]; // years, most recent first, each with month children
  contributions: {
    monthly: ContributionBucket[];
    yearly: ContributionBucket[];
    defaultGranularity: "MONTH" | "YEAR"; // MONTH for periods <= 1 year
    /** Money moved between two accounts of the scope in the period, in no bucket. Present only when positive. */
    ownTransfers?: DecimalString;
  };
  drawdown: {
    series: Array<ChartPoint<"drawdown" | "wealthIndex"> & { peakDate: LocalDate }>;
    max: null | { depth: number; peak: LocalDate; trough: LocalDate; recovered: LocalDate | null; daysToRecover: number | null };
    current: number | null;
  };
  holdings: HoldingPerformanceRow[]; // open and closed positions overlapping the period
  /** holdings + cashInterest + cashFx − accountFees + other = total = period gain. */
  attribution: {
    holdings: DecimalString; // Σ HoldingPerformanceRow.contribution
    cashInterest: DecimalString;
    cashFx: DecimalString; // FX effect on foreign cash balances
    accountFees: DecimalString; // magnitude: FEE/TAX rows not inside a trade
    other: DecimalString; // ADJUSTMENT, FX-conversion, and UNKNOWN cash effects
    total: DecimalString;
  };
  byAccount: Array<{
    accountId: string;
    name: string;
    wrapper: AccountType;
    broker: string; // institution name
    archived: boolean;
    firstActivity: LocalDate | null;
    value: DecimalString;
    netInvested: DecimalString; // lifetime, to period end
    gain: DecimalString; // period gain of this account
    irr: ReturnFigure;
    twr: ReturnFigure;
  }>;
  errors: SectionError[];
};

// ---------------------------------------------------------------------------
// 7.3 Diversification (/diversification)
// ---------------------------------------------------------------------------

export type TreemapNode = {
  instrumentId: string | null; // null = cash
  name: string;
  symbol: string | null;
  currency: string | null;
  accountIds: string[];
  value: DecimalString;
  weight: number;
  periodReturn: ReturnFigure | null; // null for cash
  /** Bucket per dimension. For account/wrapper/broker an instrument held in several accounts
   *  has MULTIPLE_BUCKET; use `breakdowns[dimension]` members for those dimensions. */
  buckets: Record<Dimension, string>;
  lookThroughAvailable: boolean;
};

export type ClassificationEditorRow = {
  instrumentId: string;
  /** The user's instrument token: the editor's selection and the classification route use it. */
  instrumentToken: string;
  name: string;
  symbol: string | null;
  isOpen: boolean;
  value: DecimalString; // current value in scope (0 when closed)
  resolved: ResolvedClassification; // effective values, user override included
  supplied: ResolvedClassification; // what applies with the override cleared
  override: Partial<Record<ClassificationField, string>> | null;
  overrideUpdatedAt: Instant | null; // version for conflict detection on save
};

export type DiversificationData = {
  query: ResolvedQuery;
  asOf: LocalDate;
  total: DecimalString;
  securitiesValue: DecimalString;
  cashValue: DecimalString;
  dimension: Dimension; // selected for the map and breakdown; default "sector"
  breakdowns: Record<Dimension, AllocationSlice[]>; // each descending by value
  unclassifiedWeight: Partial<Record<Dimension, number>>;
  treemap: TreemapNode[];
  concentration: {
    top1: number; // shares of total portfolio value incl. cash (BUILD_NOTES ruling 9)
    top5: number;
    top10: number;
    effectiveN: number | null; // 1 / Σ w², security weights only; null when no securities
    singleStockWeight: number; // of total value; singleStock + fund + cash weights = 1
    fundWeight: number;
    cashWeight: number;
    threshold: number;
    overThreshold: Array<{ instrumentId: string; instrumentToken: string; name: string; symbol: string | null; weight: number }>;
    instrumentCount: number; // distinct open instruments
    investedSecuritiesValue: DecimalString;
    portfolioValue: DecimalString;
    largest: Array<{ instrumentId: string; instrumentToken: string; name: string; symbol: string | null; accountIds: string[]; value: DecimalString; weight: number; securitiesWeight: number }>; // top 10, merged
  };
  /** Month ends plus the valuation date, current classification applied to all dates. */
  overTime: {
    dimension: Dimension;
    buckets: Array<{ bucket: string; label: string }>; // stable order: end value desc, then history-only
    points: Array<{
      date: LocalDate;
      total: DecimalString;
      complete: boolean; // false: no stack on this date (non-positive or incomplete total)
      weights: Record<string, number>;
      values: Record<string, DecimalString>;
    }>;
  };
  lookThrough: { available: false; plannedVersion: "v2" };
  classifications: ClassificationEditorRow[]; // instruments visible to the user
  classificationOptions: Record<"assetClass" | "vehicle" | "sector" | "region", Array<{ value: string; label: string }>>;
  errors: SectionError[];
};

// ---------------------------------------------------------------------------
// 7.3 Holdings (/holdings, /holdings/[instrumentToken]?account=)
// ---------------------------------------------------------------------------

/** Trailing-year split-adjusted native quote path, or null (no observations: show a dash). */
export type Sparkline = {
  currency: string | null; // native quote unit, e.g. "USD", "GBX"
  start: LocalDate;
  end: LocalDate;
  points: Array<number | null>; // weekly, oldest first, at most 53; null = gap
  firstPrice: DecimalString;
  lastPrice: DecimalString;
  estimated: boolean;
} | null;

export type HoldingRow = {
  key: string; // `${accountId}:${instrumentId}`
  accountId: string;
  accountName: string;
  wrapper: AccountType;
  broker: { slug: string; name: string };
  instrumentId: string;
  /** The user's instrument token, for the holding's link. */
  instrumentToken: string;
  name: string;
  symbol: string | null;
  vehicle: string;
  instrumentType: InstrumentTypeBucket;
  isOpen: boolean; // quantity at period end != 0
  quantity: DecimalString; // at period end ("0" when closed)
  price: DecimalString | null; // native, in priceCurrency units
  priceCurrency: string | null;
  priceDate: LocalDate | null;
  priceSource: PriceSource;
  /** The live quote behind `price` (`MARKET_LIVE`), else null. */
  liveQuote: LiveQuoteMark | null;
  /** The live rate `priceBase` was converted at, else null. */
  liveRate: LiveRateMark | null;
  priceBase: DecimalString | null; // one unit's price in base currency, for cross-currency sorting
  value: DecimalString;
  weight: number | null; // of total portfolio value incl. cash; 0 when closed
  averageCost: DecimalString | null; // base currency, costBasis / quantity; null when closed
  costBasis: DecimalString;
  unrealised: DecimalString; // value − costBasis
  unrealisedPct: number | null; // unrealised / costBasis; null when closed or cost 0
  realised: DecimalString; // inception to period end
  income: DecimalString; // inception to period end
  totalReturn: DecimalString; // realised + unrealised + income, inception to period end
  periodTotalReturn: DecimalString | null; // contribution in the period; null: no exposure in it
  irr: ReturnFigure; // period-scoped holding XIRR
  sparkline: Sparkline;
  firstAcquired: LocalDate;
  lastDisposed: LocalDate | null;
};

export type CashBalanceRow = {
  accountId: string;
  accountName: string;
  currency: string;
  balance: DecimalString; // native currency
  value: DecimalString | null; // base currency; null when FX is missing
  fxMissing: boolean;
};

export type HoldingsData = {
  query: ResolvedQuery;
  asOf: LocalDate;
  status: "OPEN" | "CLOSED" | "ALL";
  rows: HoldingRow[]; // filtered by status, sorted by value desc
  /** Whole-scope figures, independent of the status filter. */
  summary: {
    irr: ReturnFigure;
    totalValue: DecimalString;
    securitiesValue: DecimalString;
    cashValue: DecimalString;
    cashWeight: number | null;
    openCount: number; // account × instrument rows
    closedCount: number;
    cash: CashBalanceRow[];
  };
  errors: SectionError[];
};

export type HoldingTradeType = "BUY" | "SELL" | "TRANSFER_IN" | "TRANSFER_OUT" | "VEST";

export type HoldingDetail = {
  query: ResolvedQuery;
  accountFilter: string | null; // the ?account= filter, when given
  instrument: {
    id: string;
    /** The user's instrument token: the page's URL and the transactions link use it. */
    token: string;
    name: string;
    symbol: string | null;
    isin: string | null;
    vehicle: string;
    instrumentType: InstrumentTypeBucket;
    classification: ResolvedClassification;
    market: { status: MarketLinkStatus | "NONE"; symbol: string | null; quoteCurrency: string | null; currencyInferred: boolean };
  };
  accounts: Array<{ id: string; name: string; wrapper: AccountType; isOpen: boolean }>;
  /** Raw quotes in the quote currency for the period. Divide by `splitFactor` for today's
   *  (period-end) share units; splitFactor = product of later split ratios, 1 after the last.
   *  May end with a `MARKET_LIVE` point on the valuation date. */
  priceSeries: Array<{ date: LocalDate; price: number; source: PriceSource; splitFactor: number }>;
  splits: Array<{ date: LocalDate; ratio: number; source: "ledger" | "market" | "both" }>;
  trades: Array<{
    id: string;
    date: LocalDate;
    type: HoldingTradeType;
    accountId: string;
    quantity: DecimalString; // signed, raw ledger units
    price: DecimalString | null; // raw execution price in `currency`
    currency: string;
    splitFactor: number; // as priceSeries
    fees: DecimalString; // fees + taxes inside the amount, in `currency`
    feesBase: DecimalString | null;
    amountBase: DecimalString; // signed cash movement in base (+ sells, − buys; in-kind at market value)
  }>;
  positionSeries: Array<ChartPoint<"quantity" | "value" | "costBasis">>;
  transactions: Array<{
    id: string;
    date: LocalDate;
    type: TransactionType;
    accountId: string;
    quantity: DecimalString | null;
    price: DecimalString | null;
    amount: DecimalString; // native, signed
    currency: string;
    fees: DecimalString;
    amountBase: DecimalString | null;
    feesBase: DecimalString | null;
    source: TransactionSource;
    externalId: string | null;
  }>; // most recent first
  /** The flows behind summary.irr, for the inspector. */
  irrFlows: Array<{
    date: LocalDate;
    amount: DecimalString; // investor view: outflows (opening, buys) negative
    kind: "OPENING" | "BUY" | "SELL" | "DIVIDEND" | "IN_KIND_IN" | "IN_KIND_OUT" | "TERMINAL";
  }>;
  summary: {
    status: "OPEN" | "CLOSED";
    quantity: DecimalString;
    openingValue: DecimalString; // marked value at the close of period.openingDate
    value: DecimalString;
    costBasis: DecimalString;
    averageCost: DecimalString | null;
    realised: DecimalString; // inception to period end
    unrealised: DecimalString;
    unrealisedPct: number | null;
    income: DecimalString; // inception to period end
    periodContribution: DecimalString;
    capitalDeployed: DecimalString; // in the period
    proceeds: DecimalString; // sales and in-kind transfers out in the period, base
    irr: ReturnFigure; // period-scoped
    lastPrice: {
      price: DecimalString;
      currency: string;
      date: LocalDate;
      source: PriceSource;
      liveQuote?: LiveQuoteMark;
      liveRate?: LiveRateMark;
    } | null;
    firstDate: LocalDate; // first acquisition
    lastDate: LocalDate | null; // last disposal when closed
  };
  issues: ValuationIssueSummary[];
  errors: SectionError[];
};
