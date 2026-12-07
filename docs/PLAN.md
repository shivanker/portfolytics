# Build Plan: statement-only, encrypted at rest, Vercel + Neon

Written 2026-11-27. Update the status table as packages land.

## Goal

Turn the imported self-hosted application into a hosted product:

- **Statement and activity upload is the only data source.** No broker connector, no
  per-user API keys.
- **Per-user encryption at rest**, decrypted server-side only during that user's signed-in
  requests. `docs/PRIVACY_MODEL.md` is the specification.
- **Vercel (Hobby to start) and Neon Postgres.** No long-running worker, no Redis.
- **The door stays open** for direct broker or aggregator connections later, with platform
  credentials. The ingestion pipeline stays source-agnostic and each user gets a key pair
  now (see `docs/PRIVACY_MODEL.md` "Future live connections").

Not in scope yet: fund look-through, billing, email, a native connection to any broker,
migrating data from the predecessor.

## Decisions already made

| Topic | Decision |
|---|---|
| Encryption model | Server-side decrypt per session, not browser-side zero-knowledge. Homomorphic encryption rejected. |
| Plaintext metadata | Ids, timestamps, statuses, counts, trade dates, transaction types, blind indexes, preferences. Everything else encrypted. |
| Instrument references | Per-user blind index. Never stable across users. |
| Debug logging | Per user, user-initiated, time-boxed in production. No global switch. |
| Background work | Daily cron for shared market data only. Everything per-user runs in-request. |
| Valuation cache | One encrypted snapshot per user, rebuilt in-request, read in memory. |
| Order of work | Refactor to in-memory analytics first (WP3), encrypt second (WP5), so each step is checked against unchanged tests. |
| History | No deployed database exists. Packages add migrations; WP7 squashes them to one `init` before the first deploy. |
| Sign-up at launch | Invite code (`SIGNUP_MODE=invite`). Owner, 2026-12-03. |
| Publication | Open source on the owner's GitHub, built by the owner for their own use and open to others. The remote started private; the owner made it public on 2026-12-04. Commits are authored by the owner (from 2026-12-04; between 2026-12-03 and then by the project's automation account with the owner as co-author). |
| Statement importers | Written first for the brokers and file layouts the owner has. Other brokers and layouts come as contributions. A contributed format follows the same rules: it never guesses, and it holds out what it cannot read. |
| Licence | MIT (owner, 2026-12-03). |
| Hosting | Vercel Hobby with Neon through Vercel, in the UK region, at the free `vercel.app` address. Not commercial for now, so Hobby's terms fit (owner, 2026-12-03). |
| Own-account transfers | Likely transfers are detected when the ledger changes and offered for the user's approval on the Reconciliation page, with a notice elsewhere in the app; nothing is linked without approval (owner, 2026-12-03). |
| Options | Until the ledger has an option contract, an option trade is a purchase or sale of contracts times the multiplier at the per-share price in the option's own instrument, so cash is exact. Expiry, exercise, and assignment are held out. |

## Principles every package preserves

The re-architecture changes where data lives and who can read it. It does not change what
makes the numbers trustworthy. These carry over unchanged, and a package that would weaken
one of them stops and reports instead.

- **Correctness.** The ledger is the only source of holdings, cash, and returns. Money and
  quantities are exact decimals end to end. The valuation's daily identity (change in value
  equals flows plus income minus fees plus FX effect plus market movement) and its match
  with ledger holdings stay provable by `scripts/valuation.ts verify`. Encrypting a row must
  round-trip every value exactly.
- **Replayability.** Every upload is kept verbatim (now encrypted) before any normalized
  write, and each import batch owns exactly one raw payload. Imports stay idempotent: the
  same file imported twice adds nothing. Rollback and re-import keep working. Derived data
  (valuation snapshot, reconciliation runs) can be dropped and rebuilt from the ledger and
  shared reference data at any time.
- **Transparency.** Every figure a page shows can be traced to ledger rows, and every ledger
  row to its import batch, raw payload, and source row. Economic fields are never silently
  overwritten: differences surface as reviewable conflicts, corrections are their own
  batches, and rows a parser could not support are reported with reasons. Each valued
  position keeps its price source, so pages can keep stating how much of a figure rests on
  market data and how much on estimates. Every market-data request stays audited.

Encryption adds one constraint: replay and audit happen inside the owning user's session or
an unlocked script, never by an operator alone.

## Status

| Package | What | State |
|---|---|---|
| WP0 | Repository bootstrap, scrubbed import, plan | done |
| WP1 | Strip to a statement-only core without a worker | done |
| WP2 | Vault crypto library and logger | done |
| WP3 | In-memory analytics, valuation snapshot, shared market-data needs | done |
| WP4 | Sign-up, sign-in, sessions, and the key ceremony | done |
| WP5 | Encrypted schema, vault repositories, guardrail tests | done |
| WP6 | Statement formats and upload flow | done |
| WP7 | Vercel and Neon deployment | deployed 2026-12-03; what is still to confirm is in `docs/DEPLOYMENT.md` section 13 |
| WP8 | Security review | two passes done; reports in `docs/reviews/` |
| WP9 | Fixes from the security review | done |
| WP10 | Fixes from the second review pass | done |
| WP11 | Dependency upgrade: no production advisory left | done |
| WP12 | Time-weighted return timing; a fund's price listing by ISIN | done |
| WP13 | Interactive Brokers statements: every kind of row | done |
| WP14 | Transfers between own accounts, suggested and approved in the app | done |
| WP15 | Charles Schwab importer | done |
| WP16 | Hargreaves Lansdown importer; broker positions and cash from a file | done |
| WP17 | Aviva pension statements importer | done |
| WP18 | Internal cash, Snowball cutoff and switch rules, Aviva trade confirmations | done |
| WP19 | Acceptance: the owner's statements loaded locally and compared with the predecessor | done |
| WP20 | Review of WP12 to WP18, and fixes | done; re-checked in WP23 and WP24 |
| WP21 | Publication: contributing guide, security contact, continuous integration | done; the owner made the repository public on 2026-12-04 |
| WP22 | One security, one instrument across brokers | done |
| WP23 | Fixes from the re-check of WP20 | done |
| WP24 | Fixes from the second re-check | done; what stays open is listed in its section |
| WP25 | Installable app: manifest and icons, no service worker | deployed 2026-12-04; the install itself on each device is still to check |
| WP26 | An instrument is a trading line (ISIN and currency, contract id within a broker); a shared ticker follows the user's own ledger | done 2026-12-04 |
| WP27 | The valuation updates by itself when an analytics page opens on an out-of-date build | done 2026-12-04 |
| WP28 | A user's own listing choice (sealed), the instrument review page, the post-import summary | built 2026-12-04; deployed 2026-12-07 |
| WP29 | Model-suggested listings (Claude Haiku), checked against the user's trades | built 2026-12-04; deployed 2026-12-07, off until the model key is set |
| WP30 | Opening a page tops up the newest closes in multi-listing requests, then rebuilds once | built 2026-12-06; deployed 2026-12-07 |
| WP31 | Live prices and live exchange rates for today's value, with a refresh control | built 2026-12-07, reviewed twice with the findings fixed, checked in a browser in London and US hours; deployed 2026-12-07 |
| WP32 | An import that carries on without the page | phase 1 built and deployed 2026-12-07; phase 2 waits for a measurement on the deployment |

Order: WP1 and WP2 ran in parallel. WP3 and WP4 are independent of each other and run in
parallel (WP4 in a worktree). WP5 needs both. WP6 follows WP5, then WP7, with WP8 reviewing
WP2, WP4, and WP5 before the first deploy.

**Why analytics move off SQL before anything is encrypted.** WP3 is a behaviour-preserving
refactor: the valuation and analytics tests keep their expected figures, so they prove the
in-memory readers equal the SQL ones while the data is still inspectable. WP5 then changes
only how rows are stored. Doing both at once would leave no fixed point to compare against.

## Rules for every package

- Read `AGENTS.md` and `docs/PRIVACY_MODEL.md` first. The privacy rules bind even where a
  package is not about privacy.
- Each package ends green: `npm run typecheck`, `npm test`, `npm run lint`, the Postgres
  integration suite, and `npm run build`. Report the test counts.
- Commit coherent green checkpoints; implementation, tests, and docs in separate commits
  where that helps review. Update `AGENTS.md` (code map, commands), `README.md`,
  `docs/ARCHITECTURE.md`, and this file's status table as part of the package.
- Synthetic data only. No new npm dependency without a stated reason in the final report.
- Do not weaken a test to make it pass. A test that no longer applies is deleted with the
  code it tested, and the report says so.
- Final report: what was built, commits, test counts, deviations from this plan with the
  reason, and anything left for the next package.

---

## WP1: statement-only core, no worker

Remove what the hosted product will not have, without changing ledger or analytics
behaviour.

**Remove**

- `src/lib/snaptrade/`, `src/app/api/snaptrade/`, `SnapTradeForm`, `SnapTradeSyncPanel`,
  `scripts/inspect-snaptrade.ts`, their tests, and every reference in pages, components,
  analytics services (`trust`, `recompute`, evidence strip, states), and docs.
- BullMQ and Redis: `src/worker/`, `bullmq`, `ioredis`, `REDIS_URL`, the queue clients used
  by routes.
- Schema: `BrokerConnection`, `SyncRun`, the SnapTrade columns and enum on `User`,
  `ConnectionMethod`, `ConnectionStatus`, `SyncRunStatus`, `Account.connectionId`,
  `RawPayload.connectionId` and `syncRunId`, `ImportBatch.connectionId`, and
  `TransactionSource.SNAPTRADE`. Keep `Institution`.
- `SECRETS_ENCRYPTION_KEY` and `src/lib/security/crypto.ts` (WP2 replaces it).
- Docker app packaging: `Dockerfile`, `.dockerignore`, the `app`, `worker`, `scheduler`,
  `migrate`, `seed`, `redis`, `mailpit`, and `integration-test` Compose services, the backup
  and restore scripts, and `output: "standalone"`.

**Replace**

- Job handlers become plain functions with no queue: a market-data refresh entry point
  (`src/lib/market-data/jobs.ts`) and a valuation rebuild entry point, called from routes
  and scripts. `POST /api/analytics/recompute` rebuilds inline and returns the result;
  `/api/analytics/status` reports freshness without job ids. The Update-now control keeps
  working against the simplified contract.
- Reconciliation runs inline on demand (the existing button and route). Nothing is scheduled.
- A market-data refresh route for cron: `GET /api/cron/market-data`, authorised by
  `Authorization: Bearer $CRON_SECRET`, time-budgeted (stop cleanly before the budget, stale
  listings first, safe to call repeatedly). The post-import "new instrument" backfill is
  called in-request after an import commits, within a small budget; the cron picks up the
  rest.
- Compose keeps two services only: `postgres` (development) and `postgres-test` (tmpfs),
  both bound to `127.0.0.1` on ports that cannot collide with other local stacks (5442 and
  5443). The integration suite runs from the host: `npm run test:integration` applies
  migrations to the test database and runs vitest.
- One fresh migration: delete `prisma/migrations/*` and generate a single `init` from the
  trimmed schema, keeping the hand-written partial index and benchmark seed rows.
- Seeding: `prisma/seed.ts` keeps institutions and the bootstrap user.

**Keep the door open**

- The import pipeline stays keyed by `TransactionSource` and `RawPayloadKind`; leave
  `API_JSON` in place. Do not hard-code "file upload" assumptions into
  `src/lib/ledger/ingestion.ts`.

**Acceptance**

- No occurrence of `snaptrade`, `bullmq`, `ioredis`, or `redis` in `src/`, `scripts/`,
  `prisma/`, `package.json`, or docs (case-insensitive), except this plan and the privacy
  model.
- All checks green; the integration suite runs from the host against `postgres-test`.
- `docs/ARCHITECTURE.md` no longer describes live sync, BYOK, sync status UI, or BullMQ, and
  describes the inline jobs and the cron route.

**Outcome (done 2026-11-28).** Built as specified; `docs/ARCHITECTURE.md` "Inline Jobs And
The Cron Route" is the reference. Notes for later packages:

- Budgets: cron 45 s, post-import backfill 10 s, 4 s reserve, interactive HTTP policy. A
  scheduled run skips listings fetched in the last six hours so repeated calls continue.
  Listings are ordered important first, then stalest first (previously alphabetical).
- The commit and rollback routes rebuild in-request and answer `afterCommit` /
  `afterRollback`; the ledger-changing scripts rebuild after `--commit`. Other inputs to the
  fingerprint (a market-data refresh, a new day, a manual snapshot, settings) leave the
  valuation stale until Update now, as WP3 intends. The not-built state offers "Build
  valuation" instead of promising a background build.
- `TrustSummary` lost its `sync` block and the per-account connection fields; the evidence
  strip shows coverage, valuation state, and reconciliation.
- New code logs nothing: the cron route, the post-import follow-up, and the recompute route
  report statuses and counts in their responses. WP5 adds `log.event` calls there.
- The dev server binds 127.0.0.1:3101 and the default development database is port 5442.

## WP2: vault crypto library and logger

**Outcome (done 2026-11-28).** `src/lib/vault/crypto.ts`, `src/lib/vault/codec.ts`, and
`src/lib/log.ts`, with 118 unit tests. The file headers are the reference for every format;
`docs/ARCHITECTURE.md` "Vault" summarises them. What later packages need to know:

- Keys are branded `Buffer` types (`DataKey`, `PayloadKey`, `IndexKey`, and so on), so a key
  used for the wrong purpose does not compile. `asDataKey(bytes)` re-brands the data key read
  back from the session cookie.
- `derivePasswordKeys(password, salt, params?)` returns `{ params, authVerifierHash,
  wrappingKey }`; store the parameters and the hash. `kdfParamsBelowDefaults(params)` says
  when a user's stored parameters are weaker than the default, as the cue to re-wrap at
  sign-in. `authVerifierMatches` compares in constant time.
- `wrapKey` / `unwrapKey` take `{ purpose, userId }`, with purposes `data-key:password`,
  `data-key:recovery`, and `user-private-key`.
- `seal(payloadKey, bytes, payloadAad({ table, column, rowId, userId }), { compress })` and
  `open(...)`. `open` caps inflated size at 64 MiB unless told otherwise.
- `blindIndex(indexKey, domain, value)` with domains `instrument`, `import-identity`,
  `account-identity`, and `content-identity`. Values are hashed as given: canonicalise first.
- `sealToPublicKey` and `openWithPrivateKey` take a `{ purpose: "inbox", userId }` binding (an
  addition to the original signature, so every ciphertext format is bound the same way).
- `definePayloadCodec(name, zodSchema)` gives `{ encode, decode }` that round-trips Decimal,
  Date, bigint, and nested data exactly and validates on both sides. `zFiniteDecimal` is the
  schema for money and quantities. decimal.js does not keep trailing zeros, so a value's
  display scale is not preserved; its value is.
- `log.event|warn|error(name, fields)`: field types are restricted by key (`*Id`, `*Count`,
  `*Ms`, `*Bytes`, `*Error` via `safeError`, otherwise a boolean or a string literal).
  `log.debug(context, name, detail)` writes only outside production or when
  `context.debug` is true. Outside production it is unrestricted, so the log canary test must
  run the logger in production mode.
- ESLint warns on `console.*` in `src/` outside the logger. WP5 migrates the remaining call
  sites and makes it an error.

## WP3: in-memory analytics, valuation snapshot, shared market-data needs

A behaviour-preserving refactor with plaintext storage. No figure on any page, in any test,
or from `scripts/valuation.ts` may change. Existing expected values are the proof; do not
edit one. A test that asserted on a table that no longer exists is rewritten to assert the
same facts on the snapshot.

**Valuation cache**

- Replace `ValuationRun`, `ValuationState`, `PortfolioDay`, `PositionDay`, and
  `ValuationIssue` with one `ValuationSnapshot` row per user: engine version, inputs
  fingerprint, build time and duration, date range, and three compressed blobs encoded with
  `definePayloadCodec`: the summary (stats and issues), the account-day series, and the
  position-days. Blobs are not encrypted yet; WP5 seals the same bytes.
- `computeValuation(inputs)` stays the pure engine and keeps every per-position-day field,
  including the price source, so coverage and estimate labelling are unchanged.
- `src/lib/valuation/inputs.ts` and the analytics services read the user's ledger through
  one loader module (accounts, transactions, broker snapshot sets, classification
  overrides), so that WP5 changes only that module's source.
- The fingerprint is computed from cheap aggregates that will stay plaintext in WP5 (counts
  and newest `updatedAt` of the user's rows), preferences, the valuation date, the engine
  version, and a global market-data version. It must change whenever the old fingerprint
  would have.
- Rebuild stays in-request behind `rebuildAfterLedgerChange` and `recomputeValuation`
  (WP1). Building twice from the same inputs gives byte-identical decoded content. A failed
  build leaves the previous snapshot in place. `verify` and `explain` in
  `scripts/valuation.ts` keep working and `verify` still proves the daily identity, the
  match with ledger holdings, and that the stored snapshot equals a fresh computation.

**Analytics services**

- Rewrite the raw SQL readers in `src/lib/analytics/services/` (`load.ts`,
  `holding-detail.ts`, and the others) as in-memory functions over the decoded snapshot and
  the loader's ledger rows. The contracts in `src/lib/analytics/types.ts` do not change, so
  pages and components do not change.
- Decode lazily. Position-days are stored grouped by position so a page that needs a few
  dates or one instrument does not parse every Decimal. Target: server time for each
  analytics page at most 500 ms at about 50,000 position-days (adapt
  `tests/integration/analytics-latency.test.ts`).
- Delete the module-level LRU in `src/lib/analytics/services/cache.ts`; memoise per request
  only.

**Shared market-data needs**

- `InstrumentMarketLink` gains `neededFrom` (a date rounded down to 1 January). An import
  commit lowers it for the instruments it touched. The refresh plans from `neededFrom` and
  listing staleness only. Benchmarks and FX cover from the earliest `neededFrom`.
- No market-data code reads `Transaction` or any other private table. Symbol resolution's
  trade-price cross-check takes the importing user's trades as an argument and runs in that
  user's request; the cron only refreshes. A test proves the cron path touches no private
  table.
- A signed-in, budgeted `POST /api/market-data/prepare` lets the client drive resolution and
  backfill for a newly imported portfolio in short calls with progress, then triggers the
  rebuild. Valuation uses trade-price estimates until closes arrive, as it does today.
- Catalogue rows (`Instrument`, `InstrumentAlias`, `InstrumentMarketLink`) store
  day-granular creation dates.

**Acceptance**: every valuation and analytics test passes with its original expected values;
the latency target holds; no raw SQL or Prisma query outside the loader module reads a
private table from valuation, analytics, or market-data code; all checks green.

**Outcome (done 2026-11-28).** Built as specified; `docs/ARCHITECTURE.md` "Ledger Loader",
"Valuation Snapshot", "Market Data", and "Inline Jobs And The Cron Route" are the reference.
Every valuation and analytics test kept its expected figures; tests that read the dropped
tables assert the same facts on the decoded snapshot. Two temporary tests (in the history of
this package) proved the decoded snapshot equals the old table rows field for field and that
every in-memory reader returns exactly what its SQL predecessor returned. Notes for WP5:

- **Loader** (`src/lib/ledger/loader.ts`): `loadAccounts`, `loadTransactions` (whole ledger,
  trade date, creation, id), `loadPositionEvidence`, `loadLatestEvidence`,
  `loadLatestReconciliation`, `loadClassificationOverrides` (also inside a transaction),
  `loadFirstTradeDates`, `hasInstrumentTransactions`, `ownsAccount`, `loadLedgerAggregates`.
  All take `(db, userId, ...)`. Callers: `src/lib/valuation/inputs.ts`, the analytics services
  (`load.ts`, `scope.ts`, `trust.ts`, `instruments.ts`, `mutations.ts` reads, via `request.ts`),
  `src/lib/ledger/instrument-facts.ts`, and the fingerprint. It returns `Prisma.Decimal`
  (20 significant digits), which the engine computes with; keep the engine's inputs on that
  arithmetic when the vault decodes, or `verify` will find stored and fresh builds differing in
  the 12th place.
- **Snapshot store** (`src/lib/valuation/snapshot-store.ts`) is the only other valuation code
  that touches a private table. Blobs are written by `storeBuild` and read by
  `readSnapshotBlobs`, `openSnapshot`, and `snapshotHasInstrument`; seal and open there. The
  position blob's segments are compressed individually (lazy decoding), so seal it without
  compression; the date range and fingerprint are plain columns today and move into sealed
  data or a keyed hash per the WP5 table.
- **Fingerprint** (`src/lib/valuation/fingerprint.ts`): the user part comes from
  `loadLedgerAggregates` (counts and newest timestamps, metadata under encryption); the market
  part reads shared tables only.
- **Build lease** replaces the one-RUNNING-run index: `pendingBuildId` and `buildingSince` on
  the snapshot row; BUSY stays in the recompute contract. A failure records `lastFailedAt`
  (no error message is stored; the route answers 500 without details).
- **Market data** reads no private table. Symbol resolution takes one user's facts
  (`loadUserInstrumentFacts`); the cron resolves nothing. Needs are shared:
  `InstrumentMarketLink.neededFrom` and `FxCurrencyNeed` (an addition to this plan: FX
  currencies otherwise came from every user's transactions and accounts), recorded by the
  import commit. A test runs the cron through a recording Prisma client and fails on any
  private table.
- **Per-request memoisation**: the module LRU is gone; React's `cache` shares the context
  reads, decoded snapshot, ledger, and memo map across one render's service calls.
- **Latency** at about 50,000 position-days: page medians of about 100 to 450 ms on an idle
  development host, under 500 ms after at most one re-measurement with the host saturated by
  other work (`tests/integration/analytics-latency.test.ts`, which holds a 1.5 s bound only
  when the load average reaches the CPU count).
- Deviations: a `FxCurrencyNeed` table; the snapshot row also holds the build lease and the
  last failure time; ledger order now breaks ties on id (rows created by one statement share
  a creation time; ids are generated in insertion order); per-position lists the snapshot
  returns (for example the trust strip's unpriced positions) are in account and instrument
  order, where the old SQL had no defined order; the market-data refresh no longer reports
  affected users, no longer distinguishes held from unheld listings (no recheck interval for
  unheld ones), and fetches history from 1 January of the earliest needed year; the post-import
  backfill resolves only the importing user's instruments, and also runs when one of their
  unresolved links has a weekly retry due (the cron no longer retries them).

## WP4: sign-up, sign-in, sessions, and the key ceremony

Runs in parallel with WP3 in a worktree. Touches authentication only: no private table is
encrypted yet and existing data access keeps using the user id.

- `User` gains: KDF salt and parameters, auth verifier hash, the data key wrapped under the
  password and under the recovery key, recovery salt, public key, wrapped private key,
  session epoch, `debugUntil`, and sign-in throttling fields. `passwordHash` and `bcryptjs`
  go. This is a new migration, not an edit of `init`.
- Sign-up creates every key and shows the recovery code once, with a confirmation step.
  Sign-up is gated by an environment setting: closed (default), invite code, or open. A
  bootstrap script performs the same ceremony for the first user and prints the recovery
  code; `prisma/seed.ts` no longer creates users.
- Sign-in derives the keys, checks the verifier, unwraps the data key, and re-wraps under
  stronger parameters when `kdfParamsBelowDefaults` says so. An unknown email costs the same
  time as a wrong password (derive against a dummy salt). Failed sign-ins back off per
  account.
- The session cookie is a JWE (`dir`, `A256GCM`, key derived from `AUTH_SECRET` with HKDF)
  carrying the user id, role, session epoch, and data key; `HttpOnly`, `Secure` in
  production, `SameSite=Lax`, seven days. `requireVault()` (pages) and `requireApiVault()`
  (routes) verify it against the user row and return the request-scoped context
  `{ userId, role, keys, debug }`. They replace `requireUser()` and `requireApiUser()`
  everywhere. The context is passed explicitly and never stored in module state.
- Sign-out, sign-out-everywhere (epoch bump), password change (re-wrap, epoch bump), and
  recovery (recovery code plus new password, new recovery code issued).
- Settings gains: change password, sign out everywhere, and the time-boxed debug switch.
- Mutating routes check `Origin`. Auth routes log through `log.event` with ids and outcomes
  only.
- `src/lib/vault/context.ts` also builds a context for scripts from `--user <email>` and a
  password prompt or `PORTFOLYTICS_PASSWORD`.

**Tests**: sign-up, sign-in, wrong password, unknown email timing path, throttling, password
change keeps the data key, recovery restores it and rotates the code, an old cookie fails
after an epoch bump, a tampered or foreign cookie fails, closed sign-up refuses, the debug
window expires.

**Acceptance**: every page and route authenticates through the vault context; all existing
suites pass unchanged apart from their sign-in helper; all checks green.

**Outcome (done 2026-11-28).** Built as specified, with one planned difference: the call
sites were not moved. `docs/ARCHITECTURE.md` "Authentication And Sessions" is the reference.

- `requireUser()` and `requireApiUser()` keep their names and return the `User` row, now
  checked against the new session cookie. `requireVault()` and `requireApiVault()` return the
  `VaultContext` (`userId`, `role`, `debug`, and `keys` behind a private field, so the
  context cannot be serialised or passed to a client component). WP5 moves call sites over.
- Every request proves the cookie's data key by unwrapping the user's private key, so a
  cookie minted with `AUTH_SECRET` alone does not sign anyone in. `AUTH_SECRET` protects
  cookies only; rotating it signs everyone out and loses nothing.
- User ids are UUIDs, generated before the insert because every wrapped key is bound to the
  id. The migration refuses to run on a database that already has users.
- Throttling has two lanes per account (a browser that has signed in before, and any other),
  so a stranger's guesses cannot lock the owner out. A 429 after five wrong guesses reveals
  that the account exists; accepted.
- `src/proxy.ts` refuses mutating API requests whose `Origin` is not this deployment.
- `unlockScriptVault()` in `src/lib/vault/context.ts` unlocks a script with `--user` and a
  password (or `--recovery-code`). `scripts/bootstrap-user.ts` creates the first user.
- Left for later packages: `BOOTSTRAP_EMAIL` and `BOOTSTRAP_PASSWORD` in `src/lib/env.ts` are
  unused and `SIGNUP_MODE` / `SIGNUP_INVITE_CODE` are read in `src/lib/security/config.ts`
  (WP5 tidies both into `env.ts`). For WP8: sign-up in open mode, the unknown-email path, and
  new-browser sign-ins each cost one scrypt with no per-address limit, so the deployment
  needs a platform rate limit on `/api/auth`; plain sign-out clears only this browser's
  cookie, so a copied cookie lasts until it expires or the user signs out everywhere.

## WP5: encrypted schema, vault repositories, guardrail tests

Storage changes; behaviour does not. Split into two runs if needed: 5a (accounts, raw
payloads, imports, transactions, and everything that reads the ledger) then 5b (broker
evidence, reconciliation, classification, the valuation snapshot, export, scripts, and the
guardrail tests).

**First, on its own: one Decimal for the engine.** The ledger loader hands the valuation
engine `Prisma.Decimal` values, whose arithmetic carries 20 significant digits, while the
analytics use the project's 40-digit `Decimal` (`src/lib/decimal.ts`). Vault payloads decode
to the project's `Decimal`, so encrypting would silently change the engine's precision.
Make that change deliberately and before any storage change: convert at the loader so the
engine computes with the project's `Decimal`, in its own commit, and report every expected
value that moves. A move is acceptable only at or beyond the twelfth decimal place of a
stored value (where 20 digits ran out); anything larger is a defect to explain, not to
accept. After this commit the rule is again that no expected figure changes.

**Schema** (see the privacy model's three classes)

| Model | Plaintext | Encrypted payload |
|---|---|---|
| `Account` | id, userId, isActive, timestamps, identity index (unique per user) | institution slug, name, type, currency, durable key, external ids |
| `RawPayload` | id, userId, kind, replay status, size, createdAt, content index | content (compressed, own column); provider, source reference, file name, metadata, error |
| `ImportBatch` | id, userId, rawPayloadId, status, source, counts, timestamps | file name |
| `ImportRow` | id, batch id, row number, disposition, transaction link | canonical row, errors |
| `Transaction` | id, userId, accountId, batch and payload ids, source, type, tradeDate, timestamps, import-identity index (unique per user and account), instrument index | instrument id, currency, quantity, price, amount, fees, taxes, FX rate, settle date, external id, description, metadata |
| `BrokerSnapshotSet` | id, userId, accountId, rawPayloadId, source, asOf, completeness flags, createdAt | positions and cash balances (the separate position and cash tables go) |
| `ReconciliationRun` | id, userId, status, asOf, createdAt | tolerance and all items, each still naming the evidence set it used (the item table goes); keep the newest 20 runs per user |
| `UserInstrumentClassification` | id, userId, instrument index, updatedAt | instrument id and the override fields |
| `ValuationSnapshot` | userId, engine version, build time and duration | fingerprint (stored as a keyed hash), date range, and the three blobs, sealed with compression |
| `UserAnalyticsSettings` | all fields (preferences are metadata) | none |

- Foreign keys from private rows to `Instrument` and `Institution` are dropped (the id lives
  in the payload).
- Row ids are generated in code before insert, because the AAD includes them.
- **Authenticated copies.** A payload also carries the plaintext columns that have economic
  meaning (for a transaction: account id, type, trade date, source; for a snapshot set:
  account id, as-of, completeness flags). The repository compares them on every read and
  fails loudly on a mismatch, so a changed plaintext column cannot silently change the
  ledger. See the privacy model's "Integrity".

**Vault** (`src/lib/vault/`)

- `manifest.ts`: the classification of every model and field.
- `repos/*.ts`: one module per private model with typed, decrypted reads and encrypting
  writes that accept a Prisma client or transaction. Callers never see ciphertext. Every
  value round-trips exactly; a property-style test per repository proves it.
- Lint (`no-restricted-syntax`) forbids Prisma access to private models outside
  `src/lib/vault/` and tests.

**Convert**

- WP3's ledger loader, `src/lib/ledger/` (ingestion, dedup with the keyed import-identity
  index, accounts, holdings, snapshots, manual snapshots, reconciliation, transaction
  filter), `src/lib/raw-payloads.ts`, `src/lib/export/user-export.ts`, the valuation
  snapshot store, and the import, transaction, reconciliation, account, and settings routes
  and pages.
- The serializable commit keeps its guarantees: the raw payload is stored before any
  normalized write, reclassification happens inside the transaction, the unique constraint
  on the import-identity index makes a re-import add nothing, and economic differences stay
  as reviewable conflicts. Rollback and replay from the stored raw payload keep working.
- Scripts that touch user data unlock through `src/lib/vault/context.ts`.
- Migrate remaining `console.*` in `src/` to `log`, add `log.event` calls to the cron route,
  the post-import follow-up, and the recompute route, and make the lint rule an error.
- Private pages and routes are dynamic and send `Cache-Control: private, no-store`.

**Tests**

- The field manifest test, the at-rest canary test, and the log canary test from the privacy
  model (the logger in production mode).
- The existing Postgres suites for ingestion, snapshots, manual snapshots, reconciliation,
  transactions, valuation, and analytics pass through the vault with a test key and their
  original expected values.
- One user's key cannot open another user's rows; a ciphertext moved to another row, column,
  or user fails; a tampered plaintext column is detected through its authenticated copy.

**Acceptance**: everything works end to end with encrypted storage, the guardrail tests are
in the default suites, and all checks are green.

**5a outcome (2026-11-28).** Accounts, raw payloads, import batches and rows, and transactions
are encrypted at rest behind repositories in `src/lib/vault/repos/`; everything that reads the
ledger takes the request's `VaultContext`. `docs/ARCHITECTURE.md` "Vault" ("Repositories") and
"Ledger Loader" are the reference. 920 unit tests and 179 Postgres integration tests (from 881
and 139); typecheck, lint (the 9 existing `console` warnings), and build are green.

- **One Decimal first** (`3ac0189`). The loader now returns the project's 40-digit `Decimal`.
  No expected value in any test moved: the engine (stepper, settlement, FX resolver, fallback)
  already copied every input into the project's `Decimal` before computing, and a throwaway
  comparison of `computeValuation` on a 24-significant-digit portfolio gave identical output
  with either kind of input. The only arithmetic that ran on `Prisma.Decimal` was the holding
  detail's `fees + taxes`, exact below 20 significant digits. After it, no expected figure
  changed: every existing assertion kept its value.
- **Layout.** As the schema table above, with these choices: the account's identity index is
  recomputed from its sealed ledger key on every read (it has no plaintext economic column to
  copy); a raw payload seals its content (compressed) in its own column, its error in a third,
  copies `kind`, and gains `sizeBytes`; an import batch copies `source` and `rawPayloadId`; an
  import row seals its dedupe key too (a plaintext dedupe key would correlate across users) and
  copies batch id, row number, and disposition; a transaction copies account, type, trade date,
  and source, and both of its blind indexes are recomputed on read. Links that a foreign key
  can null (`importBatchId`, `rawPayloadId`, `transactionId`) are not copied.
- **Indexes.** Import identity = HMAC of today's dedupe key, unchanged (`computeDedupKey`), unique
  per user and account; instrument = HMAC of the catalogue id; account identity = HMAC of
  `<institution slug>:<durable key>`; content identity = HMAC of the upload's SHA-256 hex. All
  derived in `src/lib/vault/indexes.ts`.
- **Numbers.** `storedNumeric` reproduces what `numeric(36,12)` did on insert; a test checks it
  against Postgres's own cast on 306 values. Metadata keeps exactly what a JSON column kept.
- **Guarantees kept**, with the existing concurrency tests passing unchanged: the raw payload is
  claimed with its batch, reclassification runs in the serializable transaction, insertion is
  `ON CONFLICT DO NOTHING` on the import identity, a lost race is re-read and compared, rollback
  deletes by batch, and an import replays from its stored raw payload (new test).
- **Guardrail tests**: `vault-at-rest` (canaries through the real import path; every column of
  every table dumped, bytea as hex), `vault-integrity` (cross-user, transplant to another row,
  column, or user, tamper of type, trade date, account, source, kind, disposition, and every
  blind index), `vault-repositories` (property-style round trips per repository), and the
  manifest test.
- **Performance** (latency portfolio: 2,533 transactions, 50,280 position-days; medians, ms;
  before = `d622841`, after = this package; two alternating runs each on the same host at load
  2.5 to 3.9 on 4 CPUs). Transactions page: 26.5 / 32.4 before, 53.2 / 56.8 after (filtered to
  one holding and account: 9.5 / 13.6 before, 19.0 / 15.0 after). Analytics pages, before then
  after: overview 263 / 250 and 372 / 430; performance 401 / 407 and 502 / 542; diversification
  332 / 351 and 486 / 493; holdings 181 / 200 and 315 / 322; holding detail 206 / 234 and
  369 / 407; overview 1Y one account 104 / 106 and 238 / 255. The difference is decrypting the
  whole ledger once per request (about 200 ms for 2,533 rows: fetch, AES-GCM, codec and schema
  validation, two HMAC checks per row). Importing keys once per request (`PreparedKey`) took
  about 150 ms off it; there is no cross-request cache. At that load the performance page's
  median is just over the 500 ms target, so `analytics-latency` fails whenever the load
  average stays below the CPU count (its busy-host bound of 1.5 s applies only above it).
- **Deviations from this plan**: holdings and the instrument facts now read the ledger through
  the loader, so ties on trade date and creation time break on id as the valuation's do; the
  transactions register breaks ties on id descending; sealed account names are ordered in code
  by UTF-16 code unit (what the development and test databases' collation gave); the unused
  `Transaction.lastSeenAt` is dropped; the account's foreign key to `Institution` goes too
  (names come from the catalogue by slug); `loadLedgerAggregates` takes only the owner's id
  (metadata needs no key), so `getValuationState` is unchanged; `crypto.ts` gains
  `PreparedKey` (no format change); the migrations refuse to run over plaintext rows; the
  export and reconciliation (5b modules) read accounts, the ledger, and import batches through
  the repositories, so the export's account and transaction objects lose the plaintext-only
  `institutionId`, `dedupKey`, and `lastSeenAt` columns. Tests rewritten: the
  transaction-filter unit cases that mocked plaintext rows moved to
  `tests/integration/transaction-filter.test.ts`; the transactions page test stubs the view at
  the module boundary; the account route test mocks the repository; the `transactionWhere`
  test went with the helper (its scoping is covered against Postgres). No assertion weakened.
- **For 5b**: convert `BrokerSnapshotSet` (with its position and cash tables),
  `ReconciliationRun` (with its items), `UserInstrumentClassification`, and seal the
  `ValuationSnapshot` (its fingerprint as a keyed hash, so `getValuationState` will need the
  index key); they are the manifest's `notYetEncrypted` models and the at-rest test leaves
  them out of its assertion. Manual-snapshot visibility, the reconciliation page, and the
  export already go through the repositories for the converted tables but still read the 5b
  tables with Prisma. Also left: the user export's final shape, the log canary test, the
  remaining `console.*` calls and making the lint rule an error, and the `no-store` headers.

**5b outcome (done 2026-11-28).** Broker evidence, reconciliation runs, classification overrides,
and the valuation snapshot are sealed behind repositories; the manifest has no "not yet
encrypted" class; the at-rest and log canary tests cover every table and every route and page.
`docs/ARCHITECTURE.md` "Vault", "Valuation Snapshot", "User Export", and "Authentication And
Sessions" are the reference. 926 unit tests and 235 Postgres integration tests (from 920 and
179); typecheck, lint (no warnings; `no-console` is an error), and build are green. No expected
figure in any valuation, analytics, reconciliation, or snapshot test changed.

- **Repositories** (`src/lib/vault/repos/`): `broker-evidence.ts` (positions and cash balances
  folded into the set's payload; copies of account, source, as-of, and both completeness
  flags), `reconciliation-runs.ts` (items folded into the run's payload, each naming its
  snapshot set; copies of status and as-of; newest 20 kept), `classifications.ts` (own row id,
  instrument blind index unique per user, index rechecked), `valuation-snapshots.ts` (date
  range, base currency, and time zone in a sealed `meta`; the three blobs sealed; every sealed
  column bound to the build id; fingerprint stored as the new `valuation-fingerprint` blind
  index). Each has property-style round trips and cross-user, transplant, and tamper tests.
- **Guarantees kept.** A snapshot write consumes one raw payload and stores the whole report in
  one insert; completeness stays per domain; reconciliation picks the newest complete set per
  account and domain on the authenticated as-of time. Two builds from the same inputs still
  decode identically, a failed build keeps the previous one, and `verify` still compares stored
  and fresh builds byte for byte (the blobs open to exactly the encoded bytes).
- **Everything else.** The user export's final shape (all the user's data, decrypted, raw
  uploads verbatim; no valuation cache or key material). Pages that read private rows get the
  vault context with the identity (`requirePageSession()`); `requireUser()` and
  `requireApiUser()` return the identity only. Every API response is `private, no-store` and
  every private page dynamic (verified against `next start`). The last `console` calls became
  `log.error`, with `log.event` in the cron route, the post-import and rollback follow-up, and
  the recompute route. Scripts already unlocked through `unlockScriptVault` (5a).
- **Log canary** (`tests/integration/log-canary.test.ts`; its header is the harness's manual).
  Before it ran, review found two leak paths outside `src/`: Next.js prints an error that
  escapes a page or route with its message (Prisma, Postgres, and Decimal errors embed values),
  and Prisma's own error log prints messages. Fixed by a console guard installed from
  `src/instrumentation.ts` in production and by logging Prisma's errors as message-less events.
  The canary run confirms the first fix: with the guard disabled it fails on the account name,
  an amount, and the canary in a Prisma message, all printed the way Next.js prints an escaped
  error (the Prisma-log path was not separately demonstrated). With a leaking `safeError` or a
  value in a provider URL it fails too. With the code as committed it finds nothing.
- **Performance** (latency portfolio: 2,533 transactions, 50,280 position-days; medians in ms).
  Before = the sealed build before decoding work (`e851b7e`), after = this package, alternated
  on one host at load 1.9 to 2.3 on 4 CPUs: overview 391 / 446 before, 324 / 287 after;
  performance 523 (482 remeasured) / 492, 413 / 402; diversification 457 / 475, 395 / 403;
  holdings 404 / 396, 232 / 233; holding detail 341 / 357, 282 / 266; overview 1Y one account
  236 / 239, 185 / 179. In the full suite at load 3.5 to 3.7 every page met the 500 ms target
  (performance 431). The start of the package (5a, `116f351`) measured overview 431, performance
  771 (681), diversification 617 (543), holdings 403, holding detail 464, 1Y 331 with the host
  saturated (load 3.3 to 4.7). The gain is decoding: the transaction payload's hand-written
  check (agreeing with its schema; a test proves it), a faster tag walk, one instrument-index
  HMAC per distinct instrument per read, and no Decimal copies in `loadLedger`. Decrypting the
  ledger now costs about 105 ms (was about 170 ms); no cross-request cache.
- **Deviations**: the snapshot blobs are sealed without the envelope's compression (the encoder
  already compresses them); the snapshot's base currency and time zone are sealed with its date
  range, and its build id, lease, and failure time stay plaintext; its sealed columns are bound
  to the build id rather than the row id; the keyed fingerprint needed a fifth blind-index
  domain in `crypto.ts` (existing formats unchanged, a regression vector added); classification
  overrides get their own row id; foreign keys from evidence, results, and overrides to
  `Instrument` are gone, so deleting a catalogue instrument no longer is refused by evidence or
  cascades to overrides; deleting an empty account rewrites the stored runs to drop its
  evidence-free results (what the item table's cascade did); manual evidence answers
  `positionCount` and `cashBalanceCount` instead of child row ids (the route's `counts` are
  unchanged); positions keep report order and evidence sets creation order, where the old
  queries had no defined order; `requireUser()` and `requireApiUser()` stay for identity-only
  call sites; `safeError` prefers an error's own `name` (it survives minification); additions:
  the console guard, `src/instrumentation.ts`, `PayloadCodecOptions.accept`.
- **Tests rewritten** (no assertion weakened): counts of the dropped position, cash, and item
  tables now count through the repositories (`tests/integration/helpers/evidence-seed.ts`);
  reconciliation seeds evidence through the repository; the snapshot test's foreign-key checks
  for the dropped tables and the `Instrument` restriction went with them (the raw-deletion
  check stays); the classification route test mocks the repository; route tests expect
  `private, no-store` (was `no-store`); seeded analytics snapshots are stored through the store
  with the user's vault; the market-data privacy test derives its private tables from the
  manifest; the at-rest test was rewritten without exclusions; the manifest's three generated
  per-model tests for the dropped tables went with them.
- **For WP6**: a statement's evidence must be stored with its import batch, but today a raw
  payload that backs a batch is refused as snapshot evidence (each payload backs one thing);
  the commit path needs a deliberate rule for that. Snapshot sets are one row per report, so a
  statement with many accounts or dates writes one set per account and as-of time. The export
  is one response; very large histories will need streaming once responses are size-limited.
- **For WP8**: review the console guard (it also reduces Next.js's startup and warning lines)
  and `onRequestError`; plaintext columns that are not authenticated copies (a set's raw
  payload link, creation-time tie-breaks, the override's `updatedAt` version, the snapshot's
  build id and lease); the fast decode check's equivalence argument; that the log canary drives
  routes in-process (Next.js's own request handling is covered only by the guard and by the
  manual `next start` check recorded above).

## WP6: statement formats and upload flow

- A format registry in `src/lib/import/formats/`: `detect(content, fileName)` and
  `parse(content, options)` returning canonical accounts and transactions, held-out rows with
  reasons, and, when the file has them, ending positions and cash as broker evidence.
  Formats: Trading 212 CSV, the generic CSV, and Interactive Brokers activity statements
  (the parser exists; this builds its commit path).
- Upload: the browser gzips the file and the server enforces compressed and inflated size
  limits (Vercel caps request bodies at 4.5 MB). Preview shows rows by disposition, held-out
  rows, and the statement's own self-check; commit stores evidence with the batch so
  reconciliation works from statements.
- Snowball exports and correction batches stay script-only for now, unlocked through the
  vault.
- The Imports page explains what each broker's export is and where to get it.

**Outcome (done 2026-11-28).** Built as specified; `docs/ARCHITECTURE.md` "Statement Formats",
"Statement Upload", and "Evidence From A Statement" are the reference. 967 unit tests and 268
Postgres integration tests (from 926 and 235); typecheck, lint, and build are green. No expected
figure in any existing ledger, valuation, analytics, reconciliation, or snapshot test changed.

- **Registry** (`src/lib/import/formats/`): `detectFormats(content, fileName)` (certain
  detections first, then the generic CSV), `getFormat(id)`, and per format `detect` and
  `parse(content, { account?, accountType? })` returning accounts, rows, held-out rows with
  reasons, notes, period, period totals, opening position, evidence, and `check(rows)`. Formats:
  Interactive Brokers activity statements (the existing parser, now holding rows out instead of
  failing), Trading 212 history exports, and a generic CSV. Synthetic fixtures are in
  `tests/fixtures/statements/`.
- **Upload**: the browser gzips; the server caps the body at 4 MiB plus 64 KiB, requires gzip,
  inflates at most 16 MiB (zlib `maxOutputLength`, so a bomb stops at the limit), requires
  UTF-8, and stages at most 20,000 rows. Preview then commit, with reclassification at commit as
  before. A failed self-check commits only with `acceptSelfCheckFailure: true`, sent after the
  user confirms. The Imports page has per-broker guides and rollback.
- **The evidence rule** (decided before the package): one statement payload backs one batch and
  the snapshot sets parsed from it, written in its commit; rollback removes them and the stored
  reconciliation runs that used them. Evidence is idempotent like rows (`STORED`, `DUPLICATE`,
  `CONFLICT`, never replaced).
- **Scripts.** Snowball exports and correction batches stay script-only, beside the registry
  (they stage and commit through the same engine; neither is a registry format). Both were run
  end to end against the development database: check, commit, a repeat that adds nothing,
  rollback with `scripts/rollback-import-batch.ts`, and `scripts/valuation.ts verify` clean
  afterwards. `scripts/check-ibkr-statement.ts` now runs the registry's format.
- **Commit cost.** A 2,000-row file exceeded the commit's 30-second serializable transaction
  (about 15 ms per row). Batch-wide identity lookups, remembered account and instrument
  resolutions, chunked inserts, and bulk import-row updates (same decisions), plus building the
  JSON payload schema's union once instead of at every node, bring a 20,000-row file to about
  7 s of preview and 15 s of commit on the development host.
- **Deviations from this plan**: the self-check is a function over rows (`check`) so it runs on
  the staged rows after hold-outs; a period total overlapping another committed statement's
  period is held out (it cannot be split by date); `ImportBatch` gains `heldOutCount`
  (migration `20261128210000_import_held_out_count`) and its sealed payload an optional statement
  summary; the Interactive Brokers parser holds out unknown sections and asset categories
  (previously "problems" that failed the check outright; the check still catches any effect on
  cash or positions), reports unknown columns, refuses several-account statements, holds out
  corporate actions (none are supported), and uses institution `ibkr` (the catalogue's slug; the
  offline script used `interactive-brokers`); Trading 212 rows record no `price` when the quoted
  price is not in the cash currency (it stays in metadata); the generic CSV format is stricter
  than the legacy `parseTransactionsCsv` (kept unchanged for existing callers and tests): it
  reads only `YYYY-MM-DD` and `DD/MM/YYYY` dates, holds out transfers, vests, splits, and unknown
  actions, and keys rows without an id by occurrence rather than position; rollback also deletes
  stored reconciliation runs that used the removed evidence; the commit route accepts a JSON
  body; the commit loop and `zJson` were reworked for speed (above).
- **Tests rewritten** (no assertion weakened): the Interactive Brokers test that expected unknown
  sections and categories in `problems` now expects them held out with their reasons and the
  cells; the commit route test expects the commit options argument and gains cases for the
  confirmation and the 409 code; the log canary drives the new upload contract (gzipped form,
  account fields, explicit generic format for its canary CSV) and adds a canary statement, a
  failed-check refusal and confirmed commit, a re-upload, a confirmed-evidence rollback refusal,
  and the size and format refusals; the at-rest canary uploads a canary statement and finds its
  evidence, held-out row, and file name nowhere in plaintext.
- **For WP7**: set `maxDuration` for `POST /api/imports/[id]/commit` above "commit (about 15 s at
  20,000 rows here, more over Neon's latency) plus the 10 s backfill plus the rebuild", and for
  `POST /api/imports/preview` (about 7 s at 20,000 rows); measure a 20,000-row commit against
  Neon and lower `MAX_STATEMENT_ROWS` (`src/lib/import/limits.ts`) if it nears the transaction's
  30 s; the request cap (4 MiB + 64 KiB) is under the platform's 4.5 MB. The squash to one `init`
  must keep `heldOutCount`. The export is still one response.
- **For WP8**: the bounded body read and multipart parsing after it (`readBoundedBody`,
  `formFromBody`), gzip inflation limits, and strict UTF-8; parser messages can quote a cell and
  reach the user in a 4xx response and the sealed raw-payload error, never a log; the statement
  summary and held-out text hold file content (sealed; the at-rest canary covers them);
  `updateImportRows` is raw SQL scoped by the batch owner; the commit route's 1 KiB JSON body;
  staged batches that are never committed, and `FAILED` raw payloads, are kept with no expiry.
- **Not done**: no corporate action, option, future, or bond is imported from any format (held
  out with reasons); Trading 212 splits, currency conversions, and card rows are held out; the
  formats follow public descriptions of each export and synthetic fixtures (no real file was
  used, by rule), so a real export may show columns or actions the importer reports as not read
  or held out; the form was exercised through component tests and HTTP against the development
  server, not in a browser.

## WP7: Vercel and Neon

- Prisma with Neon's pooled connection for the app and the direct connection for
  migrations; `prisma migrate deploy` in the build.
- `vercel.json`: function region next to the database; `maxDuration` above 45 s for the cron
  route and comfortably above "commit plus 10 s plus rebuild" for the import commit route;
  one daily cron for `/api/cron/market-data`.
- Environment: `DATABASE_URL`, `DIRECT_DATABASE_URL`, `AUTH_SECRET`, `CRON_SECRET`, the
  market-data settings, the sign-up mode. Preview deployments never point at the production
  database.
- Verify from a deployment that Yahoo's chart API answers from Vercel's addresses; if it
  does not, the fallback is a different price source, decided then.
- Squash migrations to one `init`. Backups: a documented `pg_dump` of ciphertext.
- Deployment itself (creating the Vercel project and the Neon database, domains) waits for
  the owner's go-ahead.

Checklist from the security review (WP9 rulings 5 and 7), to do on the first preview
deployment and record here:

- [x] **Rate limits** on the platform (Vercel Firewall or equivalent), per address and globally.
      The owner published the rule of `docs/DEPLOYMENT.md` section 6 on 2026-12-04: the four
      unauthenticated password routes, per address. Hobby allows no per-user rule, so the heavy
      signed-in routes have none; that the rule answers 429 is not yet checked (check 12). As
      asked:
      `POST /api/auth/login` first, then `POST /api/auth/signup` (in open or invite mode),
      `POST /api/auth/recover` and `POST /api/auth/recovery-code`; per user for the heavy
      signed-in routes `GET /api/export`, `POST /api/analytics/recompute`,
      `POST /api/imports/preview`, and `POST /api/market-data/prepare`. The in-process scrypt
      cap (`src/lib/security/scrypt-gate.ts`) only protects one instance.
- [ ] **Platform logging.** With a canary user: throw an error whose message holds a canary from a
      page and from a route, and start a promise that rejects with one and is never awaited; read
      the platform's log for the canary (including what the runtime prints before
      `register()` has run on a cold start). The console guard covers every console method in
      process; this checks what the platform itself prints.
- [ ] **Caching through the CDN.** A private page answers `Cache-Control: private, no-store` (or
      Next.js's `private, no-cache, no-store`) through the platform's CDN, and a second request
      from another session never receives the first one's page.
- [ ] **Headers through the CDN.** The Content-Security-Policy with a fresh nonce per page
      response, `X-Content-Type-Options`, `Referrer-Policy`, `X-Frame-Options`,
      `Strict-Transport-Security`, `Cross-Origin-Opener-Policy`, and `Permissions-Policy` (the
      last three added in WP10) arrive, and the pages work under them in a browser (checked
      locally on a production build in WP9).
- [ ] **Session cookie.** `__Host-portfolytics_session` is set `Secure`, `HttpOnly`,
      `SameSite=Lax`, path `/`, and sign-out deletes the session row.
- [ ] **Database history retention** (second review, privacy-model correction 1). A deleted
      session row lives on in the provider's point-in-time restore (and its backups) until that
      history expires; with the cookie and `AUTH_SECRET` it still yields the data key. Set Neon's
      history retention (the restore window) as short as recovery from an operator mistake
      allows, record the value here and in `docs/DEPLOYMENT.md`, and keep any `pg_dump` backup
      under the same rule.

**7a outcome (2026-11-28): configuration ready; deployment waits for the owner.** Everything
the repository needs for Vercel and Neon is built, and `docs/DEPLOYMENT.md` is the owner's
runbook: what is verified from documentation, what was verified locally, and what only the
first deployment can confirm. Nothing was deployed and no cloud resource was created or
contacted. 1,062 unit tests and 312 Postgres integration tests pass (from 1,008 and 311);
typecheck, lint, and a production build with no environment set are clean. No expected figure
in any test changed.

- **Connections.** The application uses Neon's pooled connection (`DATABASE_URL`); migrations
  use the direct one (`DIRECT_DATABASE_URL`, or the Neon integration's `DATABASE_URL_UNPOOLED`).
  Nothing uses what a transaction-mode pooler cannot keep:
  - the serializable commit, rollback, and discard are interactive transactions;
  - the account repository's `FOR UPDATE` locks rows inside a transaction;
  - the build lease is one conditional upsert;
  - raw queries are single statements.

  The whole integration suite (312 tests) passes through PgBouncer 1.26 in transaction mode with
  Neon's published settings. A local `next start` through it ran sign-in, a 20,000-row upload
  and commit, recompute, the export, and the cron. The Prisma generator also targets
  `rhel-openssl-3.0.x` (Vercel's runtime), and the build traces that engine into every
  function.
- **Migrations on deploy.** `npm run vercel-build` runs `scripts/deploy-migrations.ts check`,
  the build, then `apply`. The gate (`src/lib/deploy/migration-gate.ts`) migrates only a
  database it can identify through `PRODUCTION_DATABASE_HOST`:
  - production only on that host, over a direct connection;
  - a preview only on its own database, never production;
  - a preview with no database is skipped; anything it cannot tell is refused.

  Prisma's output is redacted. A failed migration fails the build, so no deployment is created.
  A running preview whose `DATABASE_URL` is the production database refuses to start.
- **Squashed `init`.** One migration (`20261130000000_init`): the generated schema plus the
  seed rows (four benchmark listings, four benchmarks, the institution catalogue). `heldOutCount`
  is in the schema.
  - Dropped: the guards against plaintext or keyless rows, the rewrites of existing rows (market
    links, debug windows, the snapshot reset, catalogue pruning), and the long-gone valuation-run
    partial index.
  - On empty databases, pg_dump of the old chain and of the new init differ only in column
    order within tables, and the seed rows are identical.
  - `prisma migrate diff --from-url <migrated> --to-schema-datamodel` reports no difference.
  - The full integration suite passes on it, directly and through the pooler.
- **Durations** (`maxDuration` per route; Hobby's maximum with Fluid compute is 300 s):
  - 300 s: the cron, the commit, the rollback, and the export.
  - 180 s: the discard.
  - 120 s: the preview, recompute, and prepare.

  Each is derived from the code's own limits (four serializable attempts of 5 + 30 s, the 10 s
  backfill, the prepare step (8 s then, 16 s since WP29), one provider request of 32.5 s, a rebuild allowance), and
  `src/lib/deploy/__tests__/platform-config.test.ts` checks them.

  Measured at 20,000 rows on the development host: preview 7.2 s, commit 15.7 s, forced rebuild
  5.4 s; through `next start`, the commit with backfill and rebuild took 16.4 s. Under heavy host
  load (average 7.7 on 4 CPUs) one commit attempt passed its own 30 s transaction and was refused
  safely. The runbook has the owner time it on Vercel and lower `MAX_STATEMENT_ROWS` if it takes
  more than about 20 s.
- **Daily cron** at 05:00 UTC (Hobby: once a day, within the hour). The cron's budget rises
  from 45 s to 210 s (`CRON_BUDGET_MS`): providers are paced 1.5 s apart, so 45 s refreshed
  about 20 listings a run, and one run a day must cover a whole portfolio (about 135 now). A
  missed run delays a day's closes until the next run; nothing is lost.
- **Streamed export.** `GET /api/export` streams `streamUserExport`: the ledger, each batch's
  rows, and the evidence a page at a time, the uploads one at a time. The text is byte for byte
  what the buffered export gave. It keeps the same same-origin refusal and `private, no-store`,
  checks the session before the response starts, and logs a mid-stream failure as `safeError`
  only. Local measurement on a 63 MB export: about 75 MB of heap growth, against 275 MB
  buffered. Through `next start`, a 49.7 MB export arrived with chunked transfer encoding.
- **Limits against the platform** (`docs/DEPLOYMENT.md` section 13):
  - The upload cap (4 MiB + 64 KiB) is under the 4.5 MB request limit: unchanged.
  - The commit route answered the whole batch (about 20 MB at 20,000 rows), above the 4.5 MB
    buffered-response limit, so a commit that stood would have looked failed. The commit and
    rollback routes now answer `importBatchOutcome` (about 300 bytes) and the form reads it.
  - next.config's unreachable 8 MB server-action body limit is gone (no server actions exist).
  - Memory: peak about 950 MB for a 20,000-row preview, 700 MB for its commit; Hobby's 2 GB is
    fixed. Scrypt takes 128 MiB per derivation, at most three at once per instance.
  - `MAX_STATEMENT_ROWS` is unchanged; no documented limit requires a change, and the runbook
    says when to lower it.
- **Environment.** `src/lib/env.ts` refuses to start a production server when:
  - `AUTH_SECRET` or `CRON_SECRET` is missing, short, a published default or placeholder, or
    the two are equal;
  - `DATABASE_URL` or `APP_URL` is unset, or `APP_URL` is not https outside localhost;
  - demo data is on;
  - a preview's database is the production database.

  It checks at module load and in `register()`, and is skipped during `next build`; messages
  name variables only. `.env.example` lists every variable.
- **Deviations from this plan:**
  - The cron budget changed (above).
  - The commit and rollback answers changed shape (above).
  - `maxDuration` is set in each route rather than in `vercel.json` (the Next.js route segment
    config, which the build records in its functions manifest).
  - Additions: `PRODUCTION_DATABASE_HOST` and the migration gate, `DATABASE_URL_UNPOOLED` as an
    alternative name, `LEDGER_TRANSACTION_LIMITS` (the literals it replaces are unchanged),
    paged repository readers (`pageLedger`, `pageImportRows`, `pageSnapshotSets`,
    `listRawPayloadIds`, `listImportBatches({ oldestFirst })`), and
    `scripts/synthetic-statement.ts` for the first-deployment checks.
  - `listRawPayloadsWithContent` and `listImportBatchesWithRows` were removed with their only
    caller.
- **Tests rewritten** (no assertion weakened):
  - The export route test mocks `streamUserExport` and reads the streamed body.
  - The export integration test reads the stream and adds a same-text-at-every-page-size case.
  - The import route tests expect the bounded outcome (with a case proving rows and the summary
    stay out).
  - The import form test mocks the new commit answer.
- **Not done here** (needs a deployment; the runbook's section 5 says how): the five checklist
  items above, Yahoo from Vercel's addresses, the commit time and memory on Vercel's hardware,
  the `Origin` check behind the platform's proxy, and Neon's branch per preview. Section 13
  ends with the list of facts to confirm.

**First deployment, 2026-12-03** (Hobby plan, the database through the Marketplace, the
platform's default domain; made by the lead at the owner's request). Results of the runbook's
section 5 checks on production, with the owner's own account:

- **Confirmed.** The build log shows the migration gate's decision and applies the pending
  migrations (check 1); health (2); the session cookie is `Secure`, `HttpOnly`, `SameSite=Lax`,
  path `/`, host-only, and sign-out clears it and a private page then redirects to sign-in (3);
  a signed-in page arrives `private, no-store` and uncached, with the security headers and a
  nonce that differs per request (4, 5); API answers are `private, no-store` (6); a mutating
  request from the production domain is allowed and one from another origin is refused (7,
  production only); the cron route answers 401 without its secret (8, in part). Every page was
  opened in a real browser, signed in through the form, with no console error and no CSP
  violation; the browser warns once that it does not know the `bluetooth` feature in
  `Permissions-Policy`, which is harmless.
- **Confirmed, and it was the open question:** the price and identifier providers answer from
  the platform's addresses. The app's own preparation step resolved listings there with no
  failure and no rate limit, and rebuilt the valuation there in well under its time limit.
  Prisma works through the pooler for every route used.
- **Not done yet:** the cron run by hand and its first scheduled run (8; the production cron
  secret is held only by the platform); the streamed export above 4.5 MB and the commit time at
  the row cap (9, 10; they need a canary user and a synthetic file); the platform logging
  canary and a preview with its own database branch (11; section 12); that the rate-limit rule,
  published by the owner on 2026-12-04, answers 429 (12); a second user to confirm no page is
  shared (4). Statements were loaded by the script loaders, so the upload form has not been
  used on the platform.
- **Git integration** is not connected, so deployments are made from the command line. It
  cannot be connected as things stand, public repository or not: Vercel connects a repository
  owned by a personal GitHub account only for that account's owner, never for a collaborator,
  and the hosting account is a collaborator. Pushing to GitHub therefore deploys nothing. At the
  owner's choice (2026-12-04) a Deploy workflow in GitHub Actions deploys a commit of `main` that
  passed CI when it is started by hand or by a `deploy-*` tag, never on a push
  (`docs/DEPLOYMENT.md` "Deploying from GitHub Actions").
- Each migration since has been additive and applied in the build of the deployment that
  carried it.

## WP8: security review and hardening

An independent review of WP2, WP4, and WP5 before the first deploy: key handling, the
envelope and AAD, session and cookie handling, recovery, throttling, every place plaintext
could persist or leak (logs, errors, caches, URLs, responses, module state), and whether the
guardrail tests would actually catch a regression. Findings are fixed or recorded here with
a reason.

## WP9: fixes from the security review

The review is `docs/reviews/2026-11-28-security-review.md`. Its verdict: the cryptographic
core keeps the promise and nothing blocks a private deployment; five findings must be fixed
before public sign-up. All thirteen are addressed here except where a ruling says otherwise.
Finding numbers are the review's.

| # | Ruling |
|---|---|
| 1 | Fix. A shared market link stores only what is not derived from a user: status, method, listing, provider hints, and a pass or fail flag. Cross-check figures go back in the response of the request that ran them and nowhere else. No candidate detail holds ledger dates or trade currencies. The cross-check's FX request starts at the instrument's `neededFrom`. |
| 2 | Fix. No shared catalogue row carries a timestamp finer than a day that an import can set: drop or truncate `updatedAt` and `checkedAt` on `Instrument`, `InstrumentAlias`, `InstrumentMarketLink`, and `Institution`. Shared `Institution` rows come only from the seeded catalogue; an import never creates one, and a user-supplied institution name lives only in the sealed account payload. Fetch-audit and listing times stay exact and the privacy model says so. |
| 3 | Fix. Settings gains "issue a new recovery code": it re-checks the password (the password-change throttle lane), re-wraps the data key under a new code with a conditional update, and shows the code once. Sign-up and recovery ask the user to type part of the code back before continuing. |
| 4 | Fix. A user is valued from a shared link only after their own priced trades pass the cross-check in their own request; a failure makes it an estimate for that user with a valuation issue, never a market price. Candidates from a strong identifier (ISIN, FIGI) are tried before a symbol the file supplied. |
| 5 | Fix what code can: a small in-process cap on concurrent scrypt derivations that answers 429 when full, error handling on the health route, and a size check of its own on the preview route. The platform rate limits (sign-in, sign-up, recovery, and the heavy signed-in routes, per address or per user) go on WP7's checklist. |
| 6 | Fix. Log id fields are an allow-list of keys whose values must be shaped like the ids the system makes; catalogue instrument ids are not loggable; an error `code` is accepted only in known shapes. |
| 7 | Fix the guard to cover every function-valued property of the console. The two platform checks (a canary error from a page, a route, and an unawaited rejection read back from the platform's log; `Cache-Control` through the CDN) go on WP7's checklist. |
| 8 | Fix. The debug window carries a keyed tag over the user id and end time, verified where the keys are in hand, and a window ending more than 120 minutes ahead is refused. |
| 9 | Fix the session. The cookie carries a random session key and a session id; the data key is stored wrapped under that session key in a `Session` row (a new wrap purpose with its own regression vector). Sign-out deletes the row, so it really ends that session; sign-out everywhere, a password change, and recovery delete all of the user's rows. Expired rows are swept at sign-in and by the daily cron. Rotating the data key at recovery is not built; the privacy model says what that leaves open. |
| 10 | Fix three: read the ledger in order of trade date then id (ids are monotonic and bound by the additional authenticated data), with no expected figure changing; keep an authenticated copy of the valuation fingerprint in the sealed meta; at sign-in, check the stored public key against the one derived from the unwrapped private key. Record the rest in the privacy model's "Integrity". |
| 11 | Fix. The export answers only a same-origin request, and the application sends a Content-Security-Policy, `X-Content-Type-Options`, a frame-ancestors rule, and a `Referrer-Policy`. |
| 12 | Fix. URLs and route parameters address an instrument by the user's own instrument token, resolved in the request; no catalogue instrument id appears in a path or query string. |
| 13 | Fix. Stored money text is accepted only as `-?\d+(\.\d{1,12})?` in both modes of the exact sum, and the JSON fast check refuses an own `__proto__` key. |

Also in this package:

- **Guardrail gaps the review named.** A manifest rule that every `Json` and free-text field of
  a shared model names its source (provider, operator, or derived from a user) and that none is
  derived from a user; an at-rest run with market data on and a provider that returns bars,
  asserting the shared rows hold no ratio and no date other than `neededFrom`; tamper cases
  generated from the manifest's authenticated-copy lists; route discovery by importing each
  route module and reading its exports.
- **`docs/PRIVACY_MODEL.md`** gets the review's nine corrections, each adjusted to what this
  package fixes.
- **Staged uploads.** A staged batch that was never committed can be discarded by its user
  (batch, rows, and raw payload). Nothing expires on its own.

The rules of every package apply: no expected figure changes, and every fix arrives with the
test that would have caught the finding.

**Outcome (2026-11-28).** Every ruling is built, each with the test that would have caught its
finding; the guardrail additions, the privacy-model corrections, and the staged-upload discard
are done. No expected figure in any ledger, valuation, analytics, reconciliation, or snapshot
test changed. 1,008 unit tests and 311 Postgres integration tests pass; typecheck, lint, and a
production build are clean, and the pages were checked in a browser under the new
Content-Security-Policy on a local production build. Page latency on the 50,000 position-day
portfolio did not regress (medians before, at host load 2.9 to 3.1 on 4 CPUs: overview 395 ms,
performance 500, diversification 454 remeasured, holdings 277, holding detail 307; after, at
load 1.9 to 1.8: 351, 435, 402, 240, 342).

- **1** Shared links store status, method, listing, hints, `priceCheckPassed`, and fixed-text
  candidates; figures go back in the response only; the cross-check's FX request starts at the
  instrument's need less the 30-day lead every price request uses (not at `neededFrom` itself:
  the lead keeps early-January trades checkable, and the date is still derived only from the
  year). Test: `tests/integration/market-data-at-rest.test.ts`.
- **2** Catalogue rows carry day-granular times only (`Instrument` and `InstrumentMarketLink` lose
  `updatedAt`; `checkedAt`, `nextAttemptAt`, and `Institution.createdAt` are dates; the link's
  retry time was found exact by the new test and made a day too). Institutions come only from
  the seeded catalogue (a migration inserts it); a user-named broker lives only as the slug in
  the sealed account payload and is shown made readable, as the created row's name was.
- **3** `POST /api/auth/recovery-code` and Settings "New recovery code"; sign-up, recovery, and
  Settings ask for the code's last two groups back.
- **4** Every valuation cross-checks each market link against the valued user's own trades; a
  failure values that user from ledger prices with a `USER_PRICE_CHECK_FAILED` issue. Identifier
  candidates come first. Engine version 4.
- **5** In-process scrypt cap: two general slots plus one reserved for proven callers, at most
  250 ms of waiting and eight waiters, then 429 with `Retry-After: 1`. Health route errors
  answer 503. The preview route already had its own size check (WP6); tests now prove it.
  Platform rate limits are on WP7's checklist.
- **6** Log id allow-list with UUID or cuid values; error codes in known shapes only.
- **7** The console guard replaces every function-valued console property. Platform checks are on
  WP7's checklist.
- **8** The debug window's keyed tag (blind index domain `debug-window`); existing windows were
  closed by the migration.
- **9** `Session` rows: the cookie holds a session id and a random session key; the row holds the
  data key wrapped under it (`data-key:session`). Existing cookies stop working on deploy.
- **10** Ledger order is trade date then id (a probe across the whole integration suite found no
  row that moved); the valuation meta seals a copy of the fingerprint; sign-in and recovery
  check the public key.
- **11** The export answers only `Sec-Fetch-Site: same-origin`; a nonce CSP with
  `'strict-dynamic'`, nosniff, `Referrer-Policy: same-origin`, and `X-Frame-Options: DENY`.
- **12** Instrument tokens (the user's instrument blind index) in every path and query; the
  admin link route takes the instrument in the body.
- **13** Exact-sum text and the JSON fast check.

What WP9 did not change: rotating the data key at recovery (the privacy model says what that
leaves open), detection of deleted or restored rows, and integrity of shared reference data and
preferences. Existing sessions end when WP9 is deployed (the cookie format changed).

## WP10: fixes from the second review pass

The second pass is `docs/reviews/2026-11-28-security-review-2.md`. It found all thirteen
earlier findings closed and nothing that lets anyone read another user's sealed data, and it
added eleven findings. Two of them are correctness faults in the new statement formats that
put a wrong figure in a ledger with no self-check to notice; those come first. Finding numbers
are the second report's.

| # | Ruling |
|---|---|
| 4 | Fix first. Rows without a file id are numbered among rows that share exactly the facts the import identity hashes (the day, not the instant), so two equal movements on one day are occurrences 1 and 2. The preview classifies collisions within a file exactly as the commit will, and a test asserts, for every fixture, that the commit's counts equal the preview's when nothing else changed. |
| 5 | Fix with 4. A cell whose sign contradicts the direction its action implies holds the row out with that reason; nothing is flipped. Interest in the generic format keeps its own sign. |
| 10 | Fix all of it, because each item can put a wrong figure in a ledger silently. A file with any slash date that is impossible day-first is refused as ambiguous. The Interactive Brokers time zone is an explicit option shown in the preview, not a silent assumption. A row whose cell count differs from the header's is held out. The amount's currency is never guessed from the price's: use the account's, or hold the row out when they differ. `GBp` means pence. Two columns matching one field refuse the file instead of falling back. A quantity or price with more than twelve places holds its row out instead of rounding. |
| 1 | Fix. Count line breaks in the inflated text before storing or parsing and refuse above ten times the row limit; give the CSV parser a record limit as a second defence; refuse on the row limit before the raw payload is stored where it can be known. |
| 2 | Fix. A strong identifier the catalogue does not know creates a new instrument even when its bare symbol matches another row; the symbol alias stays with the row that has it. A contradiction remains only for a broker's own instrument id naming a different strong identifier. A test imports one ticker with two identifiers as two users. |
| 3 | Fix. Formats validate at their boundary and hold out otherwise: a symbol of ticker shape, an ISIN of twelve characters with a valid check digit, a name of bounded length. `description` is not a name. A catalogue row prefers the identifier provider's name when one exists. Nothing that fails validation is sent to a provider or stored in a shared table. |
| Earlier 4, remaining gap | Fix. For an instrument with a strong identifier, the shared listing comes from the identifier provider's answer alone; a symbol from a file is a candidate only when no identifier candidate exists, and no user's prices can make an identifier candidate lose to a file's symbol. A user with no priced trade in an instrument whose link someone else resolved is still valued from it, with an information-level issue saying the price was not checked against their own trades. Trading 212 rows keep the quoted price with its own currency (a price currency on the canonical row and in the sealed payload), and price anchors and the cross-check use it, so foreign shares in a sterling account can be checked. No existing expected figure changes. |
| 6 | Fix. A session row is created in a transaction that locks the user row and refuses when the epoch is not the one in the cookie; a request refused for a stale epoch deletes its row. A test overlaps a sign-in with each ending. |
| 7 | Fix. Search text lives in component state and session storage, never in a URL. |
| 8 | Fix. The Imports page lists failed and unbatched uploads with a delete; discard takes a staged batch of any age; rollback refuses a batch that was never committed; a per-user cap on stored upload bytes and on staged batches. |
| 9 | Fix. One derivation in flight per user in the trusted lane, with its own short waiting list; at most twenty live session rows per user, oldest deleted first. The platform rate limits stay the real control. |
| 11 | Fix all four: production refuses to start with the default `APP_URL` (done in WP7a; confirm); `Strict-Transport-Security`, `Cross-Origin-Opener-Policy`, and `Permissions-Policy` headers; the unused server-action body limit removed (done in WP7a; confirm); the four import routes log `safeError` with the user id for a 5xx outcome. |

`docs/PRIVACY_MODEL.md` gets the second report's eight corrections, each adjusted to what this
package fixes. The provider's history retention (a deleted session row lives on in
point-in-time restore until it expires) goes on WP7's checklist.

The rules of every package apply: no existing expected figure changes, and every fix arrives
with the test that would have caught the finding.

**Outcome (2026-11-28): done.** Every ruling is implemented, each with a test that fails on the
previous code for the reason the report gives. 1,103 unit tests and 335 Postgres integration
tests pass (from 1,062 and 312); typecheck, lint, and a production build are clean. No expected
figure in any ledger, valuation, analytics, reconciliation, or snapshot test changed. No new
dependency and no schema migration (the one new stored field, a transaction's price currency,
lives in the sealed payload). Commits `db18b6d` to `b97f644`.

- **4.** Rows without a file id are numbered by `identityFacts` (exactly what the import identity
  hashes, so the day, not the instant: `numberOccurrences`), and a preview classifies a row that
  repeats an earlier row of its batch as the commit will. The statement-upload suite commits every
  fixture and asserts the commit's counts equal the preview's, first time and again.
  **Identity change:** a row without a file id keeps its identity unless its old number differed
  (rows equal but for their time of day on one day, or rows the old count lumped together though
  their identities differed). Rather than emulate the old numbering, summary version 2 marks
  batches staged under the new rules, and a Trading 212 or generic file is refused (409, nothing
  stored) for an account holding a committed version-1 import of those formats until it is rolled
  back and its file imported again; a re-import is then exact. Interactive Brokers identities
  did not change.
- **5.** A sign that contradicts the action holds the row out (generic and Trading 212); interest
  keeps its sign; an outflow written positive is cash out only when the file writes every outflow
  that way (noted); generic actions that refund or reverse are held out as corrections.
- **10.** Month-first slash dates refuse the file; an Interactive Brokers time zone option
  (default US Eastern, stated in the preview, recorded in the summary, compared with the account's
  earlier statements); rows with the wrong cell count held out (all three formats); a generic
  amount's currency is its own column's or the account's, never the price's; `GBp` is pence; two
  columns for one field refuse the file; more than twelve decimal places holds the row out.
- **1.** Line breaks are counted before anything is stored or parsed (cap 200,000, ten times the
  row limit); both parsers stop one record past it and keep no per-record `info`; the format runs
  in memory before the raw payload is written, so the row limit refuses before storing.
- **2.** An unknown strong identifier makes a new instrument even when its bare symbol is
  another's; the new instrument takes only unowned aliases. A catalogue broker's own alias for
  another instrument stays a contradiction (this keeps the single-user test of a Trading 212
  ticker naming an instrument without that ISIN), so the two-user blocking remains for Trading 212
  tickers and Interactive Brokers contract ids; generic rows no longer claim a broker-scoped alias.
- **3.** `src/lib/ledger/identifiers.ts` shapes (ticker, ISIN check digit, FIGI, name ≤ 120);
  formats hold out, the catalogue refuses, resolution sends only valid shapes; `description` is
  not a name; a catalogue row takes the identifier provider's name once resolved (OpenFIGI names
  are terse capitals, which users now see). Synthetic ISINs in fixtures and tests were given
  valid check digits.
- **Earlier 4.** Identifier candidates alone when OpenFIGI answers with any; none while it cannot
  answer (retried after a day); `PRICE_NOT_CHECKED` (info) for a link no trade of the user's could
  check; Trading 212 foreign quoted prices kept with `priceCurrency` and read only by the price
  anchors and the cross-check (the loader gives every other reader no price for such a row).
  Valuation engine version 5.
- **6, 9.** Session rows are created under a `FOR SHARE` lock on the user's epoch; a stale-epoch
  request deletes its row; at most twenty live rows. One trusted scrypt derivation per account,
  trusted waiting list of four (one per account).
- **7.** The Holdings search lives in component state and session storage only.
- **8.** The Imports page lists every staged preview and every unimported upload with discard or
  delete (`POST /api/uploads/[id]/delete`); rollback refuses a staged batch; caps of 512 MB of
  stored upload text and 25 staged previews per user.
- **11.** HSTS, COOP, and Permissions-Policy; the APP_URL refusal and the removed server-action
  limit (WP7a) confirmed by tests; the import routes log `safeError` with the user id on 5xx.
- **Deviations:** findings 9 and 7 were committed in the order 6, 9, 7, 8, 11; the contradiction
  rule keeps every catalogue broker's alias (above); the candidate-order unit tests were rewritten
  because the ruling removes the file symbol when an identifier candidate exists.

## Status review, 2026-12-03

Nothing in this repository changed between 2026-11-28 and this review. On `main` that day:
typecheck and lint clean, 1,103 unit tests and 335 Postgres integration tests pass. `main` was
pushed to the owner's private GitHub repository the same day.

**What blocks a deployment**

- **Dependencies.** `npm audit --omit=dev` reports twelve advisories, one critical in Next.js
  (installed 16.2.6; fixed from 16.4.5). The others are in zod 3, csv-parse 5, and transitive
  packages. The fix is the upgrade the predecessor already made: Next.js 16.5, zod 4,
  csv-parse 7, Prisma 6.19 (keep `prisma` and `@prisma/client` on one version). zod 4 is a
  breaking change for the payload codec's types and every schema.

**What the predecessor gained after the import that this repository lacks**

- **Time-weighted return times a withdrawal at the end of its day.** Taken out at the start, a
  full sale at a fraction below the previous close reads as a return of -100% and zeroes every
  chain through that day. This is a correctness fault here today.
- **A fund's price listing found by its ISIN.** An unlisted (mutual) fund has no ticker a price
  provider knows; the provider files it under its own code, which only a search for the ISIN
  finds. Instruments here already carry an ISIN and OpenFIGI is asked by ISIN, but the price
  provider's ISIN search is missing, so such a fund gets no price.
- **Interactive Brokers statements: every kind of row.** Renames and other corporate actions,
  mutual funds, options, stamp tax, and the check that one statement follows from the last.
- **Importers for other sources:** Charles Schwab (brokerage and equity award exports read
  together), Hargreaves Lansdown transaction history, Aviva pension statements (PDF) and trade
  confirmations, and the Snowball importer's cutoff and switch rules. They are scripts driven by
  a per-account profile (what the files lack: fund names, an opening position, and the closing
  units and cash the files must add up to).
- **Switches and charge sales in an account that pays nothing out** (no deposit or withdrawal
  for a switch; a charge sale is a fee).
- **Transfers between the user's own accounts.** A recorded link between a withdrawal and a
  deposit; analytics leave the pair out of money in and out when both accounts are in scope.
- **Broker positions and cash recorded as evidence from a file,** keyed by ISIN, FIGI, or symbol.

**Checked against real exports** (kept outside the repository, read offline; no figure is
recorded here):

- Trading 212 history exports: every file is recognised and read. The rows held out, each with
  its reason, are transfers in, a result adjustment, and stock splits. They need correction
  batches. The export states no balances, so it has no self-check.
- Interactive Brokers activity statements: a statement with only stock and ETF trades passes its
  self-check. The format does not yet read option trades, mutual-fund positions, the
  "Collateral for Customer Borrowing" section, or corporate actions; it holds those rows out,
  and a statement that has any of them then fails its self-check. Nothing was read wrongly.

**Order of work** (approved by the owner on 2026-12-03; packages WP11 to WP21 in the status table):

1. Dependency upgrade.
2. The time-weighted return fix and the ISIN price search.
3. Interactive Brokers: the predecessor's row coverage, merged with this repository's
   no-guessing rules.
4. The other importers as vault scripts (`unlockScriptVault`), with internal cash and transfer
   links. Scripts first because a statement set needs several files and a profile, which the
   upload form does not take yet; a PDF statement also needs a text extractor that runs on the
   host platform.
5. Load the owner's statements into a local instance and compare every account's holdings, cash,
   money in and out, and returns with the predecessor's. This is the acceptance test of both the
   importers and the encrypted ledger.
6. Publication: a licence, a contributing guide (how to add a format, synthetic data only), a
   security-report address, and continuous integration.
7. Deployment (WP7), with invite sign-up.

## Open questions for the owner

None. The first deployment was made on 2026-12-03 at the owner's request, and the owner made
the repository public on 2026-12-04.

## WP11: dependency upgrade (done 2026-12-03)

`npm audit --omit=dev` reports no advisory (twelve before, one critical). Next.js 16.5.0, zod
4.6.7, csv-parse 7.0.3, `prisma` and `@prisma/client` 6.19.3, with `effect` and `deepmerge-ts`
overridden to patched versions for Prisma's config loader. 1,103 unit and 335 Postgres tests
pass; one test changed (zod 4's name for an issue code); no expected figure moved.

- Where zod 4 accepts or rejects differently from zod 3, `src/lib/zod-compat.ts` keeps zod 3's
  behaviour (`zInteger`, `zIsoDateTime`, `zUrlString`), checked by running both versions over
  the same inputs. The valuation snapshot's JSON schema still accepts infinities.
- One deliberate difference: a class instance inside a JSON record is now refused (zod 3 copied
  its enumerable properties). No caller passes one.
- zod's default English messages changed; `readJsonBody` returns the first to the client, so a
  malformed request reads differently. What is accepted is unchanged.
- csv-parse 5 and 7 gave identical output and errors on the option sets the code uses.
- Three advisories remain in development dependencies only (under vitest 3; the fix is vitest 4).
- Not checked: whether the three Edge Runtime build warnings about `process` predate the
  upgrade; decoding a payload actually stored by the old build (the codec's byte tests and the
  crypto vectors pass unchanged).

## WP12: time-weighted return timing and the ISIN price search (done 2026-12-03)

- **Time-weighted return.** `dayFactor` in `src/lib/analytics/math/twr.ts` is the one
  daily-return formula: money in counts from the start of its day, money out at the end, and a
  day with no positive base has no return. Every chain goes through it. Before, a withdrawal
  was taken off the day's base, so the day an account was sold down and paid out read as a
  total loss.
- **Resolution order.** Candidates for an instrument's price listing are tried in the order of
  `candidateSymbols` in `src/lib/market-data/resolution.ts`: the fund matches of Yahoo's ISIN
  search, then OpenFIGI's listings (by FIGI or ISIN), then the search's listed matches. The
  file's own symbol is tried only when none of those exist and neither provider failed, which
  is stricter than before: a ticker is never preferred to an identifier.
- The search is sent only for an ISIN whose check digit agrees, to the host
  `YAHOO_CHART_BASE_URL` names. A failed search or a failed OpenFIGI call retries the next day;
  a rate-limited search stops the run. It adds one request per instrument that has an ISIN,
  inside the same time budgets as before.
- Not checked in this package: Yahoo's live search response (no request was made; WP19 does),
  and whether Yahoo answers from the hosting platform's addresses.

## WP13: Interactive Brokers statements, every kind of row (done 2026-12-03)

The format now reads what the earlier one held out, and a statement that holds nothing out
reproduces its own ending cash and positions. See `docs/importers/interactive-brokers.md`.

- **Instruments are keyed by the broker's contract id,** so a renamed ticker and a changed
  CUSIP or ISIN stay one instrument. An identifier change with one side missing or unequal
  quantities is held out.
- **Mutual funds** are read like stocks and named by ISIN; a fund order has no time and is
  dated at midnight in the statement's zone.
- **Options** are a `BUY` or `SELL` of contracts times multiplier at the per-share price, in an
  instrument of their own named by contract id and description (never a ticker, so nothing is
  sent to a price provider). Expiry, exercise, and assignment are held out, including the stock
  trade they produce; an option whose multiplier the statement does not give is held out.
- **A split** becomes a `SPLIT` row only when its quantity agrees with the holding and the
  stated ratio. Other corporate actions are held out.
- **A transaction fee** is matched to its trade by symbol and time; one that cannot be matched
  is held out and the commission kept whole.
- **A chain check** (`checkIbkrStatementChain`, and `scripts/check-ibkr-statement.ts` with
  several files) reports gaps, overlaps, a statement lying inside another, and an opening that
  is not the last closing. The upload flow warns of the same when a statement does not open
  where the account's previous committed statement ended; it is a warning, not a refusal.
- A statement committed before this package that has transaction-fee rows shows conflicts on
  fees and taxes if uploaded again: roll it back and import it again.

## WP15 to WP17: script importers for sources that need a profile (done 2026-12-03)

Charles Schwab (`docs/importers/schwab.md`), Hargreaves Lansdown
(`docs/importers/hargreaves-lansdown.md`), and Aviva workplace pension statements
(`docs/importers/aviva-pension.md`). Each cannot be read from the file alone: it needs fund
names, an opening or closing position, or which of two accounts a row belongs to. Those facts
go in a profile the account holder writes once and keeps outside the repository.

- Each has a pure library (reader, profile schema, offline check) and a loader with three
  modes: offline, a read-only check against the user's ledger, and `--commit`. A commit stores
  the exact input as a raw payload first, then one batch per file, then compares the ledger's
  units and cash with what the source or the profile says the account holds. A re-run adds
  nothing; a newer file adds only its rows.
- **Schwab:** a vest is a deposit plus a purchase on the vest date at the fair market value
  the award export states. Tax taken in cash on a vest comes off that vest's deposit and
  writes no row; the account's cash is short by it until the shares are sold. Dividends are
  recorded before tax, with the tax as its own row.
- **Hargreaves Lansdown:** the account opens with one deposit and a purchase of each fund held
  before the first file, at that day's price; after that nothing is deposited or withdrawn
  unless the history says so. Unit rebates are dividends on the fund.
- **Aviva:** the statement's text (from `pdftotext -layout`, a host program the loaders use and
  the app never does) is the raw payload; the PDF is not stored. Statements must chain from
  the plan's opening.
- **A profile's institution must be in the catalogue.** A loader never adds an institution.
- **Broker positions and cash from a file** (`docs/importers/broker-snapshot-file.md`) records
  what a broker's site shows as reconciliation evidence, through the same path as the app's
  manual evidence form. That form's schema now also accepts a position named by ISIN, FIGI, or
  symbol, resolved only among instruments the user has traded or evidenced.
- `scripts/import-statement.ts` runs files of an upload format from the command line, and
  `scripts/import-corrections.ts --new-instruments` lets a correction add an instrument the
  catalogue lacks when the row names it by ISIN or FIGI (shares that arrived by an in-kind
  transfer and were never traded in a statement).

## WP14: transfers between the user's own accounts (done 2026-12-03)

Money moved from one of a user's accounts to another is a withdrawal in the first and a deposit
in the second. Each is right for its own account; with both in view it is neither money in nor
money out. The app now suggests such pairs and the user approves them
(`docs/ARCHITECTURE.md` "Transfers Between The User's Own Accounts").

- **Detection** runs in the valuation build and on the Reconciliation page: a withdrawal and a
  deposit of the same amount and currency, in different accounts, at most four days apart.
  Every candidate is listed; each row has one preferred pair. The Overview and the answer to an
  import commit say how many pairs wait for review.
- **Decisions** (link, or "not a transfer") are a sealed model with per-user blind indexes, so
  one row can be an end of only one link. A decision names rows by account and `dedupKey`, so
  it survives a rollback and re-import. A link that no longer holds is ignored with a reason.
- **Analytics** take a linked pair out of deposits and withdrawals only when both accounts are
  in scope. Money in transit stays in value; a difference between the two legs in the base
  currency counts as an FX effect. The page says how much moved between the accounts in view.
- `scripts/transfer-links.ts` does the same from the host.
- Limits: a dismissal cannot be undone in the app (the pair can still be linked from the
  script); per-account rows do not show money in transit; the "to review" count is of
  preferred pairs, not of every candidate.
- Tests: 34 unit tests and a ten-case Postgres suite through real imports, plus transfer cases
  in the vault guardrails, the export, and the log canary.

## WP18: internal cash, Snowball rules, and Aviva trade confirmations (done 2026-12-03)

- **Internal cash** (`src/lib/import/internal-cash.ts`): in a pension loaded from a source
  without a cash record, a fund switch named in the profile writes no deposit or withdrawal,
  and a sale up to the profile's limit is a charge (a `SELL` then a `FEE`). A larger sale that
  is not in a named switch stops the import.
- **Snowball** (`docs/importers/snowball.md`): per-profile cutoffs, so rows a better source
  now covers are held out; kept dividends without a holding; a pension's internal cash; an
  offline check; and a loader through the vault that stores the raw file first.
- **Aviva trade confirmations** (`docs/importers/aviva-trade-confirmations.md`): reads the
  confirmations, or a transcribed transaction history, for months no yearly statement covers,
  matches each trade against the plan's ledger rows, and loads only the rest.
- Both loaders refuse a profile whose institution is not in the catalogue, and both are
  stricter than what they were ported from about decimal places and identifiers.
- Limits: any sale up to the charge limit that is not in a named switch is taken as a charge;
  a switch whose legs come from two sources is not balanced across them; a history trade in a
  fund whose profile entry gives no settlement lag is refused.
- Tests: 40 new unit tests and two Postgres suites (nine cases) with a vault user.

## WP20: review of WP12 to WP18, and fixes (fixes done 2026-12-03)

Four correctness reviews by a separate model read the packages added since the second review:
the statement readers and script importers, the commit path they share, market-data
resolution, transfers between own accounts, and the Snowball and Aviva confirmation importers.
Every finding was fixed with a test that fails on the old code, or recorded below with a
reason. The fixes ran as six packages, each in its own worktree.

- **Interactive Brokers reader** (`docs/importers/interactive-brokers.md`). Statement text
  reaches the shared catalogue only in its shape: a contract id of digits, an exchange code, and
  an option named from its parts and never from its description. A trade is read only when its
  figures agree with each other (stated, the right sign, proceeds equal to quantity times
  price). A figure the statement does not state is never read as zero, so evidence and openings
  are complete only when stated. A position that goes below zero carries no cost into a later
  holding (stepper and valuation engine). A trade's identity is its contract id, time,
  quantity, and price; the statement summary is version 3, and an import staged under an
  earlier version must be rolled back before the account takes another file.
  One rule was added after the real statements were checked: the broker prints its rounding
  residue as a currency conversion of no quantity with proceeds of a billionth of a unit, and
  such a row with proceeds under a cent is imported as written.
- **Schwab, Hargreaves Lansdown, and Aviva statement readers.** A Schwab vest is valued from a
  vest of its own security, vest tax is paired by the delivery's value, every action has a
  required sign, and `expected` is compared as of its own date. Two Hargreaves Lansdown files'
  copies of one row must agree. An Aviva statement is checked trade by trade against its cash
  rows and against the rows as written. A row's time never depends on its position in the
  file. `pdf-text.ts` reads the file once, bounded in time and size, and passes it on standard
  input.
- **The loaders' commit path** (`src/lib/import/loader-commit.ts`). Every file of a loader run
  is staged, then all commit in one serializable transaction after the loader's check runs
  again inside it; a row that no longer classifies as the check saw refuses the whole run.
- **Market-data resolution.** Every candidate listing is tried, at most five per instrument,
  and the passing one closest to the trades wins; an unverified one is the last resort and
  never one only the search found. Provider text is shape-checked before a shared row stores
  it. After the acceptance run one rule was added: the instrument's own listing is kept over
  one that is closer by less than half a percentage point, because which of two venues' closes
  fell nearer is noise.
- **Transfers between own accounts.** A row is an end of at most one link in either role
  (`TransferLinkEnd`, a new additive migration), a pair holds one decision, and a decision is
  recorded under a lock on its rows' accounts. A build stores the fingerprint of the decisions
  it loaded. Foreign money in transit is valued at each day's rate and shown once, as its own
  cash line in combined breakdowns. Detection is indexed, not pair by pair. A link is shown as
  applied only when the stored build applied it to the very rows the ledger has now (WP24
  compares a digest of both legs).
- **Snowball and Aviva confirmations.** A confirmation is matched by its order reference
  first, then by fund, side, units, and value; an ambiguous match is refused, and a row never
  answers for two orders across runs. A named switch must be whole across the files and the
  ledger. A re-run under a changed profile is refused until the earlier batch is rolled back.
  The Snowball loader checks the whole account: stale rows, another source's rows in the
  file's period, and the holdings at the handoff.
- **Identities moved once, deliberately.** Interactive Brokers trade identities and Snowball
  row identities changed in these fixes, and several script importers' row times did. A
  database loaded before them must roll those imports back and load them again; nothing had
  been deployed with data.
- **Not changed:** the time-weighted return keeps its documented convention for a day with
  money both in and out (money in counts from the start of the day, money out at the end); a
  review preferred another convention, and neither is wrong. (Reconciliation compared
  evidence with present holdings here; since WP23 it compares each evidence set with the
  ledger as of that set's own day.)
- **Known limits.** An ISIN that OpenFIGI cannot map and whose only search match is a listing
  in a currency without a reference rate stays unresolved until an admin links it
  (`scripts/market-data.ts link`); the file's own ticker is not tried in its place. With a
  single trade to compare, the closest of two venues can still be the less liquid one.

## WP22: one security, one instrument across brokers (done 2026-12-03)

A rehearsal found the same share catalogued two or three times when it was held at several
brokers, because each importer named it with different identifiers. Each copy was priced
separately and shown separately.

- Interactive Brokers stocks and ETFs now carry the ISIN the statement states, and a Schwab
  profile may give one. With the same ISIN from two sources, the second import resolves to the
  first's instrument in any order and attaches its own alias.
- A broker's contract id is authoritative within its broker; an ISIN or FIGI that names another
  instrument contradicts it and the import refuses. A ticker reused by a different contract is a
  new instrument. An instrument with nothing to find it by is refused.
- Every field of an instrument's identity is checked at the catalogue's write boundary
  (`checkInstrumentIdentity`), including FIGI and CUSIP check digits and every alias.
- A correction file's identities are checked before any row is classified, and
  `--new-instruments` needs a valid ISIN or FIGI.
- Row import identities did not move (`row-identity-pins.test.ts`).
- Limit: instruments already twinned in a database are not merged by an import, and an
  Interactive Brokers import of such a share refuses until they are.

## WP19: acceptance against the predecessor (done 2026-12-03)

The owner's statements were loaded through the vault by the script loaders, first into fresh
local databases and then into the deployed instance, and compared with the predecessor's ledger
account by account: rows by type and currency, holdings, cash, money in and out, value, and
money-weighted and time-weighted returns. The files, the profiles, the comparison scripts, and
every figure stay outside this repository.

- **Ledger.** Every account's rows equal the predecessor's by type, count, and amount, with
  three kinds of difference, each understood: the predecessor has later rows from a live feed
  that no export here covers yet; two opening or vest values differ by a hundredth of a
  currency unit where this repository keeps the exact figure; and a security held on two lines
  of one exchange is one instrument here (WP22) and two there.
- **Analytics.** Deposits, withdrawals, net invested, and both returns agree for every account.
  Value differs only where a fund held on a line quoted in one currency is priced from that
  line here and from another currency's line there.
- **Stable identities.** Running every loader again over a loaded database wrote nothing. A
  fresh load with the final code gave a ledger identical to the deployed one.
- **Found by the run and fixed:** the same share catalogued once per broker (WP22); a broker's
  rounding residue printed as a currency conversion (WP20); reference rates never fetched for
  dates before the first stored one, and a listing whose choice depended on whether rates were
  stored yet (WP23); a statement that prints a fund under a shorter name on its cash rows,
  which now asks for that name in the profile (WP24).
- **Linked by hand:** an instrument for which no listing passes the trade-price check is
  linked by an admin (`scripts/market-data.ts link`). The run needed this for two instruments.
- **Not covered:** the upload form with the owner's files (every load ran from the scripts),
  and any source other than the owner's.

## WP23: fixes from the re-check of WP20 (done 2026-12-03)

Two further reviews by the separate model read WP20's fixes. Their findings were fixed in five
packages, each in its own worktree, each fix with a test that fails on the old code.

- **The loaders' commit path.** A loader run's staged batches commit only together; the
  single-batch commit refuses one of them. A corrected export is refused while the ledger
  still has rows of its period that the file no longer writes. A correction file's whole check
  runs again inside the commit, and a figure the ledger would round is refused. A statement
  file is read once, from one descriptor, at most a byte past its limit.
- **Interactive Brokers and the upload flow.** A row without a contract id is held out, and
  evidence is never marked complete when a row was left out. A preview's overlap and
  identity-rule decisions are checked again inside the commit; a preview that no longer holds
  answers 409 `PREVIEW_STALE`. The command-line statement importer withholds the figures in
  held-out reasons and says that its files commit one by one.
- **Aviva and Snowball.** A statement's trades pair with cash rows of their own fund, one to
  one, and the closing cash line is tracked. A confirmation's matches are one to one, stated
  values are compared exactly, and one order grammar is read. Snowball refuses a costless
  purchase, a blank fee column, and an exchange the catalogue refuses, and computes products
  exactly.
- **Valuation, reconciliation, and transfers.** The cost pool is cleared at the row that leaves
  a position closed or short. A build computes under the settings its fingerprint read. Each
  evidence set is reconciled with the ledger as of its own day. The transfer review uses
  settled legs, reserves both ends of a link whole, and shows a link as applied only as the
  build applied it.
- **Catalogue and market data.** The catalogue stores the identity its check passed, refuses a
  broker ticker another instrument holds, and makes a link due again when an identifier is
  learned. A shared listing keeps its currency and its decision. Reference-rate history is
  backfilled when it starts after the range that is needed, and a failed rate fetch is retried.
  An instrument's own listing in the trades' currency, on a known exchange and passing the
  check, is kept over a listing that needs conversion.

## WP24: fixes from the second re-check (done 2026-12-03)

Three reviews read WP23: the importers, transfers with valuation and reconciliation, and the
catalogue with market data. Their findings were fixed in three packages, again each with a test
that fails on the old code. A last review then read only this package's changes; see "After
the last review" below.

- **Importers.** A file's covered period includes the ledger date of every row it writes (a
  Schwab vest is dated before its export's first event). An Interactive Brokers dividend or
  withholding tax whose payer cannot be found is held out, and a position list is incomplete
  when a lot has no summary of its instrument. A command-line loader's batch with no run is
  refused at the single-batch commit. An Aviva confirmation's matches are recorded once,
  compared on a re-run, and held against a rollback of the rows they name. An Aviva cash row
  that prints a fund under a name nothing gives is refused with a request for that name in the
  profile. The loaders print failures through one redacting function.
- **Transfers, valuation, and reconciliation.** A build and a reconciliation run each read
  from one database snapshot. Every writer of a user's transfer decisions takes one per-user
  lock first, so two unlinks never deadlock. The review compares an exact digest of both legs
  with the one the build stored, and shows settled cash.
- **Catalogue and market data.** A listing's quote currency comes from the provider or an
  admin, never from a user's trades. Each market link has a revision; every writer increments
  it and takes its locks in one order, and resolution publishes only over the revision and
  identifiers it read. A usable link is kept when a re-check cannot settle the choice. An
  instrument's need for prices is recorded at import even before a link exists. Reference-rate
  coverage is recorded per currency from what a response contained. When another instrument
  holds a broker's ticker and has a different identifier, the ISIN or contract id decides and
  the ticker is left off. The import's retry also takes a raw statement's serialization
  failure.

**After the last review.** That review reported ten findings in this package's own changes, and
all ten were fixed (two more worktrees), then read once more by the reviewer. That reading
confirmed six, and found three fixes incomplete and five smaller faults in the new code. All
were then fixed by the lead with tests, except the upgrade notes on listing currencies, which
are recorded under the known limits; these last fixes have not been read by the reviewer.

- A ticker two instruments claim no longer resolves a row that names it alone: the ticker
  left off an instrument is marked, and a row with no ISIN, CUSIP, FIGI, or contract id that
  names a marked ticker is refused, asking for the ISIN.
- An Interactive Brokers dividend's payer is found by its ISIN in any letter case, and by
  ticker only when one contract carries that ticker; otherwise the row is held out.
- An Aviva confirmation match is compared by the ledger row's id at commit, so a match whose
  row was rolled back and imported again is staged again.
- A listing currency an earlier build inferred from trades is cleared by the next refresh;
  an admin's stated currency is stored apart from it and must be a currency code. A manual
  link refuses when another decision or a provider's currency arrived during its check.
- A currency with a malformed entry in a reference-rate answer stores nothing from that
  answer and is asked for again; in resolution it leaves the comparison incomplete, so a
  working link is kept. The resolution report names the listing that was kept.
- With no exchange stated by the file, a passing listing under the ledger's ticker in the
  trades' own currency is kept over a line that needs conversion (found by re-resolving the
  acceptance data: one listing had turned on which close fell nearer once rates were stored).
  A line the rule puts out of the running does not return as a near tie, and a file that
  states an exchange the suffix map does not know keeps the earlier behaviour.
- From the verification: a commit in which one row marks a ticker as shared looks every
  identity it resolved up again, so a row naming that ticker alone in the same file refuses
  the file; a failed price check that could compare only some trades, the rest skipped for a
  reason a retry can change, does not count against a working link; a day of a reference-rate
  answer given as an array is malformed; a manual link locks its listing before writing
  whatever the chart stated; and the command line calls a link kept only when it was.

**Known limits, recorded and not fixed**

- Snowball: one export per account is the whole account, and rows of one day share a time
  slot. An exchange code with a space in it is refused.
- Aviva confirmations: a switch sale that funds purchases in two runs is not balanced across
  them (`docs/importers/aviva-trade-confirmations.md`).
- Interactive Brokers: an import an earlier build keyed by ticker, or one whose currency
  conversions were renumbered under repeated headers, must be rolled back and loaded again
  (`docs/importers/interactive-brokers.md` "Known limits").
- A file's covered period starts at its first row. A corrected export whose first row moved
  to a later date does not check the earlier file's rows before the new start; roll the
  earlier batch back first.
- Transfers: a database that recorded links before link ends existed needs the documented
  one-off step (`docs/ARCHITECTURE.md`); no deployment of this project ever did. A snapshot
  written by this build is read by an earlier one without its leg digests, so a rollback of
  the application shows links as not applied until a rebuild (`docs/DEPLOYMENT.md` section 10).
- Market data: an instrument has one shared listing, chosen with the first resolving user's
  trades (`docs/PRIVACY_MODEL.md` "One listing per instrument"). Aliases stored with padding
  by a build before normalisation are found by the read-only check in `docs/DEPLOYMENT.md`.
- Shared tickers: changed in WP26. A user whose ledger already holds one of the ticker's
  instruments keeps resolving the ticker to it; only a user who holds none or several is asked
  for the ISIN. Tickers left off an instrument before the marker existed have none until an
  import names the ticker with its identifier again.
- Listing currencies written by earlier builds: a currency inferred from trades, and an
  admin's stated currency recorded by the one build that first allowed it, are stored alike.
  The first refresh after an upgrade clears both, and until that refresh a valuation still
  reads them. `docs/DEPLOYMENT.md` has the read-only check to run before upgrading and what to
  do with a hit; this project's database had none.
- The time-weighted return keeps its convention for a day with money both in and out.

## WP25: installable app (done 2026-12-04)

The app can be installed to a phone's home screen or a desktop dock, where it opens in its own
window. This is the smallest version: a web app manifest, PNG icons drawn from the brand mark,
and the home-screen metadata iOS reads (`docs/ARCHITECTURE.md` "Installable App").

- Nothing is kept on the device. There is no service worker; pages render per request and are
  sent `private, no-store` as before, so the installed app needs the network. A unit test
  fails if a service worker is added.
- Checked locally on a production build: the manifest, the four icons, and the page's link
  and meta tags are served; the manifest and icons are static and skip the proxy. Four unit tests
  cover the manifest, the icons' sizes, and the absence of a service worker.
- Deployed to production on 2026-12-04 at the owner's request, from the command line; the build
  carried no migration. On production the manifest, the four icons, and the page's link and
  meta tags are served, health answers, and a page is still `private, no-store`.
- Not checked: the install itself on a desktop, Android, and iOS (`docs/DEPLOYMENT.md`
  section 5, check 13). It needs a person with each device.
- `sharp` is now a development dependency, for `scripts/make-app-icons.ts` only. Next.js
  already installed the same version, so no package was added to the tree.

**Later, not planned: reading offline behind the device's lock.** The owner raised it; nothing
is decided. What whoever takes it up should know:

- A service worker's page cache would store decrypted pages, which rule 2 of the privacy model
  forbids. An offline copy has to be ciphertext on the device, under a key the device releases
  only after its own check of the user (Face ID, Touch ID, a fingerprint).
- A web page reaches that check through a passkey, not directly. WebAuthn's PRF extension
  returns a secret tied to the passkey after the user is verified; a key derived from it could
  seal a copy of the valuation snapshot in the browser's storage. Which browsers and passkey
  providers support PRF has to be checked at the time.
- Pages are rendered on the server today, so reading offline also needs a read-only view that
  runs in the browser over the unsealed copy.
- It adds a key and a place where private data rests, so it needs its own section in
  `docs/PRIVACY_MODEL.md` and a security review before it ships. Signing out, signing out
  everywhere, and a password change must each leave the device's copy unreadable.

## WP26: an instrument is a trading line; a shared ticker follows the user's own ledger (done 2026-12-04)

The owner asked for both after the first comparison with the predecessor.

**Lines.** WP22 made one ISIN one instrument. An ISIN names a security, not a listing: a fund
listed in dollars and in pounds has one ISIN, two tickers, two prices, and two positions at the
broker, and the merged instrument showed one holding where the broker shows two and priced both
from one listing. Now:

- An instrument is identified by its ISIN and the currency it trades in (pence as pounds), and
  within a broker that gives contract ids, by the contract id. The rules, in order, are in
  `docs/ARCHITECTURE.md` "Identity" and on `findInstrumentByIdentity`.
- Trades of two brokers that name the same line still meet on one instrument whichever is
  imported first (rows that are not trades follow the rules for a row that states no
  currency). Two contract ids of one broker under one ISIN, or two currencies, are two
  instruments.
- Only a purchase or sale says what a line trades in. A dividend, tax, or transfer row states
  the currency paid, so it neither picks a line by currency nor states one.
- Each line has its own market link, and resolution looks for its listing in the line's own
  currency.
- Nothing in the schema changed. A second line holds the ISIN in its own field; the canonical
  ISIN alias stays on the first.

**Shared tickers.** A row that names an instrument only by a ticker more than one instrument
claims resolves to the one the user's own ledger already holds. Another user's import no longer
changes where a user's ticker-only rows go. A user who holds none of the instruments, or several,
is asked for the ISIN as before.

**Review.** A separate model reviewed the first build and found fifteen points; the build was
reworked before it was deployed:

- A FIGI or CUSIP held by another line than the one chosen is a contradiction, and is never
  copied onto a new line.
- Every instrument a ticker was left off carries its own marker (the marker's value now ends in
  the instrument's id), and an identity with several tickers resolves only to an instrument all
  of them name.
- A choice made from the user's own ledger, by age, or by default writes nothing to the shared
  catalogue.
- A commit's last check runs always, after the statement's evidence, over every file of a
  multi-file commit: each identity must still resolve to the instrument its rows are on, and a
  ticker that became shared inside the commit is refused when named alone, whoever the user is.
- A row that is not a trade no longer states or picks a line's currency, and a commit resolves
  its trades' lines first.
- A line of unknown currency no longer takes rows of any currency. A trade under the same ticker
  claims it once and states its currency.
- A multi-file commit leaves every one of its files out of the user's own ledger when it settles
  a tie.
- A statement's opening is paired with the previous ending by the broker's own ids before the
  ISIN.
- Concentration counts the lines of one ISIN as one security.

A second review of that rework found ten more points, fixed the same day: a line known by the
row's ticker is chosen before the line the user holds (a dividend of a line the user was only
starting to trade went to the sibling they held, and conflicted when the file was uploaded
again); a file that names a ticker with an ISIN for one instrument and alone for another is
refused; the shared-ticker refusal now asks exactly whether the ledger would hold two of the
ticker's instruments after the commit, so a file whose rows all go to the user's one instrument
commits; a stored row counts as a duplicate only on an instrument all of its tickers name; a
correction without leave to add instruments cannot add one through two rows that each pass
alone; a row that repeats an earlier row's file id never reaches the catalogue; a contract id
nothing matched never claims a line of unknown currency; an instrument without an ISIN follows
the same currency rule; a position named twice in one commit must be one instrument; and
concentration adds each line under its own classification.

A third reading found five more, in rows that name a security without saying which line. They
were fixed with tests and have not been read by the reviewer again. Of several lines, those the
user holds (and, for a row that is no trade, those the commit's own trades name) now come
before the ticker, so a ticker another user's import attached to a sibling line does not move
the later rows of a user who holds one line; the second review's case (a dividend before its line's first trade) is met
by counting the lines the commit trades. A guess by age
writes no shared-ticker marker. The split-holding refusal also reads rows the ledger already
has that the file repeats. The pass that resolves traded lines notes every file's row
identities. A statement's opening is never paired with an ending under another contract id,
whatever else the two share.

A fourth reading, of those fixes, found four more, also fixed with tests and not read again.
A stored row is no longer taken for the same row because it sits on a line of the same ISIN,
which let a corrected ticker pass a strict commit as a duplicate: a row whose import identity
is in the ledger is the stored row when the catalogue resolves it there, or when the file names
its instrument exactly as the import row that stored it did. A trade's ticker again decides
between lines in its currency before the user's holdings (a purchase is how a line comes to be
held). A repeated row's tickers are noted against the line it is stored on. A ticker named
alone that goes to a sibling line holding that ticker is not refused.

**Checked.** Twenty integration tests for lines (both orders of two contracts, five orders of
two brokers and two lines, a broker's ticker over a row's currency, a third contract, the
tie-breaks, a contract id outside the ISIN, a sibling line's FIGI, a dividend before its trade,
a contract line without a currency, an unmatched contract id against a line of unknown currency,
tentative choices, a ticker-only instrument's currency, two tickers with nothing in common, and
two statements end to end), six for shared tickers (two users each keep their own instrument, a
third is refused, a user who comes to hold both is refused and their stored rows stay
duplicates, three claimants of one ticker, a holder's own mixed file, a dividend before its
line's trade in one file for a user who holds the sibling line, a ticker named with and without
its ISIN in one file and across an export that repeats the first row, a distribution kept on
the user's line after another user's import attached its ticker to a sibling, a distribution in
a file that buys the security's older line, an unchanged row after the user's holdings changed
beside a corrected ticker and a split, a ticker named alone that belongs to a sibling line), and
one each for a two-file commit, a repeated
file id in one file and across two, a changed pair of tickers, and a correction that may not
add an instrument. A fresh load of the acceptance statements made exactly the lines the brokers
show and changed no row otherwise.

**Deployed** on 2026-12-04. The deployed instance, loaded by the earlier build, was split by the
procedure in `docs/DEPLOYMENT.md` section 3 after a rehearsal on a restored copy of a backup
taken first: the batches rolled back, the merged instruments' other aliases deleted, the files
loaded again, and the new lines' listings resolved. Its ledger then equalled a fresh load row
for row.

**Known limits.**

- A file with dividends or transfers of a line and no trade of it, loaded before any file that
  trades the line, is matched without knowing the line's currency: to a line the user holds
  (told apart by the ticker), or with none held by the ticker, then the oldest line. A user who
  holds one line and is paid on a sibling they do not hold yet gets the row on the line they
  hold. When the trade's file follows and makes the right line, the earlier rows stay where
  they are; uploaded again they are the same rows, not conflicts.
- Two files in one commit that each buy a line of one ISIN in one currency, with nothing but
  the order to tell the lines apart, are resolved in the order given.
- A user who holds two lines of a security and is paid under a ticker neither is known by gets
  the row on the older line; once any user's trade attaches that ticker to the other line, later
  rows go there. A broker's own ticker for a line names that line for every user of the broker,
  whatever they hold.
- A distribution that names a sibling line's ticker stays on the line the user holds when the
  file's trade of the sibling gives no ISIN (the trade itself goes to the sibling).
- A row stored by a build before this one whose format has since changed how it names the
  instrument is compared by where the catalogue resolves it today.
- An identity with a contract id and a ticker but no ISIN, CUSIP, or FIGI still joins the
  instrument its ticker names when that instrument holds no contract id of the broker, as
  before lines, and its contract id is attached there.
- A ticker of an identity that no instrument holds or is marked for is not counted when a
  shared ticker is settled: the row resolves by its other ticker.
- A line created by such a row states no currency until a trade under the same ticker claims
  it. A trade under another ticker makes its own line, so a broker that spells a line's ticker
  differently from the row that created it gets a second instrument for the same line.
- A preview classifies rows by their import identity and does not resolve new instruments, so
  it can show a row as new that the commit then refuses for its instrument (an ambiguous ticker,
  contradictory identifiers). The refusal writes nothing and says why.
- A row with no file id of its own is identified by its facts, the ISIN among them and not the
  line. Two trades of two lines of one ISIN on one day with equal quantity, price, and amount,
  from a broker that gives neither a row id nor a contract id, are numbered apart within one
  file, but in two separate files they collide: the second is a duplicate, or a conflict.
- The fund loaders (Hargreaves Lansdown, Aviva, Snowball) find an instrument by its ISIN and
  expect one line; a fund has one. Manual broker evidence does too, and its lookup by symbol
  takes a ticker's first holder without reading the shared-ticker markers, which matters for a
  share as well: give manual evidence the ISIN.
- A row with an ISIN and a ticker the security's one line is not known by, with no currency a
  trade states, is stored on that line by default and its ticker is not attached. A later file
  that names the ticker alone, without repeating that row, then makes an instrument of its own
  for it (one file doing both, or repeating the row, is refused).
- The concentration row for a security held on two lines links to the larger line's detail.
- An instrument that holds two ISINs as aliases (one as its field) is merged for concentration by
  the field, or by the first alias when it has no field.
- A statement that ends with a position under one contract id and the next that opens with one
  under another contract id of the same ISIN are reported as two differences; one named by a
  contract id and the other by the ISIN alone are still paired by the ISIN.
- A contract the broker renumbered without an identifier change in the statement becomes a
  second line. Before, the ISIN joined the two.
- A broker without contract ids that lists two lines of one ISIN in one currency (two exchanges)
  has them told apart only by its own ticker.
- A deployment loaded by an earlier build keeps its merged instruments until the batches that
  wrote them are rolled back, the merged instruments' aliases are cleared, and the files are
  loaded again (`docs/DEPLOYMENT.md` section 3, "Before upgrading: lines of one ISIN merged by
  an earlier build").
- A user who rolls back every row they had on a shared ticker's instrument and imports the
  ticker-only file again is asked for the ISIN.


## WP27: the valuation updates when the app is opened (done 2026-12-04)

The owner asked that opening the app bring the figures up to date without a click. The daily
cron writes shared closes but cannot rebuild a user's valuation, because it holds no user's key;
so every morning, and after every new close, the analytics pages opened on the stale banner
and waited for "Update now".

- An analytics page (Overview, Performance, Diversification, Holdings, and a holding's page)
  that opens on a stale valuation renders the stored figures at once and starts the rebuild
  from the browser. The banner says that newer prices and ledger activity are being included
  and which date the figures shown run to, and the page refreshes when the build is stored.
  Signing in lands on Overview, so sign-in is covered. A user with transactions and no
  valuation yet gets the first build the same way.
- The automatic request asks for a rebuild only when the inputs changed
  (`POST /api/analytics/recompute` with `{ "force": false }`), so a valuation another tab
  already updated costs one fingerprint read. The manual buttons send no body and force the
  rebuild as before; any other body is refused before anything is built.
- No loops: one automatic attempt per page load, and none within two minutes of the tab's last
  one, so moving between pages after an attempt ran or failed sends nothing. A failed or
  held-off attempt leaves the manual button with the usual failure text. Nothing starts after a
  failed build, while a build is running, on demo data, or where valuations are unavailable.
- Nothing else changed: no background work, no new cron, and no market-data request on this
  path (the rebuild reads stored prices only).

**Checked.** Component tests: the automatic start on a stale valuation and on a not-built one
with transactions; none after a failed build, while a build runs, when current, on demo data,
for an empty ledger, or where valuations are unavailable; one attempt per page even when the
build leaves the valuation stale; the per-tab throttle and a browser that blocks
`sessionStorage`; a running build followed until it is stored; a failure falling back to the
button, whose retry is forced. Route tests: no body, an empty body, `{}`, and `force: true`
force the rebuild; `force: false` does not; a malformed, mistyped, over-long, non-JSON, or
extra-field body is refused. The log canary drives the unforced request and two malformed
bodies carrying canary values. Not checked in a browser or on the deployment.

## WP28: a user's own listing choice and the instrument review page (built 2026-12-04, not deployed)

The owner asked (2026-12-04) for every instrument to be priced from one listing "for which we
can fetch prices reliably and unambiguously", inferred automatically, then shown after an import
for the user to correct "from a dropdown of alternative options if something looks off", with
the corrections kept as the user's own settings. Two decisions stay apart:

- **Which instrument a row belongs to** changes the ledger and stays with the identity rules
  (ISIN, line currency, broker contract id; WP22, WP26). No inferred exchange enters the ledger
  key. Turning an identity refusal into a question in the preview is a later package (below).
- **Which listing prices an instrument** is derived and reversible. This package lets a user
  choose it for themselves and shows every choice on one page.

### Decisions

1. **A user's listing choice is a sealed private row** (`UserListingChoice`), one per user and
   instrument, modelled on `UserInstrumentClassification`. It overrides the shared
   `InstrumentMarketLink` for that user alone, and only in that user's request. The shared link is
   never written by a user's choice, so it keeps its own rules (WP10: a user's prices never make an
   identifier's listing lose to the file's ticker) and stores nothing that says which listing any
   user chose.
2. **Three kinds of choice:** a listing (`LISTING`, with `origin` `CONFIRMED` when it is the
   listing already used, which is a pin), and no market price (`NO_MARKET_DATA`: value from the
   user's own trade prices). A pin survives any later change of the shared link.
3. **A choice names its instrument by catalogue id** (sealed, with the instrument blind index for
   the unique key) **and its listing by provider and symbol** (sealed), never by row id. Catalogue
   instruments and listings outlive rollbacks and re-imports, so a choice survives both, as
   transfer links survive by naming rows by `dedupKey`. A choice whose instrument no longer has a
   row in the ledger is kept, ignored, and exported; it applies again if the instrument returns.
4. **The user's explicit choice wins, labelled.** A chosen listing that the user's own trades
   disagree with still prices the position, with a warning issue. Choosing one requires
   `acknowledgeMismatch: true`, which the page sends only after the user ticks that they read the
   evidence. `NO_MARKET_DATA` values the position from trade anchors with an information issue.
5. **A choice does not repair the shared link, even when it passes the user's check.** Decided:
   the shared link's rules deliberately limit which sources may decide a listing for every holder
   (identifier providers first, never a file's ticker or a search guess unverified); a user's typed
   ticker is none of them, and a write would reveal one user's choice to everyone. An `UNRESOLVED`
   shared link stays for the next resolution (and WP29's model candidates).
6. **The cron keeps a chosen listing fresh through a shared, user-less need record**
   (`ListingNeed`: listing and year, no instrument, no user). `planListings` treats a listing with
   a need like one with a usable link. Needs are only lowered and never deleted (as
   `InstrumentMarketNeed`); the privacy model records the leak.
7. **Choosing a listing that is not stored fetches it in the request**, under a 30 s budget, with
   at most one chart request and one FX request; the request holds until the fetch ends and nothing
   "pending" is stored. A listing whose stored history already covers the user's need (from 30
   days before it to five days before today) is checked against stored closes with no request.
8. **A check stores what it fetched.** `POST /api/listings/check` stores a fetched listing's closes
   (shared reference data) when the chart stated a currency, so the choice that usually follows
   makes no second request. Such a listing has no link and no need, so the cron leaves it alone
   until something links or chooses it.
9. **No inline rebuild.** A choice changes the valuation fingerprint; the page shows one "Your
   changes apply at the next valuation build" bar with Update now (`POST /api/analytics/recompute`),
   so a user making ten choices builds once.
10. **Only uncertain matches ask for attention**, by the rule in "To review" below, and only for
    instruments held now. Closed positions show their state under a filter and are not counted.

### Schema (one migration, `20261207010000_listing_choices`, also holding WP29's table)

```prisma
/// One user's choice of how an instrument is priced (src/lib/vault/repos/listing-choices.ts).
/// Plaintext: ids, the instrument blind index (one choice per instrument), the revision an editor
/// sends back, and times. Sealed: the instrument id, the choice, its origin, the user's check
/// outcome when it was made, and when.
model UserListingChoice {
  id              String   @id
  userId          String
  instrumentIndex String
  revision        Int      @default(1)
  payload         Bytes
  createdAt       DateTime @default(now())
  updatedAt       DateTime @updatedAt
  user            User     @relation(fields: [userId], references: [id], onDelete: Cascade)

  @@unique([userId, instrumentIndex])
}

/// A listing some user's own choice needs prices for, from 1 January of a year. No user id and
/// no instrument: the cron reads it to keep chosen listings fresh. Only ever lowered.
model ListingNeed {
  marketSymbolId String       @id
  neededFrom     DateTime     @db.Date
  marketSymbol   MarketSymbol @relation(fields: [marketSymbolId], references: [id], onDelete: Cascade)
}

/// WP29: the newest model answer for an instrument's shared catalogue facts (no user data).
model ListingSuggestion {
  instrumentId  String     @id
  requestDigest String
  askedOn       DateTime   @db.Date
  model         String
  outcome       String     // SUGGESTED | NONE | REFUSED | FAILED
  suggestions   Json       // [{ symbol, exchange, quoteCurrency, confidence }], shape-checked
  fetchId       String?
  instrument    Instrument @relation(fields: [instrumentId], references: [id], onDelete: Cascade)
}
```

Back-relations: `User.listingChoices`, `MarketSymbol.listingNeed ListingNeed?`,
`Instrument.listingSuggestion ListingSuggestion?`. The migration only creates tables and indexes;
the running build never reads them, so it is safe to run before the new code goes live. After a
rollback of the code the rows are ignored (valuation falls back to the shared link) and apply
again on the next deploy; nothing fails (`docs/DEPLOYMENT.md` section 10 gets that sentence).

Vault manifest:

| Field | Class |
|---|---|
| `UserListingChoice.id` | `ROW_ID` |
| `.userId` | `OWNER` |
| `.instrumentIndex` | index: instrument, one choice per user and instrument (unique per user) |
| `.revision` | metadata: the version an editor sends back, so a stale save is refused |
| `.payload` | `sealedColumn("instrumentId", "choice", "origin", "checkAtChoice", "chosenAt")` |
| `.createdAt`, `.updatedAt` | metadata: timestamps |
| `ListingNeed` | `sharedModel("listings some user's own choice needs prices for, by year", { marketSymbolId: "system", neededFrom: null })` |
| `ListingSuggestion` | `sharedModel("the newest model answer for an instrument's catalogue facts", { instrumentId: "system", requestDigest: "system", askedOn: null, model: "system", outcome: "system", suggestions: "provider", fetchId: "system" })` |

`UserListingChoice` joins the lint list of repository-only models. `MarketDataFetch.provider`
gains the value `anthropic` (a string column; no migration).

### Contracts

**Repository** (`src/lib/vault/repos/listing-choices.ts`, the only module that queries the model):

```ts
export type ListingChoiceValue = { kind: "LISTING"; provider: "yahoo"; symbol: string } | { kind: "NO_MARKET_DATA" };
export type ListingChoiceOrigin = "CONFIRMED" | "CANDIDATE" | "LOOKUP" | "SUGGESTION";
export type ListingCheckOutcome = "PASSED" | "FAILED" | "NOT_CHECKED";
export type VaultListingChoice = {
  id: string;
  instrumentId: string;
  choice: ListingChoiceValue;
  origin: ListingChoiceOrigin | null; // null for NO_MARKET_DATA
  checkAtChoice: ListingCheckOutcome | null; // the user's own cross-check when chosen; null for NO_MARKET_DATA
  chosenAt: Date;
  revision: number;
  updatedAt: Date;
};
export class ListingChoiceConflict extends Error {} // the revision is not the expected one

export function listListingChoices(db: Db, vault: VaultContext, instrumentIds?: readonly string[]): Promise<VaultListingChoice[]>;
export function getListingChoice(db: Db, vault: VaultContext, instrumentId: string): Promise<VaultListingChoice | null>;
/** expectedRevision null: no choice may exist (a unique violation is a conflict); else a conditional update on it, revision + 1. */
export function saveListingChoice(db: Db, vault: VaultContext, input: Omit<VaultListingChoice, "id" | "revision" | "updatedAt"> & { expectedRevision: number | null }): Promise<VaultListingChoice>;
export function deleteListingChoice(db: Db, vault: VaultContext, instrumentId: string, expectedRevision: number): Promise<void>; // conflict when missing or changed
/** Metadata only: `${count}:${md5 of "id:revision" sorted by id}`. */
export function listingChoiceAggregates(db: Db, owner: { userId: string }): Promise<string>;
```

The codec is `definePayloadCodec("vault.listingChoice", strictSchema)`; `chosenAt` uses
`zIsoDateTime`, the symbol must pass `isTickerSymbol`. Every read recomputes the instrument index
from the decrypted id (`checkIndex`). The loader adds
`loadListingChoices(db, vault, instrumentIds?)` and `LedgerAggregates.listingChoices`.

**Valuation** (`src/lib/valuation/inputs.ts`, `listing-choices.ts`, `engine.ts`):

```ts
// ValuationLink gains (absent means SHARED):
origin?: "SHARED" | "USER_LISTING" | "USER_NO_MARKET_DATA";

// src/lib/valuation/listing-choices.ts (pure)
export type ChosenListing = { marketSymbolId: string; symbol: string; quoteCurrency: string | null; exchangeTimezone: string | null };
/** Replaces each chosen instrument's link in `links` (only instruments in `links`' instrument set). Key of `listings`: `${provider}:${symbol}`. */
export function applyListingChoices(
  links: Map<string, ValuationLink>,
  choices: ReadonlyArray<Pick<VaultListingChoice, "instrumentId" | "choice">>,
  listings: ReadonlyMap<string, ChosenListing>,
  instrumentIds: ReadonlySet<string>
): { exchangeTimeZones: Map<string, string | null> };
```

- `LISTING` with a stored listing: `{ marketSymbolId, status: "MANUAL", quoteCurrency, symbol, origin: "USER_LISTING" }`.
  With no stored listing of that symbol: `{ marketSymbolId: null, status: "UNRESOLVED", origin: "USER_LISTING" }`.
- `NO_MARKET_DATA`: `{ marketSymbolId: null, status: "NO_MARKET_DATA", quoteCurrency: null, origin: "USER_NO_MARKET_DATA" }`.
- `loadValuationInputs` reads the choices inside the build's `readLedgerSnapshot`, looks up the
  chosen listings by provider and symbol, applies them before `applyUserPriceChecks`, and loads
  their closes and splits with the others.
- `applyUserPriceChecks`: for `USER_LISTING` a failed check sets `userPriceCheck: "FAILED"` and
  keeps status `MANUAL` (the listing still prices it).
- Engine issues for held instruments (existing kinds, new reasons, so the snapshot format does not
  change):

| Link | Kind, severity | `reason` | Message |
|---|---|---|---|
| `USER_LISTING`, check failed | `PRICE_CHECK_FAILED`, warn | `CHOSEN_LISTING_DISAGREES` | "X is valued from the listing you chose, SYM, although your own trade prices do not match it." |
| `USER_LISTING`, listing not stored | `UNRESOLVED_SYMBOL`, warn | `CHOSEN_LISTING_MISSING` | "X: the listing you chose, SYM, has no stored prices, so it is valued from ledger prices." |
| `USER_LISTING`, not checked | none | | the user chose it; the review page says "not checked" |
| `USER_NO_MARKET_DATA` | `UNRESOLVED_SYMBOL`, info | `CHOSEN_NO_MARKET_DATA` | "X is valued from your own trade prices, as you chose." |

- The fingerprint adds `listingChoices` (the aggregate above). `VALUATION_ENGINE_VERSION` 11.
- `loadInstruments` (`src/lib/analytics/services/instruments.ts`) overlays the user's choice on
  `market` and adds `market.source: "SHARED" | "YOUR_CHOICE"`, so holding detail shows the listing
  that prices the user's position.

**Listing needs** (`src/lib/market-data/listing-needs.ts`):

```ts
/** Lowers (or inserts) the listing's need; call after locking the listing row. */
export function lowerListingNeed(tx: Prisma.TransactionClient, marketSymbolId: string, neededFrom: Date): Promise<void>;
```

`planListings` (`refresh.ts`) also selects listings with a `ListingNeed` and takes the earlier of
it and the links' needs; benchmarks are unchanged.

**Review DTOs** (`src/lib/listings/types.ts`; builders copy it exactly):

```ts
import type { LocalDate } from "@/lib/analytics/types";
import type { ListingChoiceOrigin } from "@/lib/vault/repos/listing-choices";
export type { ListingChoiceOrigin };

export type ListingEvidence = {
  outcome: "PASSED" | "FAILED" | "NOT_CHECKED" | "NO_DATA" | "NO_CURRENCY" | "NOT_FETCHED" | "ERROR";
  /** The user's priced trades compared, and those inside the band (the cross-check's figures). */
  anchors: number;
  withinBand: number;
  /** Median trade price over close as a decimal string; set when anchors > 0. */
  medianRatio: string | null;
  /** One plain-English sentence, user-safe, built by `evidenceOf`. The UI prints it as given. */
  sentence: string;
};

export type ListingAlternative = {
  symbol: string;
  exchange: string | null; // the stored listing's exchange name, else null
  quoteCurrency: string | null;
  origin: Exclude<ListingChoiceOrigin, "CONFIRMED">;
  /** Fixed text: "identifier" | "fund search" | "the file's ticker" | "your search" | "model suggestion". */
  foundBy: string;
  evidence: ListingEvidence;
  /** WP29 only. */
  confidence?: "high" | "medium" | "low";
};

export type ReviewState = "MATCHED" | "CHOSEN" | "NO_MARKET_PRICE" | "TO_REVIEW" | "PENDING";
export type ReviewReason =
  | "PRICE_CHECK_FAILED" | "UNVERIFIED" | "NO_LISTING" | "LISTING_HAS_NO_PRICES"
  | "CHOSEN_LISTING_DISAGREES" | "CHOSEN_LISTING_MISSING" | null;

export type InstrumentReviewRow = {
  instrumentToken: string;
  file: { name: string; symbol: string | null; isin: string | null; currency: string | null; exchange: string | null; assetType: string | null };
  accounts: Array<{ id: string; name: string }>;
  held: boolean;
  listing: {
    symbol: string;
    exchange: string | null;
    quoteCurrency: string | null;
    source: "AUTOMATIC" | "ADMIN" | "YOUR_CHOICE";
    lastCloseDate: LocalDate | null;
  } | null;
  evidence: ListingEvidence | null; // the user's check of `listing`
  state: ReviewState;
  reason: ReviewReason;
  /** state TO_REVIEW and held. */
  attention: boolean;
  choice: { kind: "LISTING" | "NO_MARKET_DATA"; origin: ListingChoiceOrigin | null; revision: number; chosenAt: string } | null;
  /** The shared link's other candidates, then nothing else; lookups and suggestions arrive through their routes. */
  alternatives: ListingAlternative[];
  /** WP29: the client may ask for suggestions without the user asking (see WP29). False until then. */
  suggestible: boolean;
};

export type InstrumentReviewPage = {
  counts: { total: number; attention: number; matched: number; chosen: number; noMarketPrice: number; pending: number };
  /** Attention first, then pending, then held, then closed; by name within each. */
  rows: InstrumentReviewRow[];
  marketDataEnabled: boolean;
  suggestionsEnabled: boolean;
  /** The stored valuation's fingerprint is not the current one (a choice or anything else changed). */
  valuationStale: boolean;
};

export type ListingSummary = {
  scope: "LEDGER" | "BATCH";
  total: number;
  matched: number; // total - attention - pending
  attention: number;
  pending: number;
  /** WP29: instrument tokens the client may ask suggestions for, at most 5. Empty until then. */
  suggestible: string[];
};

export type CheckListingRequest = { instrumentToken: string; symbol: string };
export type CheckListingResponse = { alternative: ListingAlternative };

export type ChooseListingRequest =
  | { instrumentToken: string; kind: "LISTING"; symbol: string; origin: ListingChoiceOrigin; expectedRevision: number | null; acknowledgeMismatch?: boolean }
  | { instrumentToken: string; kind: "NO_MARKET_DATA"; expectedRevision: number | null };
export type ClearListingChoiceRequest = { instrumentToken: string; expectedRevision: number };
export type ChooseListingResponse = { row: InstrumentReviewRow; valuationStale: boolean };

export type LookupListingsRequest = { instrumentToken: string; query: string };
export type LookupListingsResponse = { query: "TICKER" | "ISIN"; alternatives: ListingAlternative[]; incomplete: boolean };

export type SuggestListingsRequest = { instrumentToken: string };
export type SuggestListingsResponse = {
  answer: "SUGGESTED" | "NONE" | "UNAVAILABLE";
  unavailableReason: "disabled" | "rate_limited" | "error" | "no_time" | null;
  /** A model candidate that passed the user's check was published to the shared link (WP29 rule). */
  published: boolean;
  row: InstrumentReviewRow;
  alternatives: ListingAlternative[];
};

export type ListingErrorCode =
  | "INVALID_REQUEST" | "NOT_A_TICKER_OR_ISIN" | "INSTRUMENT_NOT_FOUND" | "CONFIRM_NOT_CURRENT"
  | "REVISION_CONFLICT" | "LISTING_CURRENCY_CHANGED"
  | "NO_DATA" | "NO_CURRENCY" | "NO_BARS_IN_RANGE" | "MISMATCH_NOT_ACKNOWLEDGED"
  | "PROVIDER_ERROR" | "PROVIDER_RATE_LIMITED" | "MARKET_DATA_DISABLED" | "SUGGESTIONS_DISABLED";
export type ListingErrorBody = { error: string; code: ListingErrorCode; evidence?: ListingEvidence };
```

**Service functions** (`src/lib/listings/`):

```ts
// review.ts
export function loadInstrumentReview(prisma: PrismaClient, vault: VaultContext, opts?: { now?: Date }): Promise<InstrumentReviewPage>;
export function loadListingSummary(prisma: PrismaClient, vault: VaultContext, opts?: { batchId?: string; now?: Date }): Promise<ListingSummary>;
export function loadReviewRow(prisma: PrismaClient, vault: VaultContext, instrumentId: string): Promise<InstrumentReviewRow>;
// review-state.ts (pure)
export type ReviewStateInput = {
  choice: { kind: "LISTING" | "NO_MARKET_DATA"; listingStored: boolean } | null;
  link: { status: MarketLinkStatus; priceCheckPassed: boolean | null } | null; // the shared link
  listingUsable: boolean; // the effective listing has closes and a quote currency
  userCheck: ListingCheckOutcome | null; // the user's check of the effective listing; null with none
};
export function reviewStateOf(input: ReviewStateInput): { state: ReviewState; reason: ReviewReason };
// evidence.ts (pure)
export function evidenceOf(input: { check: PriceCheck | null; failure?: "not_found" | "no_currency" | "no_bars_in_range" | "error" | "not_fetched"; pricedTrades: number }): ListingEvidence;
// choose.ts and lookup.ts
export type ListingDeps = { prisma: PrismaClient; providers: MarketDataProviders | null; now?: Date; budget?: TimeBudget };
export function checkListing(deps: ListingDeps, vault: VaultContext, req: CheckListingRequest): Promise<CheckListingResponse>;
export function chooseListing(deps: ListingDeps, vault: VaultContext, req: ChooseListingRequest): Promise<ChooseListingResponse>;
export function clearListingChoice(deps: ListingDeps, vault: VaultContext, req: ClearListingChoiceRequest): Promise<ChooseListingResponse>;
export function lookupListings(deps: ListingDeps, vault: VaultContext, req: LookupListingsRequest): Promise<LookupListingsResponse>;
// errors.ts
export class ListingRouteError extends Error { constructor(message: string, readonly status: number, readonly code: ListingErrorCode, readonly evidence?: ListingEvidence) }
// flags.ts
export function listingSuggestionsEnabled(): boolean; // WP28: false; WP29 reads the environment
```

The review checks each instrument's listing and stored alternatives against the user's priced
trades with stored closes (as `applyUserPriceChecks` does, no session range), reading closes only
on and up to four days before the user's trade dates. `evidenceOf` wording:

| Outcome | Sentence |
|---|---|
| `PASSED` | "14 of your 15 trade prices fall within this listing's prices on their days." |
| `FAILED`, ratio within 5% of 100 or 0.01 | "Your trade prices are about 100 times this listing's (or a hundredth): one of them is probably in pence and the other in pounds." |
| `FAILED` | "Only 3 of your 15 trade prices fall within this listing's prices on their days." |
| `NOT_CHECKED` | "None of your trades falls on a day this listing has a price." / "Your ledger has no trade price to compare with." |
| `NO_DATA` | "The price provider has no data for this listing." |
| `NO_CURRENCY` | "The price provider does not say which currency this listing is quoted in." |
| `NO_BARS_IN_RANGE` mapped to `NO_DATA` | "This listing has no prices for the dates you held it." |
| `NOT_FETCHED` | "Not checked yet." |
| `ERROR` | "The price provider could not be reached. Try again later." |

### To review

`reviewStateOf` takes the choice, the shared link (status, `priceCheckPassed`), whether the
effective listing has closes and a currency, and the user's check of it. First match wins:

1. Choice `NO_MARKET_DATA` → `NO_MARKET_PRICE`.
2. Choice `LISTING`: listing not stored → `TO_REVIEW`, `CHOSEN_LISTING_MISSING`; else `CHOSEN`, with
   reason `CHOSEN_LISTING_DISAGREES` when the user's check failed (shown, not counted).
3. No shared link → `PENDING` (resolution has not run; the import form's prepare loop runs it).
4. Shared `NO_MARKET_DATA` → `NO_MARKET_PRICE` (an admin's decision).
5. Shared `UNRESOLVED` → `TO_REVIEW`, `NO_LISTING`. Shared `PRICE_CHECK_FAILED` → `TO_REVIEW`,
   `PRICE_CHECK_FAILED`.
6. Usable link without closes or currency → `TO_REVIEW`, `LISTING_HAS_NO_PRICES`.
7. User's check `FAILED` → `TO_REVIEW`, `PRICE_CHECK_FAILED`.
8. User's check `PASSED` → `MATCHED`.
9. User's check `NOT_CHECKED`: `MATCHED` when the link is `RESOLVED`, or `MANUAL` with
   `priceCheckPassed` true; otherwise `TO_REVIEW`, `UNVERIFIED`.

`attention = state === "TO_REVIEW" && held`. `held` is a nonzero quantity in any account on the
valuation date (ledger holdings, not the snapshot).

### Choosing, checking, lookup

- **Instrument:** every route resolves `instrumentToken` with `resolveInstrumentToken`; a token
  that names nothing of the user's is 404 `INSTRUMENT_NOT_FOUND`. Facts come from
  `loadUserInstrumentFacts` (the user's own trades only).
- **Check** fetches one candidate with `evaluateCandidate(ctx, facts, symbol, method)` (method
  `user_lookup`, or the candidate's own method), stores its closes when it fetched with a currency
  (`storeAcceptedListing` under the lock below; no link, no need), and answers the evidence. It
  writes no choice.
- **Choose** (`LISTING`): `CONFIRMED` only for the listing the row uses now (else 400
  `CONFIRM_NOT_CURRENT`). Fetch only when the stored history does not cover the need (Decision 7).
  A `FAILED` check without `acknowledgeMismatch` is 422 `MISMATCH_NOT_ACKNOWLEDGED` with the
  evidence; no data, no currency, or no closes in the held range are 422. Then one transaction:
  1. `createMany({ provider, symbol }, skipDuplicates)` and `SELECT … FOR UPDATE` on the listing;
     when the chart stated no currency, `sameListingCurrency` against what the check read, else
     409 `LISTING_CURRENCY_CHANGED`;
  2. `storeAcceptedListing` when fetched;
  3. `lowerListingNeed(listing, facts.neededFrom)`;
  4. `saveListingChoice(…, expectedRevision)`; a conflict is 409 `REVISION_CONFLICT`.

  Lock order: the listing, then its need, then the user's own row. No writer here takes an
  instrument or link lock, and the writers that do (resolution, manual link) take the listing last,
  so no cycle forms. `NO_MARKET_DATA` and clearing write only the user's row.
- **Lookup:** the query is trimmed and at most 40 characters. An ISIN (`isIsin`, check digit
  agrees) is sent to the price provider's search (`searchIsin`) and OpenFIGI's mapping, and their
  listings ordered as `candidateSymbols` orders them; a ticker (`isTickerSymbol`) gives itself and
  its exchange-suffix rewrites (`exchangeSuffixCandidates` with the instrument's exchange).
  Anything else is 400 `NOT_A_TICKER_OR_ISIN` and makes no request. Up to three candidates are
  evaluated within the budget, without storing their closes (`incomplete` when the budget stopped
  it); the rest come back `NOT_FETCHED`. The query is never logged or stored except as the provider request it became.
- **Budget:** `LISTING_REQUEST_BUDGET_MS = 30_000` with `BUDGET_RESERVE_MS`, the interactive HTTP
  policy, one FX request at most. A 429 is 503 `PROVIDER_RATE_LIMITED`; a provider failure 502
  `PROVIDER_ERROR`; `MARKET_DATA_ENABLED=false` makes check and lookup 503
  `MARKET_DATA_DISABLED` while `NO_MARKET_DATA` and clearing still work. There is no pending
  state: the client shows "Fetching prices for SYM…" until the answer.

### Routes

Every route: signed in (`requireApiVault`), the existing cross-site check for mutations, JSON body
of at most 4 KiB (`requireJsonContentType`, `readTextBody`), answers `noStoreJson`, errors as
`ListingErrorBody`, a 5xx logged once as `safeError` with the user id, a 4xx not logged.

| Route | Method | Body / query | Answer | `maxDuration` |
|---|---|---|---|---|
| `/api/listings/summary` | GET | `?batch=<batch id>` optional (a committed batch of the user's, else 404) | `ListingSummary` | 30 |
| `/api/listings/check` | POST | `CheckListingRequest` | `CheckListingResponse` | 150 |
| `/api/listings/choice` | PUT | `ChooseListingRequest` | `ChooseListingResponse` | 150 |
| `/api/listings/choice` | DELETE | `ClearListingChoiceRequest` | `ChooseListingResponse` | 90 |
| `/api/listings/lookup` | POST | `LookupListingsRequest` | `LookupListingsResponse` | 90 |
| `/api/listings/suggest` (WP29) | POST | `SuggestListingsRequest` | `SuggestListingsResponse` | 240 |

Check and choose write in one transaction under `LISTING_CHOICE_TRANSACTION_LIMITS = { maxWaitMs:
5_000, timeoutMs: 60_000 }` (exported from `choose.ts`; storing a full history of closes is the
slow part); lookup writes nothing but the fetch audit. `platform-config.test.ts` adds, with
`CHOICE_TX = maxWaitMs + timeoutMs` and `MARKET_TX = TRANSACTION_OPTIONS.maxWait +
TRANSACTION_OPTIONS.timeout` (resolution's publication):

- check, choice PUT: `LISTING_REQUEST_BUDGET_MS + BUDGET_RESERVE_MS + PROVIDER_UNIT_MS + CHOICE_TX`;
- choice DELETE: `CHOICE_TX`; lookup: `LISTING_REQUEST_BUDGET_MS + BUDGET_RESERVE_MS + PROVIDER_UNIT_MS`;
- summary: a 20 s read allowance;
- suggest: `LISTING_SUGGEST_BUDGET_MS + BUDGET_RESERVE_MS + PROVIDER_UNIT_MS + MARKET_TX`.

The owner's firewall rate-limit rule (`docs/DEPLOYMENT.md` section 6) should cover `/api/listings/`.

### The page

`/instruments`, "Instrument prices", a Ledger page (entry in `LEDGER_ROUTES`: label "Instrument
prices", description "Which market listing prices each instrument"), laid out like
Reconciliation (`Nav`, `main`), server-rendered from `loadInstrumentReview`.

- **Header:** h1, subtitle "Which market listing prices each of your instruments. Your choices
  apply to your portfolio only." `MetricStrip`: Want a look (attention), Matched, Your choices,
  Ledger prices (no market price).
- **Changes bar:** when `valuationStale`, `UpdatingNotice`-style bar "Your changes apply at the
  next valuation build" with `UpdateNowButton`.
- **Filter:** `SegmentedControl` "Want a look (M)" (default when M > 0), "Open", "Closed", "All",
  through `useLocalParam`; a client-side text filter kept in component state and session storage,
  never in the URL.
- **Table** (`data-table pin-first`, inside `Panel variant="flush"`): Instrument (name; ticker ·
  ISIN · currency in `.text-meta`; account names), Priced from (symbol · exchange · quote currency,
  a tag "Automatic", "Set by an administrator", or "Your choice"), Evidence (the sentence, tone by
  outcome, never colour alone: ✓ / ! / ? marks), Action ("Change" disclosure; "Confirm" on
  attention rows whose listing exists). Phone: the evidence and action wrap under the identity.
- **Change panel** (a disclosure row, `aria-expanded`, focus moved into it): radio list of the
  current listing and `alternatives`, each with its evidence and a "Check" button when
  `NOT_FETCHED`; "Find a listing" field (ticker or ISIN, placeholder "VUSA.L or IE00…") posting
  lookup and adding its answers to the list; "No market price: use my own trade prices"; WP29's
  "Suggest listings". "Use this listing" saves; a `FAILED` alternative shows the checkbox "Use it
  anyway: my trade prices do not match it" first. "Undo my choice" clears. A 409 reloads the row
  and keeps the selection for the user to save again. `InspectorButton` "How we check" explains the
  cross-check in two sentences.
- **States:** no instruments → `EmptyState` "Add transactions to see how they are priced" with
  Imports; market data off → a notice that every instrument is valued from trade prices, and the
  listing controls hidden; a failed load → `SectionErrorState` "Couldn't load instrument prices"
  with Retry; a pending action → the button disabled with its progress text, `aria-busy` on the row;
  an action's error → `role="alert"` in the panel with the route's message.
- **Post-import step** (`ImportForm.tsx`): after the prepare loop ends, `GET
  /api/listings/summary?batch=<id>` and print under the commit message: "12 instruments are priced
  from market listings; 2 want a look. Review instrument prices →" (or "All 12 instruments are
  priced from market listings." with a plain link; "3 are still being matched" when pending). A
  failed summary prints nothing.

### Tests

- Unit: `reviewStateOf` (every rule, held and not held); `evidenceOf` (each sentence, the pence
  hint at ratio 100 and 0.01, singular and plural); `applyListingChoices` (stored, missing,
  `NO_MARKET_DATA`, instrument not in the ledger); engine issues for the three new reasons;
  `applyUserPriceChecks` keeps a failing chosen listing; lookup refuses a non-shaped query with no
  outbound request; route bodies (schema, size, content type).
- Component: the page in each state (empty, market data off, attention filter default, all
  matched), the change panel (check, lookup results, acknowledge checkbox, conflict reload, undo),
  phone layout snapshot of a row, the post-import summary sentences; synthetic fixtures
  (`src/lib/listings/fixtures.ts`).
- Postgres: repository round trip, conflict on stale revision and on a second create; choice
  survives a rollback and re-import of its rows; fingerprint changes on save, change, and delete;
  valuation uses the chosen listing, the issue reasons, and `NO_MARKET_DATA`; the shared link is
  untouched by every choice; choose fetches when history is short and not otherwise; the listing
  lock and `LISTING_CURRENCY_CHANGED` under `racingClient`; `planListings` refreshes a listing that
  only a `ListingNeed` names; another user's token is 404 on every route; summary by batch; user
  export includes `listingChoices` and their instruments.
- Guardrails: tamper case for `UserListingChoice.instrumentIndex`; at-rest canary with a choice
  (the symbol only in shared tables, `ListingNeed` with no user id and day dates only); log canary
  drives every new route (forced failures included) and the page; the manifest test covers the
  three models.

### Documentation

`docs/ARCHITECTURE.md`: "Market Data" (the shared link is one of two sources; `ListingNeed` in
planning; "One shared link per instrument" rewritten as the shared default with a per-user
override), "Valuation Snapshot" (fingerprint, engine version 11), a new "Listing Choices" section
(model, routes, lock order, the review rule), "User Export", "Repositories".
`docs/PRIVACY_MODEL.md`: private data list, residual leaks ("A chosen listing": `ListingNeed`
says some user chose or confirmed a listing, and the year; the check's stored closes and fetch
audit time an interest as resolution's do), "One listing per instrument" amended, guardrail list.
`docs/DEPLOYMENT.md`: durations table, rate-limit rule, section 10 sentence. `AGENTS.md` code map.

### Known limits

- `ListingNeed` is never removed, so a listing chosen once is refreshed daily after every user has
  moved on; at the providers' pace each costs 1.5 s of the cron's 210 s.
- A user cannot state a quote currency; a listing whose provider states none can be chosen only
  after an admin states it.
- The check of a stored listing uses closes without session ranges, so it is stricter than
  resolution's (as the valuation's is).
- A choice for an instrument the catalogue later splits into lines (WP26) stays on the old
  instrument; the new line has none.
- Holdings and the Overview read prices from the valuation snapshot, so a choice shows after
  Update now, not at once.
- Lookup and check let a signed-in user make provider requests on demand, bounded only by the
  budget per request and the firewall rule.
- A holding's own page does not yet say that its listing is the user's choice (the service
  answers `market.source`; no component reads it). The Instrument prices page says it.

### As built

Built by four builders as the packages below say and merged in the order given there. Where the
build differs from the text above:

- A 5xx answer of the listing routes carries no `code` (the import routes' rule: one redacted log
  line, a fixed message). An unknown batch on the summary route is 404 `INVALID_REQUEST`.
- `PUT` and `DELETE` on `/api/listings/choice` are one route file and share its `maxDuration`;
  the delete makes no provider request.
- The durations are 195 s for check and choice and 130 s for lookup, not the table's, and the
  sums are not the ones above. A check that has started can make two provider requests (the
  chart and one FX request) and then store the FX rates in a transaction, so each sum counts
  from the last fetch's start (the budget less its reserve) and adds both requests and that
  transaction, which inside a request is limited to 5 s for a connection and 30 s to run
  (`REQUEST_TRANSACTION_OPTIONS`). `docs/DEPLOYMENT.md` "Function durations" has the table as
  built.
- Under "Want a look" a row the user settled in this visit stays in view, and the list's count
  names it apart ("2 instruments, plus 1 that no longer wants a look").
- While an instrument the user holds is still being matched, the page says "Nothing wants a look
  so far" and does not say that every instrument is priced.

**Checked in a browser** (a separate model, a development server and database, a synthetic
import of five held instruments and one closed, 1280 and 390 px): sign-up, import, the
post-import sentence and link, a check that disagrees and its acknowledgement, confirm, no
market price, undo, a save from a second tab answered 409 and recovered, lookup by ticker and by
ISIN and a refused query, Update now, the holding page's valuation note for a disagreeing
choice, and the automatic update after a choice made the valuation stale. It found the three
points fixed above and in the change panel (focus was dropped to the document after an action,
so Escape no longer closed the panel). Not exercised: choosing a different passing alternative,
a cross-currency alternative, a provider failure, market data switched off, a screen reader, and
contrast. The app has no dark palette; that is not this package's.

**Review.** A separate model read the merged build of this package and WP29 and reported ten
points, none of them private data leaving the host. Those that belong here, all fixed:

- A choice cleared and made again started at revision 1 again, so a save or a clear from a window
  that had read the first choice landed on its replacement. A new choice now starts at a random
  revision (`firstRevision`), and the route refuses a revision the column cannot hold.
- A listing whose currency an admin stated could be checked and chosen only while its stored
  closes covered the user's history; when prices had to be fetched it answered "no currency".
  Check, choose, and lookup now read such a chart in the admin's currency while the listing row
  still records it (`evaluateForUser`); automatic resolution does not.
- After a stale save reloaded the row, the panel could still hold a pick whose alternative was
  gone and act on it. The pick is now read against the row as it is (`reconcileSelection`).
- Changing a closed position moved the counts, which are over instruments held.

## WP29: model-suggested listings (built 2026-12-04, not deployed)

When the identifier providers give nothing that passes the user's trades, ask Claude Haiku
(`claude-haiku-5-5`) for candidate listings. **The model proposes; the price check decides.**

### Decisions

1. **A suggestion is only ever a candidate.** It is published to the shared link only by
   resolution's existing rules: it passed the resolving user's cross-check, the link was not
   usable (none, `UNRESOLVED`, `PRICE_CHECK_FAILED`), and the revision is the one read. It is never
   taken unverified and never preferred as the instrument's own listing. Otherwise it reaches a
   user only as an alternative they may choose (WP28).
2. **When it is asked:** (a) in resolution's second pass, when no candidate passed and the budget
   admits a model call; in practice that is the suggest route and the CLI (`scripts/market-data.ts
   resolve --suggest`), because the prepare and backfill budgets (16 s and 10 s) do not admit one;
   (b) automatically from the client for rows with `suggestible` (attention with reason
   `NO_LISTING` or `PRICE_CHECK_FAILED` on a shared link that is not usable, and no fresh cached
   answer): the review page asks for at most five per visit and the import form for the summary's
   `suggestible` tokens, one request at a time; (c) when the user presses "Suggest listings" on any
   row.
3. **What is sent:** one instrument's shared catalogue facts and fixed instructions: name, ticker,
   ISIN, catalogue currency, exchange code, asset type, and the display names of catalogue
   brokers whose aliases the instrument carries. Never the user's own accounts or brokers (sealed),
   ids, email, amounts, quantities, prices, trade dates, or which user asked. The instrument name
   is the first importer's shape-checked text and is passed as data; whatever the model answers is
   shape-checked and can only become a candidate that must pass a price check, and the call has no
   tools.
4. **Shared cache:** the answer depends only on shared facts, so one `ListingSuggestion` row per
   instrument serves every user. Fresh for 30 days (`SUGGESTED`, `NONE`, `REFUSED`) or one day
   (`FAILED`), and only while `requestDigest` (SHA-256 of the prompt version and the request facts)
   is unchanged. A rate-limited call is not cached.
5. **Off unless configured:** with `ANTHROPIC_API_KEY` unset (or `MARKET_DATA_ENABLED` false)
   nothing is sent, `listingSuggestionsEnabled()` is false, the button is hidden, and the route
   answers 503 `SUGGESTIONS_DISABLED`. The app sets no limit on requests per day (the plan's daily
   cap was built and then removed; see "As built"): the spend limit belongs on the API key.

### The call

- The official SDK (`@anthropic-ai/sdk`, a new dependency: typed errors and the current request
  format), constructed with `maxRetries: 0`, `timeout: 20_000`, and the provider layer's `fetch`
  (so the log canary's recorder sees it). Model `claude-haiku-5-5`, `max_tokens: 1024`, effort
  `low`, structured output with the JSON schema below, no sampling parameters, no thinking budget.
  **The builder reads the current Anthropic API documentation (Messages, structured outputs,
  effort, stop reasons, errors) and does not rely on memory for the request shape.**
- Output schema: `{ listings: Array<{ yahooSymbol: string; exchange: string | null;
  quoteCurrency: string | null; confidence: "high" | "medium" | "low" }> }`, at most three. After
  parsing, each entry is checked again: `isTickerSymbol` and `YAHOO_SYMBOL_PATTERN`,
  `isExchangeCode`, `normalizeQuoteCurrency` then `isCurrencyCode`; a failing entry is dropped and
  counted. No free text is requested, stored, or shown.
- `stop_reason` `refusal` is `REFUSED`, `max_tokens` is `FAILED`; `RateLimitError` is
  `rate_limited`; any other error is `FAILED`, logged as `safeError` (never the key or the body).
- Audit: one `MarketDataFetch` per call: provider `anthropic`, `requestKey` `suggest <ISIN or
  ticker>`, `url` the fixed Messages endpoint, the response JSON gzipped, `report` `{ purpose:
  "listing-suggestion", model, promptVersion, request: <the facts sent>, symbols, dropped, usage }`,
  `errorMessage` the error's type only. Pruned after 90 days with the other responses.

### Contracts

```ts
// src/lib/market-data/suggestion-source.ts (WP28's backend package creates it)
export type SuggestedListing = { symbol: string; exchange: string | null; quoteCurrency: string | null; confidence: "high" | "medium" | "low" };
export type SuggestionAnswer =
  | { kind: "suggested"; listings: SuggestedListing[]; cached: boolean }
  | { kind: "none"; cached: boolean } // no answer, or refused
  | { kind: "unavailable"; reason: "disabled" | "rate_limited" | "error" | "no_time" };
export interface SuggestionSource {
  /** One instrument, from the shared catalogue only; at most one model request; never throws for a provider failure. */
  suggest(instrumentId: string, budget: TimeBudget | undefined): Promise<SuggestionAnswer>;
}

// src/lib/market-data/suggestions.ts (WP29)
export function createSuggestionSource(deps: { prisma: PrismaClient; provider: ListingSuggestionProvider | null; now?: () => Date }): SuggestionSource;
export function suggestionFactsOf(prisma: PrismaClient, instrumentId: string): Promise<SuggestionFacts>;
export type SuggestionFacts = { name: string; symbol: string | null; isin: string | null; currency: string | null; exchange: string | null; assetType: string | null; brokers: string[] };

// src/lib/market-data/providers/anthropic.ts (WP29)
export type ListingSuggestionResult =
  | { kind: "ok"; listings: SuggestedListing[]; dropped: number; raw: string; model: string; usage: { input: number; output: number } }
  | { kind: "refused" | "failed" | "rate_limited"; errorType: string | null; raw: string | null };
export interface ListingSuggestionProvider { suggest(facts: SuggestionFacts): Promise<ListingSuggestionResult> }
export function createAnthropicSuggestionProvider(env: { ANTHROPIC_API_KEY: string }, opts: { fetch: typeof fetch }): ListingSuggestionProvider;
```

Resolution (`resolution.ts`, WP28's backend package): `CandidateMethod` gains `user_lookup` and
`model_suggestion`; `chooseCandidate` takes a listing unverified, or as the own listing, only when
one of its sources is an identifier provider, the file's ticker, its suffix rewrite, or `manual`
(today's `notSearchOnly`, now excluding the two new methods as well as the search);
`resolveInstrumentLinks` takes `suggest?: SuggestionSource` and, per instrument where no candidate
passed and `hasTimeFor(budget)`, asks it and evaluates up to `MAX_SUGGESTED_CANDIDATES = 2`
listings not already tried (sources `["model_suggestion"]`), then chooses over all evaluations.
`LinkResolutionResult` gains `evaluations: Array<{ symbol: string; method: CandidateMethod;
priceCheck: PriceCheck | null; failure: "not_found" | "no_currency" | "no_bars_in_range" | "error" |
null; quoteCurrency: string | null }>` (request-only figures) so the suggest route builds evidence
without a second fetch.

The suggest route: resolve the token; when the shared link is not usable, call
`resolveInstrumentLinks({ instrumentIds: [id], facts, suggest, budget })` and read `published`
from the result; otherwise ask the source and `checkListing` each suggestion. Answer
`SuggestListingsResponse` with the suggestions as alternatives (`origin: "SUGGESTION"`, `foundBy:
"model suggestion"`, `confidence`). Budget `LISTING_SUGGEST_BUDGET_MS = 45_000`; the model call
starts only with 25 s left. `listingSuggestionsEnabled()` becomes `env.MARKET_DATA_ENABLED &&
Boolean(env.ANTHROPIC_API_KEY)`; `suggestible` and `ListingSummary.suggestible` are filled from
it and the cache.

### Tests

- Unit: the provider's request (URL, model, schema, the body holds exactly the facts, no key in
  anything recorded), validation drops malformed entries, refusal and truncation and each error
  class; `chooseCandidate` never takes a model-only or lookup-only candidate unverified or as own
  listing; the digest changes with the prompt version and each fact.
- Postgres: cache reused across two users and refreshed when a fact changes; a passing
  suggestion published with method `model_suggestion` over an `UNRESOLVED` link, never over
  `MANUAL`, `NO_MARKET_DATA`, or a usable link; a failing one only offered; audit row content.
- Guardrails: the privacy test asserts the model request carries no canary of the user's (account
  names, amounts, dates, email) and no catalogue id; log canary drives the suggest route with the
  recorder answering the Messages endpoint, and once with the key unset.

### Documentation

`docs/PRIVACY_MODEL.md` (written by the WP28 privacy owner from this plan): rule 4 gains "Anthropic's
Messages API, only when `ANTHROPIC_API_KEY` is set: one instrument's shared catalogue facts (name,
ticker, ISIN, currency, exchange code, asset type, and the catalogue brokers its aliases name) with
fixed instructions, made in a signed-in user's request but carrying nothing of theirs; Anthropic
receives it under the operator's API terms"; residual leaks gain "Suggestions": the cache row and
the audit say someone asked about an instrument that day and what the model answered, and a
published link's `model_suggestion` method says the same as a search match's. `docs/ARCHITECTURE.md`
"Market Data" (the second pass, the cache, the cap), `docs/DEPLOYMENT.md` (the two environment
variables, Anthropic key handling), `README.md`, `.env.example`, `AGENTS.md`.

### Known limits

- Prepare and the post-import backfill never ask the model (their budgets are too short); the
  client's automatic requests and the CLI do.
- Two requests for one instrument at the same moment may both call the model.
- A suggestion found for a usable link (the user's own check failed) helps that user only.
- The answer's quality is unmeasured; an evaluation set of synthetic instruments with known
  listings is a later step.
- No request has been made to the real API: every test answers from a recorder. The first real
  answers are to be read after the key is set (`scripts/market-data.ts resolve --suggest` asks for
  one user's instruments and reports each one's outcome; the answers are in `ListingSuggestion`).

### As built

- The request sets no thinking parameter, so the model's default applies and any thinking counts
  toward `max_tokens` (1,024). A truncated answer is handled as a failure and cached for a day.
- "At most three listings" is asked for in the instructions and enforced again on the answer.
- The review marks a row `suggestible` only when it wants a look for having no listing or a
  failed price check, the shared link is not usable, and no fresh answer for its present facts
  is cached; the summary names at most five such instruments.
- The log canary allows the instrument's name in requests to the model's host and nowhere else
  outbound; the model key may appear only in that host's request header.
- `SuggestListingsResponse` also carries `valuationStale: boolean`: whether the user's valuation
  is no longer current after the request. `published` speaks only of a model's listing, and
  resolution in the same request can publish an identifier provider's listing; the page shows its
  Update now bar from `valuationStale`.
- A row is also `suggestible` while its cached answer names a listing that no stored candidate
  record of the link shows as checked (`suggestionsLeftUnchecked`): the answer arrived with no
  time left to fetch it, and asking again fetches it without a second model request.
- The suggest sum is the last start (25 s), a check's two provider requests and FX store, and
  the publication and its fallback transaction, each under a request's limits: 195 s of the
  route's 240 s.
- The daily cap (`LISTING_SUGGESTIONS_DAILY_LIMIT`, 500 requests per UTC day, with a reservation
  under an advisory lock) was removed at the maintainer's decision on 2026-12-05, with its
  setting, its `daily_limit` answer, and the reservation. The cache is the only bound left in the
  app: one request per instrument and set of facts while its answer is fresh. The audit row is
  written after the call, so a request that died mid-call leaves none. Set the spend limit on the
  key in the Anthropic Console.

**Review.** The points of the same review that belong here, all fixed:

- A listing the model suggested and that then failed its check, or had no data, counted as a
  verdict on a usable link that named the same listing, and could clear it for every holder. An
  evaluation made only because the model named it now rejects no link.
- The daily cap counted finished requests, so requests at the same moment could all pass it and a
  request that died was never counted. A request now reserves its place first: under one advisory
  lock it counts the day's audit rows and inserts its own, and completes that row after the call.
  (The cap was removed later; see "As built".)
- Resolution looked at its time budget only between instruments, so one admitted instrument could
  run the search, five fetches, the model, and two more fetches past the deadline, and the suggest
  route could outrun its 240 s. It now starts no candidate fetch once the budget is spent. An
  instrument cut short has an incomplete comparison: a usable link is kept and a candidate already
  taken is published, each retried the next day; with neither, nothing is written and it stays
  due (the run's first instrument apart; see the second reading below). The suggest request keeps
  a 20 s reserve (`LISTING_SUGGEST_RESERVE_MS`), and the prepare
  step's budget went from 8 s to 16 s so that one call has time for one instrument's whole pass.
- `resolve --dry-run --suggest` asked the model and wrote its audit row and the cache while
  printing that nothing was written. The two flags together are refused.
- The page showed no "Update now" bar after a suggestion was published. It does now.
- The log canary's recorded model answer was not in the contracted shape, so no suggestion ever
  reached the price check in that test. It is, and the test asserts that one did.

**Second reading.** The same model read the fixes. It found the browser fixes and eight of the
ten points complete, and four further points, all fixed. These last fixes were not read again.

- The duration sums left out database transactions: after a run's last provider request came
  the FX rates' store, the publication, and a fallback, each allowed 30 s for a connection and
  120 s to run, so the suggest route could pass its 240 s and prepare its 120 s. Market-data
  transactions inside a user's request now run under `REQUEST_TRANSACTION_OPTIONS` (5 s and
  30 s), every sum counts them, and prepare, check, choice, and lookup have longer durations
  (245, 195, 195, and 130 s). The cron and the command line keep the longer limits.
- A prepare step whose first instrument was cut short left it due, and the next step started
  with it again, so a slow provider could hold every later instrument back for good. The run's
  first instrument, which had the whole budget, is now recorded with what was tried and tried
  again the next day; only a later instrument cut short is left due.
- A model answer that arrived with no time left to fetch its listings was cached, and the row
  was not asked about again by itself for up to 30 days. Such a row stays `suggestible`.
- The suggest route could publish an identifier provider's listing while answering `published:
  false`, and the page then showed no Update now bar. The answer carries `valuationStale`.

Left as they are: the import commit's 300 s covers every retry of the ledger transaction with
the backfill's usual overrun, or one attempt with the backfill's whole worst case, but not both
at their worst (376 s); the commit stands before the backfill starts, and a page that opens on a
stale valuation rebuilds it. The cron's sum counts no transaction after its last request (its
transactions keep the 120 s limit, because a listing's revised history is rewritten row by row).
A transaction that passes the request's 30 s fails the request and writes nothing. No duration
has been measured on the platform, and no request has been made to the real model.

## Builder packages for WP28 and WP29

Four builders, each in its own worktree from the commit that adds this plan. Files are owned by
exactly one package; another package that needs text in an owned file hands it to the integrator.
Only one Postgres test database exists (127.0.0.1:5443): packages A, B, and D run the integration
suite, one at a time, as `flock /tmp/portfolytics-pg-test.lock npm run test:integration`.
Package A commits the schema, migration, and manifest first; B and D rebase onto that commit before
their first integration run.

**A. Choice store and valuation.** Creates `prisma/migrations/20261207010000_listing_choices/`,
`src/lib/vault/repos/listing-choices.ts`, `src/lib/valuation/listing-choices.ts`, their tests.
Edits `prisma/schema.prisma` (all three models), `src/lib/vault/manifest.ts`, the lint list,
`src/lib/ledger/loader.ts`, `src/lib/valuation/{inputs,engine,fingerprint,version}.ts`,
`src/lib/analytics/services/instruments.ts`, `src/lib/export/user-export.ts`, `scripts/valuation.ts`
(`explain` names a choice), `tests/integration/{vault-tamper,vault-at-rest,vault-repositories,user-export,valuation}.test.ts`,
`docs/PRIVACY_MODEL.md` (WP28 and WP29 text). Hands ARCHITECTURE and AGENTS text to B.

**B. Listing operations, routes, resolution.** Creates `src/lib/listings/{types,evidence,review-state,review,choose,lookup,flags,errors}.ts`,
`src/lib/market-data/{listing-needs,suggestion-source}.ts`, `src/app/api/listings/{summary,check,choice,lookup}/route.ts`,
`tests/integration/listings.test.ts`, unit tests. Edits `src/lib/market-data/{resolution,refresh,jobs}.ts`
(budget constants live in `jobs.ts`), `src/lib/deploy/__tests__/platform-config.test.ts`,
`tests/integration/{market-data,log-canary}.test.ts`, `docs/ARCHITECTURE.md`, `docs/DEPLOYMENT.md`,
`AGENTS.md`. Assumes A's repository and loader signatures as written here; until A lands it may
stub `loadListingChoices` locally and must drop the stub when rebasing.

**C. Review page and post-import step.** Creates `src/app/instruments/page.tsx`,
`src/components/listings/*` (`InstrumentReview`, `ReviewTable`, `ChangePanel`, `EvidenceLine`,
`PostImportListings`) with `__tests__/`, `src/lib/listings/fixtures.ts`. Edits
`src/components/ImportForm.tsx`, `src/components/analytics/shell/url-state.ts` (`LEDGER_ROUTES`).
Copies `src/lib/listings/types.ts` verbatim from this plan and stubs `review.ts` and `flags.ts`
with the exact signatures above returning fixtures; the integrator keeps B's files. Needs no
database. Hands the log-canary step for `/instruments` to the integrator.

**D. Model suggestions (WP29).** Creates `src/lib/market-data/providers/anthropic.ts`,
`src/lib/market-data/suggestions.ts`, `src/app/api/listings/suggest/route.ts`,
`tests/integration/listing-suggestions.test.ts`, unit tests. Edits `package.json`,
`package-lock.json`, `src/lib/env.ts`, `.env.example`, `README.md`. Assumes B's `SuggestionSource`,
`resolveInstrumentLinks({ suggest })`, `evaluations`, `checkListing`, and `loadReviewRow` as written
here, against stubs until B lands. Hands to the integrator: the body of `listingSuggestionsEnabled`,
the fill of `suggestible`, the CLI flag in `scripts/market-data.ts`, the platform-config entry for
the suggest route, the log-canary steps and the recorder's Messages answer, and its ARCHITECTURE,
DEPLOYMENT, and AGENTS text.

**Integration order:** A, then B (rebased on A), then D (on B), then C (on D), then the handed
text, then the whole verification (`typecheck`, `test`, `lint`, the integration suite, `build`)
and this plan's status table. A review by a separate model reads the merged result before deploy.

## WP30: opening a page brings prices up to date (built 2026-12-06, not deployed)

The owner asked (2026-12-06) that opening the app show the newest finished-session closes
without waiting for the next morning's cron. WP27 made a page rebuild a stale valuation from
stored prices; nothing fetched prices on open, so a page opened after the London or New York
close still showed the day before until 05:00 UTC.

### Decisions (the owner's)

1. **Refresh on open.** An analytics page fetches the newest finished-session closes for the
   listings the user's valuation uses, fills FX, and rebuilds the valuation if that made it
   stale. Stored figures show at once; the page refreshes in place when done.
2. **Fast.** The provider's multi-symbol request, and a lower pace between requests.
3. **No "last updated" label.** The evidence strip reads "Prices at <date> · updating" while the
   refresh runs, then shows the new date.
4. **The daily cron keeps its full per-listing fetch.**

### Plan

**The request.** Yahoo's `GET /v7/finance/spark?symbols=A,B,…&range=5d&interval=1d`
(`fetchRecentSessions` in `providers/yahoo.ts`). Probed from the development host on 2026-12-06
(a Sunday) with well-known public tickers: each symbol's entry is a chart result with the full
chart metadata (currency, exchange time zone, the current regular trading period, the
regular-market price and time, `priceHint`) and its last five daily closes; v8's spark has no
metadata, so v7 it is. 20 symbols answered (24 KB); 30 and 60 answered 400 ("Number of symbols
needs to be less than or equal to 20"); an unknown symbol is left out of the answer; all unknown
answers 404 with `"code": "Not Found"`. So: chunks of at most 20 (`SPARK_MAX_SYMBOLS`, the
adapter refuses to send more), a symbol missing from the answer is "no answer for this listing",
and "Not Found" is every symbol missing. Each entry is read by the chart parser's own rules
(`interpretChartResult`, shared with `parseYahooChart`, whose output is unchanged): dates in the
exchange's zone, `cleanClose`, the settled-quote fill, and no bar for a session until it is
established as finished, decided by the bar's own instant, never by its date alone (a session
can start on one local date and end on the next): with a trading period in the answer, until
`SESSION_SETTLE_MS` (20 minutes) after the period's end only a bar whose instant is before the
period's start (an earlier session) is kept; when the answer names no period, only a bar whose
date is before the exchange's local date 20 minutes ago (`firstUnsettledDate`) and whose own
instant is at least a day plus 20 minutes old (`MAX_SESSION_MS`: no session is longer than a
day), so such an answer can hold a close back up to a day; with no usable exchange zone either
(bars dated in UTC), the date is taken in UTC−12, the last zone in which a day ends. The rule is the chart parser's, so every caller (the top-up, its fallback, the cron,
prepare, resolution, a listing check) keeps it. A `User-Agent` other than the configured default
was answered 429 in the probe; the default is used.

**Append only, and how each case is decided.** `decideTopUp` accepts a listing's answer only to
add closes for sessions after its newest stored close (`historyTo`). Anything it cannot
establish falls back to the cron's per-listing fetch for that listing (`fetchListingsNow`: the
incremental chart fetch, which refetches the whole history when the overlap moved, stores splits,
and handles a currency change). The rules, in order:

| Case | Decided by | Outcome |
|---|---|---|
| Listing absent from the answer, request failed (not a 429), or symbol not ticker-shaped | the answer itself | fallback (`not_in_answer`, `batch_failed`, `not_ticker_shaped`) |
| No regular session end in the metadata | `meta.currentTradingPeriod.regular.end` missing | fallback (`session_unknown`): a finished, settled session cannot be told |
| Currency changed | `meta.currency` (raw, shape-checked) differs from `providerCurrencyRaw`, including one appearing or disappearing | fallback (`currency_differs`) |
| Exchange changed | `meta.exchangeTimezoneName` differs from the stored zone | fallback (`timezone_differs`) |
| No overlap | no bar on `historyTo` | fallback (`no_overlap`) |
| Overlap gap | a bar on or before `historyTo` whose day is not stored | fallback (`overlap_gap`) |
| Split or revision | any overlapping close not exactly equal (as decimals) to the stored close. Yahoo adjusts earlier closes for a split, so a split after `historyTo` shows here; so does a revision or another precision | fallback (`overlap_mismatch`) |
| Missing close | a session after `historyTo` with a null close that is not the open session | fallback (`missing_close`) |
| Unfinished or unsettled session | the parser drops its bar (now before end + 20 min) and names it `openSession` | not stored; earlier settled sessions are still appended |
| Odd date | a new bar after the session the metadata names, or on the open session | fallback (`unexpected_date`) |
| Suspect move | a new close 1.2 times the one before it or more, or that much less (`SUSPECT_MOVE_RATIO`) | fallback (`suspect_move`): a split not yet adjusted, or a pence slip |
| Nothing new | no bar after `historyTo` | current |
| Otherwise | | append the new closes; with an exactly matching overlap no split falls after them, so they are as traded |

The append runs in one transaction with the answer's audit row: it locks the listings it writes,
leaves alone one whose `historyTo`, currency, zone, or version (`lastChangedAt`) another writer
changed since it was read before the claim ("superseded"), inserts with `skipDuplicates`, and
moves `historyTo` and `lastChangedAt` (so valuations go stale).

**Publication.** Every writer of a listing's closes publishes only over the version it read
before its provider request started (`ListingVersion` in `store.ts`: the listing's
`lastChangedAt`, or no row). Under the listing's row lock, a version that moved means another
writer published closes since: the answer may be the older one, so it is discarded, nothing is
written, and the listing stays due (a full fetch leaves `lastFetchedAt` alone; a superseded
top-up keeps its claim, the other writer having just published). `markListingChanged` stamps
every change with the database's time of the write and at least a millisecond after the stored
value, so `lastChangedAt` never goes backwards and every change is a new version. The writers:
the full and incremental per-listing fetch (`fetchListing`, the cron's, prepare's, and the
top-up's fallback), the top-up's append, and resolution's stored closes
(`storeAcceptedListing`, which also serves a manual link and a listing check or choice). The
lock is `FOR NO KEY UPDATE` and is taken before the transaction inserts anything that references
the listing (its fetch audit row): two writers each holding the foreign key's `KEY SHARE` and then
asking for `FOR UPDATE` would deadlock. A superseded answer keeps its audit row (`OK`, the request
happened) but recorded as not full-history, with `superseded: true` in its report, so no coverage
reader counts it: `lastFullFetchFrom` (the planner's backfill decision and the listing check's)
reads only full-history rows, and the listing's `lastFetchedAt`, `lastSuccessAt`, and
`lastFullFetchAt` are not set. `lastFetchedAt` stays the full fetch's, so the cron still refetches the
listing in full the next morning and corrects anything the top-up could not see.

**Scope.** The usable shared links of the instruments in the user's ledger, the stored listings
of the user's listing choices, and every benchmark (`openRefreshScope`). The instrument ids are
read from the transactions' blind index (`loadLedgerInstrumentIds`), so the route decrypts one
row per instrument rather than the ledger. Only tickers and the fixed range leave the host.

**The minimum gap.** One named constant, `TOP_UP_MIN_GAP_MS` (one hour), read in one place
(`topUpListings`), kept on the shared listing row (`MarketSymbol.lastTopUpAt`, one additive
nullable column). Each chunk's listings are claimed with one conditional `UPDATE … RETURNING`
just before its request: claimed only if neither a top-up nor any fetch (`lastFetchedAt`: the
cron, a prepare step) touched it within the gap. Two tabs or users at once claim disjoint sets.
The claim never waits for a row lock (`FOR UPDATE SKIP LOCKED`): a listing whose row another
writer holds is being written now and needs no request, and a wait (up to the cron's 120 s
transaction) would start the request after the budget. The budget is checked again after the
claim, and claims whose request does not start are released (`lastTopUpAt` back to null).
A separate column, not `lastFetchedAt`, because the cron skips listings fetched in the last six
hours and must still make its full fetch. The cheap skip (`noSessionSince`): a listing already
holding today's close in its exchange's zone, or the last weekday's at a weekend (except
`CRYPTOCURRENCY`), is not claimed. Listings disabled, backing off, or without history (a
backfill, prepare's job) are skipped too.

**FX.** After the listings, `refreshFx` runs unless a successful FX request was checked within
the gap (`fxDue`, from the latest Frankfurter audit row's `checkedAt`).

**One flow on open.** `AutoValuationUpdates` (the analytics shell) owns the order: price refresh
first (once per page load, at most once per tab every 10 minutes), then, if the answer counts
pending instruments, up to four prepare steps, then one unforced rebuild if stale. What is
bounded is how long the page shows the refresh as running: 45 s for the refresh
(`PRICE_REFRESH_WAIT_MS`), then 90 s in all for the prepare loop (`PREPARE_ON_OPEN_MAX_MS`, after
which no further step starts). At a deadline the strip stops saying "updating"; no request is
abandoned, and what follows is decided when the requests have answered (`afterPrices` is
`pending` until then and no automatic rebuild starts). The rebuild stays with the existing
consumer hooks (`UpdatingNotice`, the not-built state); so WP27's rules hold (none after FAILED
or while UPDATING, none for an empty ledger) and there is one build per page open, not one per
phase. The answers decide: "built" when a prepare step built, and no rebuild follows whatever
state the page opened in; "rebuild" when the refresh answered `valuationStale` or a prepare step
stored prices, and exactly one rebuild follows, on a page that opened CURRENT or stale alike,
past the per-tab automatic-update throttle; "none" otherwise, when a stale page rebuilds under
WP27's rules. The page load's one automatic rebuild is handed out by `takeRebuild`, kept in the
page's memory, so two consumers start one even with browser storage blocked or full. A failed refresh shows no banner;
Update now stays the manual path.

**Pacing.** `MARKET_DATA_MIN_INTERVAL_MS` from 1,500 to 250 ms: twelve unpaced chart requests in
a row from the development host all answered, about 0.08 s each, and the top-up's requests carry
twenty listings each. The cron's budget comment and `platform-config.test.ts` now count 250 ms
plus a 1.25 s allowance for each request's own time and transaction (at least 135 listings a run;
several hundred at measured speeds); prepare's identifier pass is about 10.5 s of its 12 s. The
deployed environment can still override it (`MARKET_DATA_MIN_INTERVAL_MS`, read at start;
`1500` restores the old pace).

**Quotes for WP31.** Each entry's latest traded price is parsed separately (`parseProviderQuote`
→ `ProviderQuote`: the literal `regularMarketPrice` text, `priceHint`, the shape-checked
currency, `quotedAt`, the session end, the exchange zone) and returned in `TopUpReport.quotes`
with its answer's fetch audit id and fetch time. Nothing stores it.

**Route.** `POST /api/market-data/refresh`, `maxDuration` 130: the scope reads (20 s allowance),
the 20 s budget's last start at 16 s, one provider request (32.5 s) and one transaction (35 s)
after it, and the pending count and valuation state (20 s): 123.5 s. No claim waits for a lock,
and the budget is checked after each claim, immediately before each per-listing request (a
revision's full refetch included), and inside `refreshFx` after its planning reads, immediately
before the FX request, so nothing starts after 16 s. It never rebuilds.

### Tests

- Unit: the spark adapter (URL, headers, refusals, parsing, quotes, the open session before and
  after settling, null closes, missing, unrequested, duplicate, and mismatched entries, "Not
  Found", every error mapping), every `decideTopUp` rule, and `noSessionSince`.
- Postgres (`tests/integration/market-data-top-up.test.ts`, the real adapter over a synthetic
  exchange): one request appends and touches no stored close, with its audit row, `historyTo`,
  `lastChangedAt`, the untouched `lastFetchedAt`, and the quotes; chunks of 20; an unfinished or
  unsettled session not stored; the gap (no request within it, whoever fetched; two callers at
  once claim once; the weekend skip); a revised close, a split, a currency change, and a missing
  listing each fall back to the chart fetch, which stores the split and un-adjusted closes; a 429
  stops the run with nothing written and keeps the claim; FX once per gap; and a user's scope
  (links, choices, benchmarks) topped up, the valuation stale, and the rebuild pricing the new
  session. From the review: an answer without a trading period stores no unfinished session
  through the fallback; a full fetch held while a top-up publishes is discarded, a top-up held
  while a full fetch publishes is discarded, and so is one whose stored closes were revised
  between its read and its lock; the claim skips a locked row without waiting; and a claim that
  spends the budget starts no request and gives its claims back.
- Privacy (`market-data-privacy.test.ts`): after the route's loader reads, the top-up touches
  shared tables only; the request carries the tickers, range, and interval only; the audit row
  holds nothing user-derived. The log canary drives the route signed in and under every forced
  failure.
- Components (`price-refresh.test.tsx`): the strip's "updating" text; one refresh and no build
  when current; one unforced rebuild after a stale answer, with the page refreshed; a stale page
  waiting for the refresh; failures quiet; the throttle; nothing on demo data; none after FAILED;
  the prepare loop to a build, to its step bound, and stopping on a failed step. From the review:
  a stale answer rebuilds a stale page inside the throttle, once for two consumers; a prepare
  build on a stale page is the only build; and the 45 s and 90 s deadlines abort the wait.
- `platform-config.test.ts`: the route's worst case, the pacing, and the open budget.

### As built

- A rate-limited multi-listing request stops the run: its listings keep their claims for the
  hour (a back-off), every other claim whose request did not start is released, and nothing falls
  back. The route then answers `PARTIAL`.
- A rejected (fallback) listing whose per-listing fetch does not start in the budget is released
  and stays due for the next open or the cron.
- The route counts pending instruments only when a cheap look at the links says some may be due
  (`mayHavePendingInstruments`); the full count decrypts the ledger's instrument facts.
- The client throttle (10 minutes) and the shared gap (one hour) are separate: the throttle keeps
  a tab from posting on every navigation; the gap decides what reaches the provider.
- The log line is `market_data.open_refresh` (counts, `rateLimited`, `durationMs`), or
  `market_data.open_refresh_failed` with `safeError`.

### Known limits

- **Unverified:** how the spark answer behaves while a session is open (the probe ran on a
  Sunday); the parser's settle rule and `openSession` cover it the way they cover the chart, but
  the live shape is not seen. Whether Yahoo answers it, and the 250 ms pace, from Vercel's shared
  addresses without 429s. The route's duration on the platform. All three are first-deploy checks
  (docs/DEPLOYMENT.md "Facts in this runbook that the first deployment must confirm", 12).
- Holidays are not known: on an exchange holiday a listing is asked for and found current.
- A listing in scope but not yet linked (prepare's job) or without history is not topped up.
- A failed (non-429) request falls every listing in it back to per-listing fetches, bounded by
  the budget; on a bad day most of a large portfolio waits for the cron.
- The rebuild after the refresh is one more request from the page (WP27's), not part of the
  refresh; a tab closed between the two leaves the valuation stale for the next open.
- The suspect-move ratio (1.2) sends a genuine one-day move of 20% to the per-listing fetch,
  which then stores it: slower, not wrong.
- The route's duration counts the connection pool's wait only for transactions (their
  `maxWait`), not for plain reads, as every other derivation here does.
- An answer with no trading period holds a close back until a day and 20 minutes after the
  bar's own instant (a London bar stamped 08:00 is stored from 08:20 the next day); with no
  exchange zone either, also until its date has ended in UTC−12. Such answers have not been seen.
- A page whose refresh or prepare step never answers (a connection the browser keeps open) stops
  showing "updating" at the deadline but starts no automatic rebuild; Update now is the path.

**Review.** A separate model read the three WP30 commits and reported six defects, all fixed. It
found sound the atomic disjoint claim, the ordinary fast path, ordinary appends changing the
fingerprint, the user-scoped loader query, the outbound requests, the migration, and the 250 ms
default being wired through.

- An answer with no trading period could store the session in progress: the top-up fell back on
  `session_unknown`, but the chart fetch kept every bar. The chart parser now keeps a bar only
  when its session is established as finished, for every caller (the rule under "The request").
- A full fetch whose request started before a top-up could publish its older answer over the
  top-up's newer close, and move `lastChangedAt` back to its start time. Every writer of closes
  now publishes only over the version it read before its request (`lockForPublication`, the
  top-up's lock), discarding its answer otherwise, and `lastChangedAt` is the database's time of
  the write, never earlier than before. Changed: the per-listing fetch (full and incremental),
  the top-up's append, resolution's stored closes (and so a manual link and a listing check or
  choice), and the trade-inferred currency clear's stamp. Already safe: FX (writes no closes) and
  the claim (writes only `lastTopUpAt`).
- The 156 s derivation left out the claim's wait for a row another writer held, which could run
  to the cron's 120 s transaction. The claim now skips a locked row, the budget is checked after
  the claim and before each per-listing request, and unused claims are released; the route's
  worst case is 123.5 s and its `maxDuration` 130.
- A page that opened stale inside the per-tab automatic-update throttle stayed stale when the
  refresh stored new prices. A `valuationStale` answer (or prepare storing prices) now leads to
  exactly one rebuild whatever state the page opened in (FAILED and UPDATING apart, WP27's rule).
- A prepare step that completed a build did not stop the stale page's own recompute, so the page
  built twice. A build in the price phase is now the page open's one build.
- The prepare loop's 90 s only stopped new steps from starting, so a slow step held the page for
  its whole duration. The page now aborts its wait at 90 s, and the refresh request at 45 s,
  then settles the price phase; the server's step finishes and its work stays stored. (The second
  reading below replaced the abort.)

**Second reading.** The same model read the three fix commits and found six issues, all fixed,
each with a test that fails without its fix.

- An overnight session (23:00 to 01:00 the next day) could be stored while open: the parser
  dropped only the bar dated on the session end's date, and with no period it kept the bar after
  local midnight. The parser now decides by the bar's own instant (the rule under "The
  request"); a missing-period answer can hold a close back up to a day.
- A full fetch discarded as superseded kept its audit row as a full-history fetch of its range,
  so a historical backfill that lost publication counted as coverage and was never retried. A
  superseded answer is now recorded as not full-history (`superseded: true` in its report, no
  migration), in `fetchListing` and `storeAcceptedListing`. Readers checked: `lastFullFetchFrom`
  (the planner and the listing check), pruning (keeps the newest full-history body, so a
  superseded body ages out), the FX history and `fxDue` (Frankfurter rows only), and the
  listing's `lastFetchedAt`, `lastSuccessAt`, and `lastFullFetchAt` (not set when superseded).
- The publication lock (`FOR UPDATE`) came after the fetch's audit insert, which holds the
  foreign key's `KEY SHARE`, so two fetches of one listing could deadlock. It is now taken first
  and is `FOR NO KEY UPDATE`; the top-up's append lock is `FOR NO KEY UPDATE` too. Resolution, a
  manual link, and a listing check or choice already lock the listing `FOR UPDATE` before any
  insert, and keep it; `storeAcceptedListing` now also takes the publication lock before its
  audit row.
- The page's deadlines abandoned their requests: a refresh answering after 45 s with new closes
  left a current page unrebuilt, and at 90 s the rebuild started before the prepare step in
  flight finished, so prices it then stored got none. A deadline now only ends what the page
  shows as running; the requests are followed and their answers decide, when they come, as
  before (one rebuild, or none after a prepare build).
- FX could start after the cutoff the 123.5 s derivation assumes: the budget was checked before
  `refreshFx`'s planning reads, not after them. `refreshFx` takes the budget and checks it again
  immediately before the request (the cron's call is unchanged).
- With browser storage blocked, the throttle answered yes to every consumer, so after one took
  the owed rebuild another could still start one (two recomputes under StrictMode). The page
  load's one automatic rebuild is now handed out only by `takeRebuild`, in page memory; the
  throttle stays a separate record.

**Third reading (2026-12-07).** The same model read the second round's fixes with WP32 phase 1.
It found the parser, the coverage record, the locks, the FX budget, and the rebuild ticket
closed (the locks by reading the source, not by a database run), and two gaps left in the page's
flow, both fixed with tests:

- Leaving a page before its refresh answered lost the answer: the page navigated to neither
  followed that refresh nor started its own (the tab's throttle was taken), so it could keep old
  figures with no rebuild. The refresh and its prepare steps now live in page memory
  (`PriceOperation` in `UpdateNow.tsx`), not in the page that started them: a page that opens
  while they run follows them and applies their answer exactly once, and an answer that came
  while no page ran the flow is kept for the next one for ten minutes. It holds no figures, is
  written only in the browser, and ends with the tab.
- A prepare step that stored listings or closes and then answered an error left the page with no
  rebuild. A step counts once it is sent, so an error or a lost request owes one unforced rebuild
  (a no-op when nothing changed) and the Instrument prices page reloads its rows.

Left as it is: a request that never answers leaves the page with no automatic rebuild (Update
now is the way out), and with a trading period that names only its end a previous close stamped
exactly at that end is held back until the period settles.

## WP31: live prices (planned 2026-12-06, revised 2026-12-07)

The owner asked (2026-12-06): "Can we also do live prices instead of last close?" Today's value
should come from the latest quotes while markets are open. The owner likes the evidence strip's
"Prices at <date>" wording and does not want a separate "last updated" time.

This package builds on WP30 (being built beside it): when an analytics page opens, a signed-in
route asks the price provider for the user's listings in one multi-symbol request, stores newly
finished closes, fills FX, and rebuilds the valuation when it is stale. WP31 keeps the latest
traded prices from that same answer, for listings (**quotes**) and for currency pairs (**live
rates**), apart from closes and daily rates, and lets the valuation use them for today only. Its
first step (the reader) ships with WP30's deploy; the rest starts after WP30 is merged. The names
of WP30's route, provider method, and client function below are placeholders for whatever WP30
builds.

### The owner's decisions (2026-12-07)

1. No automatic polling: a refresh control instead. Quotes are fetched when a page opens and when
   the user presses refresh, never on a timer.
2. Today's exchange rates come from live currency pairs, not the daily reference rate.
3. The benchmark's shadow uses the benchmark's own live quote, by the same rule as holdings.
4. The strip says "live, some delayed" when a quote looks delayed. Regular sessions only: no
   pre-market or after-hours prices.
5. (The lead.) The reader of everything a stored snapshot can newly contain ships one deploy
   before any writer, with WP30's deploy, so a rollback past WP31 needs no rebuild.

### Design decisions

1. **A quote is never a close, and a live rate is never a daily rate.** Quotes live in a new shared
   table, `MarketQuote` (one row per listing), and live rates in another, `LiveFxRate` (one row
   per currency against the euro), each overwritten by a newer answer. Neither is written to
   `MarketPrice` or `FxRate`, which stay the closes and the European Central Bank's daily
   reference series. Neither is read by the cross-check, resolution, the listing review (WP28), or
   anything that judges a listing; the invariant "stored market closes are un-adjusted (the price
   that traded)" is untouched. A quote stops being used once its session's close is stored; a live
   rate gives way to the daily rate as described in "The rule for using a live rate".
   *Rejected:* provisional `MarketPrice` or `FxRate` rows marked "live" (every reader of the
   history would have to skip them, and a missed skip puts an intraday value into history); a
   history of quotes (nothing reads it; the fetch audit keeps each answer for 90 days).
2. **Quotes and live rates come from WP30's request; there is no second kind of request.** The
   multi-symbol answer carries each symbol's latest regular-session price and time. WP31 adds the
   currency pairs to WP30's symbol list (20 to a request) and stores both kinds in the same pass as
   WP30's closes. The cron writes neither: nobody is looking at 05:00 UTC, and every write can make
   every valuation stale (decision 6).
3. **Two per-listing gaps** (and the same two per currency pair), measured from the time the
   listing or pair was last asked for:
   - **On page open: 5 minutes** (`LIVE_OPEN_GAP_MS`). Nothing polls now, so every fetch follows a
     user's action, and one who opens a page expects prices of the last few minutes. It is not
     shorter because live rates move with almost every answer on weekdays (the currency market
     trades around the clock), so each fetch moves the fingerprint and costs a rebuild: five
     minutes bounds rebuilds from moving between pages to one per user per five minutes, beside
     WP27's two-minute tab throttle. It replaces WP30's one-hour default and the earlier draft's
     14 minutes, which existed only to pace polling.
   - **On a press of refresh: 1 minute** (`LIVE_MANUAL_GAP_MS`): the user asked for it, and the
     floor still stops repeated presses from reaching the provider more than once a minute per
     listing.
   *Rejected:* one gap for both (either the button does nothing for minutes or page moves rebuild
   constantly); a gap that depends on whether a session is open (needs a market calendar the
   project does not have).
4. **One refresh control in the evidence strip** ("What the user sees"). It fetches quotes, live
   rates, and closes for the user's listings through WP30's route, then rebuilds when the valuation
   is stale for any reason, then refreshes the page. It takes over the strip's own "Update now":
   when market data is on, refreshing already rebuilds what is stale. *Rejected:* polling (the
   owner's decision); a second button beside "Update now" (two actions that both end in a rebuild,
   differing only in whether prices are asked for first).
5. **The valuation uses a quote or a live rate only on the valuation date** (the engine's last
   day), under the rules below. Every earlier day is priced and converted exactly as today. A day
   that was the valuation date yesterday is valued from closes and daily rates once the date moves
   on.
6. **Quotes and live rates are in the fingerprint, as global digests.** `marketDataVersion` gains
   two parts, over every quote row and every live-rate row (prices, rates, trade times, sessions,
   currency, delayed flag; never the fetch time). So a stored build always names the inputs it was
   computed from, and a build stays a pure function of the ledger, shared data, the valuation date,
   and the user's time zone (no wall clock inside the engine). Cost: a refresh by any user that
   moves a quote or a rate makes every user's valuation stale, and each rebuilds at their next page
   open or refresh (WP27's one automatic attempt per page load and two-minute tab throttle still
   hold), so rebuilds are bounded by page activity, never by other users' fetches alone.
   *Rejected:* overlaying quotes at read time on a build made from closes (every reader of the
   valuation date would repeat the engine's day step: value, flows, FX effect, the daily identity,
   time-weighted chains; two steppers is what the "one stepper" rule forbids); digests over only
   the user's own listings and currencies (the fingerprint is made from plaintext aggregates
   without the user's key; possible later from the stored build's sealed metadata, see Known
   limits); leaving them out of the fingerprint and forcing a rebuild (a build would report itself
   current while its figures came from a quote that has since changed).
7. **A live-priced position is market-priced, with its own price source `MARKET_LIVE`.** It counts
   towards the market-priced share and is not an estimate; its label says it is a live quote and
   when it traded. *Rejected:* source `MARKET` with a side flag (every page that shows a source
   would have to look up the flag to be truthful).
8. **Live rates are euro pairs, `EUR<CCY>=X`, for the currencies of the shared needs**
   (`neededFxCurrencies`: every listing's quote currency, every `FxCurrencyNeed`, and GBP; never
   EUR). They are stored as units of the currency per euro, exactly as `FxRate` stores the daily
   rates, so the resolver makes crosses from them by the rule it already uses
   (rate(A→B) = EURB / EURA). Every request asks for every needed pair, not the user's own
   currencies, so the request says nothing about the user. *Rejected:* direct pairs against each
   user's base currency (the base currency would decide the symbols, and crosses would follow two
   rules); mixing a live leg with a daily leg in one cross (a rate that is neither).
9. **The benchmark's shadow uses its listing's quote on the valuation date by the holdings' rule**
   (owner's decision 3), so "ahead" or "behind" compares the portfolio and the benchmark at
   comparable times. WP30's request includes the benchmark listings the page compares with (shared
   tickers only).
10. **Reader first** (owner's decision 5): step 0 of the work split ships the reader of
    `MARKET_LIVE`, of the new issue kind, and of the snapshot summary's new lists with WP30's
    deploy; the writer comes in a later deploy. After a rollback past WP31, the code still running
    reads every build WP31 stored, so nothing needs a rebuild to work; the older engine version and
    fingerprint make the build stale, and the next page open rebuilds it as usual.

### What WP31 needs from WP30's provider method and route

**Use the `v7` multi-symbol answer, not `v8`.** Probed from this host (2026-12-06, a Sunday, and
2026-12-07 from 08:10 UTC, about a dozen requests in all, public tickers and currency pairs only):
`/v8/finance/spark?symbols=…` answers a flat map per symbol with timestamps, closes, and
`fulldayPrice`, but **no currency, no `regularMarketTime`, no trading period, and no time zone**.
`/v7/finance/spark?symbols=…&range=1d&interval=1d` answers
`{ spark: { result: [{ symbol, response: [{ meta, timestamp, indicators }] }] } }`, where `meta`
has the per-listing chart's fields (`currency`, `exchangeName`, `instrumentType`,
`exchangeTimezoneName`, `regularMarketPrice`, `regularMarketTime`,
`currentTradingPeriod.regular.start` and `.end`, `priceHint`). WP30's own close rule needs the
currency and the session end too. Both versions refuse more than 20 symbols with HTTP 400 ("Number
of symbols needs to be less than or equal to 20") and leave an unknown symbol out without an
error entry.

**The provider method:**

- Accepts currency-pair symbols built by WP31 (`fxPairSymbol(currency)`, `EUR<CCY>=X` for a code
  matching `^[A-Z]{3}$`, shape `^EUR[A-Z]{3}=X$`) beside listing symbols. `isTickerSymbol` refuses
  `=`, so the method checks a pair against its own shape, not the ticker shape.
- Keys each result by the result-level `symbol` (the one asked for), never `meta.symbol`: asked
  `USDGBP=X`, the answer's `meta.symbol` is `GBP=X`.
- Returns, per symbol and beside its bars (not stored by WP30), `quote: ProviderQuote | null`
  (null when the price or the time is missing or malformed), and each answer's `fetchId` and fetch
  time:

```ts
/** A symbol's latest regular-session trade as the multi-symbol answer states it. */
export type ProviderQuote = {
  /** `meta.regularMarketPrice` as its literal text (the lossless parse), when it is a positive number. */
  price: string;
  /** `meta.priceHint` when an integer, for `cleanClose`'s decimal places. */
  priceHint: number | null;
  /** `meta.currency` when it has the currency shape ("GBp", "USD"), else null. */
  currencyRaw: string | null;
  /** `meta.regularMarketTime`. */
  quotedAt: Date;
  /** `meta.currentTradingPeriod.regular.end`: the end of the session the answer describes. */
  sessionEnd: Date | null;
  /** `meta.exchangeTimezoneName` when a valid zone, else null. */
  exchangeTimezone: string | null;
};
```

**The route:**

- Takes `{ trigger: "open" | "manual" }` (a missing body is `open`; anything else is 400), and
  chooses the listings and pairs to ask for with `liveDue(lastAskedAt, now, trigger)`
  (decision 3) instead of its one-hour gap. Listings are the user's (WP30's set) plus the benchmark
  listings the page compares with; pairs are every needed currency's.
- Stores quotes and live rates in the transaction in which it stores the answer's closes.
- Answers, in counts only:

```ts
export type MarketRefreshAnswer = {
  status: "UPDATED" | "NOTHING_NEW" | "RATE_LIMITED" | "FAILED" | "DISABLED";
  closesStored: number;
  quotesChanged: number;
  ratesChanged: number;
  /** The user's stored valuation is not the current fingerprint after this refresh. */
  valuationStale: boolean;
};
```

  `NOTHING_NEW` covers both an answer that changed nothing and a call that asked for nothing
  because every listing and pair was inside its gap. A provider 429 is `RATE_LIMITED`.
- WP30's client function (the on-open sequence) takes the trigger and returns the answer and what
  the rebuild did, so the refresh control can show its states.

Seen in the probes, and handled by the rules below:

- **A share in session** (Hong Kong, 08:10 UTC on a Monday): today's period, a time 15 minutes
  before the fetch (a delayed feed), and today's bar equal to `regularMarketPrice`.
- **Before the open and early in the session** (a US share before 14:30 UTC; London shares at
  08:10 and 08:12 UTC, after their 08:00 open): the period is today's session while
  `regularMarketTime` is Friday's, so an answer can describe a session it has no trade for yet.
- **Delayed feeds:** at 08:17:10 UTC, London, Frankfurt, and Amsterdam shares showed trades from
  08:02, and a Hong Kong share's trade was 15 minutes before its fetch: these exchanges' quotes
  come 15 minutes late, so a portfolio of London shares will usually read "live, some delayed".
- **Late reports:** a London share's time can be after the session's end (18:15 for a session
  ending 16:30); a US mutual fund's is 01:05 UTC the next day (its price published after the
  close).
- **Weekend:** the period is Friday's; one currency pair carried a stray Sunday 02:48 tick with
  Friday's period.
- **Currency pairs on a weekday:** every `EUR<CCY>=X` asked (USD, GBP, JPY, CHF, HKD, SEK, INR)
  answered with `currency` equal to that code, `exchangeTimezoneName` "Europe/London", a period of
  the London day (00:00 to 23:59), a time seconds old, and `priceHint` 4 (prices to 4 decimals,
  JPY to 3). `EURGBX=X` answered with no currency and a three-day-old rate: pence are never asked
  as a pair.

### Schema (one migration, `20261209010000_live_market_data`, dated after WP30's last)

```prisma
/// The newest regular-session trade the price provider reported for a listing
/// (src/lib/market-data/quotes.ts). Shared reference data, never a close: the valuation uses it
/// only on its valuation date and only while the listing has no stored close of its session.
model MarketQuote {
  marketSymbolId String           @id
  /// The traded price in the listing's quote units (pence for a pence listing), cleaned as closes are.
  price          Decimal          @db.Decimal(24, 10)
  /// The answer's currency as reported ("GBp", "USD"); null when it stated none.
  currencyRaw    String?
  /// When the price traded (`regularMarketTime`).
  quotedAt       DateTime
  /// Exchange-local date of the session the quote belongs to.
  sessionDate    DateTime         @db.Date
  /// When that session's regular trading ends; null when the answer did not say.
  sessionEnd     DateTime?
  /// Fetched while the session was open and 10 minutes or more after the trade.
  delayed        Boolean
  fetchedAt      DateTime
  fetchId        String?
  marketSymbol   MarketSymbol     @relation(fields: [marketSymbolId], references: [id], onDelete: Cascade)
  fetch          MarketDataFetch? @relation(fields: [fetchId], references: [id], onDelete: SetNull)
}

/// The newest rate the price provider reported for one currency against the euro, from its pair
/// `EUR<quote>=X` (src/lib/market-data/live-fx.ts). Units of `quote` per 1 EUR, as `FxRate`.
/// Shared reference data, never a daily rate: the valuation uses it only on its valuation date.
model LiveFxRate {
  quote      String           @id // major ISO code, never EUR
  rate       Decimal          @db.Decimal(24, 10)
  quotedAt   DateTime
  /// The end of the pair's trading day the answer describes (the London day).
  sessionEnd DateTime
  fetchedAt  DateTime
  fetchId    String?
  fetch      MarketDataFetch? @relation(fields: [fetchId], references: [id], onDelete: SetNull)
}
```

Back-relations: `MarketSymbol.quote MarketQuote?`, `MarketDataFetch.quotes MarketQuote[]`,
`MarketDataFetch.liveFxRates LiveFxRate[]`. The per-pair "last asked" time for the gap is
`LiveFxRate.fetchedAt` (a pair with no row is due); a pair whose answer was dropped keeps its old
row, so the writer also updates `fetchedAt` alone on a dropped answer. The migration only creates
the two tables and their foreign keys; no running code reads them, so it is safe before the new
code goes live, and after a rollback of the code the rows are ignored.

Vault manifest:

- `MarketQuote: sharedModel("the newest intraday quote per listing", { marketSymbolId: "system",
  price: null, currencyRaw: "provider", quotedAt: null, sessionDate: null, sessionEnd: null,
  delayed: null, fetchedAt: null, fetchId: "system" })`
- `LiveFxRate: sharedModel("the newest intraday rate per currency against the euro", { quote:
  "system", rate: null, quotedAt: null, sessionEnd: null, fetchedAt: null, fetchId: "system" })`

### Writing quotes and live rates

```ts
// src/lib/market-data/live-gaps.ts
export const LIVE_OPEN_GAP_MS = 5 * 60_000;
export const LIVE_MANUAL_GAP_MS = 60_000;
export type RefreshTrigger = "open" | "manual";
/** Whether a listing or pair is asked for: never asked (null), or asked at least the trigger's gap ago. */
export function liveDue(lastAskedAt: Date | null, now: Date, trigger: RefreshTrigger): boolean;

// src/lib/market-data/quotes.ts
import type { Prisma, PrismaClient } from "@prisma/client";
import type { LocalDate } from "@/lib/analytics/types";
import type { Decimal } from "@/lib/decimal";
import type { ProviderQuote } from "@/lib/market-data/providers/types";

/** A quote fetched while its session is open and at least this long after its trade is "delayed". */
export const QUOTE_DELAYED_AFTER_MS = 10 * 60_000;
/** A trade time more than this after its fetch is refused (clock error). */
export const QUOTE_CLOCK_SKEW_MS = 5 * 60_000;

export type QuoteWrite = { marketSymbolId: string; quote: ProviderQuote; fetchedAt: Date; fetchId: string | null };
export type MarketQuoteRow = {
  marketSymbolId: string; price: Decimal; currencyRaw: string | null; quotedAt: Date;
  sessionDate: LocalDate; sessionEnd: Date | null; delayed: boolean; fetchedAt: Date; fetchId: string | null;
};
export type QuoteDrop = "BAD_PRICE" | "NO_TIME_ZONE" | "NO_SESSION" | "OTHER_SESSION" | "FUTURE_TIME";

/** Pure: the row a provider quote becomes, or why it is dropped. `storedTimeZone` is the listing's `exchangeTimezone`. */
export function quoteRow(write: QuoteWrite, storedTimeZone: string | null): { row: MarketQuoteRow } | { dropped: QuoteDrop };
/**
 * Upserts each kept row in one statement; a row never replaces a newer trade
 * (`ON CONFLICT … DO UPDATE … WHERE excluded."quotedAt" >= "MarketQuote"."quotedAt"`).
 * `changed` counts rows whose fingerprinted fields differ from what was stored.
 */
export function storeQuotes(db: Prisma.TransactionClient | PrismaClient, writes: readonly QuoteWrite[]): Promise<{ stored: number; changed: number; dropped: Record<QuoteDrop, number> }>;

// src/lib/market-data/live-fx.ts
export function fxPairSymbol(currency: string): string; // "EURUSD=X"; throws for a code not matching ^[A-Z]{3}$ or EUR
export type LiveFxWrite = { quote: string; answer: ProviderQuote; fetchedAt: Date; fetchId: string | null };
export type LiveFxRow = { quote: string; rate: Decimal; quotedAt: Date; sessionEnd: Date; fetchedAt: Date; fetchId: string | null };
export type LiveFxDrop = "BAD_PRICE" | "WRONG_CURRENCY" | "NO_SESSION" | "OTHER_SESSION" | "FUTURE_TIME";
export function liveFxRow(write: LiveFxWrite): { row: LiveFxRow } | { dropped: LiveFxDrop };
/** As `storeQuotes`; a dropped answer updates only `fetchedAt` of an existing row. */
export function storeLiveFx(db: Prisma.TransactionClient | PrismaClient, writes: readonly LiveFxWrite[]): Promise<{ stored: number; changed: number; dropped: Record<LiveFxDrop, number> }>;
```

`quoteRow`'s rules, in order:

- **Price:** positive and finite, then `cleanClose(D(price), max(priceHint + 4, 6))` as closes
  are cleaned; else `BAD_PRICE`.
- **Time zone:** the answer's zone, else the listing's stored zone; with neither, `NO_TIME_ZONE`.
- **Session:** `sessionEnd` must be present (`NO_SESSION`). `sessionDate` is the exchange-local
  date of `sessionEnd`, and the exchange-local date of `quotedAt` must equal it (`OTHER_SESSION`):
  this keeps the late London trade and the fund's evening price on their session, and drops an
  answer whose period is today's session while its price is the previous one (seen before the open
  and in the first minutes of a delayed feed; that close is already stored).
- **Time:** `quotedAt` no more than `QUOTE_CLOCK_SKEW_MS` after `fetchedAt` (`FUTURE_TIME`).
- **Delayed:** `fetchedAt < sessionEnd` and `fetchedAt - quotedAt >= QUOTE_DELAYED_AFTER_MS`
  (10 minutes, so a feed delayed by 15 minutes is always marked, which the Hong Kong probe showed).

`liveFxRow`'s rules: the answer's currency must equal the pair's code (`WRONG_CURRENCY`); price as
above (with `priceHint`); `sessionEnd` present and the London date of `quotedAt` equal to the
London date of `sessionEnd` (`OTHER_SESSION`: drops the stray weekend tick); `FUTURE_TIME` as
above. No delayed flag: the pairs' times were seconds old in every probe.

The route's log line gains the changed and dropped counts, never a symbol, price, or rate.

### The rule for using a quote (`src/lib/valuation/live-quote.ts`, pure)

```ts
import type { LocalDate } from "@/lib/analytics/types";
import type { Decimal } from "@/lib/decimal";

export type ValuationQuote = {
  marketSymbolId: string; price: Decimal; currencyRaw: string | null; quotedAt: Date;
  sessionDate: LocalDate; sessionEnd: Date | null; delayed: boolean;
};
/** A quote off by more than this ratio either way from the last close, carried across known splits, is set aside. */
export const LIVE_QUOTE_BAND = 0.7; // kept when 0.7 < quote / close < 1 / 0.7
export type QuoteSetAside =
  | "NOT_VALUATION_DATE" | "NO_QUOTE" | "NO_CLOSE" | "NOT_NEWER" | "AFTER_DATE" | "TOO_OLD" | "CURRENCY" | "OUT_OF_BAND";
export type QuoteDecision = { use: true; price: Decimal; sessionDate: LocalDate } | { use: false; reason: QuoteSetAside };

export function decideQuote(input: {
  date: LocalDate;
  valuationDate: LocalDate;
  quote: ValuationQuote | null;
  /** The newest stored close on or before `date`, raw (its own session's units). */
  lastClose: { date: LocalDate; close: Decimal } | null;
  /** The listing's stored quote currency, normalised ("GBX" for pence). */
  listingCurrency: string;
  /** Whether the listing's currency was stated by the provider (`listingCurrencyOrigin` "provider"). */
  providerCurrency: boolean;
  /** The resolver's `splitFactorBetween` for this instrument and listing. */
  splitFactor: (from: LocalDate, to: LocalDate) => Decimal;
}): QuoteDecision;
```

A quote prices instrument i on day D when, in this order (the first that fails is the reason):

1. D is the valuation date (`NOT_VALUATION_DATE`), and the listing has a quote (`NO_QUOTE`) and a
   stored close on or before D (`NO_CLOSE`: a listing whose history is not fetched yet stays on the
   fallback chain).
2. The quote's session is after the last close's date (`NOT_NEWER`: once the close is stored, the
   close wins) and on or before D (`AFTER_DATE`: a Tokyo Monday session while the user's date is
   still Sunday).
3. D minus the quote's session date is at most `MARKET_FRESH_DAYS` (5) (`TOO_OLD`): a quote never
   makes a price fresher than a close of the same age would be.
4. The quote's currency, normalised with `normalizeQuoteUnit`, equals the listing's stored quote
   currency; a quote with no currency is accepted only when the listing's currency was stated by
   the provider, never for an admin-stated one (`CURRENCY`).
5. **Splits.** The quote is in the units of its own session. Divided by
   `splitFactor(sessionDate, D)` (normally 1), it is in D's units, as a carried close is. It must
   lie strictly within `LIVE_QUOTE_BAND` of the last close divided by
   `splitFactor(lastClose.date, sessionDate)` (`OUT_OF_BAND`). A split effective today that the
   stored data does not show yet (the multi-symbol answer carries no split events) would put a
   post-split quote against a pre-split quantity; the band catches splits of 10:7 and larger.

The price source is `MARKET_LIVE` and the price date the quote's session date. The benchmark's
shadow price on the valuation date goes through `decideQuote` too (`benchmark.ts`, with the
benchmark listing's stored splits).

### The rule for using a live rate (`src/lib/valuation/live-fx.ts`, pure)

```ts
import type { LocalDate } from "@/lib/analytics/types";
import type { Decimal } from "@/lib/decimal";

export type ValuationLiveRate = { quote: string; rate: Decimal; quotedAt: Date; sessionEnd: Date };
/** A live rate off by more than this ratio either way from the last daily rate is set aside. */
export const LIVE_FX_BAND = 0.9; // kept when 0.9 < live / daily < 1 / 0.9
/** The European Central Bank fixes its reference rates at 14:15 Frankfurt time on their date. */
export const ECB_FIXING = { timeZone: "Europe/Berlin", hour: 14, minute: 15 } as const;
export type LiveRateSetAside = "NOT_VALUATION_DATE" | "NO_LIVE_RATE" | "NOT_TODAY" | "NO_DAILY_RATE" | "OLDER_THAN_DAILY" | "OUT_OF_BAND";

/** One euro leg on the valuation date: the live rate (units of `quote` per euro) or why the daily rate stays. */
export function decideLiveRate(input: {
  date: LocalDate;
  valuationDate: LocalDate;
  /** The user's valuation time zone. */
  timeZone: string;
  live: ValuationLiveRate | null;
  /** The newest daily rate of the same currency on or before `date`. */
  daily: { date: LocalDate; rate: Decimal } | null;
}): { use: true; rate: Decimal } | { use: false; reason: LiveRateSetAside };
```

For a currency C (not EUR) on day D, the live rate is used when, in this order:

1. D is the valuation date (`NOT_VALUATION_DATE`) and C has a live rate (`NO_LIVE_RATE`).
2. Its trade time falls on D in the user's valuation time zone (`NOT_TODAY`): Friday evening's
   rate is not Saturday's, so a weekend uses Friday's daily rate carried, as now.
3. C has a daily rate on or before D (`NO_DAILY_RATE`: a currency the reference series lacks keeps
   the ledger-implied fallback; with nothing to compare, no live rate).
4. Its trade time is after that daily rate's fixing instant, 14:15 Frankfurt time on the daily
   rate's date (`OLDER_THAN_DAILY`). In the morning yesterday's fix is the newest daily rate and
   the live rate wins; once today's fix is stored, a live rate fetched before 14:15 gives way to
   it, and one fetched after wins again. Of the two, the newer is used.
5. It lies strictly within `LIVE_FX_BAND` of that daily rate (`OUT_OF_BAND`).

**Crosses.** `createFxResolver` takes `live: Map<string, ValuationLiveRate>`, `valuationDate`, and
`timeZone`. On the valuation date, rate(A→B) uses live rates only when every leg that is not EUR
passes `decideLiveRate`; otherwise both legs are daily, as now. Minor units are divided first, as
now. `FxRateResult.source` gains `"LIVE"`, and its `rateDate` is D.

**What it converts.** Every conversion the engine makes on the valuation date: positions, foreign
cash balances (valued at the live rate, so cash in dollars moves with the rate today), flows in a
foreign currency on that day, and the FX effect (the existing attribution: the change from the
previous day's rate to today's). On every earlier day nothing changes.

**From live to daily.** When the date moves on, the previous day is converted at its daily rate
(published about 16:00 Frankfurt time and fetched by the next open, refresh, or cron), and the
quotes by their closes. The daily rate is a 14:15 fix and the last live rate shown is usually
later, so the two differ; across a normal day by a few tenths of a percent. That day's point can
then move slightly the next day. The strip's expanded text says so (below); no issue is raised.

### Inputs, resolver, engine, snapshot

- **Inputs** (`inputs.ts`): `ValuationInputs.quotes: Map<string, ValuationQuote>` (by listing,
  for the same listings as the closes) and `ValuationInputs.liveRates: Map<string,
  ValuationLiveRate>` (by currency, for the currencies whose daily rates it loads), both read
  inside the build's `readLedgerSnapshot`.
- **Resolver** (`price-resolver.ts`): `createPriceResolver` takes `quotes` and `valuationDate`.
  `marketStep` finds the last close as now and, on the valuation date, asks `decideQuote`.
  `ResolvedPrice` gains `live?: { quotedAt: Date; sessionEnd: Date | null; delayed: boolean }`.
  `PriceExplanation.market` gains `quote: { decision: "USED" | QuoteSetAside; price: Decimal |
  null; quotedAt: Date | null; sessionDate: LocalDate | null }`, so `scripts/valuation.ts explain`
  shows it, with the FX decision of the instrument's currency. The fallback chain never reads a
  quote.
- **Engine** (`engine.ts`):
  - A position priced `MARKET_LIVE` adds to the account-day's market-priced value as `MARKET`
    does, and its price date counts towards `latestPriceDate`.
  - `ValuationResult.liveQuotes: LiveQuoteUse[]`, one per instrument held on the valuation date
    and priced from a quote, and `ValuationResult.liveFx: LiveFxUse[]`, one per currency whose
    live rate was used on that date (for a position, cash, or a flow).
  - A new issue kind, `LIVE_DATA_SET_ASIDE`, severity info, for a held instrument's quote set aside
    as `OUT_OF_BAND` ("X's live quote was set aside because it is more than 30% below or 43%
    above its last close, which can mean a split the stored prices do not show yet. X is valued at
    its last close until today's close arrives.") and for a needed currency's live rate set aside
    as `OUT_OF_BAND` ("The live USD rate was set aside because it is more than 10% from the latest
    daily rate; today's figures use the daily rate."). Other reasons raise nothing.
  - `VALUATION_ENGINE_VERSION` 12.
- **Snapshot** (`snapshot.ts`): the writer stores the summary in format 4 with `liveQuotes` and
  `liveFx` (each left out when empty) and `stats.positionDaysBySource.MARKET_LIVE`. The account and
  position series formats do not change; a position series can hold the token `MARKET_LIVE`.
  Step 0 (the reader) makes all of this readable before anything writes it.

```ts
export type LiveQuoteUse = { instrumentId: string; quotedAt: string /* ISO instant */; sessionEnd: string | null; delayed: boolean };
export type LiveFxUse = { currency: string; perEuro: string /* exact decimal text */; quotedAt: string; sessionEnd: string };
```

### Fingerprint and staleness (`fingerprint.ts`)

`marketDataVersion` adds, in the same round trip:

```sql
(SELECT count(*)::text || ':' || md5(coalesce(string_agg(
          "marketSymbolId" || ':' || "price"::text || ':' || "sessionDate"::text || ':' ||
          extract(epoch FROM "quotedAt")::text || ':' || coalesce(extract(epoch FROM "sessionEnd")::text, '') || ':' ||
          coalesce("currencyRaw", '') || ':' || "delayed"::text,
          ',' ORDER BY "marketSymbolId"), ''))
   FROM "MarketQuote") AS quotes,
(SELECT count(*)::text || ':' || md5(coalesce(string_agg(
          "quote" || ':' || "rate"::text || ':' || extract(epoch FROM "quotedAt")::text || ':' ||
          extract(epoch FROM "sessionEnd")::text,
          ',' ORDER BY "quote"), ''))
   FROM "LiveFxRate") AS live_fx
```

The fetch time is left out, so an answer that repeats the stored values changes nothing (shares
outside their sessions; currency pairs at the weekend). What a page open costs: one request per 20
symbols (listings, benchmark, and pairs) at most every 5 minutes, and on weekdays usually a
rebuild, since some rate will have moved (measured 5.4 s for 18,000 transactions over ten years,
well under a second for a few thousand). No loop: WP27's one automatic attempt per page open and
two-minute tab throttle, and the gaps (a second call inside a gap asks for nothing, so the
fingerprint cannot move by itself). A build that finishes while values moved again leaves the
valuation stale until the next open or refresh.

### What the user sees

Quote and rate times are shown in the user's valuation time zone, the zone the page's dates are
in, without a zone suffix; the services format them, so components need no zone. **Contracts**
(`src/lib/analytics/types.ts`, all in step 0):

```ts
export const PRICE_SOURCES = ["MARKET", "MARKET_LIVE", "MARKET_STALE", "BROKER_SNAPSHOT", "TRADE_INTERPOLATED", "TRADE_CARRIED", "UNPRICED"] as const;
/** Sources that count as market-priced (the market-priced share, `PointQuality` "MARKET"). */
export const MARKET_PRICE_SOURCES = ["MARKET", "MARKET_LIVE"] as const satisfies readonly PriceSource[];
// VALUATION_ISSUE_KINDS gains "LIVE_DATA_SET_ASIDE".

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

// ResolvedQuery gains (null when the scope has no live quote and no live rate on the valuation date):
live: LiveMark | null;
// CoveragePosition gains:
liveQuote?: LiveQuoteMark;
liveRate?: LiveRateMark;
// TrustSummary["coverage"] gains (only when `asOf` is the valuation date); `bySource` gains MARKET_LIVE and `marketValue` is MARKET plus MARKET_LIVE:
live: (LiveMark & { positions: CoveragePosition[] }) | null;
// HoldingRow gains:
liveQuote: LiveQuoteMark | null;
liveRate: LiveRateMark | null;
// HoldingDetail's lastPrice gains `liveQuote?: LiveQuoteMark; liveRate?: LiveRateMark`; its price series may end with a `MARKET_LIVE` point on the valuation date.
```

`isMarketPriced(source)` in `src/lib/analytics/math/estimates.ts` replaces every `=== "MARKET"`
and `!== "MARKET"` test of a price source: `engine.ts` (market value, latest price date),
`checks.ts`, `estimates.ts`, `services/allocation.ts`, `services/holdings.ts`,
`services/positions.ts`, and `components/analytics/holdings/detail.ts`. `ESTIMATED_PRICE_SOURCES`
is unchanged. The request clock (`deps.now` in `query.ts`) decides `sessionOpen`. Request-time
conversions on the valuation date use the stored build's live rates: `SimpleFx` (`services/fx.ts`)
takes the build's `liveFx` as an overlay for that date, so `loadCashRows` ties with the engine's
cash, and the benchmark converts the same way.

**The strip's coverage item** (`evidence.ts`), collapsed:

| State | Text |
|---|---|
| Nothing live in this scope on this date | "Prices at 4 Dec 2026 · 99.5% market-priced" (unchanged) |
| Live quotes, a session open | "Prices at 5 Dec 2026, 15:42 · live · 99.5% market-priced" |
| Live quotes, a session open, one delayed | "Prices at 5 Dec 2026, 15:42 · live, some delayed · 99.5% market-priced" |
| Sessions over, closes not yet stored | "Prices at 5 Dec 2026, 16:35 · 99.5% market-priced" |
| Closes, live exchange rates only | "Prices at 5 Dec 2026 · live exchange rates · 99.5% market-priced" |

With a live quote the date and time are `live.quote.localDate` and `.localTime` (rates do not set
the time: they move every few seconds and would claim the shares are fresher than they are); live
rates beside live quotes add nothing to the line, since "live" covers both. Without one, the date
is `coverage.asOf` as now. The unpriced and missing-FX texts keep their wording after the same
prefix. Tone stays as now.

**Expanded:** the heading reads "Prices at 5 Dec 2026, 15:42: live quotes for 3 holdings, closing
prices for the rest (times in Europe/London)". A list "Priced from live quotes" (the
`PositionList` layout) gives each position's name, symbol, "Live quote · 15:42" (or "Latest quote
· 16:35" once its session has ended, and " · delayed" when delayed), and value. A line "Exchange
rates: live for USD (0.7688 at 08:10) and CHF (0.9024 at 08:10); the European Central Bank's daily
rate for the rest." Under them: "Today's figures move with live quotes and exchange rates until you
next refresh, and the next day each is replaced by its closing price and that day's daily rate, so
a past day's value can differ slightly from what was shown live. Some exchanges delay quotes by 15
to 20 minutes, and a quote is marked delayed when it was fetched 10 minutes or more after its last
trade (a delayed feed, or no trade since). Funds price once a day and have no live quote." The
market-priced sentence says "valued from market prices (closing prices and live quotes)".

**The refresh control** (`src/components/analytics/shared/RefreshPricesButton.tsx`, new):

- **Place.** In the evidence strip's bed, at the end of the collapsed line, after the coverage,
  valuation, reconciliation, and transfer items; outside the `<summary>` (an interactive control
  inside the disclosure's summary would toggle it and confuse its accessible name). The strip
  becomes a flex row: the native `<details>` takes the remaining width and the control sits at its
  right; on phones it wraps to its own line under the summary items, aligned left. It uses the
  existing `link-action` text-button style, a refresh mark (`↻`, `aria-hidden`) and the text
  "Refresh", with the accessible name "Refresh prices". It replaces the expanded strip's
  `UpdateNowButton` when market data is on; with market data off the strip keeps
  `UpdateNowButton` exactly as now (shown only when the valuation is missing, out of date, or
  failed). Other "Update now" places (WP27's updating notice, the Instrument prices page's bar)
  are about rebuilding after the user's own changes and stay as they are.
- **Action.** WP30's client function with `trigger: "manual"`: `POST` the refresh route; when its
  answer says the valuation is stale (whether from this refresh or from anything else), the
  unforced rebuild (`{ "force": false }`); when a build was stored, `router.refresh()`. A running
  build ("busy") is followed until it is stored, as WP27's automatic update follows it.
- **States** (the text replaces "Refresh" in place, announced through a polite live region; colour
  is never the only signal):

| State | Shown | Control |
|---|---|---|
| Idle | "↻ Refresh" | enabled |
| Working | "Refreshing prices…", then "Updating figures…" while the rebuild runs | disabled, `aria-busy` |
| Updated | the page refreshes; the strip's time moves; "Prices refreshed" is announced | enabled |
| Nothing new | "Prices are up to date" for 5 s, then idle | enabled |
| Failed | "Couldn't refresh prices. Try again." (`text-loss-ink`) | enabled |
| Rate limited | "The price provider is busy. Try again in a few minutes." | disabled for 2 minutes |

  A failed rebuild after a good refresh shows the usual valuation failure in the strip
  ("last build failed") and the control returns to idle. Not shown on demo data or where
  valuations are unavailable.
- **Floor.** The route asks the provider only for listings and pairs last asked a minute or more
  ago (`LIVE_MANUAL_GAP_MS`); presses inside that minute answer `NOTHING_NEW` without a provider
  request. The control is disabled while working, so one tab cannot overlap presses.

**Per position.** `PRICE_SOURCE_LABELS` (both maps) gain `MARKET_LIVE: "Live quote"`. Holdings
table: a live row's price cell carries `<small>Live · 15:42</small>` ("Latest · 16:35" after its
session); its title adds "USD at live rate 0.7688 (08:10)" when its currency was converted live;
its "Quote date" column shows the session date. Holding detail: "Live quote · 15:42 · USD at live
rate 08:10" where it shows the last price's source and date; the chart tooltip's source row says
the same.

**Today's point and figures that end today.** When `meta.live` is set and a view ends on the
valuation date:

- `TimeSeriesChart` gets an additive prop `provisional?: { date: string; label: string }`: that
  point is drawn as a hollow ring (shape, not colour alone), and its readout adds the label ("Live
  quotes at 15:42; this point moves until the close." or "Live exchange rates; this point can move
  until tomorrow."). Used by Overview's growth chart, Performance's growth and shadow charts, and
  the holding's value chart.
- A new shared component `LiveTag` (additive, `src/components/analytics/shared/LiveTag.tsx`): the
  word "Live" in the meta text style with a title naming the time ("Includes live quotes at
  15:42."). Shown beside Overview's value, gain, and return figures, Holdings' total value, and the
  end date of a period-table row that ends today. "Live" never replaces "≈" or "Estimated"; a
  figure that is both shows both.
- Monthly returns: the current month is already "Partial month"; nothing is added.

### What does not move with a quote or a live rate

- Every day before the valuation date, so every period that ends in the past.
- Closes, daily rates, listing choices, resolution, the cross-check, the review page's evidence,
  and stored splits: none reads a quote or a live rate.
- Reconciliation compares quantities and cash, not prices; transfers and their suggestions use
  ledger cash.
- The one-year sparkline reads stored closes only; the holding's price chart adds the live point
  only as the provisional end.
- The benchmark moves only by its own quote (decision 9) and the live rate, if its currency needs
  one.

### Privacy

- **Outbound:** listing symbols (WP30's request, plus benchmark tickers) and currency pairs of the
  shared needs, with fixed flags; no date range, no user, no amount. The pairs asked are every
  needed currency's, the same set the daily-rate request already names, so they say nothing about
  this user.
- **Stored:** `MarketQuote` and `LiveFxRate` are shared reference data with no user id. The live
  quotes and rates a build used (`liveQuotes`, `liveFx`) are inside the user's sealed snapshot
  summary.
- **Residual leak** (add to `docs/PRIVACY_MODEL.md` "Catalogue timing"): a quote's exact fetch
  time, like WP30's per-listing refresh time and the fetch audit, says that some user whose request
  named that listing opened an analytics page or pressed refresh then. With few users this can
  point at a user's holdings and when they look. Live rates add nothing, since every request asks
  for every needed pair.
- **Logs:** counts only (changed, dropped by reason); never a symbol, price, or rate.

### Route durations

No new route. Refresh is WP30's route with `trigger: "manual"`, with the same worst case, and the
rebuild is `POST /api/analytics/recompute` (`REBUILD_ALLOWANCE_MS`, unchanged). In
`platform-config.test.ts`, WP30's route sum gains nothing when quotes and live rates are stored in
WP30's own transaction, else `MARKET_TX` (`REQUEST_TRANSACTION_OPTIONS.maxWait + .timeout`, 35 s)
for one transaction after the last request; the test names which. The pairs add symbols to the
request, about one more request per 20 needed currencies, which WP30's budget has to count with
the listings.

### Tests

- **Unit:** `liveDue` (both triggers, never asked); `quoteRow` (each drop, the late London trade
  and the fund's evening price kept on their session, today's period with Friday's price dropped,
  pence currency, `cleanClose`, the 10-minute delayed edge); `liveFxRow` (wrong currency, the
  weekend tick, JPY's three decimals); `fxPairSymbol` (refuses EUR, GBX, and anything not three
  letters); `decideQuote` (each reason in order, a known split between the last close and the
  quote's session, a split in `(sessionDate, D]`, the band's edges, a currency-less quote with
  provider and admin currencies); `decideLiveRate` (each reason in order, the fixing instant across
  summer time, a time zone where the trade time falls on another date); the FX resolver (a cross
  live only when both legs pass, EUR as one leg, minor units, `source: "LIVE"`); the price resolver
  (the quote only on the valuation date, the close the day after, `explain`'s decisions); the
  engine (`MARKET_LIVE` counted as market value, `latestPriceDate`, foreign cash at the live rate,
  `liveQuotes` once per instrument across accounts, `liveFx` once per currency, the two
  `LIVE_DATA_SET_ASIDE` issues only when held or needed); `isMarketPriced` everywhere (a test that
  greps `src/` for `=== "MARKET"` on a price source, as `no-module-cache.test.ts` greps); the
  strip's five texts and the expanded lists; `RefreshPricesButton` in every state (with a mocked
  client function), its place outside the summary, the phone layout, and its absence on demo data;
  `LiveTag` and the provisional point's readout.
- **Postgres:** `storeQuotes` and `storeLiveFx` (insert, replace, never older, `changed` counts only
  fingerprinted fields, a dropped pair answer moves only `fetchedAt`); the fingerprint changes when a
  quote or rate moves and not on a refetch of the same values; a build uses a quote and a live rate
  for today and reverts to the close and the daily rate when the date moves on; today's daily rate
  stored after the live rate's time replaces it, and a later live rate wins again; WP30's route
  with `open` and `manual` asks again only after 5 minutes and 1 minute, answers `NOTHING_NEW`
  inside the gap with no provider request, answers `RATE_LIMITED` on a 429, and asks for every
  needed pair; the cron writes neither table; the benchmark's shadow on the valuation date from its
  quote; `loadCashRows` ties with the engine's cash on the valuation date.
- **Step 0:** a format-4 summary with both lists and a position series holding `MARKET_LIVE`,
  written by a test fixture, read by the step-0 code (trust strip, holdings, allocation) without
  error; `SNAPSHOT_FORMAT` still 3 in what it writes.
- **Guardrails:** the manifest test covers both models; the at-rest canary finds no user id or
  sealed value in them; the log canary drives WP30's route with both triggers and an answer
  carrying quotes and pairs (and malformed ones) and finds no symbol, price, or rate in the logs;
  `platform-config.test.ts` as above.
- **Component:** Overview, Holdings, and holding detail with a live fixture
  (`src/lib/analytics/fixtures/demo.ts` gains one with live quotes and live rates), the strip in
  each state, the phone layout of the strip and of a live holdings row.

### Documentation

`docs/ARCHITECTURE.md`: "Market Data" (quotes and live rates: source, tables, writers, gaps, no
cron), "Price Resolution" (step 1 gains the quote on the valuation date; the FX paragraph gains
the live rate's rule), "Valuation Snapshot" (the fingerprint's two new parts, summary format 4,
engine version 12). `docs/PRIVACY_MODEL.md`: shared data list and the residual leak above.
`docs/DEPLOYMENT.md`: "Function durations" if WP30's sum changes; section 10: the migration only
creates tables, so older code runs against it, and because the reader shipped a deploy earlier,
rolling back past WP31 leaves every stored build readable; the older engine version marks each
build stale and the next page open rebuilds it, with nothing to do by hand. Rolling back past
step 0 as well (past WP30's deploy) would break reading builds WP31 stored, recovered as for
format 3; say so. `docs/analytics/design/DESIGN_SPEC.md` "Valuation evidence": a live quote is
market-based with its trade time, today's FX can be live, today's point is provisional, and the
refresh control. `src/components/analytics/README.md`: `RefreshPricesButton`, `LiveTag`, the
`provisional` prop. `AGENTS.md` code map (`quotes.ts`, `live-fx.ts`, `live-gaps.ts`,
`live-quote.ts`) and the invariant: "A quote is never a close and a live rate never a daily rate:
the valuation reads them only on its valuation date, and nothing that judges a listing reads
them."

### Work split

Step 0 first, then two builders in two worktrees after WP30 is merged.

0. **Reader and contract** (one small commit, merged ahead of everything else and deployed with
   WP30). It reads everything WP31 can store and writes nothing new:
   - `src/lib/analytics/types.ts` exactly as in "What the user sees": `MARKET_LIVE`,
     `MARKET_PRICE_SOURCES`, `LIVE_DATA_SET_ASIDE`, the mark types, and the DTO fields.
   - `isMarketPriced` and the replacement of every `=== "MARKET"` price-source test listed above
     (no behaviour changes while nothing writes `MARKET_LIVE`).
   - `MARKET_LIVE: "Live quote"` in both `PRICE_SOURCE_LABELS`, `LIVE_DATA_SET_ASIDE: "Live price
     or rate set aside"` in `ISSUE_LABELS`, and every other `Record<PriceSource, …>` or issue-kind
     literal the compiler names (the engine's counters).
   - `snapshot.ts`: `zFormat` accepts 4; the summary schema takes optional `liveQuotes` and
     `liveFx` (the `LiveQuoteUse` and `LiveFxUse` shapes) and an optional `MARKET_LIVE` in
     `stats.positionDaysBySource`; readers `liveQuotes()` and `liveFx()` return empty lists when
     absent. `SNAPSHOT_FORMAT` stays 3, so the writer is unchanged.
   - `services/fx.ts`: `SimpleFx` takes an optional live overlay for one date, and
     `loadCashRows` passes the stored build's `liveFx` (empty today).
   - The services return `live: null`, `liveQuote: null`, `liveRate: null` (package 1 fills them).
   - The step-0 tests above. Green on `typecheck`, `test`, `lint`, the integration suite, and
     `build`.
1. **Data and valuation** (one builder; the writers, fingerprint, rules, resolvers, and engine are
   tested together): `prisma/schema.prisma` and the migration, `src/lib/vault/manifest.ts`,
   `src/lib/market-data/` (`quotes.ts`, `live-fx.ts`, `live-gaps.ts`, WP30's provider and route
   files), `src/lib/valuation/` (`live-quote.ts`, `live-fx.ts`, `price-resolver.ts`,
   `fx-resolver.ts`, `inputs.ts`, `engine.ts`, `checks.ts`, `snapshot.ts` writer,
   `fingerprint.ts`, `version.ts`), `src/lib/analytics/services/` (query meta, trust, holdings,
   positions, allocation, holding detail, benchmark), `scripts/valuation.ts`, their tests, the
   integration and guardrail tests, and the documents except the two below.
2. **Interface** (in parallel, against step 0's contract and fixtures): `src/components/analytics/`
   (`shared/evidence.ts`, `EvidenceStrip.tsx`, `RefreshPricesButton.tsx`, `LiveTag.tsx`,
   `TimeSeriesChart.tsx`'s prop, `holdings/labels.ts`, `holdings/detail.ts`,
   `PositionsTable.tsx`, `HoldingDetailView.tsx`, the Overview and Performance figure wiring),
   `src/lib/analytics/fixtures/demo.ts`, component tests, `src/components/analytics/README.md`,
   and `DESIGN_SPEC.md`. The refresh control calls WP30's client function as merged.

**Step 0 as built (2026-12-07).** As specified, with these readings, which packages 1 and 2 keep:

- `isMarketPriced(source: string)` is in `estimates.ts`; the tests it replaced were in
  `engine.ts`, `checks.ts`, `estimates.ts`, `services/allocation.ts`, `services/holdings.ts` (the
  sparkline's fallback path), and the demo fixture. `services/positions.ts` and
  `holdings/detail.ts` had none (the first only starts from "MARKET"; `priceQuality` already
  calls every source that is neither estimated nor unpriced "MARKET"). The trust service's
  `marketValue` and market-priced share add `MARKET_PRICE_SOURCES`.
  `is-market-priced.test.ts` refuses any other comparison with "MARKET" in `src/` except a
  `PointQuality` (`q`, `quality`).
- The engine's stats leave `MARKET_LIVE` out of `positionDaysBySource` and
  `latestDay.valueBySource` while it is zero (`StoredBySource` in `engine.ts`), so a build without
  live quotes stores the same bytes as before step 0; a reader takes a missing key as zero.
- Only the summary accepts format 4 (`zSummaryFormat`); the account and position blobs still accept
  1 to 3. `stats` stays unvalidated JSON, so the optional `MARKET_LIVE` count is a type, not a
  schema change. `LiveQuoteUse` and `LiveFxUse` are exported from `snapshot.ts` (the engine imports
  them in package 1). The reader refuses live lists in a summary of format 3 or earlier, a
  `currency` that is not `^[A-Z]{3}$`, a `perEuro` that is not plain decimal text, and instants
  that are not ISO text. `decodeSummary` returns `liveQuotes` and `liveFx` (empty when absent), and
  `ValuationSnapshotView` has `liveQuotes()` and `liveFx()`.
- `SimpleFx(rows, live?)` takes a `LiveFxOverlay` (`liveFxOverlay(date, uses)`, undefined when the
  build used none). On that date a cross is live only when every leg that is not EUR is in the
  overlay, so package 1's `liveFx` must list every currency whose live leg the engine used,
  including the base currency; a cross with a leg missing falls back to daily rates on both legs.
  `loadCashRows` opens the summary for the overlay only when it converts a currency.
- `LIVE_DATA_SET_ASIDE` has severity info, the strip and holding labels from this plan, and a
  fallback message in `trust.ts`. `issue-messages.test.ts` leaves it out of the kinds the engine
  must raise; package 1 removes that exception with the scenario that raises it.
- The Postgres fixture is `storeSummaryAsFormat4` in `tests/integration/helpers/analytics-seed.ts`
  (`tests/integration/live-reader.test.ts`).

**Package 1 as built (2026-12-07).** As specified, with these adaptations (the plan assumed WP30's
earlier shape in places); `src/lib/analytics/types.ts` is unchanged:

- **The route's answer** is `MarketRefreshAnswer` with the plan's statuses and counts, and keeps
  WP30's `listingsUpdated` and `instrumentsPending` (the page-open flow decides on the second
  whether to call prepare); `OpenRefreshAnswer` is its alias. No body means `open`; a body that is
  not JSON is 415, any other body than `{ "trigger": "open" | "manual" }` is 400. Rate examples in
  this section are base currency per unit, the contract's direction (0.7688 for USD with a GBP
  base, not 1.3007).
- **Gaps.** The live gap applies only when a trigger is passed: `topUpListings` without one keeps
  WP30's hour, and `refreshOnOpen` passes `open` by default. With a trigger, WP30's pace stays for
  everything but the multi-listing request: a listing that cannot be appended falls back to its
  per-listing fetch at most once an hour (`fallbacksDeferred` counts the rest), and FX keeps its
  hour; without one, both follow the caller's `gapMs` as in WP30. The page-open privacy test now
  expects the euro pairs in the request beside the ticker.
- **Pairs.** Claimed through `LiveFxRate.fetchedAt` as listings are through `lastTopUpAt`
  (`FOR UPDATE SKIP LOCKED`, released when no request starts). A currency with no row has nothing
  to claim, so it is sent only beside a listing or a pair with a row (pairs come first in the
  slots, so they share the first request): otherwise a pair the provider never answers would be
  asked on every call. Quotes and rates are stamped with the run's clock (the one the claims
  compare with), not the HTTP layer's start time. Quotes are stored from any top-up answer; pairs
  are asked only with a trigger. The cron writes neither table.
- **A quote's session** is the one the chart parser holds back as unfinished (WP30's second review
  round): its period's start is the parser's (`regularPeriodStart`: the stated start, else a day
  before the end, `ProviderQuote.sessionStart`), the trade must fall from that start to less than a
  day and the settle time after it (`OTHER_SESSION`), and the session is named by the start's
  exchange-local date, as the parser names `openSession`. An overnight session therefore keeps its
  own date, and once its close is stored the quote is not newer than it (`NOT_NEWER`); the plan's
  "the trade falls on the session end's date" would have named it the next day. The parser is
  unchanged.
- **Locks.** An answer's quotes and live rates are written after the transaction's
  `FOR NO KEY UPDATE` lock on the listings it appends (a quote row references its listing), and
  unused pair claims are given back with `SKIP LOCKED`, never waiting. The live-rate request is the
  recent-sessions request itself, so it starts only after the budget check that follows the claims;
  the refresh route's worst case stays 20 + 16 + 32.5 + 35 + 20 = 123.5 s (`docs/DEPLOYMENT.md`).
- **Stored prices** are cleaned as closes are (`cleanClose`: seven significant digits, at most
  `max(priceHint + 4, 6)` places, at most 10), rates included.
- **The benchmark's live point** (revised on the rebase onto WP32 phase 1 and WP30's second review
  round): it converts at the build's live rates (the summary's `liveFx`, as `loadCashRows` does),
  never at a newer `LiveFxRate` row, so the benchmark's shadow and the portfolio convert at the
  same rates; a cross whose leg the build did not convert live (a benchmark in a currency the
  portfolio has none of) is daily on both legs, as the engine's would be. Its own quote is still
  read at request time (the build stores none; the benchmark is chosen per request) under the
  quote rule, and only when it traded no later than the build was stored (`quotedAt <= builtAt`);
  otherwise the point is the last close, at the build's rates. The trade time is compared, not the
  fetch time: a refresh stamps `fetchedAt` again on an unchanged quote without making the build
  stale, so a fetch-time rule would drop the benchmark to its close after almost every refresh.
- **The fallback chain** builds its anchors with a daily-only FX resolver, so an estimate never
  moves with a live rate.
- **Issue texts** are shorter than the plan's, within the 200 characters the message test allows,
  and name the date: "<label>: the live quote on <date> was more than 30% below or 43% above its
  last close (perhaps a split not shown yet), so the last close is used." and "The live <CCY> rate
  on <date> was set aside: it is more than 10% from the latest daily rate, so today's figures use
  the daily rate." Only out-of-band values raise them (a rate older than the daily one does not).
- **`explain`** shows the quote's decision inside the market step (`market.quote`) and, on the
  valuation date, each live FX leg's decision; `status` prints how many instruments were priced
  from a quote and which currencies were live.
- **The marks** (`services/live.ts`) come from the stored build's lists. `LiveMark.quote` is the
  newest of the scope's quotes with `sessionOpen` and `delayed` true when any is. A rate mark's
  `rate` is `perEuro(base) / perEuro(currency)` to 10 places, its time the older leg's, its
  currency the major one (pence count as pounds). `query.live` is filled in
  `resolveAnalyticsContext` from the summary (and, when the build used a live rate, the scope's
  cash currencies through the ledger, memoised per request); the holding page's `query.live` is
  narrowed to that instrument, without cash. `coverage.live.positions` are the open positions with
  a quote or a live rate, by value. The holding page's price series, built from the listing's
  closes, ends with the `MARKET_LIVE` point (stored closes never hold one).
- **Snapshot.** The writer always stores format 4; the live lists only when non-empty.
- `zonedInstant` (step 0's helper) returned the later instant in an hour a change of clocks
  repeats; fixed to the earlier one, as documented, with a test.
- The integration helpers' `clearMarketData` clears `LiveFxRate` too (quotes go with their
  listings).

**Integration order:** 0 (with WP30's deploy), then 1, then 2 rebased on 1, then the whole
verification and this plan's status table. Checked in a browser on a weekday during London and US
hours (a separate model with the preview tools): the strip's live, delayed, after-close, and
live-rates-only texts, a refresh that rebuilds, a refresh inside the minute ("Prices are up to
date"), and the close and daily rate replacing the live values the next day. A separate model
reviews the merged result before deploy.

### After review (2026-12-07)

Packages 1 and 2 were merged and a separate model read them together, twice. Both readings were of
the code only; nothing was run against the live provider or in a browser.

**The lead's rulings on the contract between the packages.** The refresh answer keeps
`instrumentsPending`. A live rate mark's `rate` is the base currency per 1 unit of the currency
(about 0.79 for USD with a GBP base), as the valuation uses it. Marks carry no time zone: the query
DTO's `timeZone` names the zone the displayed build's marks were formatted in, and the strip names
that zone, not the user's current setting.

**First reading: eight findings, all fixed.**

- The fingerprint's listings digest names where each listing's currency came from, so a fetch that
  only restates an admin's currency (which makes a set-aside quote usable) makes the build stale.
  Every build stored before this reads as stale once.
- A benchmark applies the live rates its build sealed as they are (`createFxResolver`'s `sealed`);
  it no longer decides them again against daily rates stored since.
- A followed build that ends stale is not the refresh's rebuild (`updateStep`'s `stale`): one
  unforced request follows, a second `BUSY` is followed once, and that build is final.
- A refresh answer's `valuationStale` and changed counts decide the rebuild and the page refresh
  whatever its status, so a refresh the provider refused part-way rebuilds what it stored.
- Requests are laid out around what can be claimed (`layoutRequests`); pairs with no row fill the
  spare places and never make a request of their own.
- A provider time that is not a usable instant drops its own entry (`providerInstant`, `BAD_TIME`).
- `BenchmarkCoverage.live` is the benchmark's own mark, from what its valuation-date point used;
  charts ring and label each series by its own mark.
- The strip names the build's zone (above).

**Second reading: five narrower findings, all fixed.**

- An owed rebuild stays in page memory until it has finished and is handed back when its page or
  control goes first (`holdOwedRebuild`, `handBackOwedRebuild`), so the page navigated to runs it in
  spite of the update throttle.
- A refresh that ends with no answer after it may have reached the server's work (a 5xx, an
  unreadable body, a failure in transit) owes an unforced rebuild; the page is refreshed only when
  that rebuild changed what it shows. A status below 500 owes nothing.
- A provider number its `numeric(24,10)` column cannot hold is its own entry's malformed value
  (`src/lib/market-data/numeric.ts`), for closes, split parts, and daily rates as well as quotes.
- Row-less pairs that do not all fit take the spare places in turn from one refresh to the next.
- The benchmark's mark names the currency its point was converted from, carried in the series
  result, with no second read of the listing.

**Left as they are.** The fixes to the second reading were read by the lead, not by the separate
model. The route's error answer does not say whether the valuation is stale (the client's rule
covers it). An owed rebuild handed back by a component that goes while its page stays waits for the
next page that runs the flow. A close of 1e14 or more that a later reverse split would bring into
range is dropped. A session end far in the future but still a valid date is accepted. The tests of
two tabs mock the server's answers; none holds the lease ordering against Postgres.

### Deployed (2026-12-07)

At the owner's word, in two deployments by tag, each a commit that had passed CI:
`deploy-wp30-refresh-on-open` (WP28, WP29, WP30, WP32 phase 1, and WP31's step 0, the format-4
reader) and then `deploy-wp31-live-prices` (packages 1 and 2 with the review fixes). The order
keeps a single rollback from the second on a release that reads format 4. Both workflow runs
succeeded. Not yet looked at on the deployment: the pages themselves, the migrations' effect, the
first rebuild every stored valuation needs (the fingerprint changed), and the provider's answers
from the platform's addresses. Model suggestions stay off until the owner sets the key.

### Checked in a browser (2026-12-07, about 12:30 UTC)

A separate model ran a development server against the live provider with a new synthetic user and
six real listings imported through the Imports page (London in pounds, pence, and dollars, two US
listings, one in euros). London and Europe were open and the US was not.

- **As documented:** all six listings matched; live quotes and their times agreed with public
  pages, the pence listing included; live rates had the right direction (base currency per unit)
  and agreed with public rates; US holdings showed their last close with its date; the strip's
  texts, the holdings' live labels, the hollow ring and readout on Overview and Performance (the
  benchmark by its own mark), Refresh's working words, "Prices are up to date" inside the minute,
  a refresh left by navigating (one build), and the strip at 390 px. The provider answered every
  currency pair as the code assumes; nothing was dropped but US quotes of the earlier session.
- **Fault found and fixed:** the holding page failed as it hydrated on the development server. Its
  transactions table, a client component, imported a link helper from `transaction-filter.ts` and
  with it the vault repositories. The link builders are now in `transaction-links.ts`, and a test
  holds every client component to the rule.
- **Checked again after the fix (about 12:50 UTC):** the holding pages of the pence, dollar, and
  euro listings load and stay loaded; the live listings' price and value charts end in a hollow
  ring with the readout, the US holding's price chart ends at its last close with no ring while its
  value chart is ringed for the live exchange rate; a transaction's link opens the Transactions
  page at that event; Refresh on a holding's page updates its figures. One fault: a long source
  text ran over its "Source" label in the price chart's readout. The readout's values now wrap
  inside its width; that change was not looked at in a browser.
- **In US market hours (about 14:45 UTC, both markets open):** after one Refresh more than six
  minutes after the import, all six holdings were priced from live quotes: the two US listings at
  prices and times that agreed with public pages and not marked delayed, the London and euro
  listings 15 to 18 minutes old and marked delayed. The stored US quotes carry the day's session
  (ending 21:00 UTC); the refresh made one request, stored ten quotes and three rates, and dropped
  none. A US holding's price and value charts end in a hollow ring with the readout, and a long
  source text now wraps inside the readout clear of its label (the euro holding's too).
- **Not seen:** a quote giving way to its close the next day; the rate-limited and failed states of
  Refresh; keyboard readouts on the holding page's charts; a phone-width holding page in US hours;
  anything on the deployment.

### Known limits

- A tab shows the build stored when it was rendered: after a refresh in one tab, another tab keeps
  its figures until it is reloaded, opened again, or refreshed.
- Just after an import, a newly matched listing has its closes but no live quote: its full fetch
  counts as its last request, so a page opened within five minutes (or a Refresh within one) asks
  nothing for it, and that page open then holds the tab's ten-minute refresh throttle. The view
  shows the last closes, labelled with their date, at live exchange rates until the next refresh.
- Quotes from London, Frankfurt, Amsterdam, and Hong Kong came 15 minutes late in the probes, and
  other exchanges may delay by 15 to 20; the answer has no delay field, so "delayed" is inferred from
  the gap between trade and fetch and also marks a security that has not traded for 10 minutes.
- Funds price once a day and have no live quote; their latest price is the last published one, so
  one view mixes funds at yesterday's price with shares at today's quotes. The per-position labels
  and dates say which.
- Live rates come to 4 decimals (JPY 3); a cross of two live legs is accurate to about 0.01%.
- The currency market trades around the clock on weekdays, so today's value moves with live rates
  even when every held share's market is closed, and on weekdays most refreshes and page opens
  more than five minutes apart rebuild.
- A past day's value is recomputed with its close and daily rate the next day and can differ
  slightly from what was shown live.
- Today's point and every figure that ends today are provisional; without a refresh or a page open
  they do not move, and the strip's time says how old they are.
- A quote or rate moving anywhere makes every user's valuation stale (decision 6). With many users
  most page opens rebuild. Remedy if that costs too much: digests over the listings and currencies
  the stored build used, kept in its sealed metadata.
- A split effective today that the stored data does not show yet, smaller than 10:7, passes the
  band and values the position wrongly until the close; a real fall of 30% or rise of 43% or more
  today waits for the close. A currency move of 10% or more today waits for the daily rate.
- Pre-market and after-hours prices are not used.

### Unverified

- Which exchanges besides the four probed are delayed, and by how much; whether US shares are
  live (not probed in session).
- Whether `regularMarketPrice` carries float noise as the chart's closes do (it did not in the
  probes; `cleanClose` is applied either way).
- Currency pairs other than the seven probed, and how a pair answers during a market holiday.
- How the provider answers under load or from Vercel's addresses (the probes ran from this host).

### Open questions for the owner

None blocks the build. One the owner may want to change:

1. Live exchange rates move today's value around the clock on weekdays, even after every held
   share's market has closed (the strip then says "live exchange rates"). Keep that, or use live
   rates only while a held share's session is open? **Recommended: keep it; it is the simpler rule
   and the value is truthful at the rates of the moment.**

Not asked as a question. The lead told the owner on 2026-12-07 that the build keeps it, and the
owner can change it.

## WP32: an import that carries on without the page (planned 2026-12-07)

After an import's ledger rows are committed, two things remain: finding a market listing for
each new instrument (the identifier providers' candidates, each candidate's price history, and the
check of every candidate against the user's own trade prices), and rebuilding the valuation. The
import form drives both from the browser (`POST /api/market-data/prepare` in a loop of short
steps), so a user who closes the tab part-way leaves the rest until the next import. WP30 (in
progress) finishes that work when the user next opens an analytics page and makes the providers'
pacing much shorter. WP32 is what remains: the part that needs no key should not wait for the user
at all.

The owner's decision (2026-12-07), which binds this package:

- **Fetching needs no key and may run without the user.** Asking the identifier providers and
  fetching candidate listings' histories uses only the instrument's shared catalogue identifiers
  and date ranges. It may run after the import's response, in a later request, or in a scheduled
  run, with nobody signed in.
- **Checking and rebuilding need the key, and normally no network.** Comparing stored candidates
  with the user's trades, publishing the link, and rebuilding run inside the user's next signed-in
  request and take seconds.
- **The privacy promise does not change.** No key, wrapped or not, and no fact of a user's ledger
  is stored for a job, queued, or handed to work that outlives the request. The keyless part reads
  only what shared tables already record (`InstrumentMarketNeed`, `neededFrom`, the catalogue,
  `FxCurrencyNeed`).
- **The user can leave the page** once the rows are committed. The form says so and still shows
  progress to a user who stays.

WP32 builds on WP30's merged code (its pacing, its on-open preparation through the prepare route,
and the hook that drives it). Where WP30's names differ from those used here, the builder follows
WP30's.

### Is it worth building after WP30?

**What WP32 adds beyond WP30.** WP30 already finishes an interrupted import when the user next
opens an analytics page: the page shows the stored figures, in which the new instruments are valued
from trade prices, runs the prepare steps in the background, and refreshes when they are done.
WP30's pacing measured about 0.08 s per unpaced single-listing request from the development host,
so an instrument's search, mapping, and five candidate fetches take about a second. The
background work on the first visit after an import is therefore about one second per new
instrument plus a rebuild of a few seconds: about 15 s for 10 new instruments, about a minute for
50. With WP32 the candidates are already fetched, so that visit's work is the offline check (well
under a second per instrument: re-reading five stored answers and comparing trades) and the
rebuild: about 5 s for 10 instruments, about 15 s for 50. The user who stays on the form gains
little beyond an earlier commit answer (the commit no longer waits for the 10 s backfill).

The gain is larger in three situations: a large first import (hundreds of instruments); providers
that are slow, failing, or throttling at the moment the user returns (the work was done earlier,
by the import's own request or the cron); and providers that throttle Vercel's shared addresses,
which no deployment has measured yet (`docs/DEPLOYMENT.md` section 13, fact 4). If WP30's short
pacing cannot hold from Vercel and requests must stay 1.5 s apart, an instrument takes about 10 s,
and WP32 saves about 10 s per new instrument on the return visit.

**What it costs.** A migration with two shared tables, a split of `resolution.ts` (the most
reviewed and most intricate module, about 1,500 lines) into a fetching part and a checking part, a
replay of stored provider answers, claims so two passes do not fetch the same instrument, work
after the response with its own duration arithmetic, and a parity suite proving that the split
decides exactly as the one-pass resolution does. Roughly a day of one strong builder and a review
round, and from then on a second state ("fetched, not checked") that every later change to
resolution must respect.

**Recommendation: build it in two phases.** Phase 1 is small and worth doing at once: the commit
answers without the in-request backfill, the form tells the user they can leave (true with WP30,
since the next visit finishes the work), and the Instrument prices page starts the same
preparation as WP30's analytics pages. Phase 2 is the keyless split below. Build it when, after
WP30 is deployed, the on-open preparation for the owner's typical import measures above about 15 s
from Vercel, or the providers throttle Vercel's addresses. The plan for phase 2 is complete either
way, so it can be built without a further design round.

### Decisions

1. **Where the keyless work runs: `after()` in the commit request, the daily cron as the backstop,
   and the user's own requests as the fallback.** The commit route registers the keyless pass with
   `after()` from `next/server`; it runs after the response, within the same invocation's
   `maxDuration` (300 s), under a budget clamped to the time left. The daily cron runs the same
   pass with the budget the listing refresh leaves. Any signed-in request that prepares market
   data (the import form's loop, WP30's on-open preparation, the Instrument prices page) checks
   what is ready and runs the pass itself for instruments still without candidates. The work is
   idempotent and resumable (an instrument whose set was not written stays due), so a lost
   `after()` costs only time: the next request or the next cron run does the rest. It adds no
   dependency, no cost beyond the function time the commit already has, and one failure mode (the
   function stopped at its limit or the instance gone), which leaves state no worse than a tab
   closed today.
   - Rejected: **Vercel Queues** (public beta; a new dependency and a consumer route; its push
     consumer is bound by the same 300 s; the message would carry nothing but "go", so it adds only
     delivery retries that the resumable pass does not need, and local development and tests need
     an emulation of it).
   - Rejected: **Vercel Workflows** (durable steps for work that is already idempotent and
     resumable; a new SDK and build integration and an event budget, each step still limited to
     300 s).
   - Rejected: **the daily cron alone** (a user who leaves waits up to a day; WP30's next visit is
     sooner).
   - Rejected: **Vercel Schedules** every 15 minutes (beta; `docs/DEPLOYMENT.md` "The daily cron").
     A possible later backstop, not needed with `after()` and WP30.
   - Rejected by the owner: a background job holding the key for a few minutes.
2. **"Fetched, not checked" is its own shared table, and a candidate's history is the provider's
   stored answer.** `InstrumentCandidateSet` holds, per instrument, the identifiers the pass asked
   about, which providers answered, the candidates in the order `candidateSymbols` gave them, and
   for each one the `MarketDataFetch` row holding the chart answer. The check re-parses that
   retained answer (`responseGzip`, kept 90 days) with the instant it was first parsed, so it sees
   exactly the closes and session ranges a live fetch would have given. Nothing else reads the
   table: valuation, planning, the review, and `linkIsDue` never do, so a set cannot be taken for
   a link. `CandidateFetchClaim` marks an instrument a pass is working on, so the commit's
   `after()` and a staying user's prepare loop do not ask the providers twice.
   - Rejected: storing candidates' closes in `MarketPrice` (session lows and highs are not stored,
     so the check would be stricter than resolution's and the two paths would disagree; and five
     listing rows per instrument that nothing refreshes).
   - Rejected: a status such as "candidates ready" on `InstrumentMarketLink` (every reader of the
     link would have to learn it, and publication's first claim of a missing link depends on
     there being no row).
   - Rejected: a read-through cache over the fetch audit with no table (implicit state; OpenFIGI's
     batched answer cannot be found per identifier; nothing records which instruments are done,
     so a pass could not tell what is left).
3. **The check is resolution's own decision code, run on stored answers.** The keyed check
   evaluates each stored candidate with the same function a live fetch uses (`evaluateFetched`),
   chooses with `chooseCandidate`, and keeps or publishes with the same rules, transaction, locks,
   and revision guard. It makes no chart request. It makes the run's one FX request only when a
   conversion it needs has no stored rate and the caller may make requests (every keyed caller
   today may; see "The check").
4. **One resolution path.** `resolveInstrumentLinks` keeps its signature and callers (the prepare
   route, the command line's `resolve`, the suggest route, WP29's suggestions) and becomes: for
   each due instrument, use its usable stored set, else discover one now with the same function
   the keyless pass uses, then decide. The keyless pass and the one-pass caller share discovery
   (`discoverCandidates`), evaluation (`evaluateFetched`), the decision (`decideLink`), and
   publication (`publishDecision`); no decision rule exists twice. Listing checks, choices, and
   lookups (WP28) and the manual link keep `evaluateCandidate`, which becomes `fetchCandidate`
   then `evaluateFetched`.
5. **Nothing of the request reaches the keyless pass, not even which instruments were imported.**
   The pass chooses its instruments from shared rows (a recorded need with no link, or a link that
   is due), which the commit's own transaction has just written. `after()` is registered from a
   module-level helper whose callback closes over nothing of the route handler (so no closure
   keeps the vault context alive), and it is registered on every commit while market data is
   enabled, so not even "this user has instruments pending" decides whether it runs.

### Phase 1: the commit answers sooner, and the user may leave

Small, independent of phase 2, and built first.

- **Commit route.** `rebuildAfterLedgerChange(prisma, vault, { backfill: false, countPending:
  true })`: no market-data request in the commit. `countPending` loads the user's instrument facts
  and counts `pendingInstruments` (the resolver's own rule, no provider request). The command-line
  import (`statement-cli.ts`) keeps its `backfill` option.
- **Answer.** `afterCommit.marketData` becomes `{ status: "ON_NEXT_VISIT" | "NOTHING_TO_DO" |
  "DISABLED"; instrumentsPending: number } | { status: "FAILED" }` (phase 2 adds `"SCHEDULED"`;
  the type below has both).
- **Form.** When `instrumentsPending > 0`, under the commit message: "Your rows are saved. You can
  leave this page: market prices for 12 new instruments are found the next time you open
  Portfolytics, or now if you stay." The prepare loop runs as today. It is bounded by time (five
  minutes) instead of thirty calls, and waits `retryAfterMs` between calls when the answer gives
  one (phase 2).
- **Instrument prices page.** When `counts.pending > 0`, the page starts WP30's on-open
  preparation (the same hook, the same per-tab throttle) and reloads its rows when it is done.
- **Post-import summary.** When the loop ended with instruments still pending (time bound, rate
  limit, a failed call), the pending sentence adds "They are matched the next time you open
  Portfolytics."
- **Durations.** The commit's worst case before the answer becomes every ledger attempt, the facts
  read, and the rebuild (`LEDGER_WORST_MS + FACTS_READ_ALLOWANCE_MS + REBUILD_ALLOWANCE_MS` =
  140 + 20 + 60 = 220 s of the route's 300 s). The note that every attempt and the backfill's tail
  together (376 s) do not fit goes away.
- **Tests.** Route test: the commit calls the rebuild without backfill and answers the pending
  count and status; with market data off, `DISABLED`. Component tests: the leave sentence (shown
  with pending instruments, hidden with none and with market data off), the time-bounded loop,
  the summary's added sentence, the Instrument prices page starting preparation only with pending
  rows. `platform-config.test.ts` takes the new commit sum. The log canary is unchanged (same
  routes).

### Phase 1 as built (2026-12-07, not deployed)

Built as specified above, with no schema change and no migration; nothing of phase 2 exists.

- **Commit.** The route calls `rebuildAfterLedgerChange(prisma, vault, { backfill: false,
  countPending: true })`. `countPending` counts by the page-open refresh route's own two-step rule
  rather than `pendingInstruments` alone: `loadLedgerInstrumentIds`, then
  `mayHavePendingInstruments` (links only), and `loadUserInstrumentFacts` with
  `pendingInstruments` only when something may be pending. The plan's wording reads the facts
  every time. The two-step rule was chosen so that instruments a commit calls pending are the
  ones the next page's refresh counts and then prepares; the cheap look leaves out
  `dueForResolution`'s one alias re-check, which the form's prepare loop still makes. It also
  skips decrypting the ledger when every instrument is linked. The answer's type is
  `PendingInstrumentsOutcome` (`{ status: "ON_NEXT_VISIT" | "NOTHING_TO_DO" | "DISABLED";
  instrumentsPending }`), and `FAILED` when the count throws. `SCHEDULED` is not in the type:
  phase 2 adds it with the code that produces it. `DISABLED` covers demo data as well as market
  data off, because the refresh route answers DISABLED under demo data and so no page would
  prepare anything. With both `backfill` and `countPending` set, the backfill runs and nothing
  else is counted. `statement-cli.ts` is unchanged and still backfills.
- **Form.** `leaveSentence` gives the plan's text ("market prices for 1 new instrument are
  found…" in the singular). It shows under the commit message while the prepare loop runs, and
  only when `afterCommit.marketData` is `ON_NEXT_VISIT` with a positive count. It goes once the
  loop ends and the summary replaces it, so a user who stayed is not told afterwards that they may
  leave. The loop is bounded by `PREPARE_MAX_MS` (five minutes): no call starts after it, and an
  `AbortController` stops the wait for the call in flight (the call still finishes on the
  server). `retryAfterMs` is not read, since phase 1's prepare answer has no such field.
- **Summary.** The loop reports whether instruments were still pending when it ended, from the
  last answer it read (or the commit's count if it read none). `PostImportListings` takes this as
  `leftPending`, and `summarySentence` then adds a sentence (`MATCHING_CARRIES_ON`, see "Wording
  after review" below) to the pending sentence, only when the summary has pending instruments.
- **Instrument prices page.** `InstrumentReview` wraps its body in WP30's
  `AutoValuationUpdates`. It is enabled once per visit, when the page opens with
  `counts.pending > 0` and market data on, so it shares the per-tab `claimPriceRefresh` throttle
  and runs the same refresh and up to four prepare steps in 90 s. `UpdateNow.tsx` gains only
  `usePageOpenPrices()`, a read of the flow's `prices` and `afterPrices`; nothing on the analytics
  pages changes. When the flow settles with `afterPrices: "rebuild"` (a step ran, or the
  valuation is stale), the page calls `router.refresh()` once to read its rows again. With
  `"built"`, the flow has already refreshed the page. The page starts no rebuild of its own: the
  next analytics page opens on a stale valuation and rebuilds it. While the flow runs, the
  pending line reads "Matching them now; this list updates when it is done." in place of
  "Matching runs after each import; refresh in a minute to see the result."
- **Durations.** The commit's worst case before its answer is `LEDGER_WORST_MS +
  FACTS_READ_ALLOWANCE_MS + REBUILD_ALLOWANCE_MS`. That is 4 × (5 + 30) s from
  `LEDGER_TRANSACTION_LIMITS`, plus a new 20 s allowance like the refresh route's count, plus the
  60 s rebuild allowance: 220 s of 300. `platform-config.test.ts` pins this sum and checks that
  the route imports nothing from `src/lib/market-data/`. The read of the transfer count after the
  rebuild was not counted before and is not counted now (one snapshot read, within the 80 s left).
- **Tests.** Unit tests cover `rebuildAfterLedgerChange` with `countPending` (each status, no
  backfill, no read when disabled, FAILED without the error's text, the log field) and the commit
  route (the call and each answer passed through). Component tests cover the leave sentence
  (shown, singular, hidden for NOTHING_TO_DO, DISABLED, FAILED, and no count), the five-minute
  loop (by calls and by the abort at the bound), the summary's added sentence (pure, component,
  and through the form), and the Instrument prices page (it prepares and reloads with pending
  rows, refreshes once after a build, starts nothing with none pending or market data off, and
  respects the throttle). A Postgres test (`valuation.test.ts`) counts with real links and spies
  on `fetch` to show that no request leaves the host. The demo-page component tests now start
  with this tab's price refresh marked as just run, so the page-open flow stays out of tests
  that are not about it.
- **Wording after review (2026-12-07).** A separate model's reading found the plan's promise
  broader than the build: only the analytics pages and the Instrument prices page (while it lists
  pending instruments) carry the matching on, within the page-open throttle and a few steps a
  visit; Imports, Transactions, Reconciliation, and Settings start nothing. The form now says
  "Your rows are saved. You can leave this page: the search for market prices for 12 new
  instruments carries on when you open Overview or Instrument prices, or now if you stay.", and
  the summary adds "Matching carries on when you open Overview or Instrument prices." The phase 1
  text above keeps the plan's original sentences.
- **Unverified.** The commit was not timed again without the backfill, and nothing ran in a
  browser against a dev server. As the plan's known limits say, "found the next time you open
  Portfolytics" depends on WP30's on-open preparation, which is built but not deployed.

### Phase 2 schema (one migration, `20261208010000_candidate_sets`)

```prisma
/// WP32: candidate listings found for an instrument from its shared catalogue identifiers, fetched
/// and not yet checked against anyone's trades (src/lib/market-data/candidate-sets.ts). No user id,
/// day-granular. Read only by the check (resolution.ts); valuation, planning, and the review never
/// read it, so it is never taken for a link.
model InstrumentCandidateSet {
  instrumentId  String     @id
  /// The ISIN and FIGI the pass asked about (column or canonical alias, `withCanonicalIdentifiers`).
  isin          String?
  figi          String?
  /// The instrument's recorded need the pass fetched from (less the 30-day lead): 1 January of a year.
  neededFrom    DateTime   @db.Date
  /// The day the pass ran.
  fetchedOn     DateTime   @db.Date
  /// Every source answered, every candidate was fetched or answered for good, and the budget did not cut it short.
  complete      Boolean
  /// { openfigi: "answered" | "failed" | "not_asked", search: "answered" | "failed" | "not_asked", cutShort: boolean }
  sources       Json
  /// StoredCandidate[] in the order `candidateSymbols` gave them.
  candidates    Json
  /// `figiHints` of OpenFIGI's answer, shape-checked (name included); null without an answer.
  providerHints Json?
  instrument    Instrument @relation(fields: [instrumentId], references: [id], onDelete: Cascade)
}

/// WP32: a candidate pass is working on this instrument, so another pass does not ask the providers
/// again. No user id. Renewed before each provider request, deleted when the instrument's set is
/// written or the pass ends; a row whose time has passed counts as absent.
model CandidateFetchClaim {
  instrumentId String     @id
  claimedUntil DateTime
  instrument   Instrument @relation(fields: [instrumentId], references: [id], onDelete: Cascade)
}
```

Back-relations: `Instrument.candidateSet InstrumentCandidateSet?`, `Instrument.candidateClaim
CandidateFetchClaim?`. The migration only creates the two tables; the running build never reads
them, so it is safe to run before the new code goes live. After a rollback of the code the rows are
ignored and the one-pass resolution runs as before; nothing fails (`docs/DEPLOYMENT.md` section 10
gets that sentence).

Vault manifest:

| Model | Class |
|---|---|
| `InstrumentCandidateSet` | `sharedModel("candidate listings found from an instrument's catalogue identifiers, not yet checked against anyone's trades; day-granular", { instrumentId: "system", isin: "statement", figi: "statement", neededFrom: null, fetchedOn: null, complete: null, sources: "system", candidates: "provider", providerHints: "provider" })` |
| `CandidateFetchClaim` | `sharedModel("a candidate pass working on an instrument now; deleted when it ends", { instrumentId: "system", claimedUntil: null })` |

`candidates` holds provider-named symbols, fetch ids, ranges derived from the shared need, the
provider's stated currency, and the provider's error text (as `InstrumentMarketLink.candidates`
does), never a cross-check figure. A unit test (`candidate-set-readers.test.ts`, like
`no-module-cache.test.ts`) fails when any module other than `candidate-sets.ts` and
`resolution.ts` names `instrumentCandidateSet` or `candidateFetchClaim`.

### Phase 2 contracts

**Stored sets and the keyless pass** (`src/lib/market-data/candidate-sets.ts`, new):

```ts
import type { PrismaClient } from "@prisma/client";
import type { LocalDate, ProviderHints } from "@/lib/analytics/types";
import type { TimeBudget } from "@/lib/market-data/budget";
import type { MarketDataProviders } from "@/lib/market-data/providers/types";
import type { CandidateMethod } from "@/lib/market-data/resolution";
import type { Db, OkBars, TransactionLimits } from "@/lib/market-data/store";

/** How long after its fetch a set may be checked: far inside the bodies' retention (`RAW_RETENTION_DAYS`, 90). */
export const CANDIDATE_SET_FRESH_DAYS = 3;
/** A claim lasts this long after its last renewal; the pass renews its claims before every provider request. */
export const CANDIDATE_CLAIM_MS = 60_000;
/** At most this many instruments in one pass. */
export const CANDIDATE_PASS_MAX_INSTRUMENTS = 100;

export type CandidateSourceStatus = "answered" | "failed" | "not_asked";
/** `fetched`: the chart answered with bars (the check replays it); `not_fetched`: the budget stopped the pass before it. */
export type StoredCandidateOutcome = "fetched" | "not_found" | "error" | "transient" | "not_fetched";

export type StoredCandidate = {
  /** As requested; a ticker's shape. */
  symbol: string;
  /** Never `user_lookup` or `model_suggestion`: a stored set holds only the catalogue's candidates. */
  method: CandidateMethod;
  sources: CandidateMethod[];
  outcome: StoredCandidateOutcome;
  /** The `MarketDataFetch` row whose retained body the check replays; set exactly when `outcome` is "fetched". */
  fetchId: string | null;
  /** The range requested: 30 days before the set's need, to the fetch day. */
  range: { from: LocalDate; to: LocalDate };
  /** The chart's stated quote currency (`normalizeQuoteCurrency`); null when it stated none. */
  providerCurrency: string | null;
  /** The provider's error text, at most 300 characters, for "error" and "transient"; else null. */
  detail: string | null;
};

export type CandidateSet = {
  instrumentId: string;
  isin: string | null;
  figi: string | null;
  neededFrom: Date;
  fetchedOn: Date;
  complete: boolean;
  sources: { openfigi: CandidateSourceStatus; search: CandidateSourceStatus; cutShort: boolean };
  candidates: StoredCandidate[];
  providerHints: ProviderHints | null;
};

/** Counts only: safe for a log line and a route answer (no symbols, ids, or provider text). */
export type CandidatePassReport = {
  status: "COMPLETE" | "PARTIAL" | "NOTHING_TO_DO" | "DISABLED";
  considered: number;
  setsWritten: number;
  setsIncomplete: number;
  /** Due instruments not started, or cut short after the pass's first. */
  deferred: number;
  /** Due instruments another pass held a live claim on. */
  claimedElsewhere: number;
  rateLimited: boolean;
  budgetExhausted: boolean;
  requests: { yahoo: number; openfigi: number; frankfurter: number };
  fx: { rowsWritten: number; failed: boolean } | null;
  listingsBackfilled: number;
};

export type KeylessDeps = { prisma: PrismaClient; providers?: MarketDataProviders; now?: () => Date; clock?: () => number };

/**
 * Instruments due for a pass, from shared rows only (see "The keyless pass"), in the pass's order.
 * `among` narrows them to ids a signed-in request names (its own due instruments); the keyless
 * callers (`after()`, the cron) never pass it.
 */
export function instrumentsDueForCandidates(db: Db, now: Date, options?: { among?: readonly string[]; limit?: number }): Promise<string[]>;

/**
 * The keyless pass: claims, one batched OpenFIGI request, then per instrument the search and every
 * candidate's chart, and the instrument's set written in one transaction; then, unless
 * `fxAndBackfill` is false, the FX fill and the history backfill of linked listings whose stored
 * history does not reach their need. Reads and writes shared rows only and takes nothing of a user's.
 */
export function runCandidatePass(
  deps: KeylessDeps,
  options: { budget: TimeBudget; transactions: TransactionLimits; among?: readonly string[]; fxAndBackfill?: boolean }
): Promise<CandidatePassReport>;

export function loadCandidateSets(db: Db, instrumentIds: readonly string[]): Promise<Map<string, CandidateSet>>;

/**
 * Whether a set may be checked now for one user's instrument (see "The check"): `current` is the
 * catalogue's identifiers as the user's facts read them, the user's need (`InstrumentFacts.neededFrom`,
 * already the earlier of theirs and the recorded one), and the link's retry day when the link is due.
 */
export function candidateSetUsable(
  set: CandidateSet,
  current: { isin: string | null; figi: string | null; neededFrom: Date; linkRetryDay: Date | null },
  now: Date
): boolean;

/** A stored candidate's chart answer, parsed again from its retained body at the instant it was first parsed. Null when the body is gone. No network. */
export function replayStoredCandidate(db: Db, candidate: StoredCandidate): Promise<OkBars | null>;
```

**Resolution** (`src/lib/market-data/resolution.ts`):

```ts
/** A candidate whose chart answer is in hand: fetched now (`fetchCandidate`) or replayed from a stored set. */
export type FetchedCandidate = {
  symbol: string;
  method: CandidateMethod;
  sources: CandidateMethod[];
  result: DailyBarsResult;
  fetchId: string | null;
  range: { from: LocalDate; to: LocalDate };
};

/**
 * `evaluateCandidate`'s checks on an answer in hand: closes in the ledger's range, the currency
 * (`candidateCurrency`, a database read), and the cross-check with stored FX rates, then this run's
 * one FX request only when `ctx.providers` is set and a rate is missing.
 */
export function evaluateFetched(ctx: ResolutionContext, facts: InstrumentFacts, fetched: FetchedCandidate, options?: { statedCurrency?: string | null }): Promise<CandidateEvaluation>;

/** Unchanged signature: `fetchCandidate`, then `evaluateFetched`. */
export function evaluateCandidate(ctx: ResolutionContext, facts: InstrumentFacts, symbol: string, method: CandidateMethod, options?: { sources?: CandidateMethod[]; statedCurrency?: string | null }): Promise<CandidateEvaluation>;

/** One instrument's identifier pass and candidate fetches, with no user's facts: the set to store (or keep in memory in a dry run). */
export function discoverCandidates(
  ctx: ResolutionContext,
  instrument: InstrumentFacts["instrument"],
  neededFrom: Date,
  figiListings: FigiListing[] | null | undefined,
  options: { budget?: TimeBudget; renewClaims?: () => Promise<void> }
): Promise<CandidateSet | "rate_limited">;

// ResolutionContext.providers becomes `MarketDataProviders | null` (null: no provider request at all).

// resolveInstrumentLinks: same parameters, plus
//   claims?: boolean      // WP32: skip instruments another pass holds a live claim on (prepare passes true)
//   sets?: Map<string, CandidateSet> // in-memory sets for a dry run; otherwise read from the table
// LinkResolutionReport gains:
//   checkedFromSets: number   // decided from a stored set, with no chart request
//   discovered: number        // sets fetched in this request
//   claimedElsewhere: number  // left due because another pass held the claim
```

`decideLink` (the choice, the kept-link rules, the status, and the retry day, taken out of today's
loop body unchanged) and `publishDecision` (today's keep and publish transactions and the fallback
after a changed currency, unchanged) are internal to `resolution.ts`.

**After the response** (`src/lib/market-data/after-response.ts`, new):

```ts
/** The longest keyless pass after a commit's response. */
export const KEYLESS_AFTER_BUDGET_MS = 120_000;
/** Time the platform may count before the handler's first line, and the pass's log line after it ends. */
export const AFTER_RESPONSE_MARGIN_MS = 10_000;
/** What can follow the pass's last start: one provider request (`providerUnitMs`), one transaction under a request's limits, and the claims' release (5 s). */
export const KEYLESS_TAIL_MS: number;
/**
 * The pass's budget for a route whose handler started at `startedAt` (epoch ms), so that its last
 * start plus `KEYLESS_TAIL_MS` ends `AFTER_RESPONSE_MARGIN_MS` before `maxDurationS`. Null when
 * that leaves no time to start a unit (less than the reserve).
 */
export function afterResponseBudgetMs(startedAt: number, nowMs: number, maxDurationS: number): number | null;
/**
 * Registers `runCandidatePass` to run after this response (`register` defaults to `after` from
 * next/server; tests inject a collector). Takes no value of the request but its start time; the
 * callback is built here, at module level, and closes over nothing of the route handler.
 */
export function scheduleKeylessPass(options: { startedAt: number; maxDurationS: number; register?: (task: () => Promise<void>) => void }): "SCHEDULED" | "NO_TIME" | "DISABLED";
```

`providerUnitMs(policy)` moves from `platform-config.test.ts` into `src/lib/market-data/http.ts`, so
the code and the test compute one provider request's worst case the same way.

**Answers:**

```ts
// src/lib/valuation/jobs.ts
export type LedgerChangeOutcome = {
  /** null when the caller asked neither for a backfill nor for the pending count. */
  marketData:
    | MarketDataRunSummary // the command line's backfill
    | { status: "SCHEDULED" | "ON_NEXT_VISIT" | "NOTHING_TO_DO" | "DISABLED"; instrumentsPending: number }
    | { status: "FAILED" }
    | null;
  valuation: { status: RebuildStatus; runId?: string } | { status: "FAILED" };
};
// The commit route sets SCHEDULED when `scheduleKeylessPass` answered SCHEDULED and instruments
// are pending, ON_NEXT_VISIT when it answered NO_TIME (phase 1: always, with instruments pending).

// src/lib/market-data/jobs.ts
export type PrepareProgress = {
  status: "WORKING" | "DONE" | "DISABLED";
  instrumentsPending: number;
  /** Of those, held by another pass's live claim: being fetched now. */
  instrumentsFetching: number;
  listingsPending: number;
  fxPending: boolean;
  /** Set when only claimed work is left: the client waits this long before calling again. */
  retryAfterMs: number | null;
  /** Instruments this call decided from stored sets, with no chart request. */
  checkedFromSets: number;
  run: MarketDataRunSummary | null;
};
```

### The keyless pass

**Which instruments.** `instrumentsDueForCandidates` takes an instrument when all of these hold,
reading shared rows only:

1. Some ledger needs it: an `InstrumentMarketNeed` row or a link `neededFrom`.
2. Its link is missing, or due by `dueForResolution`, with `identifiersFromAliases` computed from
   the catalogue's canonical aliases (`canonicalIdentifiers`). `MANUAL` and `NO_MARKET_DATA` links
   never are.
3. It has no current set. A set is not current when its ISIN or FIGI differs from the catalogue's
   now, its need is later than the recorded need (`instrumentNeeds`), it is incomplete and was
   fetched before today (an incomplete comparison is retried the next day, as today), or the link
   is due and its retry day is after the set's fetch day (the set is what an earlier decision
   used). A set does not stop being current only because it is old: an instrument whose importer
   never returns is fetched once, not every few days.
4. No live claim.

Order: instruments with no link first (new imports), then newest catalogue row first
(`Instrument.createdAt`, a day), then id; at most `CANDIDATE_PASS_MAX_INSTRUMENTS`.

**Per pass.** Claim the chosen instruments (`INSERT … ON CONFLICT DO UPDATE … WHERE claimedUntil <
now() RETURNING`; the instruments not returned count as `claimedElsewhere`), make the one batched
OpenFIGI request for those with a FIGI or ISIN, then per instrument: the search (when the ISIN's
check digit agrees), `candidateSymbols` from the catalogue row and the two answers, and each
candidate's chart over `candidateRange` of the recorded need (30 days before it, to today), each
recorded in `MarketDataFetch` as today (`purpose: "resolution"`). Each provider request is a unit:
it starts only while the budget admits it, and the claims are renewed just before it. Every
candidate is fetched, even ones a user with no priced trade would not need (the check applies
today's early stop; see below). The instrument's set is written in one transaction under
`REQUEST_TRANSACTION_OPTIONS`, and its claim is deleted in the same transaction.

**Budget, the first instrument, and rate limits.** An instrument whose candidates were not all
fetched is written only when it was the pass's first (`complete: false`, `cutShort: true`, the
unfetched candidates `not_fetched`), so repeated passes always move on; a later one is left with no
set and stays due, as the one-pass rule does today. A 429 stops the pass: nothing is written for the
instrument being worked on, and every claim is released. A provider error is recorded in the set
(`sources.openfigi` or `sources.search` `failed`, or the candidate's `transient` or `error`) and
makes the set incomplete.

**FX and listing histories.** After the instruments, `refreshFx` runs when the budget admits it;
`neededFxCurrencies` adds the provider-stated currencies of current sets' fetched candidates, so a
candidate quoted in a currency no ledger moves cash in has its rates before anyone checks it (the
cron then keeps those few currencies current too). Then
the history backfill of linked listings that do not reach their need (`planListings` with
`newOnly`), as the commit's backfill did. All of it is shared.

**The parse instant.** The Yahoo adapter parses a chart with the instant the answer finished
(`raw.startedAt + raw.durationMs`) instead of a fresh clock reading, so the parse is a function of
what `MarketDataFetch` records (`startedAt`, `durationMs`, the body) and `replayStoredCandidate`
gives the same bars, closes, ranges, and splits. A set's check therefore sees what a live fetch at
that moment saw, including the settled-close rule (`SESSION_SETTLE_MS`).

**Callers.**

| Caller | Budget | Transactions | Instruments |
|---|---|---|---|
| Commit route, after its response | `afterResponseBudgetMs`, at most 120 s | request limits | the shared due set |
| Cron, after the listing refresh | what is left of the 210 s | request limits for set writes; the refresh keeps its own | the shared due set |
| Prepare step and `resolveInstrumentLinks` (inline) | the caller's (16 s for prepare) | the caller's | the user's due instruments with no usable set and no live claim |
| `scripts/market-data.ts resolve` | none | `TRANSACTION_OPTIONS` | the named user's, as today |

The inline caller first lowers the instrument's recorded need to the user's (`lowerInstrumentNeed`,
which publication already does today) and then fetches from the recorded need, so a stored set's
need is always one the shared tables record.

### The check

**When a set is usable** (`candidateSetUsable`): its ISIN and FIGI are the ones the user's facts
read (which are the catalogue's at that read), its need is no later than the user's need, it was
fetched within `CANDIDATE_SET_FRESH_DAYS` (three days: a trade after the set's last close plus the
cross-check's four-day carry is not compared), and, when the link is due for a retry day, it was
fetched on or after that day. A usable set whose replay finds a body gone (it cannot happen inside
three days of a 90-day retention; a test pins the margin) treats that candidate as `transient`.

**Who checks.** Every signed-in caller of `resolveInstrumentLinks`: the prepare step (the import
form's loop, WP30's on-open preparation, the Instrument prices page), the suggest route, and the
command line. The commit route does not check: at commit time the new instruments have no sets yet,
and the form's first prepare call follows at once.

**One instrument.** In the order of the set's candidates: a `fetched` candidate is replayed and
evaluated with `evaluateFetched` against this user's facts; `not_found`, `error`, and `transient`
give the records and failures a live fetch gives (`transient` makes the comparison incomplete); a
`not_fetched` candidate ends the list as a budget cut does (`cutShort`). A failed OpenFIGI or search
answer makes the comparison incomplete, as today. Today's early stop holds: with no priced trade,
the first unverified candidate from a trusted source is taken and later candidates are not
evaluated, so the stored records and the retry day are the ones the one-pass run writes. Then
`decideLink` and `publishDecision`, unchanged: the choice (`chooseCandidate`, the own listing, the
near-tie margin, the own listing in the trades' currency), the kept-link rules, the status and
retry days, publication only over the revision the facts were read with and while the catalogue's
identifiers are the facts', the listing's currency re-check, the lock order (instrument, link,
listing), the need lowered whether or not it publishes, and the provider hints and name from the
set's `providerHints`.

**FX.** The cross-check reads stored rates first. When a conversion has none, a caller with
providers (all of today's) makes the run's one FX request, as today; the reasons and retry days are
today's (`fxSkipReasons`). After a keyless pass has filled FX this does not happen, except for a
trade priced in a currency no ledger's cash moves in and no candidate is quoted in (Trading 212's
`priceCurrency`), which the shared needs do not record. No caller resolves with no providers
(`ctx.providers` null); if one is added, such a conversion gets the new reason `not_stored`
(retried the next day).

**Another user decided first.** Links are shared. If another user's check published a decision
after this user's facts were read, this user's publication is skipped (`publication: "skipped"`,
the revision guard). If it happened before, the link is no longer due and this user's request
checks nothing for it; their valuation still runs their own cross-check against the shared link
(`applyUserPriceChecks`), and a listing choice of theirs (WP28) overrides the link for them alone.
Nothing about listing choices changes.

**Model suggestions (WP29).** Unchanged: with `suggest`, an instrument where no candidate passed
asks the source while the budget admits it and fetches the suggested listings in that request (the
suggest route and the command line are requests that may make provider requests). Suggestions are
never stored in a set.

**Budget.** Deciding from a set makes no chart request, so it needs no first-instrument rule; the
prepare step's budget still bounds it: no instrument's check starts once the budget is spent, so a
step that has fifty ready sets checks as many as fit and answers WORKING.

### Routes and the cron

- **`POST /api/imports/[id]/commit`.** Records `startedAt` on its first line; commits; rebuilds
  with `{ backfill: false, countPending: true }`; calls `scheduleKeylessPass({ startedAt,
  maxDurationS: maxDuration })` whenever market data is enabled; answers. The answer is the batch
  outcome plus `afterCommit` (above). `maxDuration` stays 300.
- **`POST /api/market-data/prepare`.** One step: `resolveInstrumentLinks` over the user's due
  instruments with `claims: true` and the step's 16 s budget (ready sets first, then inline
  discovery of unclaimed ones), then, when no instrument is left to resolve, the listing backfills
  and FX fill as today; the rebuild when nothing is left. It answers WORKING with `retryAfterMs:
  2_000` when the only instruments left are claimed by another pass, so a staying form waits for
  the commit's `after()` instead of fetching the same instruments. `maxDuration` becomes 280 (see
  "Durations").
- **`GET /api/cron/market-data`.** Prune, the listing refresh (stalest first, as today), then
  `runCandidatePass` with the budget left, then one more FX fill only when the pass made a currency
  unfilled. Counts only in the answer (`candidates: CandidatePassReport` without `requests`).
- **`scripts/market-data.ts`.** `resolve` runs through `resolveInstrumentLinks` as today; its table
  gains a FROM SET column (decided from a stored set or fetched now). `status` lists how many
  instruments have a current set and how many a live claim. A new `candidates` command runs
  `runCandidatePass` once from the host (no `--user`, no unlock).
- **Listing check, choice, lookup, suggest, manual link.** No change in behaviour or duration.

### The import form and the post-import summary

- **At commit.** The commit message, then, with `instrumentsPending > 0` and status `SCHEDULED`:
  "Your rows are saved. You can leave this page: market prices for 12 new instruments are being
  found on our side, and your figures will include them the next time you open Portfolytics." With
  `ON_NEXT_VISIT`, phase 1's sentence. With none pending, or market data off, no sentence.
- **Staying.** The prepare loop as in phase 1, with progress "Finding market prices: 7 of 12
  instruments matched…" from `instrumentsPending` and the count at commit; while
  `instrumentsFetching > 0`, "…the rest are being fetched". Then `PostImportListings` as today.
- **Leaving and returning.** Nothing on leaving. On return, WP30's on-open preparation (or the
  Instrument prices page's) calls prepare, whose first step decides from the sets the commit's
  `after()` or the cron stored, rebuilds, and refreshes the page. Until then the review shows those
  instruments as `PENDING` ("still being matched"): an unchecked set is not a listing.
- **`PostImportListings`** is unchanged apart from phase 1's sentence for instruments still
  pending when the loop ended.

### Durations

`platform-config.test.ts` gains, with today's `PROVIDER_UNIT_MS` (now `providerUnitMs` from
`http.ts`), `MARKET_TX` (5 + 30 s), `RESOLUTION_TAIL_MS` (170 s), and `REBUILD_ALLOWANCE_MS`:

- **Commit, before the answer:** `LEDGER_WORST_MS + FACTS_READ_ALLOWANCE_MS + REBUILD_ALLOWANCE_MS`
  = 140 + 20 + 60 = 220 s ≤ 300 s.
- **Commit, after the answer:** `afterResponseBudgetMs` puts the pass's last start no later than
  `startedAt + 300 s − AFTER_RESPONSE_MARGIN_MS − KEYLESS_TAIL_MS`, where `KEYLESS_TAIL_MS =
  PROVIDER_UNIT_MS + MARKET_TX + 5_000` = 72.5 s. A test runs it for handlers that took 0, 20,
  100, 200, and 290 s and asserts that the last start plus the tail plus the margin is at most
  300 s, that the budget is at most 120 s, and that it is null when less than the reserve would be
  left. A typical commit (about 20 s) leaves the whole 120 s.
- **Prepare:** the step's last provider request starts by 12 s; if it is a candidate chart, the set
  write follows, then that instrument's check with today's tail (the FX request, its store, the
  publication, its fallback): `PREPARE_LAST_START_MS + RESOLUTION_TAIL_MS + MARKET_TX +
  REBUILD_ALLOWANCE_MS` = 12 + 170 + 35 + 60 = 277 s, so `maxDuration` 280 (from 245). A step
  normally ends within its 16 s.
- **Cron:** `CRON_BUDGET_MS + PROVIDER_UNIT_MS + MARKET_TX` = 210 + 32.5 + 35 = 277.5 s ≤ 300 s:
  the candidate pass's set write runs under a request's limits, so the cron's sum now counts the
  transaction after its last request when that request was a candidate's. (A listing store after
  the last request still keeps `TRANSACTION_OPTIONS`; that gap is today's and is recorded.)
- **Unchanged:** check, choice, lookup, suggest, summary, rollback, discard, preview, recompute,
  transfers, export.
- **A new check:** "one pass after a commit has time for many instruments at the providers' pace":
  at WP30's measured pace, `(KEYLESS_AFTER_BUDGET_MS − BUDGET_RESERVE_MS) / instrumentPassMs ≥ 50`,
  where `instrumentPassMs` is `(MAX_CANDIDATES + 1)` requests at WP30's minimum interval plus a
  second for OpenFIGI and the set write.

`docs/DEPLOYMENT.md` "Function durations" gets the three rows and a paragraph: work after a
response counts toward the same `maxDuration`, is lost when the function stops, and resumes on the
next trigger.

### Privacy

- **What leaves the host is unchanged in kind:** Yahoo's search (an ISIN whose check digit
  agrees), OpenFIGI's mapping (a FIGI or an ISIN), Yahoo's chart (a ticker and a range from the
  recorded need less 30 days to today), and Frankfurter (currency codes and a range from the
  earliest need less 30 days). No new provider, no new parameter. What changes is when: the
  requests for a new instrument may run just after the import's response, in the cron, or for a
  due instrument whose holder is not signed in.
- **Nothing of a user's is stored for the keyless part.** The pass's inputs are the catalogue, the
  recorded needs, the links, and `FxCurrencyNeed`, all written today. It receives no argument from
  the request but the request's start time, and the callback cannot reach the vault context (built
  at module level). Its outputs are provider answers and fetch ids. The one fact the design could
  have wanted, a trade's quoted price currency for the FX fill, is not recorded: that conversion
  keeps the in-request FX request it has today.
- **The check stores what resolution stores today**: the outcome on the shared link, never a
  figure.
- **Rule 6** of the privacy model ("Background jobs (cron) have no user key") is widened to work
  after a response: it reads and writes shared reference data only, takes no value from the
  request it follows, and is registered from code that cannot reach the request's vault context.
- **Residual leak, added to "Known residual leaks":** "**Unchecked candidates.**
  `InstrumentCandidateSet` says, by day, that an instrument some ledger needs was looked up without
  anyone's trades, which listings the providers named for it, and whether every provider answered.
  A set with no link says that someone imported the instrument and has not opened the app since
  (or their check could not publish); a need with no link already says the first part, and the
  fetch audit's exact times already time the lookup. `CandidateFetchClaim` exists only while a pass
  runs; its exact expiry times the pass as the fetch audit does. Neither has a user id or a
  figure." The "Catalogue timing" paragraph gains: the pass that follows an import's response
  fetches that import's new instruments within seconds of it, as the commit's backfill does today.

### Tests

- **The parity suite** (unit, `resolution-split.test.ts`): every scenario of today's resolution
  tests (each `chooseCandidate` case, the own listing and near ties, the own listing in the trades'
  currency, the kept-link rules, OpenFIGI and search failures, transient and not-found fetches,
  each FX skip reason, the early stop with no priced trade, the first-instrument rule, the budget
  cut, suggestions over a usable and an unusable link) run twice, once one-pass (no stored set)
  and once as `runCandidatePass` then `resolveInstrumentLinks` reading the stored sets with a
  provider that fails on any chart request, and the reports must be equal except `requests`,
  `checkedFromSets`, and `discovered`. This is the test that keeps the two phases one rule.
- **Unit:** replay equals the live parse for recorded answers (a settled null close filled from the
  quote, a current session dropped, splits); `instrumentsDueForCandidates` (no link, due link,
  changed identifiers, lowered need, incomplete from yesterday, retry day after the set, an old
  set with no link not refetched, live and expired claims, the order); `candidateSetUsable` (each
  rule); `afterResponseBudgetMs` (above); `CANDIDATE_SET_FRESH_DAYS` far inside
  `RAW_RETENTION_DAYS`; the reader scan; a static scan that `after-response.ts` and
  `candidate-sets.ts` import nothing from `src/lib/vault/`, `src/lib/ledger/`, or
  `src/lib/security/`.
- **Route:** the commit registers the pass on every commit with market data on and answers
  SCHEDULED, ON_NEXT_VISIT (no time left), NOTHING_TO_DO, or DISABLED; the registered callback runs
  with no request context; prepare answers `retryAfterMs` when only claimed work is left.
- **Postgres** (`tests/integration/market-data.test.ts` and a new `candidate-sets.test.ts`): a
  commit whose collected `after()` callback writes sets through a recording client that fails on
  any private table, with no link written; the user's next prepare publishes with no chart request
  and rebuilds once; two users importing one instrument (the first check publishes, the second user
  checks nothing and is valued with their own cross-check); an identifier learned after the set
  (unusable, refetched); a need lowered after the set; the claim (prepare waits while the commit's
  pass holds it, fetches inline once it expires); the first instrument cut short is written
  incomplete and a later one is not; a 429 writes nothing for the instrument; the cron runs the pass
  after its refresh and touches shared tables only; candidates' currencies are filled before the
  check; a dry run stores no set.
- **Guardrails:** the manifest test covers both models; the at-rest test with market data runs the
  pass and the check and searches shared tables (sets included) for trade dates, margins around
  them, ratios, and anchor counts; the privacy test asserts that every request the pass makes
  carries only an identifier, a ticker, currency codes, or a range starting at a recorded need less
  30 days; the log canary drives the commit with its collected `after()` callbacks run, and the
  prepare route in the waiting state, and finds no canary and no user id in the pass's log line.
- **Component:** the commit's SCHEDULED sentence, the progress text while instruments are being
  fetched, the wait between calls.

### Documentation

`docs/ARCHITECTURE.md`: "Inline Jobs And The Cron Route" (work after the commit's response, the
cron's candidate pass, prepare's new first step), "Market Data" (resolution in two phases, stored
sets, the replay, claims, the parity rule; "Resolution runs in a user's request with that user's
trades" becomes "the check runs in a user's request; the fetch may run without one"), "Ingestion
Flow" ("the commit route then also backfills market data" becomes the after-response pass).
`docs/PRIVACY_MODEL.md`: the shared data list (the two models), rule 6, the new residual leak, the
"Catalogue timing" sentence, the guardrail list. `docs/DEPLOYMENT.md`: durations, the cron
paragraph ("Instruments new to a user are not left to the cron" is rewritten), section 10's
rollback sentence. `AGENTS.md`: the code map (`candidate-sets.ts`, `after-response.ts`, the split
in `resolution.ts`) and the invariant "a market link is decided only in a user's request; candidate
sets are fetched without one and are never read as a link". This file's status table.

### Known limits

- Work after a response is lost when the function stops or its instance goes away; whatever did not
  finish stays due for the next request or the cron. Nothing reports the loss beyond the pass's
  missing log line.
- Two passes can fetch one instrument twice when a claim expires while its pass still runs (a
  provider request longer than 60 s between renewals).
- A pass fetches every candidate, also for an instrument no holder has a priced trade for: up to
  four requests per instrument that today's early stop saves.
- The cron spends what its budget leaves on every due instrument, including weekly retries no
  holder is waiting for, so the providers see more requests than today (all shared, and bounded by
  the budget and `CANDIDATE_PASS_MAX_INSTRUMENTS`).
- A set is checkable for three days; a user who returns later gets the inline fetch of today's
  one-pass resolution in their request.
- Sets are never deleted, only replaced by a later pass; an instrument whose importer never returns
  keeps its first set.
- A trade priced in a currency the shared needs do not record still needs the in-request FX request,
  so its check is not network-free.
- The prepare route's worst case grows to 277 s on paper; a step normally ends within 16 s.
- Phase 1's "found the next time you open Portfolytics" depends on WP30's on-open preparation; if
  WP30 has not landed, phase 1 waits for it.

### Builder packages

**Phase 1:** one builder, from WP30's merged commit. Edits the commit route, `src/lib/valuation/
jobs.ts`, `src/components/ImportForm.tsx`, `src/components/listings/{PostImportListings.tsx,
review-model.ts,InstrumentReview.tsx}`, their tests, `src/app/api/imports/import-routes.test.ts`,
`platform-config.test.ts`, `docs/ARCHITECTURE.md`, `docs/DEPLOYMENT.md`, this file's status table.
A few hours.

**Phase 2:** one builder for the backend, because the split of `resolution.ts` is one coupled
change whose parity must be shown as a whole. In order, each a green commit:

1. The refactor with no behaviour change: `evaluateFetched`, `discoverCandidates`, `decideLink`,
   `publishDecision` taken out of today's code; every existing resolution test passes unchanged
   (the WP3 rule: refactor first, then change).
2. Schema, migration, manifest, `candidate-sets.ts`, the parse instant, replay, the parity suite.
3. `runCandidatePass`, claims, `after-response.ts`, the commit route, prepare, the cron, the CLI,
   `platform-config.test.ts`.
4. Postgres, privacy, at-rest, and log-canary tests.
5. Documentation.

The form's phase-2 text and progress (`ImportForm.tsx` and its tests) can go to a second builder in
parallel against the `LedgerChangeOutcome` and `PrepareProgress` types above; it is small enough
that the backend builder may take it last instead. Only one Postgres test database exists, so
integration runs take `flock /tmp/portfolytics-pg-test.lock`. A separate model reviews the merged
result before deploy, starting from the parity suite and the claim and after-response code.

### Open questions for the owner

1. Build phase 1 now and phase 2 only after WP30's on-open preparation is measured on the
   deployment? **Recommended: yes.**
2. The threshold for phase 2: typical on-open preparation above 15 s from Vercel, or Yahoo
   throttling Vercel's addresses? **Recommended: yes, either one.**
3. May the cron spend its leftover budget fetching candidates for every due instrument, weekly
   retries included, with nobody waiting? **Recommended: yes, after the listing refresh, at most
   100 instruments a run.**
4. Accept the claim row's exact expiry time, which times a pass as the fetch audit already does?
   **Recommended: yes.**
5. Record trades' quoted price currencies (Trading 212) in `FxCurrencyNeed` so every check can be
   network-free? **Recommended: no; keep that edge case's in-request FX request and record nothing
   new.**
6. Keep Vercel Queues, Workflows, and Schedules out until a measured need? **Recommended: yes.**
7. Should the Instrument prices page start the preparation on open when rows are pending, as
   WP30's analytics pages do? **Recommended: yes, in phase 1.**

**Answered 2026-12-07.** The owner answered question 1: phase 1 now, and phase 2 only after
WP30's on-open preparation is measured on the deployment. Questions 2 to 7 were not put to the
owner; the lead takes each recommended answer, and the owner can change any of them. Only
question 7 affects phase 1.

## Later: identity questions, saved account profiles, model extraction (sketch)

**Identity questions in the preview.** Today an ambiguous identity (a ticker several instruments
claim, a line the file cannot tell) refuses the commit. The preview could instead list each such
identity with the instruments it could mean (name, ISIN, currency, which the user holds) and let
the user pick before committing; the pick is stored in the batch's sealed summary and replayed, and
never written to the catalogue as anyone else's answer. It changes ledger rows, so it needs the
identity rules' own review.

**Saved account profiles.** The script importers read a per-account profile file (opening
holdings, closing figures to check, internal-cash rules, cutoffs). The in-app form would keep the
same profile as a sealed per-account row, edited on the account's page and offered on the next
upload of that account, so an assumption validated once (for example which sales are charges) is
reused and shown, not re-entered. The profile's checks stay the importer's.

**Model extraction of unknown statements.** For a PDF, an image, or a CSV no format reads, a
model could propose rows in the generic format. It would run only after an explicit opt-in per
upload (the file leaves the host for the model provider, which the privacy model must say), and
its rows would be accepted only when the statement's own arithmetic agrees (opening plus rows
equals closing, per currency and position), with every row shown in the preview as extracted, not
read.
