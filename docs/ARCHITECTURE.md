# Architecture

> **Encryption at rest is built** (WP5). Statement and activity upload is the only data
> source, and nothing runs in the background except a market-data cron. Every table holding a
> user's rows (accounts, raw payloads, import batches and rows, transactions, broker evidence,
> reconciliation runs, classification overrides, and the valuation snapshot) is sealed behind
> a vault repository (see "Vault"); only metadata and blind indexes stay plaintext.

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

1. Store a create-only raw occurrence, sealed, with provider metadata and SHA-256 hash (kept
   as a content-identity blind index). Identical bytes remain distinct occurrences; each
   import batch owns exactly one.
2. Parse into canonical account/transaction/instrument DTOs.
3. Run the dedupe/conflict engine in dry-run mode for preview.
4. Reclassify every non-invalid row against current ledger state during a serializable
   commit. Insert only rows that are still `NEW`; skip exact duplicates and preserve
   economic or instrument differences as reviewable conflicts. A row's identity is its dedupe
   key (`src/lib/ledger/dedup.ts`), stored only as the import-identity blind index; the
   unique index on (user, account, import identity) with `ON CONFLICT DO NOTHING` makes a
   repeated import add nothing, and a row that lost a race is re-read by that index and
   compared.
5. Manual corrections are represented as import/repair batches, not hidden transaction edits.

## Identity

Accounts use durable broker metadata such as the broker account number when available. The
ledger account key is `<institution slug>:<durable key>`, unique per user through its
account-identity blind index; a later import of the same account updates its descriptive
fields and never re-keys it (and never resets a wrapper label with an import that carries
none). The key itself, like every descriptive field, is sealed in the account's payload; an
institution's display name comes from the shared catalogue by slug.

Instruments use aliases from day one so symbols, ISINs, CUSIPs, FIGIs, broker-specific
symbols, and exchange variants can converge onto one canonical instrument, through the same
serializable instrument resolution as commits.

## Multi-user Isolation

All private records are scoped by `user_id`, and every route and service intersects what it
is asked for with the signed-in user's own rows. There are no per-user broker or aggregator
API keys; a future live connection uses platform credentials (`docs/PRIVACY_MODEL.md` "Future
live connections").

## Ledger Loader

`src/lib/ledger/loader.ts` is the one module through which valuation, analytics, and the
market-data callers read a user's private rows: accounts, transactions (the whole ledger in
stepper order: trade date, creation time, id), broker position evidence and newest complete
evidence per account, the newest reconciliation run, classification overrides, first trade
date per account, and the cheap aggregates the fingerprint uses. Every function takes the
request's `VaultContext`, and every row comes decrypted from the vault repositories. The only
other valuation code that reads a private table is the snapshot store
(`src/lib/valuation/snapshot-store.ts`), through its own repository.

- Money and quantities come back as the project's `Decimal` (`src/lib/decimal.ts`, 40
  significant digits), exact copies of the stored values, so the engine, the analytics, and the
  vault codec share one arithmetic. (Before WP5 the loader returned `Prisma.Decimal`; the engine
  copied every input into the project's `Decimal` before computing, so the switch moved no
  figure.)
- `loadLedgerAggregates` reads metadata only (counts and newest timestamps) and takes just the
  owner's id: the valuation state needs no key.
- `src/lib/ledger/holdings.ts` (`loadLedgerInputs`, `getLedgerHoldings`) and
  `src/lib/ledger/instrument-facts.ts` build holdings and one user's instrument facts from the
  loader's rows, in the same order as the valuation.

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
- **Prepared keys.** `preparePayloadKey` and `prepareIndexKey` import a key once into a Node
  `KeyObject` (`PreparedKey`, opaque, kind-checked); `seal`, `open`, and `blindIndex` accept it
  and give byte-identical output, about five times faster per call. The `VaultContext` holds
  its prepared keys for the request; nothing holds them in module state.

### Repositories

Private tables are read and written only through `src/lib/vault/` (the lint rule refuses
Prisma access to the converted models anywhere else). One module per model in
`src/lib/vault/repos/` gives typed, decrypted reads and encrypting writes that accept a Prisma
client or transaction; callers never see ciphertext.

| Model | Plaintext | Sealed (column) | Indexes | Authenticated copies |
|---|---|---|---|---|
| `Account` (`accounts.ts`) | id, userId, isActive, timestamps | institution slug, name, type, currency, ledger key, external ids (`payload`) | `identityIndex` (unique per user) | the identity index is recomputed from the key |
| `RawPayload` (`raw-payloads.ts`) | id, userId, kind, replay status, size, createdAt | content, compressed (`content`); provider, source reference, SHA-256, metadata (`payload`); error (`errorMessage`) | `contentIndex` | kind |
| `ImportBatch` (`import-batches.ts`) | id, userId, rawPayloadId, status, source, counts, timestamps | file name (`payload`) | | source, rawPayloadId |
| `ImportRow` (`import-batches.ts`) | id, batch id, row number, disposition, transaction link, createdAt | canonical row, errors, dedupe key (`payload`; bound to the batch owner) | | batch id, row number, disposition |
| `Transaction` (`transactions.ts`) | id, userId, accountId, batch and payload ids, source, type, tradeDate, timestamps | instrument id, currency, quantity, price, amount, fees, taxes, FX rate, settle date, external id, description, metadata, dedupe key (`payload`) | `importIdentity` (unique per user and account), `instrumentIndex` | accountId, type, tradeDate, source; both indexes recomputed |
| `BrokerSnapshotSet` (`broker-evidence.ts`) | id, userId, accountId, rawPayloadId, source, asOf, positionsComplete, cashComplete, createdAt | every position (instrument id, quantity, market value, currency) and cash balance (currency, balance) (`payload`) | | accountId, source, asOf, both completeness flags |
| `ReconciliationRun` (`reconciliation-runs.ts`) | id, userId, status, asOf, createdAt | tolerance and every item, each naming the snapshot set that supplied its evidence (`payload`) | | status, asOf |
| `UserInstrumentClassification` (`classifications.ts`) | id, userId, updatedAt (the editor's version) | instrument id and the five override fields (`payload`) | `instrumentIndex` (unique per user) | the index is recomputed |
| `ValuationSnapshot` (`valuation-snapshots.ts`) | userId, buildId, engineVersion, build and compute times, the build lease, lastFailedAt | base currency, time zone, date range (`meta`); the three blobs (`summary`, `accountDays`, `positionDays`), each its own column, bound to the build id | `inputsHash`: the keyed inputs fingerprint | engineVersion (in `meta`) |

- **Conventions** (`src/lib/vault/rows.ts`). Row ids are monotonic UUID v7s made in code before
  the insert (`newRowId`; ledger order breaks ties on id). `sealColumn` / `openColumn` build
  the additional authenticated data from the table, column, row id, and the context's user id,
  so a ciphertext moved to another row, column, or user fails to open. `checkCopies` and
  `checkIndex` throw `VaultIntegrityError` (table, field, row id; never a value) when a
  plaintext column or blind index disagrees with the payload. `storedNumeric` stores money,
  quantities, prices, and rates exactly as the former `numeric(36,12)` columns did (half away
  from zero to 12 places, at most 24 integer digits), which a test checks against Postgres's
  own cast. JSON fields keep exactly what a JSON column kept.
- **Blind indexes** (`src/lib/vault/indexes.ts`), each derived in one place: instrument (the
  catalogue id), import identity (today's dedupe key, so the same file twice by one user still
  collides and two users never correlate), account identity (`<institution slug>:<durable
  key>`), content identity (the SHA-256 hex of the upload).
- **Queries on encrypted fields.** Filters, ordering, and paging run in the database on
  plaintext metadata and blind indexes wherever they can (the transactions register pages on
  trade date, creation time, and id, filters on account and the instrument index, and decrypts
  only the rows it lists). Account names, now sealed, are ordered in code by UTF-16 code unit.
- **Folded child tables.** A snapshot set's positions and cash balances and a reconciliation
  run's items live inside the parent's payload (the former child tables went), so neither the
  instruments nor their number are visible. Completeness is recorded per domain, so a complete
  report with no rows ("no positions") stays distinct from a domain the report does not cover.
  Reconciliation picks, per account and domain, the newest complete set on the authenticated
  as-of time (then creation time, then id); each item names the set it used. A new run prunes
  the user's runs beyond the newest 20 in the same transaction; deleting an empty account
  removes its evidence-free results from the stored runs, as the item table's cascade did, and
  refuses an account with results against broker evidence. Foreign keys from private rows to
  `Instrument` are gone (the id is sealed); a reference to an instrument the catalogue no
  longer has is shown without its catalogue row.
- **Hot-path decoding.** The ledger is decrypted once per request (about 105 ms for 2,533
  transactions on the development host). The transaction payload has a hand-written decode
  check that accepts a value only when its zod schema would accept it unchanged (anything else
  goes through the schema and fails as before; a test checks the two agree), and one ledger
  read recomputes each distinct instrument's blind index once. Nothing decrypted is cached
  across requests.
- **Manifest** (`src/lib/vault/manifest.ts`). Every field of every model is classified shared,
  metadata (with a reason), index, or private; there is no other class. A test parses
  `prisma/schema.prisma` against it, checks that every private model holding a user's rows has
  a sealed column (only `User` and `UserAnalyticsSettings` have none), and checks that the lint
  rule lists exactly the sealed models.
- **Guardrail tests** (`tests/integration/vault-*.test.ts`, `log-canary.test.ts`): at-rest
  canaries in every table with no exclusions (uploads, broker evidence, reconciliation results,
  classification overrides, valuation figures, and issue text), cross-user and transplant
  failures, tamper detection, property-style round trips through every repository, and the log
  canary (below).

`src/lib/log.ts` is the only logger in `src/` (`no-console` is a lint error). A line carries an
event name and fields whose types are restricted by key, so a value or an error message cannot
be logged by accident; `safeError` keeps an error's class (its `name`, which survives
minification), code, and stack location only. `log.debug` writes unrestricted detail outside
production, and in production only for a user who switched debugging on.

- **Console guard.** Code outside `src/` still prints through `console`: Next.js prints an
  error that escapes a page or route with its message, and libraries print warnings. In
  production `src/instrumentation.ts` calls `installConsoleGuard()` at server start, so every
  console call becomes one `console.redacted` line (method, argument count, `safeError` of the
  first error); `onRequestError` adds `next.request_failed` with the route type. Outside
  development Prisma's own error log is an event logged without its message (`db.client_error`).
- **Always-on events** carry ids, counts, durations, and statuses: authentication outcomes,
  `ledger.follow_up` (the market-data and valuation statuses after an import commit or
  rollback, and any failure it absorbed), `valuation.recompute`, `market_data.cron_run` and
  `market_data.cron_refused`, `analytics.page_failed` and `analytics.section_failed`.
- **Log canary** (`tests/integration/log-canary.test.ts`). In production mode with the guard
  installed, one canary-laden user is driven through every API route method and page loader in
  `src/app` (the list comes from the tree, so a new route fails the test until it is driven)
  and through forced failures: malformed uploads and evidence, Prisma and real Postgres errors
  whose messages embed canaries, a Decimal error, a decrypt failure, and an integrity failure.
  stdout, stderr, console, and every outbound request (a recording `fetch`; `http`/`https` are
  tripwires) are captured; no canary, key, cookie, recovery code, or server secret may appear,
  every line must be a structured log line, and every API response must be private, no-store.
  The test's header explains how to add a route.

## Authentication And Sessions

`src/lib/security/` turns a password into a signed-in request with the user's keys, as
`docs/PRIVACY_MODEL.md` "Keys" and "Session" specify. All cryptography comes from
`src/lib/vault/crypto.ts`; the cookies use `jose`.

- **Ceremony** (`ceremony.ts`, pure). Sign-up makes a random data key, wraps it under the
  password's wrapping key and under a one-time recovery code, and makes the user's X25519 key
  pair with the private half wrapped under a data-key subkey. Sign-in derives the password
  keys with the stored salt and parameters, compares the verifier hash in constant time, and
  unwraps the data key. Password change and recovery re-wrap the same data key; nothing is
  re-encrypted. `User` stores only salts, parameters, the verifier hash, the public key, and
  wrapped keys.
- **Accounts** (`accounts.ts`). The database side: user ids are generated before the keys
  (every wrapped key is bound to its user id), writes that replace keys are conditional on
  the old verifier or wrapped key so concurrent operations cannot overwrite each other, and
  password change, recovery, and sign-out everywhere bump `sessionEpoch`. An unknown email
  runs the same scrypt derivation as a wrong password. Stored parameters weaker than the
  default are re-wrapped at the next sign-in.
- **Session cookie** (`session-token.ts`, `session.ts`). A JWE (`dir`, `A256GCM`) with the
  user id, role, epoch, and data key, keyed by HKDF of `AUTH_SECRET`; `HttpOnly`,
  `SameSite=Lax`, seven days, `Secure` and `__Host-` prefixed in production. Each request
  opens it, loads the user, requires the epoch to match, and proves the data key by unwrapping
  the user's private key, so a cookie forged with `AUTH_SECRET` alone does not authenticate.
  The role used is the row's. `AUTH_SECRET` protects cookies only: rotating it signs everyone
  out and loses nothing.
- **Vault context** (`src/lib/vault/context.ts`). `requireVault()` (pages) and
  `requireApiVault()` (routes) in `src/lib/security/auth.ts` return a frozen `VaultContext`
  `{ userId, role, keys, debug }`, memoised per request only. Its keys live in a private
  field, so serialising or inspecting it never shows them. Every page and route that reads a
  user's private rows takes it; pages get it with the identity for the navigation bar from
  `requirePageSession()`. `requireUser()` and `requireApiUser()` verify the same cookie and
  return only the identity (`SessionUser`: id, email, role, base currency, debug window), for
  the not-found page, `/api/auth/me`, and the ADMIN check on shared market links. Scripts unlock
  with `unlockScriptVault()` (`--user <email>` and the password or recovery code); there is no
  operator bypass.
- **No caching.** Every private page is dynamic (Next.js then sends `private, no-cache,
  no-store, max-age=0, must-revalidate`), and every API response, error, the export, and the
  cross-site refusal send `Cache-Control: private, no-store` (`PRIVATE_NO_STORE` in
  `src/lib/api/response.ts`).
- **Throttling** (`throttle.ts`). A claim before each password check counts it as a failure
  in advance (compare-and-swap on the counter, so concurrent guesses cannot slip through);
  after five consecutive failures attempts are refused, without scrypt, for 1 s doubling to
  15 minutes. Browsers holding a known-device cookie for the account (set at each sign-in,
  user id and epoch only) use a separate counter, so a stranger's guesses cannot lock the
  owner out of a browser they have used before; recovery is not throttled (160-bit code) and
  clears both counters.
- **Sign-up gate** (`config.ts`). `SIGNUP_MODE` is `closed` (default), `invite` (with
  `SIGNUP_INVITE_CODE`, compared in constant time), or `open`. `scripts/bootstrap-user.ts`
  runs the same ceremony regardless and prints the recovery code once.
- **Debug switch.** `User.debugUntil`, set only by the user from Settings (30 minutes by
  default, at most 120), becomes the context's `debug` flag, which `log.debug` reads.
- **Cross-site requests.** `src/proxy.ts` (Next.js 16's middleware) refuses every
  POST, PUT, PATCH, or DELETE under `/api/` whose `Origin` is missing or is not the
  deployment's own origin (`src/lib/security/origin.ts`).

## Inline Jobs And The Cron Route

There is no background worker or job queue. Everything that touches a user's data runs inside that
user's request (or an operations script); the only scheduled work is the shared market-data
refresh, and it reads no user's rows.

- **Market data** (`src/lib/market-data/jobs.ts`). `runScheduledMarketData` prunes retained
  fetch bodies, fills FX gaps, and fetches due listings. It resolves no symbols: resolution
  cross-checks candidates against a user's trades, so it runs only in that user's request.
  `backfillNewInstruments(deps, facts)` takes the signed-in user's instrument facts (loaded
  through the ledger loader by the caller): when one of the user's instruments has no market
  link, or an unresolved one whose weekly retry is due, it resolves those links against the
  user's trades and backfills listings that still need their history; otherwise it makes no
  request. Both run under a time budget (`src/lib/market-data/budget.ts`, 45 s and 10 s, each
  with a 4 s reserve) and the interactive HTTP policy (no minute-long 429 back-off). A budgeted
  run checks before each instrument resolution, the FX pass, and each listing fetch, stops
  cleanly when the budget is spent, and reports `budgetExhausted` with the deferred counts; what
  did not start stays due. A unit already started is never interrupted, so a slow provider can
  overrun by one unit. Listings go benchmarks first, then stalest first.
- **Cron route.** `GET /api/cron/market-data` with `Authorization: Bearer $CRON_SECRET`
  (refused with 503 while `CRON_SECRET` is unset, 401 on a wrong secret; constant-time
  comparison) runs `runScheduledMarketData` and answers counts and statuses only: no symbols,
  user ids, or provider messages. It is safe to call repeatedly: FX fetches only missing days,
  and a scheduled run skips listings fetched in the last six hours, so a call after a `PARTIAL`
  one continues with what is still due. It touches shared reference data only (an integration
  test runs it through a recording client and fails on any private table) and rebuilds no
  one's valuation.
- **Prepare.** `POST /api/market-data/prepare` (signed in) runs one short budgeted step (8 s,
  4 s reserve) of `prepareMarketData` for the session user: resolve the user's pending
  instruments against their own trades (with the FX fill), else backfill listings whose stored
  history does not yet reach back to their need (without FX, so repeated calls make no needless
  request). It answers `{ status: "WORKING" | "DONE" | "DISABLED", instrumentsPending,
  listingsPending, run, valuation }`; once nothing is left it rebuilds the valuation if its
  inputs changed. The import form calls it after a commit, showing progress, until it is done.
  A listing that keeps failing backs off and stops counting, so the loop ends; a rate limit
  answers DONE for now.
- **Valuation** (`src/lib/valuation/jobs.ts`). `rebuildAfterLedgerChange` runs after an import
  commit (backfill first, with the user's facts, so the build can use new closes, then the
  rebuild) and after a rollback (rebuild only). It never throws: the ledger change already
  stands, and the route answers the follow-up's statuses as `afterCommit` / `afterRollback`. The
  ledger-changing scripts (corrections, Snowball import, rollback, empty-account deletion)
  rebuild the same way after `--commit`, without the market-data backfill.
- **Update now.** `POST /api/analytics/recompute` forces a rebuild inline and answers
  `{ result: { status: "BUILT" | "SKIPPED_UNCHANGED" | "BUSY", runId? }, valuation }`, where
  `runId` is the stored build's id and `valuation` is what `GET /api/analytics/status` returns
  (state, run id, build time, valuation date, latest price date; no job ids). `BUSY` means
  another request's build holds the user's build lease; the client then polls the status route
  until that build is stored. A failed build answers 500 without details, keeps the previous
  build, and records the failure (the trust strip shows FAILED).
- **Reconciliation** runs inline on demand (the Reconciliation page's button and
  `POST /api/reconciliation`). Nothing is scheduled. The newest 20 runs per user are kept.

## User Export

`GET /api/export` (`src/lib/export/user-export.ts`) gives the signed-in user everything they
own, decrypted for them, read only through the vault repositories and sent with
`Cache-Control: private, no-store`. Its shape is `format: "portfolytics.export/v1"`: the user,
analytics settings, accounts, the whole ledger, every raw payload with its content exactly as
uploaded, import batches with their rows, broker evidence, the stored reconciliation runs,
classification overrides, and the catalogue instruments and aliases they refer to. Money and
quantities are exact decimal strings. The derived valuation snapshot, key material, and
sign-in throttling state are left out. The whole export is built in one response, so a very
large history may need streaming or paging once responses have a platform size limit (WP7).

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
- **Resolution runs in a user's request with that user's trades.** `resolveInstrumentLinks`
  takes the requesting user's instrument facts as an argument (`src/lib/market-data/facts.ts`,
  built through the ledger loader); no market-data code reads `Transaction` or any other
  private table. The cross-check therefore uses only that user's trades. An admin's manual link
  is cross-checked against the admin's own trades in the instrument, or, with none, fetched from
  the link's recorded need and stored unverified.
- **Shared needs** (`src/lib/market-data/needs.ts`). Each market link records `neededFrom`: 1
  January of the earliest trade year any user imported for the instrument. `FxCurrencyNeed`
  records each currency some ledger moves cash in (transaction, account, and base currencies)
  with the same granularity. An import commit lowers both, in its serializable transaction,
  for the rows it inserted; resolution sets a new link's need from the importing user's first
  trade year. Needs are never raised (a rollback leaves them). They are shared and plaintext
  and carry no user id; the privacy model lists the year as a residual leak.
- **Planning.** A refresh fetches each listing with a usable link from 30 days before its
  earliest `neededFrom`, and benchmarks and FX from 30 days before the earliest need of any
  link or currency. Listings go benchmarks first, then stalest first. Resolution fetches a
  candidate over the same range, so an accepted listing's history already covers its plan.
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

### Valuation Snapshot

`rebuildValuation()` (`src/lib/valuation/persist.ts`) replays a user's whole ledger day by day
through `LedgerStepper` (the same stepper `computeLedgerHoldings()` runs on, so holdings rules
live in one place) with the pure `computeValuation(inputs)`, and stores the result as one
`ValuationSnapshot` row per user.

- Days are calendar days in the user's time zone (default Europe/London).
- Each account-day has value, cash, deposits, withdrawals, external flow, dividends, interest,
  fees, FX effect, realised gain, cost basis, market-priced value, and its unpriced count. For
  every account and day the change in value equals external flow plus income minus fees plus FX
  effect plus a market residual, exactly, on the stored values.
- Each position-day keeps every field the engine produces: quantity, price, price currency,
  price date, price source, FX rate, value, trade cash, income, fees, FX effect, realised gain,
  cost basis, and in-kind flow. The price source is what coverage figures, estimate labels,
  `explain`, and `verify` read.

**The row** (`src/lib/vault/repos/valuation-snapshots.ts`). Plaintext: the build id (the
`runId` routes and DTOs report; new on every build), engine version, build start and finish
times, duration and compute time, the build lease (`pendingBuildId`, `buildingSince`), the
time of the last failed build since the stored one, and the inputs fingerprint stored as a
keyed hash (the `valuation-fingerprint` blind index of its SHA-256). Sealed, each column bound
to the build id so no column of one build can be paired with another's: `meta` (base currency,
time zone, date range: first day, valuation date, latest market close used; and a checked copy
of the engine version) and the three blobs. `getValuationState`, the rebuild, `verify`, and
`explain` therefore take the vault context.

**The blobs** (`src/lib/valuation/snapshot.ts`). Each is made of payloads encoded with the
vault codec's `definePayloadCodec` (`valuation.summary`, `valuation.accountDays`,
`valuation.positionIndex`, `valuation.positionSeries`) and compressed with raw DEFLATE.

| Blob | Content | Decoded |
|---|---|---|
| `summary` | format, date range, stats (counts, coverage by source, split check, issue counts, latest day), and the issues in the engine's order | whole, when a page shows issues |
| `accountDays` | one series per account, ascending dates | whole (small: about 0.3 MB compressed for 19,500 account-days) |
| `positionDays` | a 4-byte length, a compressed index (account, instrument, first and last date, row count, offset, length per position), then one separately compressed series per position | the index at once; each series on first use |

Inside a series every field is a column, packed as text joined by commas: dates as
`YYYY-MM-DD`, price sources and currencies as tokens, and money, quantities, prices, and rates as
exact decimal text. Values are rounded on encode exactly as the predecessor's `numeric` columns
rounded them (money and quantities to 12 places, prices and FX rates to 10), zero is always
`0`, and null is empty. A reader keeps each column's text whole with an array of value
boundaries: a zero or equality test compares characters, sums parse digits in place into an
exact two-integer accumulator (`ExactSum`, BigInt past 10¹⁴), and a `Decimal` is made only for
a value a page asks for. A page that needs one instrument (holding detail) or a few dates (the
trust strip, diversification) inflates only the positions whose date range covers them.
Encoding is deterministic: the same build always gives the same bytes. The blobs are sealed
without the envelope's compression flag (the encoder already compresses them, the position
blob segment by segment), so opening returns exactly the encoded bytes and `verify` still
compares stored and fresh builds byte for byte. The request's view opens each blob on first
use.

**Building.** The fingerprint is checked first (`SKIPPED_UNCHANGED` when it matches, unless
forced). The build then takes the user's lease in one statement (an insert or a conditional
update of the row); a concurrent build answers `BUSY`, and a lease older than 15 minutes is
taken over. Inputs are loaded, computed, and encoded outside any transaction, and the new build
is stored and the lease released in one statement that checks the lease is still held, so
readers see the old build or the new one, never a mixture. A failure releases the lease,
records the time, keeps the previous build, and rethrows.

**The fingerprint** (`src/lib/valuation/fingerprint.ts`) is a SHA-256 over cheap aggregates
that stay plaintext under encryption: the engine version, the valuation date, the user's base
currency and time zone, count and newest `updatedAt` of the user's transactions and accounts,
count and newest `createdAt` of the user's broker snapshot sets (from the ledger loader), and a
global market-data version (count and newest `updatedAt` of market links; for every listing its
quote currency, `lastChangedAt`, newest close date, and split count; newest `fetchedAt` and
count of FX rows). The stored build keeps it only as a keyed hash (above), so comparing needs
the user's index key. It changes wherever the previous per-row fingerprint did, and also when
market data the user does not hold changes, so a valuation can be reported stale without a
figure moving.

- A rebuild of a few thousand transactions takes well under a second. It is whole-user;
  incremental rebuild is deferred.
- The snapshot is a derived cache. It is never evidence and is safe to drop.
- `scripts/valuation.ts` has `rebuild`, `status`, `explain` (the price source chain for one
  instrument and day, and the stored position-days), and `verify` (recomputes in memory and
  checks the identity, the last day against `getLedgerHoldings()`, and that the stored snapshot
  equals the recomputation, byte for byte and row by row; writes nothing).

### Performance Conventions

Returns are computed per request from the snapshot's daily series by pure functions in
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
  `src/lib/analytics/services/` with the signed-in user's vault context and pass serialised DTOs
  (`src/lib/analytics/types.ts`) to client chart components.
- Account scope, period, and benchmark travel in the URL (`accounts`, `period`, `from`, `to`,
  `benchmark`) and are preserved across the four pages. An explicit account selection with no
  valid account shows an empty-scope state; it never widens to all accounts.
- Every service intersects the requested accounts with the user's own and reads only the
  user's stored valuation build.
- **Per-request memoisation only.** Each service call's context carries a memo map for loaded
  data (`src/lib/analytics/services/memo.ts`). React's `cache` makes that map, the context
  reads, the decoded snapshot, and the ledger shared by every service call of one server
  render (a page calls the filters, its service, and the trust strip), and nothing outlives the
  request (`src/lib/analytics/services/request.ts`). There is no module-level cache of user
  data. At about 50,000 position-days and 2,500 transactions each analytics page measured about
  100 to 450 ms of server time on the development host before encryption, and about 170 to 430
  ms with everything sealed and the ledger decrypted per request (WP5b, host load 2 to 3.7 on
  4 CPUs; `tests/integration/analytics-latency.test.ts`, docs/PLAN.md "5b outcome"). API
  routes exist only for mutations and polling:
  `/api/analytics/status`, `/api/analytics/recompute`, `/api/cron/market-data` (shared data
  only, bearer secret),
  `/api/analytics/classifications/[instrumentId]`, `/api/analytics/settings`,
  `PATCH /api/accounts/[accountId]` (wrapper label only), and the ADMIN-only
  `/api/market-data/links` routes. Instruments and their market links are shared between
  users, so only an admin may change a link; classification overrides are per user.
- Shared UI primitives and the rules pages follow are documented in
  `src/components/analytics/README.md`.
