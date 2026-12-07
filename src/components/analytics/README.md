# Analytics UI: shell, shared primitives, and how to build a page

Handoff from WP4a (UI core and Overview) to WP4b Performance, WP4c Diversification and
WP4d Holdings. Read `docs/analytics/BUILD_NOTES.md` and `docs/analytics/design/DESIGN_SPEC.md`
first; this file explains how the code implements them so your page can be built almost
entirely from what is already here. `src/app/page.tsx` and `overview/**` are the worked
example: copy their shape.

```
src/components/analytics/
  shell/      page frame, header, global controls, URL state, server page setup
  shared/     figure primitives (frame, states, charts, bars, tables, evidence)
  overview/   the Overview page's sections (a reference implementation)
  __tests__/  component and helper tests
src/components/Nav.tsx, src/components/nav/   the header on every route
src/lib/ui/format.ts                          all number and date formatting
src/lib/ui/tokens.ts                          colour tokens (Tailwind + CSS variables)
```

Rules from BUILD_NOTES section 4: you may add to `shared/**` only additively (a new file or a
new optional prop) and must list each such change in your report.

---

## 1. How a page fetches and renders

Server components fetch; client components receive serialisable DTO slices. The page is a
server component that:

1. calls `loadAnalyticsContext(searchParams)` (session, parsed global query, link query,
   demo flag);
2. calls the services from `@/lib/analytics/services` with `ctx.user.id` and `ctx.input`
   (plus your page-local parameters, e.g. `status`, `dimension`);
3. handles `AnalyticsNotImplementedError` (services not available on this deployment) with
   `FallbackShell`;
4. checks, in this order, `query.run === null` (not built), `query.scope.empty` (explicit
   selection matched no account), `query.period.beforeInception` (dated empty view);
5. renders `AnalyticsShell` with your sections inside.

```tsx
// src/app/holdings/page.tsx (sketch)
import type { SearchParamsRecord } from "@/lib/analytics/search-params";
import { AnalyticsNotImplementedError, getAnalyticsFilters, getHoldings, getTrustSummary } from "@/lib/analytics/services";
import { AnalyticsShell } from "@/components/analytics/shell/AnalyticsShell";
import { FallbackShell } from "@/components/analytics/shell/FallbackShell";
import { allAccountsHref, loadAnalyticsContext, loadLedgerHoldings } from "@/components/analytics/shell/server-context";
import { BeforeInceptionState, EmptyScopeState, NotBuiltState } from "@/components/analytics/shared/ValuationStates";

export const dynamic = "force-dynamic";

export default async function HoldingsPage({ searchParams }: { searchParams: Promise<SearchParamsRecord> }) {
  const ctx = await loadAnalyticsContext(searchParams);
  const status = parseStatus(ctx.params.get("status")); // your page-local parameter
  let filters, data;
  try {
    [filters, data] = await Promise.all([getAnalyticsFilters(ctx.user.id), getHoldings(ctx.user.id, { ...ctx.input, status })]);
  } catch (error) {
    if (!(error instanceof AnalyticsNotImplementedError)) throw error;
    return <FallbackShell user={ctx.identity} title="Holdings">…</FallbackShell>;
  }
  // For the evidence strip and indicator: coverage for the resolved scope on the period's closing date.
  const trust = await getTrustSummary(ctx.user.id, data.query.accountIds, { asOf: data.query.period.end });
  const shell = (children: React.ReactNode) => (
    <AnalyticsShell user={ctx.identity} title="Holdings" filters={filters} query={data.query} valuation={trust.valuation} demo={ctx.demo}>
      {children}
    </AnalyticsShell>
  );
  if (data.query.run === null) {
    const ledger = await loadLedgerHoldings(ctx.user.id);
    return shell(<NotBuiltState holdings={ledger.holdings} hasTransactions={ledger.hasTransactions} valuation={trust.valuation} />);
  }
  if (data.query.scope.empty) return shell(<EmptyScopeState allAccountsHref={allAccountsHref("/holdings", ctx.params)} />);
  if (data.query.period.beforeInception) return shell(<BeforeInceptionState period={data.query.period} inception={filters.inception} />);
  return shell(<HoldingsView data={data} … />);
}
```

- Pass `user={ctx.identity}`, never the Prisma `User`: only email and base currency may reach
  the browser.
- Per-section failures arrive in `data.errors`; get one with
  `sectionError(data.errors, "contributions")` and pass it to `FigureFrame error={…}`.
  Never let one section blank the page.
- Under `UpdatingNotice valuation={trust.valuation}` (top of your content) the page shows a
  slim banner while a newer valuation builds, is stale, or failed. A stale valuation updates by
  itself when the page opens, and the banner says so while it runs; render the page inside
  `AnalyticsShell`, which turns automatic updates on (off for demo data).
- The services' query echo (`data.query`) is what the shell displays: scope label, resolved
  period dates, benchmark. Never re-derive these on the client.
- `getHoldingDetail` returns `null` for an unknown instrument: call `notFound()`.

## 2. URL state

**Global parameters** (BUILD_NOTES ruling 1): `accounts`, `period`
(`1M|3M|6M|YTD|1Y|3Y|5Y|ALL|CUSTOM`), `from`, `to`, `benchmark`. Parsing and serialising
live in `src/lib/analytics/search-params.ts`; `shell/url-state.ts` builds hrefs on top:

| Helper | Use |
|---|---|
| `withGlobalQuery(current, next)` | Replace the global parameters, keep page-local ones. Defaults are omitted. |
| `periodHref`, `customPeriodHref`, `scopeHref`, `benchmarkHref` | What the controls use. A preset clears stale `from`/`to`; a scope change keeps the period and valid custom dates; the user's default benchmark is omitted. |
| `pickGlobalParams(params)` / `analyticsLink(path, params)` | Link to another analytics page carrying only global parameters (the header does this). |
| `ctx.linkQuery` + `pageHref(path, linkQuery)` | Same, on the server: e.g. `pageHref("/performance", ctx.linkQuery)`. |
| `withLocalParam(current, key, value)` | Set or clear one page-local parameter. |
| `scopeForSelection(ids, allIds)` | All checked → `"all"` (no `accounts` param). |

**Page-local parameters** (mode, dimension, status tab, sort, grouping, column set, expanded
year) are extra query parameters you own. Two ways to keep them in the URL:

- Client-only state (chart mode, sort, column set, expansion): `useLocalParam(key, fallback,
  allowed)` from `shared/SegmentedControl.tsx`. It calls `history.replaceState`, which Next
  syncs with `useSearchParams` **without a server round trip**. The default is omitted. A
  direct link reproduces the view.
- Parameters the server must see (Holdings `status`, Diversification `dimension` /
  `overTimeDimension`, holding detail `account`): navigate with
  `useAnalyticsNavigation().navigate(href, { label })`. It runs `router.push` inside a
  transition; while it is pending the shell keeps the old figures visible, dimmed, under
  "Updating to … showing All accounts · 17 Aug 2020 – 20 Nov 2026" (DESIGN_SPEC "Loading").
  Use `{ replace: true }` for tab-like changes you do not want in Back history.

Links into holding detail: `/holdings/<instrumentId>?<linkQuery>`, adding `account=<id>` when
the row is one account's position (Holdings rows; not the merged Overview movers).

## 3. Formatting (`src/lib/ui/format.ts`)

Decimal strings are formatted, never parsed for arithmetic. Chart series are already numbers.

| Value | Helper | Example |
|---|---|---|
| Money headline (whole pounds) | `formatGbp(v)` | `£552,106` |
| Signed money (gain, difference, contribution) | `formatGbp(v, { signed: true })` | `+£244,407`, `−£1,324` |
| Accounting / tooltip money | `formatGbp(v, { decimals: 2 })` | `£552,105.60` |
| Other currencies | `formatAmount(v, "USD", { decimals: 2 })` | `US$45.63` |
| Native quote with unit | `formatPrice(v, currency)` | `US$45.63`, `2,200.00p` |
| Axis money (chart numbers) | `formatAxisMoney(n)` | `£0`, `£200k`, `£1.2m` |
| Rate (fraction → %) | `formatRate(r)`; `{ decimals: 1 }` for gain on capital | `+17.71%` |
| Return figure | `formatReturn(figure)` + `returnBasis(figure)` + `returnReason(figure)` | `+17.71%` · `annualised` / `period return`; `—` with the reason |
| Rate difference | `formatPp(d)` | `−1.28 pp` |
| Weight / share (unsigned) | `formatWeight(w, 1 or 2)` | `60.5%` |
| Quantity | `formatQuantity(q)`; `{ signed: true }` for deltas | `2,008.811`, `+113.854` |
| Count | `formatCount(n)`, `plural(n, "position")` | `1,234`, `3 positions` |
| Calendar day | `formatLocalDate(d, style)` | `17 Aug 2020`; `tick` → `Aug ’20`; `month`, `long`, `day`, `year` |
| Date range | `formatDateRange(a, b)` | `17 Aug 2020 – 20 Nov 2026` |
| Instant (UTC, deterministic) | `formatInstant(iso)` | `20 Nov 2026, 05:10 UTC` |
| Benchmark display name | `benchmarkShortName(name)` | `FTSE All-World` |
| Heatmap fill | `heatToken(rate, 1)` → token name | `heat-pos-2` |

- `toChartNumber(decimalString)` is the **only** decimal-string → number conversion, and only
  for scale mapping: bar lengths, axis extents, waterfall geometry, shadow bars. Never show or
  sum its output.
- Signs: true minus (U+2212), `+` only where `signed`, −0 → 0, unknown → `—`. Tone follows
  the *displayed* value: `moneyTone(v)`, `rateTone(r)`, then `toneClass(tone)`.
- Estimates: `formatGbp(v, { approx: true })` / `formatReturn` prefix `≈` when
  `figure.estimated`; `EstimatedMark` and `QualityTag` add words.
- Exact presentation sums (running subtotals of server components that already close, as
  in `overview/WhatChanged.tsx` `bridgeSteps`) may use `D()` from `@/lib/decimal`. Do not
  compute new financial figures in the UI; ask WP3 for a field instead.

## 4. Colour rules

Tokens are in `src/lib/ui/tokens.ts` (names and hex from DESIGN_SPEC "Visual language").
Each is a Tailwind colour (`bg-pine`, `text-gain-ink`, `border-wash-line`) and a CSS variable
(`var(--cat-3)`); in SVG/Recharts paint with `cssVar("cat-3")`. Do not hard-code hex.

- **Signed values never rely on colour alone.** Print the sign, a direction word ("Ahead
  of", "Behind", "Level with"), a marker shape (▲ filled = deposit/buy, ▽ hollow =
  withdrawal/sell) or a dash style. Colours: `gain-ink`/`loss-ink` text, `gain-bar`/`loss-bar`
  fills. On pine the hero stays `mint` whatever its sign.
- **Series:** actual solid (`actual` on white, `mint` on pine), comparison dashed
  (`comparison` on white, `pine-benchmark` on pine). Reference lines step (`curve:
  "stepAfter"`).
- **Categories:** `assignCategories(slices)` from `shared/categories.ts` gives `cat-1…cat-8`
  in the DTO's descending order; with more than eight, the seven largest keep colours and the
  rest fold into **Other** (`other` token, exact Decimal value). Compute it **once per scope
  and dimension** and pass `colorOf` to every chart on the page (treemap, stacked history,
  legends, tables) so a category keeps its colour. Cash is a named category; Unclassified is a
  real bucket. White text only on `cat-1` (see `DARK_FILLS`).
- **Instrument types:** fixed `instrumentTypeColor(bucket)` (`type-stock`, `type-fund`,
  `type-etc`, `type-cash`, `other`). Labels come from the DTO slices.
- **Heatmap:** `heatToken(rate, decimals)` with the fixed thresholds; white text on
  `heat-neg-3` and `heat-pos-3`; missing month → `unavailable` with `—`.
- **Estimates:** `estimated` (gold) outline or the `.hatch-estimated` diagonal hatch.

## 5. Layout recipes

- Breakpoints (`tailwind.config.ts`): `max-sm:` phone (≤640), `sm:` tablet up (≥641),
  `laptop:` ≥900 (`max-laptop:` below), `xl:` desktop ≥1280. `max-[1100px]:` matches the
  mock's laptop tweaks.
- The shell provides gutters (`.page-shell`) and the header, title row, controls and footer.
- Panels: `<Panel>` (white, 12px radius, 21/24px padding → 19px → 16px), `variant="wash"`,
  `variant="flush"` (tables, no padding), `variant="pine"`.
- Rows: 60/40 `grid grid-cols-[minmax(0,1.55fr)_minmax(0,1fr)] gap-4 my-4
  max-[1100px]:grid-cols-[minmax(0,1.24fr)_minmax(0,1fr)] max-laptop:grid-cols-1 max-sm:gap-3
  max-sm:my-3`; 50/50 `grid grid-cols-2 gap-4 my-4 max-laptop:grid-cols-1 max-sm:gap-3`.
- Type scale utilities: `text-hero`, `text-title`, `text-section` (`max-sm:text-section-phone`),
  `text-figure`, `text-callout`, `text-body`, `text-compact`, `text-legend`, `text-axis`;
  helpers `.text-sub` (13px muted) and `.text-meta` (12px muted).
- Controls: `.btn`, `.btn-solid`, `.select`, `.field`, `.seg` + `.seg-item`, `.link-action`
  (green "Holdings ↗"), `.row-link` (underlined name links), `.popover`.
- Tables: `<table className="data-table">` (+ `is-flush` inside a flush panel, `pin-first`
  to pin the identity column on phones, `has-sticky-head` with a `maxHeight` scroller,
  `phone-register` for the Holdings register's phone budget: identity 128px, a left-aligned
  wrapping account 106px and the third column 100px, so the first return fits 390px).

## 6. Component reference

All paths are under `src/components/analytics/`. "Client" components cannot take function
props from a server component; wrap them in your own `"use client"` component when you need
callbacks (as `overview/GrowthPanel.tsx` does).

### Shell

**`AnalyticsShell`** (`shell/AnalyticsShell.tsx`, server) — the page frame: `Nav`, title row,
scope and period controls, pending label, footer. *Design: "Routes and controls", "Layout".*
Props: `user`, `title`, `filters`, `query`, `valuation` (`TrustSummary["valuation"] | null`),
`breadcrumb?` (holding detail back link: `<Link href={pageHref("/holdings", q)} className="link-action">Holdings ↗</Link> / NVDA`),
`subtitle?` (replaces "17 Aug 2020 – 20 Nov 2026 · Since inception", e.g. add "· NVDA ·
Trading 212 ISA"), `demo?`, `showControls?`, `toolbarExtra?` (controls after the account
control), `children`. It wraps the content in `AutoValuationUpdates` (off on demo data) and
`PageFactsProvider` (`shared/PageFacts.tsx`, WP31): `marketData` (`MARKET_DATA_ENABLED` and not
demo data, which turns on the evidence strip's Refresh) and `timeZone` (`query.timeZone`, named
in the strip's live heading: the zone the displayed build's live times were formatted in, which is
not the user's current setting once they change it, so never `filters.settings.timeZone`). Read
them with `usePageFacts()`; outside the shell both are off.

**`FallbackShell`** (server) — header + title for "services unavailable" or page failures.
Props: `user`, `title`, `subtitle?`, `children`.

**`PageHeader`**, **`ValuationIndicator`**, `periodSubtitle(query)` — used by the shell; reuse
the indicator if you build a custom header.

**`AccountScopeControl`** (client) — "All accounts" / name / "3 accounts" button; popover of
checkboxes (closed accounts grouped), Select all / Clear, Apply disabled with "Select at least
one account"; Escape or outside click discards the draft. One-account owners get a static
label. Props: `accounts` (`filters.accounts`), `query`. *Design: "Account control".*

**`PeriodControl`** (client) — pills `1M … All` + "Custom ⌄" popover with native date inputs
(validated by `validateCustomRange`), and on phones one button with a native select. Shows an
incomplete custom range from the URL for correction. Props: `period` (`query.period`),
`inception`, `latest`. *Design: "Period control".*

**`BenchmarkPicker`** (client) — native select of `filters.benchmarks`, names via
`benchmarkShortName`, proxy ticker in the description ("GBP accumulating ETF proxy ·
VWRP.L"). Props: `benchmarks`, `selected` (`query.benchmark?.code ?? null`), `defaultCode`
(`filters.settings.defaultBenchmarkCode`), `surface?`, `showProxy?`. Place it in your panel
header's `actions`. *Design: "Benchmark picker".*

```tsx
<PanelHeader title="Portfolio vs shadow" subtitle="Your deposits and withdrawals, invested in FTSE All-World on the same dates."
  actions={<BenchmarkPicker benchmarks={filters.benchmarks} selected={data.query.benchmark?.code ?? null}
    defaultCode={filters.settings.defaultBenchmarkCode} surface="pine" />} />
```

**`AnalyticsNavigationProvider` / `useAnalyticsNavigation` / `PendingRegion`** (client) —
transition navigation with the old-scope label (provided by the shell).

**`url-state.ts`, `period.ts`, `scope.ts`** — pure helpers (section 2), `periodLabel`,
`scopeButtonLabel`, `accountOptionLabels`, `wrapperLabel`, `ANALYTICS_ROUTES`,
`LEDGER_ROUTES`.

**`server-context.ts`** (server only) — `loadAnalyticsContext`, `pageHref`,
`allAccountsHref`, `accountNames(filters)`, `loadLedgerHoldings(userId)`, `recordToParams`.

**`PlaceholderPage`** — the temporary `/performance`, `/diversification`, `/holdings` pages.
Delete your route's use of it when your page lands.

`/instruments` (Instrument prices) is a Ledger page in `FallbackShell` (`Nav`, `main.page-shell`,
h1, subtitle) built from the shared primitives: `MetricStrip`, `SegmentedControl` with
`useLocalParam("show")`, a `data-table is-flush pin-first` in a flush panel, `EmptyState`,
`SectionErrorState`, and `UpdateNowButton`. On phones each row's evidence and actions wrap under
the identity in a `sm:hidden` row of their own (`max-sm:!static max-sm:!max-w-none` lifts the
pinned column's 152px cap), and the desktop cells are `max-sm:hidden`. The text filter lives in
component state and session storage (`portfolytics:instrument-prices-search`), never in the URL.

### Frames and states

**`Panel`, `PanelHeader`** (`shared/Panel.tsx`) — panel surfaces and the h2 + subtitle +
actions row. `PanelHeader level={3}` for sub-headings.

**`FigureFrame`** (server) — wraps any figure with the shared behaviour matrix. *Design:
"Figure frame and inspector", "Behaviour shared by every figure".* Props: `title`,
`subtitle?`, `question` (accessible name of the figure region), `summary?` (one sentence,
read after the name), `actions?`, `status?` (`ready | loading | empty | error`), `error?`
(`SectionError`), `errorName?` ("monthly returns"), `empty?` (string or node), `quality?`
(`PointQuality` → tag), `figures?` (`FigureTableData` → "View figures"), `footer?`,
`variant?`, `bare?`, `className?`.

```tsx
<FigureFrame title="Drawdown" subtitle="Distance below the previous high, with external flows removed."
  question="How far did performance fall below a previous high, and how long was recovery?"
  summary={`Maximum drawdown ${formatRate(max.depth)} from ${formatLocalDate(max.peak)}.`}
  error={sectionError(data.errors, "drawdown")} errorName="drawdown"
  status={data.drawdown.series.length ? "ready" : "empty"} empty="No drawdown in this window."
  figures={{ caption: "Drawdown by date", rowHeader: "Date", columns: [{ key: "dd", label: "Below peak" }],
    rows: data.drawdown.series.map((p) => ({ key: p.date, header: formatLocalDate(p.date), cells: [formatRate(p.drawdown)] })) }}>
  <DrawdownChart series={data.drawdown.series} />   {/* your client wrapper around TimeSeriesChart */}
</FigureFrame>
```

**`ViewFigures`, `FigureTable`** — the native-table alternative (`FigureTableData = {
caption, rowHeader, columns[{key,label,align?}], rows[{key, header, cells[]}] }`), scrolling
locally inside a labelled region. `ViewFigures more?` adds further tables to the same
disclosure, each headed by its caption (Overview growth adds "Cash flows": every flow marker's
date, account, direction, signed GBP and entries).

**States** (`shared/states.tsx`): `Skeleton`, `LoadingState({label})`, `EmptyState({title?,
children, actions?, surface?})`, `SectionErrorState({name, error, retry?, surface?})` (uses
`RetryButton`, which calls `router.refresh()`), `QualityTag({quality})`,
`EstimatedMark({label?})`, `EmptyLedgerState`.

**Valuation states** (`shared/ValuationStates.tsx`): `NotBuiltState({holdings,
hasTransactions, valuation, unavailable?})` with `LedgerHoldingsTable`, `UpdatingNotice({valuation})`,
`EmptyScopeState({allAccountsHref})`, `BeforeInceptionState({period, inception})`.
`NotBuiltState` builds the valuation by itself when the ledger has transactions (nothing builds
in the background; the page starts it, and an import commit builds one too), offers "Build
valuation" when that fails or is held off, and says "Valuation is being built" only while a
build started elsewhere is running. `UpdatingNotice` (a client component in
`shared/UpdatingNotice.tsx`, re-exported here) does the same for a STALE valuation.
`ValuationStatusPoller` polls `GET /api/analytics/status` only while a build started by another
request is running (state `UPDATING`) and refreshes once its run is current; it stops quietly
on 404. `UpdateNowButton` posts `POST /api/analytics/recompute`, which rebuilds inline and
answers `{ result: { status, runId? }, valuation }`; it refreshes the page on the answer, and
follows the status route only when the answer is `BUSY` (another build was running). A followed
build that ends with the valuation still `STALE` (`updateStep` answers `stale`: it read its inputs
before this update's reason, such as a refresh's new prices) does not finish the update: one
unforced request follows, sent only once that build's lease has ended (the status reads `UPDATING`
while any build holds it). A second `BUSY` is followed once more, and the build it ends with is
final whatever its state, because its lease was taken after the first build had ended. So the page
refreshes, and the Refresh control announces, only when a build that includes the update's reason
is stored. There is no third request and no loop.

The request lives in `useValuationUpdate(valuation, { auto })` (`shared/UpdateNow.tsx`), and
`UpdateNowControl` draws its button and status line; `UpdateNowButton` is the two together.
With `auto`, and automatic updates on (`AutoValuationUpdates`, which `AnalyticsShell` renders
with `enabled={!demo}`; off by default, so a component test or page outside the shell never
starts one), a STALE or NOT_BUILT valuation starts one unforced update when the component
mounts (`{ "force": false }`: a valuation already current answers `SKIPPED_UNCHANGED`). Never on
FAILED, UPDATING, CURRENT, or an unknown state (`shouldAutoUpdate`). At most one per mount,
and none while this tab started one in the last `AUTO_UPDATE_THROTTLE_MS` (two minutes,
`claimAutoUpdate` over `sessionStorage`; with storage blocked, one per page load). While it
runs there is no button, only a `role="status"` line; a failure shows the manual button with
the usual failure text, and the retry is a forced rebuild.

Before any of that, `AutoValuationUpdates` refreshes prices once per page load (WP30): it posts
`POST /api/market-data/refresh` (at most once per tab every `PRICE_REFRESH_THROTTLE_MS`, ten
minutes, `claimPriceRefresh`), drives up to `PREPARE_ON_OPEN_MAX_STEPS` prepare steps when the
answer counts pending instruments (and refreshes the page if a step built), and only then lets an
automatic update start (`prices === "settled"`), so a page open makes one build and it includes
the new closes. The page shows the refresh as running for at most `PRICE_REFRESH_WAIT_MS` (45 s)
and the whole prepare loop for at most `PREPARE_ON_OPEN_MAX_MS` (90 s, after which no step
starts): at each deadline `prices` settles, but the requests are followed to their answers, and
`afterPrices` stays `"pending"` (no automatic update) until they come. Then `afterPrices` says
what follows: `"built"` (a prepare step built; no automatic update follows),
`"rebuild"` (the answer said `valuationStale`, whatever its `status`: a refresh the provider
refused part-way, `RATE_LIMITED`, may have stored prices first; or a step stored prices: exactly one unforced
update, through `takeRebuild`, on a CURRENT or STALE page alike and past the two-minute throttle;
never on FAILED or UPDATING), or `"none"` (the usual rules). Either way a page load starts at
most one automatic update: `takeRebuild` hands it out from page memory, so it holds with browser
storage blocked or full. A failed refresh shows nothing, but a request that was sent and ended
without a usable answer (a 5xx, an answer that cannot be read, or a failure in transit) may have
committed some quotes, rates, or closes before a later step threw, so it owes the same unforced
update as `valuationStale` (`refreshOutcomeUncertain`); a status below 500 is the route refusing
the request before any work, and owes nothing. That update is cheap when nothing changed (the
server compares the fingerprint), and when it answers `SKIPPED_UNCHANGED` naming the current run
the page already shows, the page is not refreshed (`changedNothing`).

The update a refresh owes stays in page memory until it has finished, follow and retry included:
the hook holds it as an operation pages do not show as running (`holdOwedRebuild`), and when its
component unmounts before the update or the build it follows has finished (the user moved on
after a `BUSY`), it hands it back (`handBackOwedRebuild`). The page navigated to, or the next page
that runs the flow within the ten-minute refresh throttle, applies it as `"rebuild"` with its own
ticket and runs the same bounded rule (one unforced request, one follow of `BUSY`, one retry when
the followed build ended stale), past the two-minute throttle like any owed update. The page that
went has stopped by then, so the update still runs once, on one page.
`usePageUpdating()` is true while the refresh or an automatic update runs; the evidence strip
then reads "Prices at <date> · updating" (`aria-busy` on that item) and shows the new date after
the refresh. The refresh posts `{ "trigger": "open" }`; `useAutomaticUpdatesEnabled()` says
whether the flow runs on this page. The refresh and its prepare steps live in the page's memory
(this module), not in the page that started them: a page navigated to while they run (the
Instrument prices page included) follows them instead of starting another, whatever the tab's
throttle record says, and applies their answer exactly once; an answer that came while no page ran
the flow is applied by the next page that does, within the ten-minute refresh throttle. A prepare
step counts once it is sent, so one that answers an error or fails in transit owes the unforced
rebuild. Tests call `forgetPriceOperation()` after each test (a page load starts with none).

**`RefreshPricesButton`** (client, `shared/RefreshPricesButton.tsx`, WP31) — "↻ Refresh"
(accessible name "Refresh prices") at the end of the evidence strip's collapsed line, outside
its `<summary>`. A press runs `refreshPricesNow` (`shared/UpdateNow.tsx`): the same refresh
request as the page open with `{ "trigger": "manual" }` (the server asks the provider only for
listings and pairs last asked a minute or more ago), then, when the answer says
`valuationStale`, one unforced rebuild (`{ "force": false }`, following a running build when
BUSY, with the one retry above when that build ends stale), then `router.refresh()` when anything
new was stored. The rebuild and the page refresh follow from `valuationStale` and the changed
counts whatever the answer's `status`. A `RATE_LIMITED` answer whose earlier requests stored quotes,
rates, or closes still rebuilds and refreshes, so the figures that did change show. The status
decides only the control's words. Its words replace "Refresh" in place
and are announced in a polite live region: "Refreshing prices…" and "Updating figures…"
(disabled, `aria-busy`), "Prices are up to date" for 5 s (`REFRESH_UP_TO_DATE_MS`), "Couldn't
refresh prices. Try again." (loss ink, enabled), "The price provider is busy. Try again in a
few minutes." (disabled for two minutes, `REFRESH_RATE_LIMITED_MS`, on the route's
`RATE_LIMITED` or an HTTP 429; it is shown, and announced, after any rebuild that answer owed);
a refresh that brought something new announces "Prices refreshed". A failed rebuild refreshes the page, so the strip shows "last build failed", and
the control returns to idle. Disabled until the page's own refresh has answered (also after its
45 s display deadline, when the strip no longer says "updating": that answer still decides whether
a rebuild is owed) and while its automatic rebuild runs (`useRefreshGate`). A press is the user's
own request: the tab's throttles and the page load's rebuild ticket do not hold it back, and it
reads no browser storage. A press that rebuilds takes the ticket (`takeRebuild`) when it is still
there, so no automatic rebuild starts beside or after it, and rebuilds without it otherwise; a
build already running answers BUSY and is followed. The press's request has no deadline: it is
followed to its answer (the route's `maxDuration` bounds it) and the control says "Refreshing
prices…" until then. If the user moves to another page before it answers, that page follows the
press's refresh (as it follows a page-open refresh still running) and applies its answer: one
rebuild when it says `valuationStale`, whatever its status, or when the request ended without a
usable answer. A press whose request ends that way (`refreshOutcomeUncertain`, above) runs the
same unforced rebuild before it says "Couldn't refresh prices. Try again.", and refreshes the
page only when that rebuild changed what the page shows. The press stays the page's operation
until its rebuild (and any follow of a build already running) has finished: when the control goes
during it, the follow ends and the page navigated to, which follows the operation meanwhile (its
own Refresh and automatic update wait), runs the owed rebuild itself with its own ticket. Nothing polls: quotes are asked for only when a page opens and when the user presses it. The
strip shows it only when `useAutomaticUpdatesEnabled()` and `usePageFacts().marketData` are
both true, and then leaves out its expanded "Update now"; the Update now in `UpdatingNotice`
and on the Instrument prices page stays.

**`LiveTag`** (`shared/LiveTag.tsx`, WP31, server and client) — `live` (a `LiveMark`). The
word "Live" in the meta text style (pine-muted on pine) with a title naming the time
("Includes live quotes at 15:42.", "Includes the latest quotes at 16:35." after the close,
"Includes live exchange rates at 08:10." with rates alone), which screen readers hear too.
Renders nothing without live inputs. Place it with `liveOfView(query)` (`shared/live.ts`): the
query's `live` only when the view ends on the valuation date. Used beside Overview's value,
gain (`Metric.tag`) and IRR (`IrrLead tag`), Holdings' portfolio value, and the label of a
Period detail row whose `end` is the valuation date (`PeriodTable live`). It never replaces
"≈" or "Estimated"; a figure that is both shows both.

**Live wording** (`shared/live.ts`, pure) — `liveState`, `liveWord`, `quoteText` ("Live quote ·
15:42 · delayed", "Latest quote · 16:35"), `quoteShortText` ("Live · 15:42"), `rateText`
("USD at live rate 1.3007 (08:10)"), `formatLiveRate`, `exchangeRatesLine`,
`LIVE_EXPLANATION`, `liveOfView`, `liveTagTitle`, `provisionalLabel`, `provisionalPoint`,
`holdingLive`. Times come from the services already in the valuation time zone; nothing here
converts a zone.

**`InspectorButton`** (client, `shared/Inspector.tsx`) — the 18px ⓘ (44px hit area) or text
button that opens a labelled dialog with `rows` (`{label, value, strong?}`) and explanatory
`children`. Desktop: a popover that `clampShift` keeps 16px inside the viewport whichever
`align` it starts from. Phones (≤640px): a bottom sheet with 15px side margins over a
backdrop. Both scroll vertically when long, take focus on opening, and have a Close button;
Close, Escape and the ⓘ return focus to the ⓘ; an outside click also closes it. Props:
`label` (accessible), `title?`, `rows?`, `children?`, `align?`, `surface?`, `buttonText?`.
`InspectorRows` renders the same rows inline.

### Figures and summaries

**`MetricStrip`** — four comparable figures, 2×2 on phones. `metrics[{key, label, value
(formatted node), tone?, sub?, inspector?, href?, hrefLabel?, tag?}]`, `label`; `tag` sits after
the figure (a `LiveTag`). *Design: "Summary
strip", Holdings "Register summary", holding detail snapshot.*

**`PineLead` + `IrrLead`** — the pine hero: `PineLead({lead, children, label?})` lays out the
IRR column beside your chart: the lead never narrower than 240px (exactly 240px with 12px
right padding below 900px), stacked at 765px and below, where the chart would keep under 360px
of plot. A `LeadRow` may carry a `note` printed beneath it in 12px pine-muted (Overview puts
the timing sentence under "Timing effect (IRR − TWR)"; `formatPpWords` spells out "percentage
points" for screen readers). `IrrLead({eyebrow?, figure, subject?,
basisSuffix?, rows[{key,label,value}], rowsTitle?, inspector?, tag?})` (`tag` follows the basis
line, e.g. a `LiveTag`) prints the rate in mint with its
basis and reason; Performance uses rows for "Shadow IRR" and "Portfolio minus shadow" (with
partial benchmark coverage, `rowsTitle="Comparison from <date>"` groups the matched-window
portfolio IRR, the shadow IRR and their gap under the full-period hero, so the gap can be
reproduced from the rates beside it), holding detail for status and period contribution (`subject="Holding IRR"`, `eyebrow="Holding IRR"`,
`basisSuffix="Annualised · GBP"`).

**`TimingCallout`** — Performance's wash panel: `effect`, `irr`, `twr`, `comparable`.
`timingSentence(effect)` gives the design's sentences.

**`EvidenceStrip`** (client) — `trust`. Collapsed: "Valuation evidence" (visible at
every width), then "Prices at <coverage.asOf> · 99.5% market-priced" (the share never rounds up
to 100%), the latest valuation only when it is not current or is dated later than the coverage,
and reconciliation. Coverage must describe the page's own closing date: fetch the
trust with `getTrustSummary(userId, query.accountIds, { asOf: query.period.end })` (Overview's
service does this itself); a page that decides completeness from it (Diversification) also
checks `coverage.asOf` against its own as-of date. Expanded: the latest build and broker-evidence
dates in a separately labelled list; coverage values, estimated and unpriced positions,
issues, broker evidence per account, Update now when the valuation is not current, and links
to Reconciliation and Settings. Every analytics page ends with it (Overview places it under the
summary). Wording lives in `shared/evidence.ts`.

Live prices (WP31, from `coverage.live`): with a live quote the item reads "Prices at 5 Dec 2026,
15:42 · live · 99.5% market-priced" ("· live, some delayed" when a quote is delayed; no word once
the sessions are over, "Prices at 5 Dec 2026, 16:35"); with live exchange rates alone "Prices at
5 Dec 2026 · live exchange rates · …". Rates never set the time. Expanded: the heading "Prices at
5 Dec 2026, 15:42: live quotes for 3 holdings, closing prices for the rest (times in
Europe/London)" (`priceHeading`; the zone from `PageFacts`, which the shell fills from
`query.timeZone`: the zone the build's times were formatted in), a "Priced from live quotes" list
("Live quote · 15:42", " · delayed"), "Exchange rates: live for USD (1.3007 at 08:10); the
European Central Bank's daily rate for the rest.", and `LIVE_EXPLANATION`. The bed is a flex row:
the `<details>` takes the remaining width and `RefreshPricesButton` sits at its right when market
data is on; on phones the control wraps to its own line, aligned left.

**`TimeSeriesChart`** (client) — Recharts `ComposedChart` on a true time axis. *Design:
"Time-series chart" (growth, shadow, IRR history, price, units, cost, drawdown).* Props:

| Prop | Meaning |
|---|---|
| `data` | `{ date, quality?, [key]: number \| null }[]` — chart numbers only |
| `series` | `{ key, label, color (token), style?: "solid" \| "dashed", curve?: "linear" \| "stepAfter", width?, endDot?, hideInReadout? }[]` |
| `band?` | `{ upper, lower, upperStep?, lowerStep?, color? }` fill between two series |
| `markers?` | `{ date, kind: "up" \| "down", y?, count?, label }[]` — no `y` → the flow rail, a 20px strip below the plot with deposits ("up") above withdrawals ("down"), same-direction neighbours clustered at the rendered width (`clusterRailMarkers`, 9px minimum gap), one focusable rail (←/→ between clusters, tap pins, Escape clears) whose readout gives each cluster's date range, entries and member lines; with `y` → at that value in the plot (trades) |
| `surface?` | `"panel"` or `"pine"` |
| `height?`, `compactHeight?` | px above / below 560px wide |
| `yFormat?`, `currency?` | `"money" \| "rate" \| "quantity" \| "price" \| "index"` |
| `zeroBased?`, `includeZero?`, `yDomain?` | money axes from zero; signed plots keep zero and draw the rule; fixed domains (drawdown `[-0.4, 0]`) |
| `label` | the question (accessible name of the interactive region) |
| `dashEstimates?` | dash solid series over ESTIMATED/INCOMPLETE points (price, position charts) |
| `readoutRows?` | `(datum, index) => [{key,label,value}]` extra readout rows (client callers only) |
| `maxPoints?` | sampling threshold (keeps extrema, ends, marker dates) |
| `annotations?` | `{ date, label }[]` — dated dashed vertical rules with a short label at the top of the plot (WP4b: the since-inception IRR's basis transition; holding detail: "10-for-1 split" at the position chart's step). Optional; omitted means none. |
| `provisional?` | `{ date, label, keys? }` (WP31) — today's point from live quotes or rates: the end dot of each series in `keys` (every series without it) is a hollow ring, and the readout and its announcement add `label` ("Live quotes at 15:42; this point moves until the close.", "Live exchange rates; this point can move until tomorrow."). Build it with `provisionalPoint(liveOfView(query), lastPointDate)`. Overview's growth chart (not the net-invested reference), Performance's shadow chart, and the holding's price and market-value charts use it. |

Interaction is built in: pointer crosshair, touch tap pins / second tap clears, ←/→ by date,
PageUp/PageDown, Home/End, Escape; keyboard moves announce through a polite live region. One
point renders as a dot. Pair it with `ChartLegend({series, markers?, items?, surface?})` and
a `ViewFigures` table.

```tsx
"use client";
export function ShadowChart({ points, benchmarkLabel }: { points: NonNullable<PerformanceData["benchmarkDuel"]>["points"]; benchmarkLabel: string }) {
  const series = [
    { key: "actual", label: "Portfolio", color: "mint" },
    { key: "shadow", label: `${benchmarkLabel} shadow`, color: "pine-benchmark", style: "dashed" }
  ] as const;
  return (
    <>
      <TimeSeriesChart label="Did my decisions beat putting every pound into the benchmark?" data={points}
        series={series} band={{ upper: "actual", lower: "shadow" }} surface="pine" zeroBased
        readoutRows={(d) => [{ key: "gap", label: "Gap", value: formatGbp((d.actual as number) - (d.shadow as number), { signed: true, decimals: 2 }) }]} />
      <ChartLegend series={series} surface="pine" />
    </>
  );
}
```

(The readout gap above subtracts two chart numbers for display only, which BUILD_NOTES
ruling 4 allows for tooltips.)

**`Waterfall`** (client) — custom SVG bridge. `steps[{key, label, name, value (DecimalString
| null), kind: "anchor" | "flow" | "change" | "unresolved", before?, after?, basis?, reason?}]`,
`label`, `height?`. Geometry is pure in `waterfall-geometry.ts`. A null value is drawn as an
unresolved hatched bar, never £0.

**Bars** (`shared/Bars.tsx`) — `MixBar({items})` (decorative 100% stack) + `MixList({items,
showValues?})` with `items[{key, label, weight | null, value?, color, href?}]` (null weight =
unknown, for incomplete totals; pass `showValues` whenever values are known, complete or not,
so whole pounds print beside each weight, beneath it on phones); `PairedBars({rows[{key,label,value,color,note?}]})` (shared
zero and maximum); `ShareBars({rows[{key,label,weight}]})` (0–100%, concentration top 1/5/10);
`RankedList({items[{key,name,symbol?,href?,amount,estimated?,inspector?}], notes?})` and
`RankedListItem`. Diversification's "Single stocks and funds" is `MixBar` + `MixList` with
`instrumentTypeColor`, exactly as `overview/MoversAndAllocation.tsx` `AllocationGlance`.

**`Sparkline`** — `data` (`HoldingRow["sparkline"]`), `width?` 70, `height?` 25. Own scale,
breaks at nulls, one quote → dot, null → `—`, estimated → dashed gold; accessible summary via
`sparklineSummary`.

**Tables** (`shared/table.tsx`, `shared/sorting.ts`) — `TableScroller({label, maxHeight?, overflowCue?})`
(`overflowCue` prints a small "More columns →" above the scroller only while columns are
hidden to the right),
`SortHeader({label, columnKey, sortKey, direction, onSort, align?, title?})` (aria-sort),
`useSortedRows({rows, accessors, initialKey, initialDirection?, tieBreak, ascendingFirst?})`,
`sortRows` (unknowns last in both directions, identity tie-break), `decimalKey(s)` for exact
decimal sorting, `ExpandButton({expanded, onToggle, controls?})` for expandable rows.

```tsx
const { sorted, sortKey, direction, onSort } = useSortedRows({
  rows, initialKey: "value", tieBreak: (r) => `${r.name}|${r.accountName}`,
  accessors: { value: (r) => decimalKey(r.value), irr: (r) => r.irr.value, name: (r) => r.name },
  ascendingFirst: ["name"]
});
```

**`SegmentedControl`** (client) — `label`, `options[{value,label}]`, `value`, `onChange`;
native buttons with `aria-pressed`, pine-aware. Use with `useLocalParam`.

**Categories** — `assignCategories`, `OTHER_BUCKET`, `instrumentTypeColor`,
`INSTRUMENT_TYPE_LABELS` (section 4).

**Chart helpers** (`shared/chart-utils.ts`) — `niceDomain`, `timeTicks`, `nearestIndex`,
`sampleIndexes`, `linePath`, `bandPath`, `linearScale`, `formatAxisValue` (price ticks drop
their cents when the tick step is at least one unit; readouts keep them), `qualityRuns`,
`clusterRailMarkers`.
Use them for any custom SVG (treemap labels, heatmap legend, decision map overlays).

## 7. Accessibility checklist (every figure)

- One `h1` (the shell's title) and ordered `h2`s; panel titles are `h2`.
- Each chart region is named by its question (`FigureFrame question`, `TimeSeriesChart
  label`) and has a one-sentence `summary` and a "View figures" native table.
- No hundreds of tab stops: a daily chart is one focusable region driven by arrow keys; bars
  (waterfall) are individually focusable only when there are few.
- Mode buttons use `aria-pressed`; selects have labels; sort headers use `aria-sort`;
  disclosures use `<details>` or `aria-expanded`; popovers close on Escape and return focus.
- Hit areas at least 44px for primary controls (`min-h-[44px]`, or a transparent
  `before:` pseudo-element as on `InspectorButton`). With a coarse pointer, `.seg-item`,
  `.btn`, `.select`, `.field`, `ExpandButton` and the heatmap's month cells grow to 44px. Where
  a row pairs an expander with an ⓘ, give the ⓘ a cell of its own (`RowDetailButton cell`, a
  44px square) so the hit areas never overlap, as Period detail does.
- Focus: a 2px teal ring on light surfaces and a 2px mint ring inside `.on-pine` surfaces
  (teal again inside white popovers opened from pine), set in `globals.css`.
- Signed values carry a sign or word; colour is secondary. Estimated figures carry `≈` or the
  word "Estimated".
- Tables scroll inside a labelled `region` (`TableScroller`), identity column pinned on phones.
  Put the column that answers the section's question right after the identity on phones. When
  the phone order differs from the desktop one, render that column twice, `sm:hidden` in its
  phone place and `max-sm:hidden` in its desktop place, so header and cell order match what is
  seen at each width (holding detail Transactions: date, activity, net cash first on phones).
  Pass `overflowCue` when columns can hide to the right.
- Failures: `SectionErrorState` per section, with the last good time and Retry; the rest of
  the page and the navigation stay usable.
- Respect reduced motion (global CSS), forced colours (swatches get borders) and zoom (no
  fixed pixel heights on text containers).
- Restore focus to the control that started a refresh: the controls keep focus because
  navigation is a transition; give your own controls stable keys.

## 8. Testing

Component tests run in jsdom (`// @vitest-environment jsdom`). Mock the router:

```ts
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }),
  usePathname: () => "/holdings",
  useSearchParams: () => new URLSearchParams("period=1Y")
}));
```

Charts render nothing until measured (ResizeObserver is absent in jsdom), so assert on the
"View figures" table, the legend and the pure helpers instead. Fixtures:
`@/lib/analytics/fixtures/demo` (`demoOverview`, `demoPerformance`, `demoDiversification`,
`demoHoldings`, `demoHoldingDetail`, plus `demoOverviewNotBuilt` and
`demoOverviewEmptyScope` for the page states).

To see your page: run the dev server against the scratch database with
`ANALYTICS_DEMO_DATA=1` (BUILD_NOTES section 5).
