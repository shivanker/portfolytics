# Architecture

> **Encryption is not built yet.** Statement and activity upload is the only data source, and
> nothing runs in the background except a market-data cron. Per-user encryption at rest
> (`docs/PRIVACY_MODEL.md`) and the per-user valuation snapshot are still to come; `docs/PLAN.md`
> has the order. Until then private tables are plaintext and valuations use the tables
> described under "Valuation Cache". The cryptography they will use is in place: see "Vault".

## Core Principle

Portfolytics is raw-first, append/merge-only, and re-derivable. Every uploaded file and every
manual broker-evidence document is stored as its own immutable `RawPayload` before
normalized ledger writes happen; a future live connection would store each response the same
way. Retained raw data makes later replay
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
from missing evidence. The writer checks user, account, provider, and payload kind; database
foreign keys preserve referential integrity. Deleting raw
content leaves the set and normalized snapshots intact but clears its optional payload
reference.

Authenticated manual ingestion follows the same path: the route authenticates before
reading, retains the exact bounded JSON body as `MANUAL_JSON`, then validates and calls
`storeBrokerSnapshots()`. Parse and validation failures remain auditable `FAILED` raw
occurrences; normalized sets are written only after validation. The reconciliation form
exposes independent completeness controls, including explicit empty domains.

Reconciliation chooses the newest complete position set and newest complete cash set
independently for each account. Keys omitted from a selected complete set compare against
broker zero; a ledger domain with no complete broker set is `STALE`, not implicitly empty
or matched. Each reconciliation item stores the exact set that supplied its evidence.

## Ingestion Flow

Imports are keyed by `TransactionSource` (today `CSV` and `MANUAL`) and each source names the
`RawPayloadKind` that must back it (`SOURCE_PAYLOAD_KIND` in `src/lib/ledger/ingestion.ts`).
`API_JSON` stays in the enum so a future connection can add its own source without touching
the engine; nothing in the commit path assumes a file upload.

1. Store a create-only raw occurrence with provider metadata and SHA-256 hash. Identical
   bytes remain distinct occurrences; each import batch owns exactly one.
2. Parse into canonical account/transaction/instrument DTOs.
3. Run the dedupe/conflict engine in dry-run mode for preview.
4. Reclassify every non-invalid row against current ledger state during a serializable
   commit. Insert only rows that are still `NEW`; skip exact duplicates and preserve
   economic or instrument differences as reviewable conflicts.
5. Manual corrections are represented as import/repair batches, not hidden transaction edits.

## Identity

Accounts use durable broker metadata such as the broker account number when available. The
ledger account key is `<institution slug>:<durable key>`, unique per user; a later import of
the same account updates its descriptive fields and never re-keys it (and never resets a
wrapper label with an import that carries none).

Instruments use aliases from day one so symbols, ISINs, CUSIPs, FIGIs, broker-specific
symbols, and exchange variants can converge onto one canonical instrument, through the same
serializable instrument resolution as commits.

## Multi-user Isolation

All private records are scoped by `user_id`, and every route and service intersects what it
is asked for with the signed-in user's own rows. There are no per-user broker or aggregator
API keys; a future live connection uses platform credentials (`docs/PRIVACY_MODEL.md` "Future
live connections").

## Vault

`src/lib/vault/crypto.ts` holds every key and ciphertext format behind
`docs/PRIVACY_MODEL.md`; its header comment is the byte-level reference, and regression
vectors in its tests pin each format, because changing one breaks stored data.

- **Key flow.** Password, through scrypt (N=2^17, r=8, p=1, parameters stored per user), to a
  64-byte master that is split into an auth verifier (only its SHA-256 is stored) and a
  wrapping key. The wrapping key unwraps the 32-byte random data key. HKDF-SHA256 turns the
  data key into a payload key, an index key, and a key that wraps the user's X25519 private
  key. A recovery code (160 random bits) goes through HKDF to a second key that wraps the
  same data key.
- **Envelope.** One header byte (format and a compression flag), a random 96-bit nonce, the
  AES-256-GCM ciphertext, and the tag. The additional authenticated data is the header plus
  length-prefixed fields: for a payload, the table, column, row id, and user id. A
  ciphertext therefore cannot be opened under another row, column, or user, and a wrapped
  key or sealed box can never be opened as a payload.
- **Blind index.** HMAC-SHA256 over a domain and a value under the index key, truncated to
  16 bytes. Stable for one user, unrelated across users and domains.
- **Sealed box.** Ephemeral X25519, HKDF, AES-256-GCM, bound to a purpose and user id.
  Reserved for depositing data for a signed-out user.
- **Codec.** `src/lib/vault/codec.ts` encodes payloads as tagged JSON that round-trips
  Decimal, Date, bigint, and nested data exactly, validated by a zod schema on encode and
  decode. `open` refuses to inflate a compressed payload beyond 64 MiB by default.

`src/lib/log.ts` is the only logger in `src/`. A line carries an event name and fields whose
types are restricted by key, so a value or an error message cannot be logged by accident;
`safeError` keeps an error's class, code, and stack location only. `log.debug` writes
unrestricted detail outside production, and in production only for a user who switched
debugging on.

## Inline Jobs And The Cron Route

There is no background worker or job queue. Everything that touches a user's data runs inside that
user's request (or an operations script); the only scheduled work is the shared market-data
refresh.

- **Market data** (`src/lib/market-data/jobs.ts`). `runScheduledMarketData` prunes retained
  fetch bodies, resolves due links, fills FX gaps, and fetches due listings.
  `backfillNewInstruments(userId)` runs after an import commit: when the user's ledger
  references an instrument with no market link, it resolves links and backfills only listings
  that still need their history; otherwise it makes no request. Both run under a time budget
  (`src/lib/market-data/budget.ts`, 45 s and 10 s, each with a 4 s reserve) and the
  interactive HTTP policy (no minute-long 429 back-off). A budgeted run checks before each
  instrument resolution, the FX pass, and each listing fetch, stops cleanly when the budget is
  spent, and reports `budgetExhausted` with the deferred counts; what did not start stays due.
  A unit already started is never interrupted, so a slow provider can overrun by one unit.
  Listings go important first (benchmarks and held listings), then stalest first.
- **Cron route.** `GET /api/cron/market-data` with `Authorization: Bearer $CRON_SECRET`
  (refused with 503 while `CRON_SECRET` is unset, 401 on a wrong secret; constant-time
  comparison) runs `runScheduledMarketData` and answers counts and statuses only: no symbols,
  user ids, or provider messages. It is safe to call repeatedly: resolution retries only links
  whose retry date has passed, FX fetches only missing days, and a scheduled run skips
  listings fetched in the last six hours, so a call after a `PARTIAL` one continues with what
  is still due. It touches shared reference data and rebuilds no one's valuation.
- **Valuation** (`src/lib/valuation/jobs.ts`). `rebuildAfterLedgerChange` runs after an import
  commit (backfill first, so the build can use new closes, then the rebuild) and after a
  rollback (rebuild only). It never throws: the ledger change already stands, and the route
  answers the follow-up's statuses as `afterCommit` / `afterRollback`. The ledger-changing
  scripts (corrections, Snowball import, rollback, empty-account deletion) rebuild the same way
  after `--commit`, without the market-data backfill.
- **Update now.** `POST /api/analytics/recompute` forces a rebuild inline and answers
  `{ result: { status: "BUILT" | "SKIPPED_UNCHANGED" | "BUSY", runId? }, valuation }`, where
  `valuation` is what `GET /api/analytics/status` returns (state, run id, build time,
  valuation date, latest price date; no job ids). `BUSY` means another request's build holds
  the one-RUNNING-per-user index; the client then polls the status route until that run is
  current. A failed build answers 500 without details and leaves a `FAILED` run.
- **Reconciliation** runs inline on demand (the Reconciliation page's button and
  `POST /api/reconciliation`). Nothing is scheduled.

A refresh that changes closes or FX, a new valuation date, a manual broker snapshot, or a
settings change makes a valuation stale; pages then show the stale state with Update now. A
user with no valuation sees "Build valuation".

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
- The cron route refreshes and prunes on whatever schedule the platform gives it, and an
  import commit backfills newly seen instruments in-request (see "Inline Jobs And The Cron
  Route"). Requests are serial with a minimum gap, bounded retries, and back-off on HTTP 429
  (short for request-scoped callers, long for the CLI).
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
  broker snapshots, engine version) decides whether a rebuild is needed. Rebuilds run
  in-request after an import commit or rollback, on `POST /api/analytics/recompute`, after a
  ledger-changing script's `--commit`, and from `scripts/valuation.ts rebuild`.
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
  `/api/analytics/status`, `/api/analytics/recompute`, `/api/cron/market-data` (shared data
  only, bearer secret),
  `/api/analytics/classifications/[instrumentId]`, `/api/analytics/settings`,
  `PATCH /api/accounts/[accountId]` (wrapper label only), and the ADMIN-only
  `/api/market-data/links` routes. Instruments and their market links are shared between
  users, so only an admin may change a link; classification overrides are per user.
- Shared UI primitives and the rules pages follow are documented in
  `src/components/analytics/README.md`.
