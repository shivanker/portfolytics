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
| History | Fresh migrations (no deployed database exists). Squash to one `init` migration before the first deploy. |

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
| WP2 | Vault crypto library and logger | not started |
| WP3 | Encrypted schema, vault repositories, auth and session | not started |
| WP4 | Valuation snapshot, in-memory analytics, shared market-data needs | not started |
| WP5 | Statement formats and upload flow | not started |
| WP6 | Vercel and Neon deployment | not started |
| WP7 | Security review and hardening | not started |

Order: WP1 and WP2 in parallel (WP2 in a worktree, new files only), then WP3, then WP4 and
WP5, then WP6, with WP7 reviewing WP2 to WP4 before the first deploy.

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
  valuation stale until Update now, as WP4 intends. The not-built state offers "Build
  valuation" instead of promising a background build.
- `TrustSummary` lost its `sync` block and the per-account connection fields; the evidence
  strip shows coverage, valuation state, and reconciliation.
- New code logs nothing: the cron route, the post-import follow-up, and the recompute route
  report statuses and counts in their responses. WP3 should add `log.event` calls there.
- The dev server binds 127.0.0.1:3101 and the default development database is port 5442.

## WP2: vault crypto library and logger

New files only, no wiring. Runs in parallel with WP1 in a worktree.

**`src/lib/vault/crypto.ts`** (pure functions over `Buffer`, Node `crypto` only):

- `derivePasswordKeys(password, salt, params)`: scrypt to 64 bytes, split into auth verifier
  and wrapping key. Default parameters N=2^17, r=8, p=1 (set `maxmem`); parameters are
  returned and stored so they can be raised later. Constant-time verifier comparison.
- `generateDataKey()`, `wrapKey` / `unwrapKey` (AES-256-GCM, with AAD naming the purpose and
  user id).
- `generateRecoveryCode()` (at least 160 bits, grouped base32 for typing, tolerant parsing)
  and `recoveryKey(code, salt)` (HKDF).
- `deriveVaultKeys(dataKey)`: HKDF-SHA256 to a payload key, an index key, and a private-key
  wrapping key, each with its own label.
- `seal(payloadKey, plaintext, aad, { compress })` / `open(...)`: the envelope in
  `docs/PRIVACY_MODEL.md`. `aad` is built by one helper from `{ table, column, rowId,
  userId }`. Compression is deflate; `open` enforces a maximum inflated size.
- `blindIndex(indexKey, domain, value)`: HMAC-SHA256, 16 bytes, base64url. Domains are a
  closed union.
- `generateUserKeyPair()`, `sealToPublicKey(publicKey, plaintext)`,
  `openWithPrivateKey(privateKey, sealed)`: X25519 + HKDF + AES-256-GCM.
- Key material is `Buffer` only; no function returns or logs a key as a string, and no
  error message includes input bytes.

**`src/lib/vault/codec.ts`**: JSON codec for payloads that round-trips `Decimal` (as a
tagged string), `Date`, `null`, and nested objects exactly, with a zod schema hook per
payload type.

**`src/lib/log.ts`**: `log.event(name, fields)` where `fields` is restricted by type to
strings from closed sets, ids, numbers, booleans, and a `safeError(error)` projection (class
name, `code`, first stack frame location; never `message`). `log.debug(context, name,
detail)` emits only when the context says debug is enabled for that user or
`NODE_ENV !== "production"`. A production process ignores any global debug environment
variable. One sink (stdout JSON lines), replaceable in tests.

**ESLint**: `no-console` as an error under `src/` except `src/lib/log.ts`; allowed in
`scripts/`. Existing `console.*` call sites in `src/` are not migrated here (WP1 is editing
those files); the rule ships as a warning with a count in the report and WP3 flips it to an
error after migrating.

**Tests**: known-answer and round-trip tests for every function; tamper tests (bit flip in
nonce, ciphertext, tag, and AAD each fail); wrong-key failures; AAD mismatch across row,
table, column, and user; blind-index stability and cross-user difference; compression bomb
rejected; recovery-code parsing; scrypt parameters honoured; logger refuses to serialise an
`Error`, redacts by construction, and ignores a global debug flag in production.

**Acceptance**: all new tests green; no change to existing files other than the ESLint
config; no new dependency.

## WP3: encrypted schema, vault repositories, auth and session

The largest package. Split into two agent runs if needed: 3a (auth, session, accounts, raw
payloads, imports, transactions, ledger reads) then 3b (snapshots, reconciliation,
classification, export, scripts).

**Auth and session** (`src/lib/security/auth.ts`, `src/app/api/auth/*`, sign-up, settings)

- `User` gains: KDF salt and parameters, auth verifier hash, data key wrapped under the
  password and under the recovery key, recovery salt, public key, wrapped private key,
  session epoch, `debugUntil`. `passwordHash` and bcrypt go.
- Sign-up creates all keys and shows the recovery code once. Sign-up is gated by an
  environment setting (closed, invite code, or open); the bootstrap script performs the same
  ceremony and prints the recovery code.
- Sign-in, sign-out, sign-out-everywhere, password change, and recovery as in the privacy
  model. Failed sign-ins back off per account; an unknown email costs the same time as a
  wrong password.
- The session cookie carries the data key (JWE). `requireVault()` returns the request-scoped
  vault context `{ userId, role, keys, debug }` and replaces `requireUser()` wherever private
  data is touched. Mutating routes check `Origin`.

**Schema** (see the privacy model's three classes)

| Model | Plaintext | Encrypted payload |
|---|---|---|
| `Account` | id, userId, isActive, timestamps, identity index (unique per user) | institution slug, name, type, currency, durable key, external ids |
| `RawPayload` | id, userId, kind, replay status, size, createdAt, content index | content (compressed, own column); provider, source reference, file name, metadata, error |
| `ImportBatch` | id, userId, rawPayloadId, status, source, counts, timestamps | file name |
| `ImportRow` | id, batch id, row number, disposition, transaction link | canonical row, errors |
| `Transaction` | id, userId, accountId, batch and payload ids, source, type, tradeDate, timestamps, import-identity index (unique per user and account), instrument index | instrument id, currency, quantity, price, amount, fees, taxes, FX rate, settle date, external id, description, metadata |
| `BrokerSnapshotSet` | id, userId, accountId, rawPayloadId, source, asOf, completeness flags, createdAt | positions and cash balances (the separate position and cash tables go) |
| `ReconciliationRun` | id, userId, status, asOf, createdAt | tolerance and all items (the item table goes); keep the newest 20 runs per user |
| `UserInstrumentClassification` | id, userId, instrument index, updatedAt | instrument id and the override fields |
| `UserAnalyticsSettings` | all fields (preferences are metadata) | none |

- Foreign keys from private rows to `Instrument` and `Institution` are dropped (the id lives
  in the payload).
- Row ids are generated in code before insert, because the AAD includes them.

**Vault** (`src/lib/vault/`)

- `manifest.ts`: the classification of every model and field.
- `context.ts`: building the context from a session or, for scripts, from a password prompt.
- `repos/*.ts`: one module per private model with typed, decrypted reads and encrypting
  writes that accept a Prisma client or transaction. Callers never see ciphertext.
- Lint (`no-restricted-syntax`) forbids Prisma access to private models outside
  `src/lib/vault/` and tests.

**Convert**

- `src/lib/ledger/` (ingestion, dedup with the keyed import-identity index, accounts,
  instruments' private side, holdings, snapshots, manual snapshots, reconciliation,
  transaction filter), `src/lib/raw-payloads.ts`, `src/lib/export/user-export.ts`, the
  import, transaction, reconciliation, account, and settings routes and pages.
- The serializable commit keeps its guarantees: reclassification inside the transaction,
  unique-constraint idempotency on the import-identity index, conflicts preserved for review.
- Scripts that touch user data take `--user <email>` and unlock by password prompt or
  `PORTFOLYTICS_PASSWORD`.
- Migrate remaining `console.*` in `src/` to `log`, and make the lint rule an error.

**Tests**

- The manifest test and the at-rest canary test from the privacy model.
- The existing Postgres suites for ingestion, snapshots, manual snapshots, reconciliation,
  and transactions pass through the vault with a test key.
- Auth: sign-up, sign-in, wrong password, password change keeps data readable, recovery
  restores access, an old cookie fails after an epoch bump, a tampered cookie fails, one
  user's key cannot open another user's rows.

**Acceptance**: analytics may be temporarily served from a rebuilt-on-demand path or marked
unavailable where they depend on WP4; everything else works end to end with encrypted
storage, and all checks are green.

## WP4: valuation snapshot, in-memory analytics, shared market-data needs

**Valuation cache**

- Replace `ValuationRun`, `ValuationState`, `PortfolioDay`, `PositionDay`, and
  `ValuationIssue` with one `ValuationSnapshot` row per user: engine version, inputs
  fingerprint (as a keyed hash), build time and duration, and compressed encrypted blobs for
  the summary and issues, the account-day series, and the position-days.
- `computeValuation(inputs)` stays the pure engine. `src/lib/valuation/inputs.ts` loads the
  ledger through the vault. The fingerprint is computed from cheap plaintext aggregates
  (counts and newest `updatedAt` of the user's rows), preferences, the valuation date, the
  engine version, and a global market-data version.
- Rebuild is in-request: after an import commit, on `POST /api/analytics/recompute`, and
  from `scripts/valuation.ts`. A page renders the existing snapshot and lets the Update-now
  control refresh a stale one; a missing snapshot is built before rendering.

**Analytics services**

- Rewrite the loaders in `src/lib/analytics/services/load.ts`, `holding-detail.ts`, and the
  other raw SQL readers as in-memory functions over the decoded snapshot and the vault's
  ledger rows. The service contracts in `src/lib/analytics/types.ts` do not change, so the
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
  listing staleness only; it no longer reads any user's transactions. Benchmarks and FX
  cover from the earliest `neededFrom`.
- Symbol resolution's trade-price cross-check takes the importing user's trades as an
  argument and runs in that user's request. The cron never resolves; it only refreshes.
- A signed-in, budgeted `POST /api/market-data/prepare` lets the client drive resolution and
  backfill for a newly imported portfolio in short calls with progress, then triggers the
  rebuild. Valuation uses trade-price estimates until closes arrive, as it does today.
- Catalogue rows (`Instrument`, `InstrumentAlias`, `InstrumentMarketLink`) store
  day-granular creation dates.

**Tests**: the log canary test from the privacy model, now that every route exists; the
valuation and analytics suites pass on the snapshot; `verify` in `scripts/valuation.ts`
still proves the daily identity and the match with ledger holdings; a test proves the cron
route touches no private table.

## WP5: statement formats and upload flow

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

## WP6: Vercel and Neon

- Prisma with Neon's pooled connection for the app and the direct connection for
  migrations; `prisma migrate deploy` in the build.
- `vercel.json`: function region next to the database, `maxDuration` per route, one daily
  cron for `/api/cron/market-data`.
- Environment: `DATABASE_URL`, `DIRECT_DATABASE_URL`, `AUTH_SECRET`, `CRON_SECRET`, the
  market-data settings, the sign-up mode. Preview deployments never point at the production
  database.
- Verify from a deployment that Yahoo's chart API answers from Vercel's addresses; if it
  does not, the fallback is a different price source, decided then.
- Squash migrations to one `init`. Backups: a documented `pg_dump` of ciphertext.
- Deployment itself (creating the Vercel project and the Neon database, domains) waits for
  the owner's go-ahead.

## WP7: security review and hardening

An independent review of WP2 to WP4 before the first deploy: key handling, the envelope and
AAD, session and cookie handling, recovery, throttling, every place plaintext could persist
or leak (logs, errors, caches, URLs, responses, module state), and whether the guardrail
tests would actually catch a regression. Findings are fixed or recorded here with a reason.

## Open questions for the owner

- Sign-up at launch: closed with a bootstrap account, invite code, or open?
- Vercel Hobby is for non-commercial use. If other people will use this, when does it move
  to Pro?
- The predecessor's data: re-import from statements, or a one-off migration script?
