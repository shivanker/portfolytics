# Architecture

> **Being re-architected.** This document was imported with the code and still describes the
> predecessor's live broker sync, per-user API keys, and BullMQ worker. `docs/PLAN.md` removes
> them (WP1) and adds per-user encryption (`docs/PRIVACY_MODEL.md`). The ledger, ingestion,
> market-data, valuation, and analytics sections describe behaviour that is kept.

## Core Principle

Portfolytics is raw-first, append/merge-only, and re-derivable. Every CSV upload, manual
broker-evidence document, or broker API response occurrence is stored as its own immutable
`RawPayload` before normalized ledger writes happen. Retained raw data makes later replay
and re-derivation possible; an explicit workflow for replaying failed occurrences remains
open.

## Ledger Truth

Current holdings are calculated from transactions. Broker positions and cash balances are
stored as snapshots and used only for reconciliation. A mismatch is surfaced in the UI
instead of silently overwriting the ledger.

### Cash And Cost Semantics

`Transaction.amount` is the signed net cash movement in `Transaction.currency`. Commission,
FX fees, stamp duty, and withholding tax are already inside it; `fees` and `taxes` are a
breakdown of that amount and are never applied to cash or cost again. Every source mapper
or CSV preset is responsible for producing a net amount.

`settledCash()` in `src/lib/ledger/settlement.ts` is the single read-time rule for which
currency a cash leg moved in. Stored rows are never rewritten.

- Pence (`GBX`) amounts become pounds.
- For brokers listed as settling in the account currency (currently only `trading212`), a
  transaction in another currency that carries an `fxRate` is converted as
  `amount / fxRate`. For these brokers `fxRate` means units of transaction currency per one
  unit of account currency. A rate of exactly 1 is treated as "no conversion".
- For every other broker, cash stays in the transaction currency. This is what a
  multi-currency account holds, and it is the safe default while a broker's rate direction
  and meaning are unverified. Check real payloads before adding a broker to the list.

Book cost is the sum of the settled cash paid for acquisitions, so a Trading 212 holding's
cost is in pounds whatever the instrument trades in. `LedgerHolding.costCurrency` names that
currency and is null when one holding's purchases were paid in more than one currency.
Shares that arrive without a cash payment (in-kind transfers, RSU vests, purchases in a
source with no cash rows) are recorded as a `DEPOSIT` plus an immediate `BUY` at that day's
market value, per the rule in `AGENTS.md`. A zero-amount `TRANSFER_IN` or `VEST`
would add shares at zero cost, so importers must not emit one.

`src/lib/import/snowball.ts` is the importer for such sources (Snowball Analytics exports
of accounts without a cash position). It emits a `DEPOSIT` before each `BUY`, a `WITHDRAWAL`
after each `SELL` and each `DIVIDEND`, and nothing for Snowball's own cash rows, so the
account's cash is always zero and every purchase is an external contribution on its date.
Rows the file cannot support are returned as held out with a reason (a dividend on an
instrument the file never recorded buying, a split while nothing is held, custom price
points) and recorded in the raw payload's metadata. Row ids are derived from the row's own
facts, so importing a newer export of the same account adds only its new rows.

Broker evidence follows the same provenance rule as transaction imports. A validated
snapshot write consumes one raw occurrence and stores a normalized complete-set record plus
all positions and cash balances in a single transaction. Completeness is recorded
independently for position and cash domains, so an explicit empty report remains distinct
from missing evidence. The writer checks user, account, connection, provider, payload kind,
and sync-run context; database foreign keys preserve referential integrity. Deleting raw
content leaves the set and normalized snapshots intact but clears its optional payload
reference.

Authenticated manual ingestion follows the same path: the route authenticates before
reading, retains the exact bounded JSON body as `MANUAL_JSON`, then validates and calls
`storeBrokerSnapshots()`. Parse and validation failures remain auditable `FAILED` raw
occurrences; normalized sets are written only after validation. The reconciliation form
exposes independent completeness controls, including explicit empty domains. Live SnapTrade
sync follows the same rule: each positions or balances response becomes one raw occurrence
backing one single-domain complete set.

Reconciliation chooses the newest complete position set and newest complete cash set
independently for each account. Keys omitted from a selected complete set compare against
broker zero; a ledger domain with no complete broker set is `STALE`, not implicitly empty
or matched. Each reconciliation item stores the exact set that supplied its evidence.

## Ingestion Flow

1. Store a create-only raw occurrence with provider metadata and SHA-256 hash. Identical
   bytes remain distinct occurrences; each import batch owns exactly one.
2. Parse into canonical account/transaction/instrument DTOs.
3. Run the dedupe/conflict engine in dry-run mode for preview.
4. Reclassify every non-invalid row against current ledger state during a serializable
   commit. Insert only rows that are still `NEW`; skip exact duplicates and preserve
   economic or instrument differences as reviewable conflicts.
5. Manual corrections are represented as import/repair batches, not hidden transaction edits.

## Identity

Accounts use durable broker metadata such as broker account number when available. SnapTrade
IDs are treated as provider metadata because reconnecting can rotate provider identifiers.

Live SnapTrade sync makes this concrete. Each provider account derives durable-key
candidates in priority order: `inst:<institution_account_id>` (SnapTrade documents this as a
stable institution-provided identifier), then `num:<account number>`, then
`stid:<SnapTrade account id>` as a last resort. An incoming account matches an existing
ledger account if any candidate matches the stored key, and a matched account is never
re-keyed — provider metadata (`externalId`, `brokerAccountRef`, name) refreshes instead, so
SnapTrade id rotation heals silently while dedupe keys stay stable. New accounts are created
under the highest-priority candidate. Two provider accounts resolving to one ledger account,
or one provider account matching multiple ledger accounts, are refused and reported as sync
errors rather than merged; the deliberate account-merge flow remains future work.

Instruments use aliases from day one so symbols, ISINs, CUSIPs, FIGIs, broker-specific
symbols, and exchange variants can converge onto one canonical instrument. SnapTrade data
attaches `snaptrade`-source aliases (`universal_symbol_id` from activities, `instrument_id`
from positions, plus tickers) and FIGI codes when present, reusing the same serializable
instrument resolution as commits.

## Multi-user Isolation

All private records are scoped by `user_id`. SnapTrade follows a BYOK model: each user
stores their own encrypted `clientId` and `consumerKey`. `User.snapTradeAuthMode` explicitly
distinguishes Personal and Commercial keys. Existing users migrate to `COMMERCIAL`; the
Settings form defaults to `PERSONAL` for users without saved keys.

Personal keys identify their owner directly: onboarding skips `registerUser`, stores no
provider `userId`/`userSecret`, and omits both fields from portal and all data-plane requests.
Commercial keys retain the per-user provider `userId` and encrypted `userSecret` flow.
The signed `/snapTrade/partners` configuration endpoint validates keys without fetching
financial data. Personal setup also generates a read-only portal link before saving, which
checks that the key works without a Commercial user and supplies the initial onboarding
link. Configuration and connection creation commit atomically, with a compare-and-set
guard against concurrent credential replacements. Re-saving the same client preserves sync
history; switching client ID or authentication mode requires a separate Portfolytics login
until an explicit provider-identity migration exists.

See [SnapTrade Personal vs Commercial](https://docs.snaptrade.com/docs/personal-vs-commercial)
for the upstream authentication contract and `docs/ONBOARDING.md` for user-facing setup.

## Live SnapTrade Sync

`runSnapTradeLiveSync()` implements the raw-first provider pipeline behind the sync worker,
using per-user BYOK credentials and the canonical (un-prefixed) SnapTrade API paths — the
`/api/v1` prefix was deprecated upstream on 2026-06-12. Every response body is persisted
verbatim as an `API_JSON` raw occurrence linked to its `SyncRun` before parsing, and every
number in a SnapTrade payload is decoded losslessly to its exact decimal string so money
never transits JS floats.

Activities ride the existing import engine: each paginated page is one raw occurrence plus
one auto-committed import batch, so live rows get the same commit-time reclassification,
conflict preservation, and rollback tooling as CSV imports. `SNAPTRADE`-source batches
require sync-run provenance and a SnapTrade connection; other sources still reject sync
payloads. The dedupe `externalId` is the SnapTrade activity id — `external_reference_id`
groups related buy/fee/fx rows and must not dedupe them — and provider-signed amounts are
preserved as reported. Activities denominated in a security rather than a fiat currency
stage as reviewable `INVALID` rows.

Positions use the V2 endpoint (exact decimal strings, `data_freshness.as_of` as the set's
`asOf`); balances become cash-complete sets stamped with the provider's last successful
holdings sync. Accounts whose holdings are unavailable (`holdings_unavailable`) or still in
their initial sync contribute no snapshot evidence, so reconciliation reports `STALE`
instead of trusting a falsely empty report; a balance row with an unknown cash value marks
its payload `FAILED` for the same reason. Non-investment (`DEPOSIT`/`LOC`) provider accounts
are ignored.

Sync state lives on existing columns: `BrokerConnection.syncCursor` holds per-account
activity watermarks (advanced only to SnapTrade's own reported last-successful-sync and
re-fetched with a 7-day overlap that the dedupe engine absorbs), and each `SyncRun` records
cursor before/after, a per-call provider request log, and ingestion counters. Activity paging
trusts the provider's reported total (a short page does not end a backfill), and a truncated
response leaves the watermark untouched. Unit failures mark their payload `FAILED` (a failed
commit leaves its claimed payload and `STAGED` batch reviewable) and yield a `PARTIAL` run.
`PARTIAL` runs advance the cursor and `lastSyncedAt` but still count toward staleness, so
three consecutive failed or partial runs mark the connection `STALE`; a clean run resets it
to `ACTIVE`; upstream 401/403 marks it `BROKEN`. Re-saving validated BYOK credentials
preserves sync health and turns a `BROKEN` connection back to `STALE` so it is retried.

**Holding new accounts.** `SNAPTRADE_HOLD_NEW_ACCOUNTS=true` is an operator switch for
linking a broker under supervision (`src/lib/snaptrade/account-hold.ts`). While it is on,
an account in SnapTrade's response whose durable keys match no ledger account of that user
is dropped before account mapping: no `Account` or `Institution` row, no activity, position,
or balance requests, and `runSnapTradeLiveSync()` reports the number in `heldAccounts`. The
accounts response itself is still stored raw. `getProviderSyncStatus()` ignores held accounts
too, so their pending initial data does not put the accounts that do sync on 15-minute
retries. The switch must be off for a user's first sync, which is what creates their
accounts; it defaults to off.

## Background Jobs

The worker and scheduler use BullMQ/Redis. CSV commit can run synchronously for small files,
while scheduled syncs and reconciliation are queued. Polling is the reliability baseline;
webhooks are optional future acceleration. Scheduler IDs use a BullMQ-safe 15-minute
interval bucket, deduplicating duplicate enqueue attempts within a tick while allowing the
next tick to run. Only SnapTrade-method connections are enqueued for sync, including
`NEEDS_SETUP` ones: a SnapTrade connection exists only once BYOK credentials are saved, so
the first scheduled run bootstraps it without a manual click. The worker normally skips
connections synced within the last six hours before creating a `SyncRun`, so intervening
scheduler ticks leave no run rows. While the latest retained, parsed accounts response
explicitly reports pending initial transactions or available holdings, the next 15-minute
tick may retry. A one-minute minimum gap avoids a scheduled fetch immediately after a
manual one; using a full 15-minute cooldown from completion would accidentally skip every
other tick. Missing readiness flags and permanently unavailable holdings do not trigger
the shorter interval. Both worker and sync orchestration use `shouldSkipSnapTradeSync()`.

`POST /api/snaptrade/sync` (the dashboard/Settings "Sync now" button) enqueues a forced sync
that bypasses the freshness skip, deduplicated per connection within a one-minute bucket,
and returns its job ID. Request-scoped queue clients have bounded connection/command waits
and a 3.5-second operation deadline; workers retain their persistent retrying connections.

## Sync Status UI

The dashboard and Settings poll authenticated, uncached `GET /api/snaptrade/status`.
The endpoint selects the user's SnapTrade connection deterministically and returns only
safe readiness counts, connection health, latest-run timing, received-response count, and
import counters. While a run is active, counters come from its committed import batches.
Provider readiness is read losslessly from retained parsed account responses and includes
the observation time; the UI does not imply that it knows the provider's current state
between syncs. No raw financial payloads, credentials, provider account IDs, or raw error
messages are returned.

An optional manual job ID is checked against both the selected connection and job owner.
The worker records its `SyncRun` ID in job progress. The browser keeps outstanding manual
job IDs in session storage, distinguishes queued/running/failed/completed work, and clears
terminal jobs so later scheduled results can appear. Polling occurs every three seconds
while busy, fifteen seconds while provider initialization is pending, and thirty seconds
otherwise. Requests are aborted on unmount and timeout; a polling/queue outage is shown
without discarding saved results. Completed attempts refresh the surrounding ledger page.

The panel explains why broker evidence may arrive before transaction history, that the
ledger is incomplete while history is pending, and that automatic retries continue with
the page closed. It shows counts and states rather than an unsupported percentage or ETA.

## Analytics

Analytics v1 (growth, IRR, diversification) was built on 2026-11-21. The product brief, UX
design, technical plan, and build rulings are in `docs/analytics/`; this section records the
durable architecture. Analytics never write ledger rows. Everything below is derived from
the ledger plus shared reference data and can be rebuilt at any time.

### Market Data

Daily closes, split events, and FX rates are shared reference data with no user id.

- A `MarketSymbol` is one provider listing (for example `IITU.L`) and owns its `MarketPrice`
  and `MarketSplit` rows. An instrument points at a listing through `InstrumentMarketLink`,
  which records how the link was found and its status. Benchmarks are listings with no
  instrument behind them (`Benchmark`); four GBP accumulating ETFs are seeded as
  total-return proxies (FTSE All-World, S&P 500, FTSE 100, Nasdaq 100).
- Prices come from Yahoo Finance's chart API, FX from Frankfurter (ECB reference rates, stored
  EUR-based), and identifier lookups from OpenFIGI. Only tickers, FIGI or ISIN identifiers,
  and date ranges leave the host; nothing about users, accounts, quantities, or amounts does.
  `MARKET_DATA_ENABLED=false` stops all outbound requests.
- Symbol resolution tries the ledger symbol, then exchange-suffix rewrites, then OpenFIGI. A
  candidate listing is accepted only when the ledger's own trade prices fall inside that
  day's low-high range from the provider (median deviation at most 5%, 70% within 15%). The
  check catches a wrong listing, a pence/pound mix-up, and a split error. A link is
  `RESOLVED`, `RESOLVED_UNVERIFIED`, `MANUAL` (set by an admin), `PRICE_CHECK_FAILED`,
  `UNRESOLVED`, or `NO_MARKET_DATA` (stop retrying).
- **Closes are stored un-adjusted.** Yahoo's closes are split-adjusted; each fetch converts
  them back with the split events in the same response
  (`raw = adjusted × Π ratio of splits after that date`), so a stored close is the price that
  actually traded and never needs rewriting. The ledger holds pre-split quantities plus
  explicit `SPLIT` rows, so quantity times stored close is right on every date.
- Quote currency comes from the provider response (`GBp` is stored as `GBX`), not from
  `Instrument.currency`.
- The provider publishes a session's daily close some hours late (it arrives as null). Once
  the session has ended and settled, the parser takes that close from the quote's
  regular-market price, which is what the provider later publishes. A later refresh
  re-reads the last ten days and refetches the listing if a stored close moved by more than
  0.5%.
- Every provider response is retained gzipped in `MarketDataFetch`: 90 days of all
  responses plus the newest full history per listing indefinitely, so prices can be
  re-derived and history survives a delisting.
- The worker's `market-data` queue refreshes twice a day (after 06:00 and 22:15 UTC), prunes
  daily, and backfills a newly seen instrument within the hour. Requests are serial with a
  minimum gap, bounded retries, and back-off on HTTP 429.
- `scripts/market-data.ts` is the operations CLI: `status`, `resolve [--dry-run]`,
  `refresh [--full]`, `link`, `no-market-data`, `prune`.

### Price Resolution

For an instrument and a calendar day the valuation engine uses, in order:

1. The newest stored close on or before that day when the instrument has a usable link.
   Carrying forward covers weekends and holidays. A close more than 5 days old is tagged
   `MARKET_STALE`. A stored close is in the share units of its own session, so a close
   carried forward across a split is divided by that split's ratio (provider events decide;
   the ledger's own `SPLIT` rows do when the provider lists none in that window). Otherwise a
   late ex-date close would value a post-split quantity at the pre-split price.
2. Otherwise an estimate from anchors: the ledger's own trade prices, then prices implied by
   broker position snapshots. Between two anchors the price is interpolated geometrically
   (`TRADE_INTERPOLATED`); after the last anchor it is carried (`TRADE_CARRIED`). Anchors are
   converted to split-adjusted units first, so interpolation across a ledger split is sound.
3. With no anchor at all the position is `UNPRICED` and valued at zero with an error issue.

Every position-day stores its price source, so pages can state what share of value came from
market data. Broker evidence is used here for price only, never for quantity.

Ledger `SPLIT` rows are cross-checked against provider split events for each holding period.
A provider split the ledger lacks is an error issue (`SPLIT_MISSING_IN_LEDGER`); the engine
never invents or rescales ledger rows, and the fix is a correction batch. A ledger split the
provider lacks is informational, because stored closes are already the raw tape.

FX uses ECB rates with EUR crosses, carried forward over non-publication days. When ECB has
no rate at all for a currency, the rate a broker recorded on its own converted trades is
used and flagged.

### Valuation Cache

`rebuildValuation()` replays a user's whole ledger day by day through `LedgerStepper` (the
same stepper `computeLedgerHoldings()` runs on, so holdings rules live in one place) and
writes one `PortfolioDay` row per account and day and one `PositionDay` row per position and
day into a new `ValuationRun`. `ValuationState.activeRunId` is then swapped in one short
transaction, and older runs are deleted. Readers only ever follow the active run.

- Days are calendar days in the user's time zone (default Europe/London).
- Each account-day stores value, cash, deposits, withdrawals, external flow, dividends,
  interest, fees, FX effect, realised gain, cost basis, and market-priced value. For every
  account and day the change in value equals external flow plus income minus fees plus FX
  effect plus a market residual, exactly, on the stored rows.
- A cheap fingerprint of the inputs (ledger rows, accounts, links, newest prices and FX,
  broker snapshots, engine version) decides whether a rebuild is needed. The scheduler
  checks every user every 15 minutes, so a sync, a rollback, or a correction script is picked
  up without those code paths knowing about valuation. A sync and a market-data refresh also
  enqueue a build, and `POST /api/analytics/recompute` does so on demand.
- A rebuild of the current ledger takes a few seconds. It is whole-user; incremental rebuild
  is deferred.
- Valuation tables are a derived cache. They are never evidence and are safe to drop.
- `scripts/valuation.ts` has `rebuild`, `status`, `explain` (the price source chain for one
  instrument and day), and `verify` (recomputes in memory and checks the identity, the last
  day against `getLedgerHoldings()`, and the stored rows; writes nothing).

### Performance Conventions

Returns are computed per request from the persisted daily rows by pure functions in
`src/lib/analytics/math/`.

- **Decimal boundary.** Money, quantities, prices, and FX are Decimal end to end and cross the
  API as decimal strings rounded to pennies. Rates, weights, index levels, and chart
  coordinates are floats. `toStatFloat` in `math/boundary.ts` is the only conversion, and a
  test fails if `.toNumber()` appears elsewhere under `src/lib/analytics` or
  `src/lib/valuation`.
- **IRR (money-weighted, XIRR).** The opening value is an outflow on the day before the window
  starts, deposits and withdrawals fall on their own dates, and the closing value is an inflow
  on the last day. A window of 365 days or more reports an annual rate; a shorter window
  reports the un-annualised period return and is labelled as such. Undefined cases carry a
  reason. With several roots the one nearest the Modified Dietz estimate is used.
- **TWR.** Daily chain-linking with external flows at the start of the day:
  `r = V / (V_prev + flow) − 1`. Annualised only for windows of 365 days or more.
- **Timing effect** is IRR minus TWR on the same window and basis.
- **Shadow benchmark.** The opening value and then every external flow buy or sell units of
  the benchmark at that day's GBP close. The comparison is the shadow's closing value and its
  IRR on the same flows.
- **Waterfall.** `closing = opening + net deposits + market + FX + income − fees`, where the
  market term is the residual, so it adds up exactly.
- **Holdings.** Holding IRR and capital deployed are scoped to the selected period: a
  position held at the period start contributes its opening value as the first outflow.
- **Drawdown** runs on the TWR wealth index, never on value.
- **Estimate flag.** A figure is marked as including estimated prices only when estimates are
  material to it; the thresholds are named constants in the services, and the evidence strip
  always shows exact coverage.
- **Penny-exact identities.** Each derived money field is computed from already-rounded parts,
  so the documented identities hold exactly on the strings a page shows.

Classification (asset class, vehicle, sector, region) resolves per field from the user's
override, then a curated seed, then provider hints, then heuristics; an instrument with none
is a real `Unclassified` bucket. A fund is classified as a whole. `wholeInstrumentExposure()`
is the seam where v2 look-through weights will replace that.

### Analytics Access

- Pages are server components: `/` (Overview), `/performance`, `/diversification`,
  `/holdings`, and `/holdings/[instrumentId]`. They call the service functions in
  `src/lib/analytics/services/` with the signed-in user's id and pass serialised DTOs
  (`src/lib/analytics/types.ts`) to client chart components.
- Account scope, period, and benchmark travel in the URL (`accounts`, `period`, `from`, `to`,
  `benchmark`) and are preserved across the four pages. An explicit account selection with no
  valid account shows an empty-scope state; it never widens to all accounts.
- Every service intersects the requested accounts with the user's own and reads only the
  user's active valuation run. API routes exist only for mutations and polling:
  `/api/analytics/status`, `/api/analytics/recompute`,
  `/api/analytics/classifications/[instrumentId]`, `/api/analytics/settings`,
  `PATCH /api/accounts/[accountId]` (wrapper label only), and the ADMIN-only
  `/api/market-data/links` routes. Instruments and their market links are shared between
  users, so only an admin may change a link; classification overrides are per user.
- Shared UI primitives and the rules pages follow are documented in
  `src/components/analytics/README.md`.
