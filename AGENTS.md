# Agent Orientation

Portfolytics is a statement-upload portfolio tracker with per-user encryption at rest,
hosted on Vercel with Neon Postgres. Read these before making non-trivial changes:

1. `docs/PLAN.md`: the current build plan, work packages, and their state.
2. `docs/PRIVACY_MODEL.md`: what is encrypted, what stays plaintext, and the rules that
   keep it that way. These rules bind every change.
3. `docs/ARCHITECTURE.md`: ledger, ingestion, market data, valuation, and analytics.
4. `prisma/schema.prisma`.

For UI work also read `docs/analytics/design/DESIGN_SPEC.md` and
`src/components/analytics/README.md` (UI primitives and page rules). For anything that touches
the deployment (Vercel configuration, environment variables, migrations, route durations, the
cron, sizes), read `docs/DEPLOYMENT.md`: the owner's runbook and the record of which platform
facts are verified and which are not. Agents never run the Vercel CLI or create cloud resources;
deploying is the owner's step.

Older code comments cite `TECH_PLAN`, `BUILD_NOTES`, and work packages `WP0` to `WP5`. Those
are design records and packages of the private predecessor, not the packages in
`docs/PLAN.md`, and the files are not in this repository. Treat the comment text and
`docs/ARCHITECTURE.md` as the authority; do not go looking for the files.

## Agent Memory Policy

Do not keep project context in agent-private memory, scratch files outside the repo, or other
side channels. Record anything worth remembering in this file or under `docs/` so it stays
version-controlled and visible to the humans and other agents working here. `CLAUDE.md` is a
symlink to this file.

## No Personal Data In This Repository

This repository may become public. It must never contain real financial data or anything
that identifies a real person or their accounts.

- Fixtures, tests, examples, docs, and commit messages use synthetic data only: invented
  account numbers, amounts, dates, and names.
- Do not paste rows from a real statement or export, real balances, real account numbers,
  email addresses, host names, or deployment URLs.
- Real broker files used for manual testing live in the git-ignored `exports/` directory and
  are never committed, quoted, or summarised with their figures.

## Principles

Three properties make the numbers trustworthy, and they outrank convenience:

- **Correctness.** The ledger is the truth; holdings, cash, and returns are derived from it
  with exact decimals and checkable identities.
- **Replayability.** Raw inputs are kept verbatim before anything is normalized. Imports are
  idempotent, reversible, and re-runnable; derived data can always be rebuilt.
- **Transparency.** Every figure traces to ledger rows, and every row to its batch, raw
  payload, and source line. Nothing economic is silently changed, and estimates are labelled
  as estimates.

`docs/PLAN.md` "Principles every package preserves" spells these out.

## Important Invariants

Ledger:

- Ledger-derived holdings are the product truth.
- Broker-reported holdings and cash are reconciliation evidence only.
- Never silently overwrite economic transaction fields.
- Store raw payloads before normalized ledger writes.
- Keep imports replayable and auditable. Manual corrections are import batches, not hidden
  edits.
- A format never repairs a row to make it importable. A sign that contradicts the action, an
  amount currency it cannot tell, an ambiguous date order, a row whose cells do not line up with
  the header, or more than twelve decimal places holds the row out (or refuses the file) with a
  reason the user can read. Rows without a file id are numbered by exactly what their identity
  hashes (`identityFacts`), and a preview classifies a file's repeated identities as the commit
  will.
- A row's import identity never depends on an identifier a format learns later. Formats whose
  rows have file ids keep `computeDedupKey` fixed (`row-identity-pins.test.ts`).
- A preview's decisions that depend on other imports (a period total's overlap, the identity
  rules it was staged under) are made again inside the commit; a different answer refuses the
  commit and the file is previewed again.
- A source that is the complete record of its period (a whole-history export, a yearly
  statement) refuses a run while the account holds that source's rows in the period which the
  run does not write; roll back the named batch, then load the corrected file.
- A position that goes below zero carries no cost: an acquisition while short closes it first,
  and only the part that opens a long becomes cost (`LedgerEffect.covered`), so no cost carries
  into a later holding.
- A script-only reader's row time is its date, a block of minutes for its type, and its count
  among identical rows, never its position in the file. Each leg of a trade has a fixed time
  slot that depends only on its own source event, so a trade keeps its instant under any cash
  rule. A re-run that would write a source event differently from an earlier run is refused
  until the earlier batch is rolled back.
- A price quoted in another currency than the row's cash (`priceCurrency`, Trading 212) is read
  only by price anchors and the cross-check; the ledger loader gives every other reader no price
  for such a row, so cash and cost never depend on it.
- Use Postgres `numeric` / Prisma Decimal / Decimal.js; never JS floating point for money or
  quantities. Rates, weights, and chart coordinates may be floats. The one Decimal-to-float
  conversion is `toStatFloat` in `src/lib/analytics/math/boundary.ts`.
- Analytics never write ledger rows. The valuation cache is derived and disposable; never
  treat it as evidence.
- Stored market closes are un-adjusted (the price that traded). Do not store or mix in
  split-adjusted prices.
- A quote is never a close and a live rate never a daily rate: the valuation reads them only on
  its valuation date, and nothing that judges a listing reads them. They live in their own shared
  tables (`MarketQuote`, `LiveFxRate`), never in `MarketPrice` or `FxRate`; pages read which ones
  a build used from its sealed summary, never from the tables.
- A transfer link is the user's own record, not a cache. It names its two rows by account and
  `dedupKey`, never by row id, so it survives a rebuild, a rollback, and a re-import. It never
  changes a ledger row, and it is ignored, with a reason the user can read, while its rows are
  not a withdrawal and a deposit of the same amount and currency in different accounts.
  Analytics leave a linked pair out of money in and out only when both of its accounts are in
  scope; either account alone keeps its row. A row is an end of at most one link, in either
  role (`TransferLinkEnd`), and a pair holds one decision. A valuation build stores the
  fingerprint of the decisions it loaded, not of those it saw when it started. Two rows are
  compared by the cash each settled (`settledLeg`), never by the amount they state. Every
  writer brings the link-end rows up to date (`ensureTransferLinkEnds`) inside its transaction
  before inserting links: the oldest link naming a row holds it. A pair with both a link and a
  dismissal is reported (`LINK_AND_DISMISSAL`) and not applied. A link is shown as applied only
  when the stored transfer's `legs` digest (`transferLegsDigest`: each leg's account, own
  ledger day, and exact settled cash) equals the rows' digest now; the snapshot's rounded money
  and applied days are never compared with the ledger.
- The ledger replays in one order: the row's instant, then its type's rank within a day (cash
  in, purchases, sales, income and charges, cash out: `rankOf`), then its import identity in byte
  order (`compareLedgerOrder`, `src/lib/ledger/day-order.ts`). `loadTransactions` returns rows in
  it, so a date-only file listed newest first never replays a sale before the purchase it sells.
  Changing the order changes figures: it needs a new `VALUATION_ENGINE_VERSION`.
- Reconciliation compares each evidence set with the ledger by its kind, per domain
  (`evidenceCutoff`, `src/lib/ledger/evidence-cutoff.ts`): a statement's own evidence is precise
  and counts the rows at or before its as-of instant; a manual set or snapshot file is dated and
  counts the rows through the end of its stated day, inclusive, in the zone of the offset it was
  typed with (UTC when none was kept). The offset lives in the sealed
  `BrokerSnapshotSet.statedOffset` column, never in the set's payload, so an older release still
  reads every set. Evidence without a usable date, or dated after today in its own zone, is
  compared with the present ledger, and each item says which (`ledgerThrough`).
- Every writer of a user's private rows takes the user's row lock first (`lockUserForWrite` or
  `withUserWriteLock`, `src/lib/security/move-lock.ts`) and is refused (409 `USER_MOVED`) once
  `User.docMigratedAt` is set: a repository write runs under the lock, a writer's transaction
  takes it as its first statement (`recordTransferDecisions`, READ COMMITTED, before its first
  lock and write), and `withSerializableRetry` takes it in every attempt. A new write call or raw
  query anywhere under `src/` or `scripts/` fails `src/lib/security/__tests__/write-sites.test.ts`
  until it is classed there; a write of a private model must be guarded (an awaited lock before
  it in its function, or inside `withUserWriteLock`'s callback). Write calls the scanner can
  follow: no delegate or write method taken by computed access, assigned, or destructured, and a
  raw query's SQL written at the call; anything else fails the test until it is allowed there by
  file and line. The move itself runs READ COMMITTED with the user-row lock first
  (`docs/ARCHITECTURE.md` "The Move Marker And The Write Freeze"). A moved user may still sign in
  and out, change keys (password, recovery, recovery code), and export.
- A valuation build computes under the settings its fingerprint read
  (`readValuationFingerprint`) and stores those as its metadata. A build and a reconciliation
  run read everything they compare or fingerprint inside one `readLedgerSnapshot` call (a
  read-only `REPEATABLE READ` transaction, `src/lib/ledger/loader.ts`) and compute outside it.
- A confirmation loader's commit re-check compares each matched ledger row by id as well as by
  order and `dedupKey`, so a match whose row was rolled back and re-imported is staged again.
- An import's serializable commit retries a lost transaction whether a typed query reports it
  (P2034) or a raw statement does (P2010 with the database's 40001): `isSerializationFailure`
  in `ingestion.ts`.
- Every writer of a user's transfer decisions takes `lockUserTransferDecisions` before its
  account locks and before any write, including an unlink-only request and
  `deleteAccountIfEmpty`.
- A new optional field in a sealed payload, or a new snapshot format, needs its reader released
  before its writer whenever a rollback must stay possible; otherwise `docs/DEPLOYMENT.md`
  section 10 records what fails after the rollback and how a user recovers.
- A command-line loader's batch commits only through its loader: one with no run marker is
  recognised by its sealed provider (`LOADER_PROVIDERS` in `ingestion.ts`) and refused at the
  single-batch commit. A rollback is refused while another committed batch's match record
  (`MATCH_RECORD_KEY`) names one of its rows of another source; roll back the named match batch
  first.
- A user's listing choice never writes the shared market link; it overrides it for that user's
  valuation only. A model's suggested listing is only ever a candidate: it must pass the price
  check against a user's trades or be picked by the user.
- Analytics services cache only on the request's loaded rows, never in module-level state
  (`no-module-cache.test.ts`).
- Avoid adding Python unless a specific future connector or analytics job clearly needs it.

Privacy (details and rationale in `docs/PRIVACY_MODEL.md`):

- Keep all private data scoped by `user_id`, and read or write private tables only through
  `src/lib/vault/`.
- A decrypted value or a key never reaches a log line, an error message sent to logs, a URL,
  a cache shared between requests, module-level state, or an outbound request.
- Encrypt a private value with
  `seal(keys.payloadKey, codec.encode(value), payloadAad({ table, column, rowId, userId }))`.
  Never build additional authenticated data by hand and never reuse a row id.
- Log a caught error as `safeError(error)`. Never pass the error or its message to a log
  call.
- Every schema field is classified in the vault manifest as shared, metadata, or private.
  A new field is private unless there is a recorded reason for it not to be.
- Which listing resolution chooses never depends on whether FX rates happen to be stored when
  the instrument's own listing in the trades' currency passes.
- Market prices and FX are shared reference data. Only tickers, FIGI or ISIN identifiers,
  currency codes, and date ranges leave the host; nothing user-identifying does. A listing
  suggestion request (only with `ANTHROPIC_API_KEY` set) carries one instrument's shared
  catalogue facts, its name included, and nothing of any user's.
- No per-user broker or aggregator API keys (no "bring your own key"). A future live
  connection uses platform credentials; see `docs/PRIVACY_MODEL.md` "Future live connections".

## Acquisitions Without A Cash Record

When shares arrive with no cash paid for them, or an account's source has no cash position at
all, record a `DEPOSIT` of the purchase value followed immediately by a `BUY` for the same
amount, both on the date the shares arrived. Value the purchase at that day's market price so
returns (IRR) are measured correctly; use a price the source supplies only when it is that
day's market price, and say which was used in the row's evidence.

- Applies to in-kind transfers in, share-award vests, and every purchase in a source with no
  cash rows.
- Do not use `TRANSFER_IN` or `VEST` rows with a zero amount for these; they would carry no
  cost.
- Sales mirror it: in an account whose source has no cash position, record the `SELL`
  followed immediately by a `WITHDRAWAL` of the proceeds on the same date.
- It also covers what an account already held when its record begins: one `DEPOSIT` of the
  holdings' value and a `BUY` of each at that day's price, on the first day of the record
  (the Hargreaves Lansdown importer's opening).
- A pension pays nothing out, so neither half applies to money that never left it. A fund
  switch gets no `DEPOSIT` and no `WITHDRAWAL`: the sale's proceeds stay in the account as cash
  and pay for the purchases. A sale of units to pay the provider's charge is the `SELL`
  followed by a `FEE` for its proceeds. The source does not say which sale is which, so the
  account's profile does (`internalCash`, `src/lib/import/internal-cash.ts`): it names each
  switch trade by trade and gives the largest sale that can be a charge, and a larger sale that
  is not in a named switch stops the import.
- An account loaded from a source with a cash record carries real cash, and the rule then
  covers only the shares that arrive with no cash paid (a share-award vest in the Schwab
  importer: a deposit plus purchase on the vest date at the vest's stated fair market value).
- Tax taken from the account in cash on a vest comes off that vest's `DEPOSIT`: the money was
  never the account holder's. The `BUY` stays at the vest's whole value and the tax writes no
  row of its own: not a `WITHDRAWAL`, which would count the tax as money in and out, and not a
  `TAX` row, which would count it as a cost of investing. The account's cash is then short by
  the tax until the shares are sold; that is expected. A vest that arrives already net of
  shares withheld for tax needs nothing.
- Dividends in an account loaded from a source without a cash record are currently withdrawn
  as they are paid, so the account never holds cash. This is a provisional extension of the
  sale rule; reinvested dividends are not modelled there.

## Version Control Discipline

- Work directly on `main` unless a task brief gives you a branch or worktree.
- Prefer rebasing and fast-forward integration; do not create merge commits when rebasing is
  available.
- Commit each coherent, green checkpoint. Keep implementation, regression tests, and
  documentation in separate commits when that preserves a useful review or revert boundary.
- Do not accumulate unrelated work into a final catch-all commit.
- Commit messages describe the change to the product. They never mention a real account,
  balance, or person.
- Commits are authored by the maintainer, as this clone's local git identity
  (`git config --local user.name` and `user.email`); never override it with `--author` or a
  global identity. (Before the repository was made public they were authored by the project's
  automation account with the maintainer as co-author.)

## Useful Commands

```bash
npm ci
npm run prisma:generate
npm run typecheck
npm test
npm run lint
npm run build                                               # needs no secrets
docker compose -p portfolytics up -d --wait postgres-test   # test database, 127.0.0.1:5443
npm run test:integration                                    # migrates it, then runs the suite
npx tsx scripts/synthetic-statement.ts --rows 20000 > f.csv # synthetic file at the row cap
```

On Vercel the build command is `npm run vercel-build` (`vercel.json`): the migration gate's
`check`, the build, then `apply` (`scripts/deploy-migrations.ts`; outside Vercel it does nothing).
A migration must stay compatible with the code it replaces, because it runs before that code
goes live. A production server (`NODE_ENV=production`) refuses to start without its secrets
(`src/lib/env.ts`); `npm run build` needs none. A local `next start` needs `AUTH_SECRET`,
`CRON_SECRET`, `DATABASE_URL`, and `APP_URL` (http is accepted for localhost).

How to start the development database and the dev server is in `README.md`. Compose runs
only `postgres` (127.0.0.1:5442) and `postgres-test` (127.0.0.1:5443); always pass
`-p portfolytics`. Operations scripts run on the host: `npx tsx scripts/<name>.ts`.
Market-data commands that need a user's ledger (`resolve`, `refresh --user`, `status --user`)
name the user with `--user <email>`. Every script that reads or writes a user's ledger unlocks
that user's vault through `unlockScriptVault()`: the password from `PORTFOLYTICS_PASSWORD` or a
prompt, or `--recovery-code`. Integration tests make users with real, cheap keys through
`tests/integration/helpers/vault-user.ts` and seed rows through the repositories with
`tests/integration/helpers/ledger-seed.ts` and `evidence-seed.ts` (seeded valuation snapshots
go through the snapshot store, `analytics-seed.ts`); never insert rows of a sealed model with
Prisma. A new API route or page fails `tests/integration/log-canary.test.ts` until it is driven
there; its header explains how. A new authenticated copy in the manifest fails
`tests/integration/vault-tamper.test.ts` until it has a tamper case, and a new free-text or JSON
field on a shared model fails the manifest test until it names its source. Links name
instruments by token (`instrumentToken` on the row DTOs), never by catalogue id.

## Code Map

- `src/lib/ledger/loader.ts`: the ledger loader, the one module through which valuation,
  analytics, and market-data callers read a user's private rows (accounts, transactions,
  broker evidence, reconciliation, classification overrides, fingerprint aggregates). Every
  function takes the request's `VaultContext`; money and quantities come back as the project's
  `Decimal`. `loadLedgerInstrumentIds` gives the instruments of the user's ledger from the
  transactions' blind index (one decrypt per instrument, checked against its index), for the
  page-open price refresh. See `docs/ARCHITECTURE.md` "Ledger Loader".
- `src/lib/ledger/instrument-facts.ts`: one user's instrument facts for symbol resolution,
  through the loader.
- `src/lib/ledger/ingestion.ts`: canonical transaction classification and import commit;
  `SOURCE_PAYLOAD_KIND` maps each transaction source to the raw payload kind behind it. The
  commit records shared market-data needs (`src/lib/market-data/needs.ts`), refuses a statement
  whose self-check failed unless `acceptSelfCheckFailure`, stores the statement's evidence, and
  classifies a whole batch with one identity lookup per account and chunked inserts (see
  `docs/ARCHITECTURE.md` "Ingestion Flow").
- `src/lib/ledger/stepper.ts`: the one ledger stepper; holdings and valuation both run on it.
- `src/lib/ledger/day-order.ts`: the ledger's replay order (`rankOf`, `compareLedgerOrder`);
  `evidence-cutoff.ts`: which ledger rows a piece of broker evidence is compared with
  (`evidenceKind`, `evidenceCutoff`, `statedOffsetMinutes`). The mixed-day fixture
  (`tests/golden/inputs/mixed-day/`, replayed by `tests/integration/mixed-day.test.ts`) pins both
  the order and its tie of a split and an adjustment.
- `src/lib/ledger/holdings.ts`: ledger-derived holdings and cash (`loadLedgerInputs` joins the
  decrypted ledger with account and instrument names).
- `src/lib/ledger/accounts.ts`: the ledger account key, `resolveAccount` for imports, and
  `withAccounts`; `institutions.ts`: the seeded institution catalogue (`INSTITUTION_CATALOGUE`;
  an import never adds to it) and display names.
- `src/lib/ledger/instruments.ts`: the shared instrument catalogue's resolution by aliases (an
  unknown strong identifier makes a new instrument even when its bare symbol is another's; a
  catalogue broker's own alias for another instrument is a contradiction). An instrument is
  one trading line of a security: the ISIN plus the currency it trades in (`lineCurrency`,
  pence as pounds), and within a broker its contract id. Trades of two brokers that name the same
  line meet on one instrument whichever is imported first; two contract ids of one broker under one
  ISIN, or two currencies, are two instruments that share the ISIN (`linesOfIsin`, `pickLine`).
  Only a `BUY` or `SELL` row says what a line trades in; the commit passes
  `lineCurrency: null` for every other row (`lookupOptions` in `ingestion.ts`) and resolves its
  trades' lines first (`resolveTradedLines`). Among several lines in a trade's currency the
  trade's ticker decides, then the user's holdings, then age. For a row that states no currency
  the lines the user holds come first (their ledger's, and the lines the commit's trades name,
  `commitLines`), told apart by the row's ticker; with none held the ticker, then the oldest. A
  line chosen by the user's own ledger, by age, or by default is `tentative`: no alias of the
  identity is attached (and for the user's own ledger or age nothing is written at all). A row
  whose import identity is in the ledger is the stored row when the catalogue resolves it to
  that row's instrument, or when the file names its instrument exactly as the import row that
  stored it did (`statesStoredInstrument` in `ingestion.ts`); a corrected ticker that resolves
  elsewhere is a conflict. A FIGI or CUSIP another
  instrument holds than the one chosen is a contradiction. `CommitOptions.noNewInstruments`
  refuses a commit that would add an instrument (corrections without `--new-instruments`).
  A broker's contract id
  (`conid`) is authoritative within its broker: it finds its instrument when the ISIN is new
  (attaching the ISIN only if the instrument has none), an ISIN or FIGI naming another
  instrument contradicts it, and a reused ticker with a different contract id is a new
  instrument. When a catalogue broker's own ticker belongs to another instrument than the one
  an ISIN or contract id found, and that holder has a different identifier, the ISIN or
  contract id decides and the ticker is left off with an `UnattachedTicker` note
  (`resolveInstrumentWithNotes`); with nothing to compare it stays a contradiction. A ticker
  left off this way gets a `symbol-shared` marker alias (`SHARED_TICKER_ALIAS_TYPE`, value
  `<ticker>|<instrument id>`, one per instrument the ticker was left off), and an
  identity with no ISIN, CUSIP, FIGI, or contract id that names an instrument by a marked
  ticker resolves to the one of the ticker's instruments the user's own ledger already holds
  (`ownInstruments` in `own-instruments.ts`, passed as `options.own` by every caller that
  classifies or commits a user's rows; a commit leaves out every batch it commits), so another
  user's import never moves a user's ticker-only rows. A user who holds none or several of them
  gets `AMBIGUOUS`: the commit is refused, naming the ticker and asking for the ISIN. Every
  commit ends by looking up each identity it resolved once more (`recheckResolutions`,
  `assertIdentityStillResolves`): it must resolve to the instrument its rows are on; a shared
  ticker named alone is refused when the commit also stores rows on another of the ticker's
  instruments; and a ticker named with an ISIN in one row and alone in another must not end on
  two instruments.
  Attaching
  an ISIN or FIGI to an instrument that had none makes its market link due again (manual
  decisions are left alone).
  An instrument with no identifier it can be found by is refused. `identifiers.ts`:
  the shapes an instrument's symbol, ISIN, FIGI, and name must have before they reach the
  catalogue or a provider (formats hold out, the catalogue refuses, resolution sends only
  these). `checkInstrumentIdentity` there is the catalogue's write boundary, and returns the
  normalised identity that lookup, aliases, and insertion all use: CUSIP and FIGI
  check digits (`isValidFigi`; `isFigi` is the shape market data uses), exchange, currency, and
  asset-type shapes, and aliases by source, type (canonical `isin`/`cusip`/`figi`/`symbol`, a
  broker's `symbol`, `ibkr` `conid`), and value.
- `src/lib/ledger/dedup.ts`: the import identity (`computeDedupKey`) and `identityFacts`, which
  formats number rows without a file id by (`numberOccurrences` in `formats/values.ts`).
- `src/lib/ledger/instrument-token.ts`: instrument tokens, the form every URL and route
  parameter names an instrument in (the user's instrument blind index, never the catalogue id),
  and `resolveInstrumentToken`.
- `src/lib/ledger/transaction-filter.ts`: the Transactions register (paged in the database on
  metadata and the instrument blind index, decrypted per listed row). The links to it are built
  in `transaction-links.ts`, which imports nothing, because client components use them: no
  client component may reach `src/lib/vault/` or `src/lib/prisma.ts` through its value imports
  (`src/components/__tests__/client-imports.test.ts`).
- `src/lib/ledger/settlement.ts`: the cash a transaction moved and in which currency.
- `src/lib/ledger/reconciliation.ts`, `snapshots.ts`, `manual-snapshots.ts`: broker evidence
  and its comparison with the ledger. `snapshots.ts` also has `storeStatementEvidence`, the one
  place a statement's raw payload may back evidence (inside its batch's commit);
  `statement-evidence.ts` classifies, commits, and rolls back a statement's staged evidence.
- `src/lib/import/formats/`: the statement format registry (`detectFormats`, `getFormat`) and
  its formats: `ibkr-activity.ts` (over `src/lib/import/ibkr-statement.ts`), `trading212.ts`,
  `generic-csv.ts`; `types.ts` is the contract, `values.ts` strict cell parsing (exact decimals of
  at most twelve places, currency codes with `GBp` as pence, cell-count checks, occurrence
  numbering). `ibkr-statement.ts` keys instruments by the broker's contract id (so a renamed
  ticker or a changed CUSIP/ISIN stays one instrument), reads stocks, mutual funds (by ISIN),
  options (contracts times multiplier at the per-share price; identified by contract id and named
  from underlying, expiry, strike, and right, never from the description or a ticker), and
  splits it can verify against the holding; it holds out option expiry, exercise, and
  assignment. It also holds out an instrument whose contract id is not 1 to 12 digits or whose
  exchange is not a code, an option without a contract id or readable parts, and a trade whose
  proceeds do not agree with its sign and quantity times price (a conversion of no quantity with
  proceeds under a cent, the broker's rounding residue, is imported as written). A trade's
  identity is the contract id at the time, the wall-clock time, quantity, and price, numbered by
  proceeds and commission. Every row of an instrument without a contract id (blank, or not
  described in Financial Instrument Information) is held out, and a conversion's commission
  must be in one `Comm in XXX` column. Evidence and openings are complete only when the
  statement states them, and a self-check that compares nothing reports that it could not be
  made and does not pass. A dividend or withholding tax whose payer cannot be found (by ISIN,
  or by ticker for a stock described without an ISIN) is held out, never written without its
  instrument, and an Open Positions lot with no readable summary of its instrument makes the
  position list incomplete. `checkIbkrStatementChain` checks a run of statements.
  A format may return `openingBalances`; the upload warns when a statement does not open where
  the account's previous committed statement ended (`openingDifferences` in `statements.ts`).
  Formats are pure: no database, network, or logging, and they never repair a row: a
  contradictory sign, an unknowable currency, an ambiguous date order, or a row that does not line
  up with its header is held out or refuses the file.
- `src/lib/import/statements.ts`: the upload flow (`previewStatementUpload`: format, account
  matching, raw-first storage, overlap hold-outs, self-check, staging, the preview DTO) and
  `replayStoredUpload`; `statement-commit.ts` has `recheckStatementPreview`, which the commit
  runs inside its transaction: it repeats the preview's overlap and identity-rule checks
  against committed imports and refuses a stale preview (`StalePreview`, 409 `PREVIEW_STALE`);
  `statement-summary.ts` is the sealed statement summary's schema (version
  3; `ROW_IDENTITY_SINCE` names the version each format's identities date from, and a file for
  an account holding an import staged under an earlier one is refused until that is rolled
  back); `upload.ts` the size limits, bounded body read, gzip inflation, and the line cap
  (`limits.ts` holds the limits for the browser too, and the storage caps);
  `batch-outcome.ts` is the bounded answer of the commit and rollback routes (never the batch's
  rows or summary); `imports-page.ts` what the Imports page lists (recent imports, every staged
  preview, every upload nothing uses, storage used); `route-errors.ts` how the import routes
  answer and log a failure (one redacted line for a 5xx).
- `src/lib/import/`: the other parsers: the legacy generic CSV (`csv.ts`, `parseTransactionsCsv`,
  used by tests and fixtures), Snowball Analytics exports and manual correction batches (both
  script-only).
- Script-only importers for sources that need a profile the account holder writes once
  (`docs/importers/` has one guide each). Each has a pure library (reader, profile schema,
  offline check) and a loader that checks against the ledger, stores the exact input as a raw
  payload first, and commits one batch per file. A profile's institution must be in the
  catalogue; a loader never adds one.
  - `src/lib/import/schwab.ts` and `schwab-import.ts`: Charles Schwab's brokerage and Equity
    Award Center exports into one account, compared with the profile's `expected` cash and
    positions as of `expected.asOf` (`stateAsOf`, `endOfDay`; later rows are imported and
    counted as `rowsAfterExpected`, not checked) (`scripts/import-schwab.ts`). A vest is valued
    from a vest of its own security, and its tax is paired by the delivery's value.
  - `src/lib/import/hargreaves.ts` and `hargreaves-loader.ts`: Hargreaves Lansdown's transaction
    history, with the opening holdings and the closing units and cash from the profile
    (`scripts/import-hargreaves.ts`). Two files' copies of one row must agree, and the opening's
    value is exact.
  - `src/lib/import/aviva-statement.ts` and `aviva-statement-load.ts`: Aviva workplace pension
    yearly statements, from the text `pdftotext -layout` makes of the PDF, each checked against
    its own summary, trade by trade against its cash rows, and all of them as a chain from the
    plan's opening (`scripts/import-aviva-statements.ts`). A plan is named by its number without
    the older layout's suffix (`avivaIdPrefix`; the suffix is kept in `planSuffix` and the
    evidence). `pdf-text.ts` (`readStatementText`) reads the file once, hashes those bytes, and
    gives them to the host's `pdftotext` on standard input, bounded in time and size; for
    command-line loaders only, the app never does.
  - `src/lib/import/snowball.ts` and `snowball-load.ts`: Snowball Analytics exports for an
    account without a cash record, with per-profile cutoffs (`supersededFrom`,
    `supersededThrough`), kept dividends without a holding, and a pension's internal cash
    (`scripts/import-snowball.ts`; offline without `--user`). The loader checks the whole
    account: Snowball rows of an earlier run that this run would not write, another source's
    rows inside the file's period, and the file's holdings at `supersededThrough` against the
    ledger's each refuse the run. The reader checks listed instruments with
    `checkInstrumentIdentity`, refuses a purchase costing 0.00 after rounding and a blank
    `FeeTax` on a trade or dividend, and computes products at full precision. One export per
    account (a documented limit).
  - `src/lib/import/aviva-contract-note.ts` and `aviva-contract-note-load.ts`: Aviva trade
    confirmations (`pdftotext` text) or a transcribed transaction history, for months no yearly
    statement covers; each trade is matched against the plan's ledger rows through the vault
    and only the rest are loaded (`scripts/import-aviva-contract-notes.ts`). The loader needs
    a committed statement tying the plan to the account, matches by order reference first and
    then by fund, side, units, and value, records which row answered for which order so one
    row never answers for two, refuses an ambiguous match, and requires a named switch to be
    whole across the files and the ledger. A run that finds a match no earlier run recorded
    commits a batch with no rows holding the order-to-row record, and the recheck compares
    those pairs. A value its source stated (a yearly statement's) must equal the consideration;
    only a value rebuilt from a rounded price keeps price slack. One order-reference grammar
    (`ORDER_REFERENCE_PATTERN`) serves confirmations, the history, and the loader.
  - `src/lib/import/corrections.ts` and `corrections-load.ts`: manual correction batches; the
    check (account, rows new, instruments) runs again inside the commit.
  - `src/lib/import/storable.ts`: `unstorableFields` checks every derived figure against
    `numeric(36,12)` before a script-only loader stores anything.
  - `src/lib/import/internal-cash.ts`: a pension's cash legs for a source without a cash
    record. Named switches write no cash rows, other sales up to `chargeSalesUpTo` are charges
    (a `FEE`), and a larger sale outside a switch stops the import.
- `src/lib/ledger/broker-snapshot-file.ts`: a broker's positions and cash from a JSON file,
  checked offline, set beside the ledger's holdings as of the file's `asOf`, and recorded
  through `ingestManualSnapshot` (`scripts/record-broker-snapshot.ts`). Manual evidence names a
  position by exactly one of `instrumentId`, `isin`, `figi`, or `symbol` (canonical aliases
  included), resolved only among instruments the user has traded or evidenced. A currency must
  be an upper-case ISO code (pence are given as pounds).
- `src/lib/import/loader-commit.ts`: how the command-line loaders and corrections commit
  (`planLoaderBatches`, `stageAndCommit`). Every file is staged, then all commit in one
  transaction after the loader's check runs again inside it. "Nothing new" means every row is
  an exact duplicate. On a refusal nothing is written and the staged batches are discarded
  (`LoaderCommitRefused`). `commitImportBatch` in `ingestion.ts` takes `expect` (`ALL_NEW` or
  `NEW_OR_DUPLICATE`): a row that classifies otherwise at commit throws `CommitRefused` and
  writes nothing; `commitImportBatches` commits several staged batches in one transaction with
  `before` and `after` checks. A run's batches name the run in their stored input's metadata
  (`LOADER_GROUP_KEY`); `commitImportBatch` refuses them and `commitImportBatches` commits only
  its `loaderGroup`'s, so only the run commits them (discarding still works).
  `rowsNoLongerWritten` refuses a run while the account holds rows of a source's covered period
  that the files no longer write (Schwab, Hargreaves Lansdown, and Aviva statements; Snowball
  has its own version); a covered period includes the ledger date of every row the run writes
  (a Schwab vest is dated before the export's first event).
- `src/lib/import/statement-cli.ts`: the logic of `scripts/import-statement.ts`
  (`importStatementFiles`). Files commit one at a time under `NEW_OR_DUPLICATE`; it exits
  non-zero on a check that could not commit, and withholds figures without `--show-figures`.
  `tests/integration/helpers/race.ts` (`racingClient`) changes the ledger just before the next
  serializable transaction, for commit-time race tests.
- `src/lib/ledger/transfer-links.ts`: transfers between the user's own accounts. Suggestions
  pair a withdrawal and a deposit of the same amount and currency in different accounts up to
  four days apart (`suggestTransferPairs`); `transferPairProblem` checks a pair when it is
  recorded and again at every valuation build; `recordTransferDecisions` records approvals,
  dismissals, and unlinks in one transaction. `transfer-section.ts` builds the Reconciliation
  page's section. Decisions are the sealed `TransferDecision` model
  (`src/lib/vault/repos/transfer-decisions.ts`): a row can be an end of only one link, enforced
  by per-user blind indexes and by `TransferLinkEnd` (one row per link end, keyed by user and
  end index, so a row is an end of one link in either role). `recordTransferDecisions` locks
  the rows' accounts (`lockTransferAccounts`) before reading the rows again and writing.
  Suggestions are indexed by currency, amount, and day, never built pair by pair. Foreign money
  in transit is held at each day's rate from the engine's `transit` values, and combined
  breakdowns show it as the `IN_TRANSIT_BUCKET` cash line. `transfer-section.ts` gives each link
  a status from the stored build (`readStoredTransfers`: applied, not applied, or recorded and
  pending); routes answer the count to review with its run id (`transfersToReviewAfter`).
  `POST /api/transfers` records decisions and rebuilds the
  valuation; `src/components/TransferReview.tsx` is the review UI and
  `analytics/shared/TransferNotice.tsx` the "to review" notice;
  `scripts/transfer-links.ts` does the same from the host (`list`, `suggest`, `link`,
  `unlink`, `dismiss`; a check unless `--commit`; `suggest --commit` links every preferred pair
  in chunks; `list` lists no suggestions, and `loadTransferSection` takes separate `linkLimit`
  and `suggestionLimit`). Scripts print a caught error through `operatorErrorText`
  (`src/lib/script-errors.ts`): a fixed message for a usage mistake, a failed unlock, or a
  refusal, and `safeError` for anything else; loader scripts wrap only pure reads of the
  operator's input in `readInput`, read profiles with `readProfile`, and throw `ScriptRefusal`
  for a script's own refusal. `applyOwnTransfers` in
  `src/lib/analytics/services/load.ts` is the one place a linked pair comes off money in and
  out.
- `src/lib/market-data/`: provider adapters, symbol resolution with the trade-price
  cross-check (`cross-check.ts`, also run per user by the valuation), un-adjustment, storage,
  refresh, FX, and pruning. Resolution takes candidates in the order of `candidateSymbols` in
  `resolution.ts`: the fund matches of Yahoo's ISIN search (`searchIsin` in
  `providers/yahoo.ts`, sent only for an ISIN whose check digit agrees), then OpenFIGI's
  listings (the ledger's own ticker first), then the search's listed matches; the file's own
  symbol only when none of those exist and neither provider failed. It fetches at most
  `MAX_CANDIDATES` (5) per instrument, tries them all, and keeps the passing one closest to the
  trades (`chooseCandidate`, `agreesBetter` in `cross-check.ts`), except that the instrument's
  own listing (`ownListingTest` in `exchanges.ts`: the ledger's ticker, on its exchange when
  known) is kept over one closer by less than `NEAR_TIE_MARGIN`; an unverified candidate is
  the last resort and never one only the search found. The own listing
  (`ownListingInTradeCurrencyTest`: with its venue when the exchange maps to one, on any venue only when the file states no exchange), given
  by OpenFIGI, in the trades' currency, and passing, beats every listing whose check needed a
  currency conversion, whatever the margin; the margin applies only among listings in the
  trades' currency.
  A listing's quote currency is the provider's answer or an admin's stated one
  (`link --currency`, a three-letter code checked before any request), never inferred from
  trades; a chart without a currency leaves the stored currency fields alone. Its origin is
  read with `listingCurrencyOrigin` (`store.ts`): provider text means the provider, none with
  `currencyInferred` false means an admin, and `currencyInferred` true is an earlier build's
  trade inference, which every refresh run clears (`clearTradeInferredCurrency`) and nothing
  writes. A manual link publishes only over the link revision read before its provider request
  and, when the chart stated no currency, only while the listing's currency fields are those
  its check read; otherwise it answers 409. Every writer of a market link increments
  `InstrumentMarketLink.revision` and locks in one order: instrument row, link, listing
  (`lockInstrumentForLink`, `lockLink`). Resolution publishes only over the revision and the
  catalogue identifiers its facts were read with (`publication`: published, kept, skipped); a
  usable link is kept when a re-check could not settle the choice. It only lowers `neededFrom`
  and takes the catalogue's canonical ISIN and FIGI aliases as facts. An instrument's need is
  recorded at import in `InstrumentMarketNeed` even with no link; planning takes the earlier of
  it and the link's need. `refreshFx` (`fx.ts`) backfills the whole needed range when a
  currency's stored rates begin more than a week after it; FX coverage is per currency, from
  what each complete full response contained (a currency with any malformed entry stores none
  of that answer's rates, `wellFormedFxRates`, and keeps its range pending; in resolution it
  makes the comparison incomplete, so a working link is kept; an omitted currency is asked for
  again after `FX_OMITTED_RECHECK_DAYS`). `linkIsDue` is
  the rule for which links resolution and `pendingInstruments` pick up, and
  `dueForResolution` adds the one re-check of a link an earlier build wrote from an alias; an
  incomplete comparison schedules a retry. The ISIN search follows no redirect, reads at most 256 KiB, and considers six entries;
  provider text is shape-checked before a shared row stores it. A shared link stores outcomes
  only, never a user's figures. No module here reads a
  user's rows: resolution takes one user's facts (`facts.ts`) as an argument, and planning uses
  the shared needs (`needs.ts`: `InstrumentMarketLink.neededFrom`, `FxCurrencyNeed`). `jobs.ts`
  holds the entry points (the scheduled refresh behind the cron route, which resolves nothing;
  the command-line import's backfill; `prepareMarketData` behind `POST /api/market-data/prepare`), and
  `budget.ts` the time budgets they run under. A request-scoped caller of resolution or the
  refresh passes `transactions: REQUEST_TRANSACTION_OPTIONS` (`store.ts`), so the transactions
  after its last provider request fit the route's `maxDuration`
  (`platform-config.test.ts` adds them up); only the cron and the command line keep
  `TRANSACTION_OPTIONS`. A budgeted run's first instrument, cut short, is recorded as an
  incomplete comparison; a later one is left due.
- The page-open price top-up (WP30, `docs/ARCHITECTURE.md` "Price Top-Up on Open"):
  `src/lib/market-data/top-up.ts` has `openRefreshScope` (a user's listing ids from their
  instrument ids and choices: usable links, chosen listings, benchmarks), `topUpListings` (claim
  each listing against the shared gap `TOP_UP_MIN_GAP_MS` on `MarketSymbol.lastTopUpAt`, never
  waiting for a locked row (`SKIP LOCKED`), check the budget again, ask twenty at a time, append,
  fall back to `fetchListingsNow` in `refresh.ts`, then FX when `fxDue`), the pure rule `decideTopUp` (append only after `historyTo`, exact overlap, every
  other case a `FallbackReason`), `noSessionSince` (the cheap skip), and the quotes it returns
  unstored (`QuoteBatch`). The request is `fetchRecentSessions` in `providers/yahoo.ts`
  (`/v7/finance/spark`, `parseYahooSpark`, `SPARK_MAX_SYMBOLS` 20; each entry read by the chart's
  `interpretChartResult`; `parseProviderQuote` gives the `ProviderQuote` of `providers/types.ts`).
  `refreshOnOpen` and `mayHavePendingInstruments` are in `jobs.ts` (`OPEN_REFRESH_BUDGET_MS`),
  behind `POST /api/market-data/refresh` (`src/app/api/market-data/refresh/route.ts`). Every
  writer of a listing's closes publishes only over the version it read before its provider
  request (`readListingVersion`, `lockForPublication`, and `markListingChanged` in `store.ts`;
  the top-up's append compares the same `lastChangedAt`); a moved version discards the answer
  (`superseded`; its audit row is then not full-history, so it is no coverage). The publication
  lock is `FOR NO KEY UPDATE`, taken before any insert that references the listing. The chart
  parser stores no bar of a session it cannot establish as finished, by the bar's own instant
  (`firstUnsettledDate` and `MAX_SESSION_MS` in `providers/yahoo.ts` when the answer names no
  trading period).
- Live prices (WP31, `docs/ARCHITECTURE.md` "Live Quotes and Rates"): `src/lib/market-data/quotes.ts`
  (`quoteRow`, `storeQuotes`: a listing's newest regular-session trade in `MarketQuote`, never
  replaced by an older one; `changed` counts only fingerprinted fields), `live-fx.ts`
  (`fxPairSymbol`, `liveFxRow`, `storeLiveFx`: each needed currency's euro pair in `LiveFxRate`; a
  dropped answer moves only `fetchedAt`, the pair's claim), and `live-gaps.ts` (the triggers
  `open` and `manual` and their gaps, `liveDue`). The top-up (`topUpListings({ trigger })`) asks
  for the pairs of every needed currency beside the listings (pairs first; a pair with no row only
  beside a request that goes out anyway), stores quotes and rates in the answer's transaction
  after its listing lock (a quote's session is the parser's `regularPeriodStart`, named by its
  local date),
  keeps WP30's hourly pace for per-listing fallbacks and FX, and `refreshStatus` gives the route's
  `MarketRefreshAnswer` status. The valuation's rules are pure: `src/lib/valuation/live-quote.ts`
  (`decideQuote`, `MARKET_LIVE` on the valuation date) and `src/lib/valuation/live-fx.ts`
  (`decideLiveRate`, `ecbFixingInstant`); `createFxResolver`'s live options (a cross is live only
  when every leg that is not EUR passes; `liveUsed`, `liveSetAside`, `liveDecision`) and
  `createPriceResolver`'s `quotes` apply them; `market-fresh.ts` holds `MARKET_FRESH_DAYS`. The
  engine records `liveQuotes` and `liveFx` in the summary (format 4) and raises
  `LIVE_DATA_SET_ASIDE` for a held instrument's or a needed currency's value out of its band.
  `src/lib/analytics/services/live.ts` turns the build's lists into the DTO marks (`query.live`,
  `coverage.live`, holding rows, the holding page); a benchmark's valuation-date point converts at
  the build's `liveFx` and takes no quote traded after `builtAt` (`BaseCurrencySeriesLive` in
  `src/lib/valuation/reference-series.ts`); `zonedInstant` and `toLocalTime` are in
  `src/lib/analytics/dates.ts`.
- Listing choices (WP28, `docs/ARCHITECTURE.md` "Listing Choices"): a user's own listing for an
  instrument, which wins over the shared link for that user and never writes it.
  `src/lib/listings/types.ts` is the review's DTOs (exactly the plan's text); `review.ts` builds the
  review rows, the summary (`loadListingSummary`, over the ledger or one committed batch), and one
  row (`loadReviewRow`) from the user's ledger, choices, and stored closes, with no provider
  request; `review-state.ts` (`reviewStateOf`: the first rule that holds; `TO_REVIEW` asks for
  attention only while held) and `evidence.ts` (`evidenceOf`: the check's sentence) are pure;
  `choose.ts` has `checkListing`, `chooseListing`, and `clearListingChoice` (one transaction under
  `LISTING_CHOICE_TRANSACTION_LIMITS` that takes the user's row lock, then locks only the listing row, refuses a changed currency,
  stores fetched closes, lowers the listing's `ListingNeed` with `lowerListingNeed`
  (`src/lib/market-data/listing-needs.ts`), and writes the choice against its revision); its
  `evaluateForUser` is the user's currency rule for check, choose, and lookup: a chart that states
  no currency is read in the stored listing's admin-stated currency (`adminCurrencyOf`) while that
  row still records it, never in a trade-inferred one, and resolution does not use the rule;
  `lookup.ts` looks up a ticker or an ISIN and fetches at most three listings without storing
  them; `errors.ts` is the routes' error answers and body reader; `flags.ts` turns model
  suggestions on (WP29). Routes: `src/app/api/listings/{summary,check,choice,lookup}/route.ts`.
  Provider work runs under `LISTING_REQUEST_BUDGET_MS` (`jobs.ts`). A user's lookup
  (`user_lookup`) and a model's suggestion (`model_suggestion`) are candidate sources outside
  `TRUSTED_SOURCES` (`resolution.ts`): never taken unverified or as the own listing.
  `resolveInstrumentLinks({ suggest })` takes a `SuggestionSource`
  (`src/lib/market-data/suggestion-source.ts`) and returns every evaluation it made; planning
  refreshes a listing a `ListingNeed` names like a linked one.
- `src/lib/vault/repos/listing-choices.ts`: a user's own listing choice per instrument (sealed;
  `saveListingChoice` with `expectedRevision`, null to create; a new choice starts at a random
  revision (`firstRevision`), so a revision read before a clear never matches the choice made
  after it; a conflict is
  `ListingChoiceConflict` and never aborts the caller's transaction; `listingChoiceAggregates` for
  the fingerprint). The ledger loader reads them (`loadListingChoices`).
- `src/lib/valuation/listing-choices.ts`: `applyListingChoices`, the user's choices over the
  shared links in their valuation (`ValuationLink.origin`).
- `src/lib/market-data/providers/anthropic.ts` and `suggestions.ts`: model-suggested listings. The
  provider sends Claude Haiku one instrument's shared catalogue facts and checks at most three
  listings it answers; the source caches answers for every user (`ListingSuggestion`, by
  `suggestionRequestDigest`), audits each request as a `MarketDataFetch`, and enforces the 25 s budget
  floor; nothing limits requests per day but the cache (the spend limit belongs on the API key). A suggestion is only a candidate that must
  pass the price check, and a failed one never rejects a usable link. `POST /api/listings/suggest`
  (`src/app/api/listings/suggest/route.ts`) drives it for one instrument, and
  `scripts/market-data.ts resolve --suggest` for a user's (refused with `--dry-run`). Off unless
  `ANTHROPIC_API_KEY` is set.
- `src/app/instruments/page.tsx` and `src/components/listings/`: the Instrument prices page.
  `InstrumentReview` (page body, filters, counts, automatic suggestions; with instruments still
  being matched it runs WP30's page-open flow, `AutoValuationUpdates`, and reloads its rows
  through `usePageOpenPrices` when that settles), `ReviewTable`,
  `ChangePanel` (alternatives, check, lookup, suggest, acknowledgement, 409 reload, undo),
  `EvidenceLine`, `PostImportListings` (the import form's summary after the prepare loop;
  `leftPending` adds that matching carries on when Overview or Instrument prices is opened),
  `api.ts`, and `review-model.ts`; fixtures are in `src/lib/listings/fixtures.ts`.
- `src/lib/valuation/`: price and FX resolvers, the fallback chain, the split check, and the
  day-loop engine (`computeValuation` is a pure function of its inputs). `persist.ts` has
  `rebuildValuation` (lease-guarded build of the snapshot) and `getValuationState`;
  `fingerprint.ts` the inputs fingerprint; `snapshot.ts` the snapshot's byte format and lazy
  readers; `snapshot-store.ts` the request's lazily opened view of the snapshot (the row itself
  is `src/lib/vault/repos/valuation-snapshots.ts`). `jobs.ts` has
  `rebuildAfterLedgerChange`, which the import commit and rollback routes and the
  ledger-changing scripts call; the commit route passes `countPending` (no provider request:
  it answers `afterCommit.marketData` as ON_NEXT_VISIT, NOTHING_TO_DO, or DISABLED with
  `instrumentsPending`, WP32 phase 1), and only the command-line import backfills.
- `src/lib/vault/crypto.ts`: the key hierarchy and ciphertext formats (scrypt, HKDF,
  AES-256-GCM envelopes bound by `payloadAad`, blind indexes, X25519 sealed boxes). Formats
  are pinned by regression vectors; changing one breaks stored data.
- `src/lib/zod-compat.ts`: `zInteger`, `zIsoDateTime`, and `zUrlString`, which accept exactly what
  zod 3's `.int()`, `.datetime()`, and `.url()` accepted. Use them wherever stored data or input
  written earlier must keep reading the same (zod 4's own versions differ).
- `src/lib/vault/codec.ts`: the lossless payload codec; one
  `definePayloadCodec(name, zodSchema, { accept? })` per private payload type (`accept` is a
  hand-written decode check for hot payloads that must agree with the schema).
- `src/lib/vault/repos/`: one repository per sealed private model (`accounts.ts`,
  `raw-payloads.ts`, `import-batches.ts` for batches and rows, `transactions.ts`,
  `broker-evidence.ts`, `reconciliation-runs.ts`, `classifications.ts`,
  `valuation-snapshots.ts`); the only code allowed to query those models (lint enforces it).
  `json.ts` is the JSON-value schema.
- `src/lib/vault/rows.ts`: repository conventions (`newRowId`, `sealColumn`/`openColumn`,
  `sealBytes`/`openBytes`, `checkCopies`/`checkIndex` and `VaultIntegrityError`,
  `storedNumeric`); `indexes.ts`: the blind indexes; `manifest.ts`: the privacy class of every
  schema field (its test parses the schema and checks the lint list); `testing.ts`:
  `testVault()` for unit tests.
- `src/lib/log.ts`: the only logger in `src/`. Fields are restricted by key name; errors are
  logged as `safeError(e)`; `installConsoleGuard()` redacts everything printed through
  `console` in production. `src/instrumentation.ts` first refuses to start a production server
  with an unusable environment (`assertProductionEnvironment`, `src/lib/env.ts`), then installs
  the guard, and logs escaped request errors
  (`onRequestError`).
- `src/lib/export/user-export.ts`: the user's own export behind `GET /api/export` (everything
  they own, decrypted; see `docs/ARCHITECTURE.md` "User Export"), streamed: `streamUserExport`
  reads through the repositories' paged readers and writes with `json-stream.ts`, whose text is
  exactly `JSON.stringify(document, null, 2)`.
- `src/lib/deploy/migration-gate.ts`: `decideMigration` (which database a Vercel build may
  migrate) and `redactConnectionDetails`; `scripts/deploy-migrations.ts` runs it.
  `src/lib/deploy/__tests__/platform-config.test.ts` holds `vercel.json` and every route's
  `maxDuration` to the Hobby limits and the code's own budgets.
- `vercel.json`: the build command, the function region, and the daily cron. Each heavy route
  sets `export const maxDuration` itself.
- `.github/workflows/`: `ci.yml` (typecheck, lint, unit tests, build, and the Postgres suite on
  every push to `main` and every pull request) and `deploy.yml` (production deployment of a
  commit of `main` that passed CI, started by hand or by a `deploy-*` tag only;
  `docs/DEPLOYMENT.md` "Deploying from GitHub Actions"). `deploy.yml` names CI's two jobs, so
  rename them in both files.
- `src/app/manifest.ts`: the web app manifest that makes the app installable (its own window
  and icon; no service worker and nothing kept on the device, which a test in
  `src/components/__tests__/app-icon.test.ts` holds). `src/lib/ui/app-icons.ts` lists the PNG
  icons (`public/icons/` and the App Router's `src/app/apple-icon.png`), and
  `scripts/make-app-icons.ts` renders them from `src/app/icon.svg`; run it after changing the
  mark. See `docs/ARCHITECTURE.md` "Installable App".
- `src/lib/api/response.ts`: `noStoreJson`, `jsonError`, and `PRIVATE_NO_STORE`; every API
  response is `Cache-Control: private, no-store`.
- `src/lib/analytics/math/`: XIRR, TWR, periods, shadow benchmark, waterfall, drawdown,
  holding returns, concentration. Pure functions. `dayFactor` in `twr.ts` is the one daily-return
  formula (money in counts from the start of its day, money out at the end, and a day with no
  positive base has no return); every time-weighted chain goes through it.
- `src/lib/analytics/classification/`: taxonomy, curated seed, per-field resolution.
- `src/lib/analytics/services/`: the only entry point pages use to read analytics.
  `load.ts` holds the in-memory readers over the snapshot and the ledger; `memo.ts` and
  `request.ts` the per-request memoisation (no cross-request cache); `recompute.ts` is the
  inline rebuild behind Update now (forced) and the automatic update a page starts when it
  opens on a stale or unbuilt valuation (`{ "force": false }`; the client side is
  `useValuationUpdate` in `src/components/analytics/shared/UpdateNow.tsx`, which waits for the
  page-open price refresh `AutoValuationUpdates` runs first; `usePageUpdating` feeds the evidence
  strip's "updating"). The page-open refresh in flight is one `PriceOperation` in page memory
  (module state of `UpdateNow.tsx`, written only from browser effects and client actions, holding
  nothing of the user's), so the page navigated to follows a request the page left behind to its
  answer and takes its rebuild ticket (`takeRebuild`) once. The evidence strip's Refresh control
  (`shared/RefreshPricesButton.tsx`, WP31) runs `refreshPricesNow` there: the same refresh with
  `trigger: "manual"`, behind `useRefreshGate`, sharing that operation and ticket; the live marks
  it shows are built by `shared/live.ts` and `LiveTag.tsx` from the DTOs (`PageFacts.tsx` gives
  client components the page's facts). `src/components/analytics/README.md` has the rules.
- `src/lib/analytics/fixtures/demo.ts`: synthetic demo DTOs for development and component
  tests.
- `src/app/`: pages (Overview, Performance, Diversification, Holdings, and the Ledger pages)
  and API routes. `api/cron/market-data` is the bearer-authorised market-data cron;
  `src/lib/api/cron-auth.ts` checks its secret. `api/market-data/prepare` is the signed-in,
  budgeted resolution and backfill step the import form drives (and an analytics page or the
  Instrument prices page, when the page-open refresh counts pending instruments). `api/market-data/refresh` is the page-open
  price refresh. `src/components/analytics/` holds the shell, shared primitives, and
  per-page components.
- `src/lib/security/move-lock.ts`: the write freeze of a user who has moved to the new version
  (`lockUserForWrite`, `withUserWriteLock`, `UserMoved`, `refuseMovedWrite`; docs/ARCHITECTURE.md
  "The Move Marker And The Write Freeze"). Every route that writes calls `refuseMovedWrite` on its
  context or identity right after the session check (sign-in, the sign-outs, the key changes, and
  sign-up excepted); the root layout shows a moved user `src/components/MovedPage.tsx` in place of
  every page (`currentMove()` in `auth.ts`); the export labels their records (`movedAt`, `note`).
- `src/lib/security/`: sign-up, sign-in, and sessions. `ceremony.ts` is the key ceremony,
  `accounts.ts` the account operations (including the recovery-code reissue),
  `session-store.ts` the `Session` rows (the data key wrapped under the cookie's session key,
  created only while the user's epoch is the cookie's, at most twenty live per user),
  `session-token.ts` the encrypted cookies, `session.ts` resolving and issuing sessions,
  `scrypt-gate.ts` the in-process cap on password derivations (one trusted derivation per account), `throttle.ts` sign-in back-off,
  `config.ts` cookies and the sign-up gate, `origin.ts` the cross-site check and `headers.ts`
  the Content-Security-Policy (nonce per page) and static security headers that `src/proxy.ts`
  and `next.config.mjs` apply. `auth.ts` has
  `requireVault()`, `requireApiVault()`, and `requirePageSession()` (the context and the
  identity) for anything that reads private rows, and `requireUser()` / `requireApiUser()`
  (the identity only) for the rest.
- `src/lib/vault/context.ts`: the request-scoped `VaultContext` and `unlockScriptVault()`
  for scripts.
- `scripts/`: operations CLIs, run on the host with `npx tsx`; `bootstrap-user.ts` creates
  the first user and prints the recovery code once; `check-ibkr-statement.ts` checks
  Interactive Brokers statements offline through the registry, each against itself and several
  as a chain; `import-statement.ts` runs files of a registry format through the same preview,
  self-check, and commit as an upload in the app; `import-snowball.ts`, `import-aviva-contract-notes.ts`, `import-schwab.ts`,
  `import-hargreaves.ts`, `import-aviva-statements.ts`, and `import-corrections.ts`
  (`--new-instruments` to add one named by ISIN or FIGI) are the script-only importers;
  `record-broker-snapshot.ts` records a broker's positions and cash from a file; `test-integration.sh` is behind
  `npm run test:integration`; `deploy-migrations.ts` is the Vercel build's migration gate;
  `synthetic-statement.ts` writes a synthetic cash-only CSV for checking a deployment.
- `src/components/ImportForm.tsx` (gzips the file, previews, commits with the self-check
  confirmation, says the user can leave while instruments are pending, and drives the prepare loop
  for at most `PREPARE_MAX_MS`), `BrokerGuides.tsx` (which export to download per broker),
  `RollbackImportButton.tsx` (committed imports), and `DiscardImportButton.tsx` (staged
  imports, `POST /api/imports/[id]/discard`; and uploads nothing uses,
  `POST /api/uploads/[id]/delete`): the Imports page.

Keep this map current when a work package moves or adds modules.

## Verification Expectations

For code changes, run at least:

```bash
npm run typecheck
npm test
npm run lint
```

For anything touching the database, the vault, or imports, also run the Postgres integration
suite. For build or deployment changes, also run `npm run build`. Do not run
`npm audit fix --force` without reviewing dependency impact.
